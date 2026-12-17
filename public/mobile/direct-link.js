// Phone side of the direct encrypted link to the paired Mac (the Mac side is src/direct-link.js).
//
// The phone joins the signaling room as "phone", offers one WebRTC peer with one ordered, reliable data channel "pa",
// and sends requests framed with link-frames.js. The room only carries sealed connection details:
//   phone -> Mac ("to-laptop"): { type: "offer", session, sdp }, { type: "ice", session, candidate, mid }
//   Mac -> phone ("to-phone"):  { type: "answer", session, sdp }, { type: "ice", session, candidate, mid }
// `session` is new for every attempt, so details from an earlier attempt that the room flushes late are ignored.
// Only web standard APIs are used, so this runs in the Android WebView, any browser, and Node with a WebRTC polyfill.
import { fromB64, open, seal, toB64, deriveKey, generateIdentity } from "./relay.js";
import { createAssembler, encodeRequest, textBody } from "./link-frames.js";

// What pairing (Task 9) writes to localStorage: { signalUrl, pairId, token, key } with key = 32 raw bytes as base64url.
export const linkRecordKey = "pa.link";
const countersKey = "pa.link.counters";

const CONNECT_WAIT_MS = 5_000; // A request gives up when the link is not up within this.
const ATTEMPT_MS = 20_000; // One attempt (room, offer, answer, channel open) gets this long.
const REQUEST_MS = 130_000; // Longest silence for one request. The Mac answers every request within 120 s (504).
const DISCONNECT_GRACE_MS = 4_000; // ICE often recovers from "disconnected" by itself within this.
const PROBE_MS = 5_000; // A probed link that delivers nothing within this is dead.
const HIGH_WATER = 1024 * 1024;
const MAX_OUTSTANDING = 16; // The Mac refuses a 65th unfinished message; stay well below.
const BACKOFF_MIN = 1_000;
const BACKOFF_MAX = 60_000;
const STABLE_MS = 10_000;
const TURN_KEEP_MS = 12 * 3_600_000;
const TURN_RETRY_MS = 5 * 60_000;
const STUN = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
const PAIR_ID = /^[A-Za-z0-9_-]{22,64}$/;
const TOKEN = /^[A-Za-z0-9_-]{22,128}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;

export class LinkError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

const offline = () => new LinkError("Your Mac did not respond. Check the connection and try again.", 0);

// The signaling base URL without a trailing slash, or null. Only https, or http on loopback for tests.
function signalBase(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((url.protocol !== "https:" && !loopback) || url.username || url.password || url.search || url.hash) return null;
  return url.href.replace(/\/$/, "");
}

// The saved link record, or null when there is none or it is damaged.
export function readLinkRecord(storage = globalThis.localStorage) {
  let record;
  try { record = JSON.parse(storage.getItem(linkRecordKey)); } catch { return null; }
  const signalUrl = signalBase(record?.signalUrl);
  if (!signalUrl || !PAIR_ID.test(record.pairId ?? "") || !TOKEN.test(record.token ?? "") || !KEY.test(record.key ?? "")) return null;
  return { signalUrl, pairId: record.pairId, token: record.token, key: record.key };
}

// The pairing code the Mac shows: pa2://pair?s=<signal address>&p=<pair id>&t=<room token>&k=<Mac public key>&e=<expiry ms>.
export function parseLinkUri(uri, now = Date.now()) {
  let url;
  try { url = new URL(String(uri).trim()); } catch { throw new Error("This is not a pairing code."); }
  if (url.protocol !== "pa2:" || url.hostname !== "pair") throw new Error("This is not a pairing code.");
  const get = name => url.searchParams.get(name) ?? "";
  const signalUrl = signalBase(get("s"));
  const pairId = get("p"), token = get("t"), publicKey = get("k"), expiresAt = Number(get("e"));
  if (!signalUrl || !PAIR_ID.test(pairId) || !TOKEN.test(token) || !/^[A-Za-z0-9_-]{59}$/.test(publicKey)) throw new Error("The pairing code is damaged.");
  if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new Error("This pairing code has expired. Show a new one on the Mac.");
  return { signalUrl, pairId, token, publicKey, expiresAt };
}

// The phone's half of pairing. `hello` is this phone's public key, sent plain to the room until the Mac has answered.
export async function phoneJoinV2(uri, now = Date.now()) {
  const { signalUrl, pairId, token, publicKey } = parseLinkUri(uri, now);
  const identity = await generateIdentity();
  const key = await deriveKey(identity.privateKey, publicKey, pairId);
  return { signalUrl, pairId, token, key: toB64(new Uint8Array(await crypto.subtle.exportKey("raw", key))), hello: identity.publicKey };
}

// The hello still waiting in this pairing's saved record, if the link has never connected.
function pendingHello(storage, pairId) {
  try {
    const record = JSON.parse(storage.getItem(linkRecordKey));
    return record?.pairId === pairId && /^[A-Za-z0-9_-]{59}$/.test(record.hello ?? "") ? record : null;
  } catch { return null; }
}

const validIceServer = server => server && typeof server === "object" &&
  (typeof server.urls === "string" || (Array.isArray(server.urls) && server.urls.every(url => typeof url === "string")));

export function createPhoneLink({ signalUrl, pairId, token, key, turnUrl, storage = globalThis.localStorage,
  RTCPeerConnection: Peer = globalThis.RTCPeerConnection, WebSocket: Socket = globalThis.WebSocket,
  fetch: fetchFn = globalThis.fetch?.bind(globalThis), events = globalThis, onPair = () => {} } = {}) {
  const base = signalBase(signalUrl);
  if (!base || !PAIR_ID.test(pairId ?? "") || !TOKEN.test(token ?? "")) throw new TypeError("Invalid link pairing.");
  if (typeof key === "string" && !KEY.test(key)) throw new TypeError("Invalid link key.");
  const roomUrl = `${base.replace(/^http/, "ws")}/v1/room/${pairId}?side=phone`;
  const turn = turnUrl ?? `${base}/v1/turn/${pairId}`;
  const cryptoKey = typeof key === "string"
    ? crypto.subtle.importKey("raw", fromB64(key), "AES-GCM", false, ["encrypt", "decrypt"])
    : Promise.resolve(key);
  cryptoKey.catch(() => {});

  let status = "offline";
  let peerSeen = null;
  let closed = false;
  let peer = null; // The one attempt in progress, or the open connection.
  let retryTimer = null;
  let backoff = BACKOFF_MIN;
  let replaced = false;
  let turnCache = null;
  let active = 0;
  const slots = [];
  const listeners = new Set();
  const connectWaiters = new Set();

  // Counters per direction, kept across reloads. The Mac remembers the highest it accepted while it runs.
  function counters() {
    let saved = null;
    try { saved = JSON.parse(storage.getItem(countersKey)); } catch { saved = null; }
    return saved?.pairId === pairId && Number.isSafeInteger(saved.send) && Number.isSafeInteger(saved.recv)
      ? saved : { pairId, send: 0, recv: 0 };
  }
  let memory = counters();
  function saveCounters(next) {
    memory = next;
    try { storage.setItem(countersKey, JSON.stringify(next)); } catch { /* Memory still moves forward this session. */ }
  }
  // Storage may be unavailable or shared with another tab; neither counter ever goes back.
  const current = () => { const saved = counters(); return { pairId, send: Math.max(saved.send, memory.send), recv: Math.max(saved.recv, memory.recv) }; };

  function setState(next) {
    if (status === next) return;
    status = next;
    if (next === "connected") for (const wake of connectWaiters) wake();
    for (const listener of listeners) { try { listener(next); } catch { /* A listener never breaks the link. */ } }
  }

  // Every detail goes out in order: its counter is taken only when the previous one has been sent.
  function sendDetail(p, detail) {
    p.sending = p.sending.then(async () => {
      if (peer !== p || p.ws?.readyState !== 1) return;
      const last = current();
      const counter = Math.max(last.send + 1, Date.now());
      saveCounters({ ...last, send: counter });
      const sealed = await seal(await cryptoKey, detail, { pairId, direction: "to-laptop", counter });
      if (peer === p && p.ws?.readyState === 1) p.ws.send(JSON.stringify({ c: counter, s: sealed }));
    }).catch(() => {});
  }

  async function iceServers() {
    if (turnCache && Date.now() < turnCache.until) return turnCache.servers;
    let servers = STUN;
    let keep = TURN_RETRY_MS;
    try {
      const response = await fetchFn(turn, { method: "POST", headers: { authorization: "Bearer " + token }, cache: "no-store",
        credentials: "omit", redirect: "error", signal: AbortSignal.timeout(5_000) });
      if (response.ok) {
        const { iceServers: list } = await response.json();
        if (Array.isArray(list)) { servers = list.filter(validIceServer); keep = TURN_KEEP_MS; }
      }
    } catch { servers = STUN; }
    turnCache = { servers, until: Date.now() + keep };
    return servers;
  }

  function connect() {
    if (closed || peer) return; // One attempt at a time.
    clearTimeout(retryTimer);
    retryTimer = null;
    const p = { session: toB64(crypto.getRandomValues(new Uint8Array(16))), ws: null, pc: null, channel: null, open: false, done: false,
      offered: false, localEarly: [], remoteSet: false, remoteEarly: [], signals: Promise.resolve(), sending: Promise.resolve(),
      assembler: null, pending: new Map(), lowWaiters: new Set(), openedAt: 0, timer: null, heard: 0, probe: null, grace: null };
    peer = p;
    setState("connecting");
    p.timer = setTimeout(() => drop(p), ATTEMPT_MS);
    let ws;
    try { ws = new Socket(roomUrl, ["pa.v1", "bearer." + token]); } catch { return drop(p); }
    p.ws = ws;
    ws.onmessage = event => {
      if (peer !== p || typeof event.data !== "string") return;
      p.signals = p.signals.then(() => onSignal(p, event.data)).catch(() => {});
    };
    ws.onerror = () => {}; // A close always follows.
    ws.onclose = event => {
      if (event.code === 4000) replaced = true; // Another tab or app holds the phone side; do not fight it at full speed.
      if (p.ws === ws) p.ws = null;
      if (!p.open) drop(p);
    };
    ws.onopen = () => {
      if (peer !== p) return;
      const waiting = pendingHello(storage, pairId);
      if (waiting) ws.send(JSON.stringify({ c: 0, s: waiting.hello })); // Before the offer, so the Mac has the key for it.
      void offer(p);
    };
  }

  async function offer(p) {
    try {
      const servers = await iceServers();
      if (peer !== p) return;
      const pc = new Peer({ iceServers: servers });
      p.pc = pc;
      // Ordered and reliable (the defaults): frames carry no sequence numbers.
      const channel = pc.createDataChannel("pa");
      channel.binaryType = "arraybuffer";
      channel.bufferedAmountLowThreshold = HIGH_WATER;
      p.channel = channel;
      channel.onopen = () => opened(p);
      channel.onclose = () => drop(p);
      channel.onerror = () => drop(p);
      channel.onmessage = event => onFrame(p, event.data);
      channel.onbufferedamountlow = () => wake(p);
      pc.onconnectionstatechange = () => {
        if (["failed", "closed"].includes(pc.connectionState)) return drop(p);
        // A network change can leave the path here for good, with no close event on the channel.
        if (pc.connectionState === "disconnected" && p.open) p.grace ??= setTimeout(() => lost(p), DISCONNECT_GRACE_MS);
        else if (pc.connectionState === "connected") { clearTimeout(p.grace); p.grace = null; }
      };
      pc.onicecandidate = event => {
        const candidate = event.candidate;
        if (peer !== p || !candidate?.candidate || typeof candidate.sdpMid !== "string") return; // Skip end-of-candidates.
        const detail = { type: "ice", session: p.session, candidate: candidate.candidate, mid: candidate.sdpMid };
        if (p.offered) sendDetail(p, detail);
        else p.localEarly.push(detail);
      };
      await pc.setLocalDescription(await pc.createOffer());
      if (peer !== p) return;
      // Sent at once with candidates trickled after it, so each room message stays small.
      sendDetail(p, { type: "offer", session: p.session, sdp: pc.localDescription.sdp });
      p.offered = true;
      for (const detail of p.localEarly.splice(0)) sendDetail(p, detail);
    } catch {
      drop(p);
    }
  }

  async function onSignal(p, text) {
    let envelope;
    try { envelope = JSON.parse(text); } catch { return; }
    if (!Number.isSafeInteger(envelope?.c) || envelope.c < 1 || typeof envelope.s !== "string") return;
    if (envelope.c <= current().recv) return; // Replayed or older than one already accepted.
    let detail;
    try { detail = await open(await cryptoKey, envelope.s, { pairId, direction: "to-phone", counter: envelope.c }); } catch { return; }
    const last = current();
    if (envelope.c <= last.recv) return;
    saveCounters({ ...last, recv: envelope.c });
    if (detail?.type === "pair" && typeof detail.code === "string") return onPair(detail.code); // The Mac's one-time device code.
    // Anything for another session is left over from an earlier attempt.
    if (peer !== p || !p.pc || p.done || detail?.session !== p.session) return;
    if (detail.type === "answer" && typeof detail.sdp === "string" && !p.remoteSet) {
      try { await p.pc.setRemoteDescription({ type: "answer", sdp: detail.sdp }); } catch { return drop(p); }
      if (peer !== p || p.done) return;
      peerSeen = Date.now();
      p.remoteSet = true;
      for (const early of p.remoteEarly.splice(0)) await addCandidate(p, early);
      return;
    }
    if (detail.type === "ice" && typeof detail.candidate === "string" && typeof detail.mid === "string") {
      if (p.remoteSet) await addCandidate(p, detail);
      else if (p.remoteEarly.length < 64) p.remoteEarly.push(detail);
    }
  }

  async function addCandidate(p, { candidate, mid }) {
    try { await p.pc.addIceCandidate({ candidate, sdpMid: mid }); } catch { /* A bad candidate is ignored. */ }
  }

  function opened(p) {
    if (peer !== p || p.open || p.done) return;
    p.open = true;
    p.openedAt = Date.now();
    clearTimeout(p.timer);
    p.assembler = createAssembler({ onProgress: id => p.pending.get(id)?.touch() });
    replaced = false;
    const paired = pendingHello(storage, pairId);
    if (paired) {
      delete paired.hello;
      try { storage.setItem(linkRecordKey, JSON.stringify(paired)); } catch { /* It is only sent again. */ }
    }
    // Signaling is only needed to connect. Late Mac candidates wait in the room and are ignored next time.
    try { p.ws?.close(1000); } catch { /* Already closed. */ }
    p.ws = null;
    setState("connected");
  }

  function wake(p) {
    for (const resolve of p.lowWaiters) resolve();
    p.lowWaiters.clear();
  }

  // Ends an attempt or a connection. Waiting requests fail with status 0 and a new attempt follows after a pause.
  function drop(p) {
    if (p.done) return;
    p.done = true;
    clearTimeout(p.timer);
    clearTimeout(p.probe);
    clearTimeout(p.grace);
    for (const entry of [...p.pending.values()]) entry.finish(offline());
    p.pending.clear();
    p.assembler?.clear();
    wake(p);
    try { p.channel?.close(); } catch { /* Already closed. */ }
    try { p.pc?.close(); } catch { /* Already closed. */ }
    try { p.ws?.close(1000); } catch { /* Already closed. */ }
    p.ws = null;
    if (peer !== p) return;
    peer = null;
    if (p.open && Date.now() - p.openedAt > STABLE_MS) backoff = BACKOFF_MIN;
    setState("offline");
    scheduleRetry();
  }

  function scheduleRetry() {
    if (closed || retryTimer || peer) return;
    const delay = replaced ? BACKOFF_MAX : backoff;
    backoff = Math.min(backoff * 2, BACKOFF_MAX);
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, delay);
  }

  // The open connection no longer delivers: replace it without waiting out the pause.
  function lost(p) {
    if (p.done || peer !== p) return;
    backoff = BACKOFF_MIN;
    drop(p);
    connect();
  }

  // Asks the Mac for something cheap (it refuses the unauthenticated path). Any frame arriving proves the path works.
  function probe(p) {
    if (peer !== p || !p.open || p.done || p.probe) return;
    const heard = p.heard;
    p.probe = setTimeout(() => {
      p.probe = null;
      if (p.heard === heard) lost(p);
    }, PROBE_MS);
    sendFrames(p, encodeRequest({ id: crypto.randomUUID(), method: "GET", path: "/api/ping" })).catch(() => {});
  }

  // The network came back or the page is visible again: check the connection there is, or make one.
  function check() {
    if (peer?.open) probe(peer);
    else nudge();
  }

  // Try now instead of waiting out the pause: the network came back, the page is visible again, or a request needs the Mac.
  function nudge() {
    if (closed || peer) return;
    connect();
  }

  function onFrame(p, data) {
    if (p.done || !p.assembler) return;
    p.heard += 1;
    let message;
    try {
      message = p.assembler.push(data);
    } catch (error) {
      if (!error.id) return drop(p); // Unreadable without an id: start again.
      p.pending.get(error.id)?.finish(new LinkError("Your Mac's answer could not be read.", 0));
      return;
    }
    if (message?.kind === "res") p.pending.get(message.id)?.finish(null, { status: message.status, headers: message.headers, body: message.body });
  }

  function whenConnected(ms, signal) {
    if (peer?.open) return Promise.resolve(peer);
    nudge();
    return new Promise((resolve, reject) => {
      const done = error => {
        clearTimeout(timer);
        connectWaiters.delete(onConnect);
        signal?.removeEventListener("abort", onAbort);
        if (error || !peer?.open) reject(error ?? offline());
        else resolve(peer);
      };
      const onConnect = () => done();
      const onAbort = () => done(offline());
      const timer = setTimeout(() => done(offline()), ms);
      connectWaiters.add(onConnect);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (closed) done(offline());
    });
  }

  // At most MAX_OUTSTANDING requests are framed or waiting for an answer; the rest queue here in order.
  async function takeSlot() {
    if (active < MAX_OUTSTANDING) { active += 1; return; }
    await new Promise(resolve => slots.push(resolve));
  }
  function releaseSlot() {
    const next = slots.shift();
    if (next) next();
    else active -= 1;
  }

  async function sendFrames(p, frames, sent) {
    for (const frame of frames) {
      while (!p.done && p.channel.bufferedAmount > HIGH_WATER) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 250); // In case the low-water event raced the check.
          p.lowWaiters.add(() => { clearTimeout(timer); resolve(); });
        });
      }
      if (p.done) throw offline();
      p.channel.send(frame);
      sent?.();
    }
  }

  // `timeout` is the longest this request may go without progress (a frame sent or received for it), not a total.
  async function request(method, path, body, { headers = {}, signal, timeout = REQUEST_MS } = {}) {
    if (closed) throw offline();
    const bytes = body === undefined || body === null ? new Uint8Array(0) : typeof body === "string" ? textBody(body)
      : body instanceof Uint8Array ? body : body instanceof ArrayBuffer ? new Uint8Array(body) : null;
    if (!bytes) throw new TypeError("A link request body must be text or bytes.");
    const plainHeaders = Object.fromEntries(new Headers(headers));
    const idle = new AbortController();
    let idleTimer = null;
    let settled = false;
    const touch = () => {
      clearTimeout(idleTimer);
      if (!settled) idleTimer = setTimeout(() => idle.abort(new DOMException("No progress.", "TimeoutError")), timeout);
    };
    touch();
    const stop = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
    await takeSlot();
    let sent = Promise.resolve();
    try {
      if (stop.aborted) throw offline();
      const p = await whenConnected(CONNECT_WAIT_MS, stop);
      const id = crypto.randomUUID();
      return await new Promise((resolve, reject) => {
        const finish = (error, value) => {
          if (!p.pending.has(id)) return;
          p.pending.delete(id);
          stop.removeEventListener("abort", onAbort);
          if (error) reject(error);
          else resolve(value);
        };
        const onAbort = () => {
          p.assembler?.drop(id);
          finish(offline());
          if (stop.reason?.name === "TimeoutError") probe(p); // Silence may mean the path died.
        };
        p.pending.set(id, { finish, touch });
        stop.addEventListener("abort", onAbort, { once: true });
        // A request given up midway is still sent whole, so the Mac never holds a partial message.
        sent = sendFrames(p, encodeRequest({ id, method, path, headers: plainHeaders, body: bytes }), touch).catch(() => drop(p));
      });
    } finally {
      settled = true;
      clearTimeout(idleTimer);
      void sent.finally(releaseSlot);
    }
  }

  const onOnline = () => { backoff = BACKOFF_MIN; check(); };
  const onVisible = () => { if (!globalThis.document?.hidden) check(); };
  events?.addEventListener?.("online", onOnline);
  globalThis.document?.addEventListener?.("visibilitychange", onVisible);
  connect();

  return {
    request,
    state: () => status,
    peerSeenAt: () => peerSeen,
    onState(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(retryTimer);
      retryTimer = null;
      events?.removeEventListener?.("online", onOnline);
      globalThis.document?.removeEventListener?.("visibilitychange", onVisible);
      if (peer) drop(peer);
      for (const wake of connectWaiters) wake();
      setState("offline");
      listeners.clear();
    },
  };
}

// In the Android app the pairing lives in the Android Keystore and one native link serves the page and Hey Baby, so the
// page sends its requests across this bridge instead. It has the shape of createPhoneLink.
export function createNativeLink(bridge, { onPair = () => {} } = {}) {
  const waiting = new Map();
  const listeners = new Set();
  let status = "offline";
  let linked = false;
  let managed = false;
  let savedDevice = null;
  let peerSeen = null;
  const setState = (next, observedAt) => {
    const seen = linked && Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= Date.now() ? observedAt : null;
    if (typeof next !== "string" || (next === status && seen === peerSeen)) return;
    peerSeen = seen;
    status = next;
    for (const listener of listeners) { try { listener(next); } catch { /* A listener never breaks the link. */ } }
  };
  bridge.onmessage = event => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.event === "state") setState(message.state, message.peerSeenAt);
    else if (message.event === "pair" && typeof message.code === "string") onPair(message.code);
    else waiting.get(message.id)?.(message);
  };
  // The app enforces each request's own timeout; the guard here only covers an app that stopped answering.
  const call = (message, ms = 10_000) => new Promise(resolve => {
    const id = crypto.randomUUID();
    const done = answer => { clearTimeout(timer); waiting.delete(id); resolve(answer); };
    const timer = setTimeout(done, ms, { ok: false });
    waiting.set(id, done);
    try { bridge.postMessage(JSON.stringify({ id, ...message })); } catch { done({ ok: false }); }
  });
  const base64 = bytes => { let text = ""; for (const byte of bytes) text += String.fromCharCode(byte); return btoa(text); };
  return {
    async request(method, path, body, { headers = {}, timeout = REQUEST_MS } = {}) {
      const bytes = body === undefined || body === null ? null : typeof body === "string" ? textBody(body) : new Uint8Array(body);
      const answer = await call({ action: "request", method, path, headers: Object.fromEntries(new Headers(headers)),
        body: bytes && base64(bytes), timeout }, Math.max(timeout, REQUEST_MS) + 20_000);
      if (!answer.ok) throw offline();
      return { status: answer.status, headers: answer.headers, body: Uint8Array.from(atob(answer.body), char => char.charCodeAt(0)) };
    },
    state: () => status,
    peerSeenAt: () => peerSeen,
    onState(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    linked: () => linked,
    managed: () => managed,
    deviceId: () => savedDevice,
    async status() {
      const answer = await call({ action: "status" });
      if (answer.ok !== true) return false;
      linked = answer.linked === true;
      managed = answer.managed === true;
      savedDevice = linked && typeof answer.deviceId === "string" ? answer.deviceId : null;
      setState(linked ? answer.state : "offline", answer.peerSeenAt);
      return true;
    },
    async save(record, { migration = false, device } = {}) {
      const legacy = migration && device ? { token: device.token, deviceId: device.deviceId } : undefined;
      const answer = await call({ action: "save", record, ...(migration ? { migration, ...(legacy ? { device: legacy } : {}) } : {}) });
      if (answer.ok !== true) return false;
      linked = true;
      managed = true;
      savedDevice = typeof answer.deviceId === "string" ? answer.deviceId : null;
      setState("offline");
      return true;
    },
    async setDevice({ token, deviceId }) {
      if ((await call({ action: "device", token, deviceId })).ok !== true) return false;
      savedDevice = deviceId;
      return true;
    },
    async forgetDevice(deviceId) {
      if ((await call({ action: "forget-device", ...(deviceId ? { deviceId } : {}) })).ok !== true) return false;
      savedDevice = null;
      return true;
    },
    // True only when the app confirmed the pairing is gone from the Keystore. Otherwise the page still says linked.
    async forget() {
      const { ok } = await call({ action: "forget" });
      if (ok === true) { linked = false; managed = true; savedDevice = null; setState("offline"); }
      return ok === true;
    },
  };
}
