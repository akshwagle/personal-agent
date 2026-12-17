// Mac side of the direct encrypted link to the paired phone.
//
// The Mac joins the signaling room as "mac", answers the phone's sealed WebRTC offer and accepts one
// ordered, reliable data channel labelled "pa". Requests framed with public/mobile/link-frames.js are
// replayed against the loopback mobile server (only /api/ paths) and the responses are framed back.
// The room only ever sees sealed connection details; DTLS protects the channel itself.
//
// Sealed details (inside the room's { c, s } frames):
//   phone -> Mac ("to-laptop"): { type: "offer", session, sdp }, { type: "ice", session, candidate, mid }
//   Mac -> phone ("to-phone"):  { type: "answer", session, sdp }, { type: "ice", session, candidate, mid }
// `session` is a fresh random id per phone attempt; details for any other session are ignored.
//
// While pairing there is no key yet: the phone's plain hello ({ c: 0, s: its public key }) is handed to `onHello`,
// which returns the key (and a sealed detail to send back). The same room socket then serves the link.
import { createReceiver, seal } from "./e2e.js";
import { CHUNK, createAssembler, encodeResponse, textBody } from "../public/mobile/link-frames.js";

const HIGH_WATER = 1024 * 1024;
const IDLE_MS = 10 * 60_000;
const CONNECT_MS = 30_000;
const FORWARD_MS = 120_000;
const MAX_SENDING = 16; // The phone keeps at most 64 unfinished messages; stay well below.
const MAX_FORWARDS = 16; // Requests being fetched or answered at once; later ones wait before fetching.
const MAX_WAITING = 64;
const MAX_REQUEST_BYTES = 8 * 1024 * 1024; // The mobile server's routes accept at most 160 KB.
const UNSIZED_MAX = 64 * 1024 * 1024; // A response with no length is held in memory, so it has a ceiling.
const SMALL_BODY = 1024 * 1024; // Responses without a length above this are held one at a time.
const MAX_EARLY_ICE = 64;
const ICE_CACHE_MS = 12 * 60 * 60_000; // Cloudflare TURN credentials last 24 h.
const ICE_RETRY_MS = 10 * 60_000; // STUN only (no credentials): ask again sooner.
const TICK_MS = 5_000;
const JUMP_MS = 30_000; // A tick this late means the Mac slept or stalled: the room socket may be half open.
const MAX_HEADERS = 64;
const BACKOFF_MIN = 1_000;
const BACKOFF_MAX = 60_000;
const SESSION = /^[A-Za-z0-9_-]{16,64}$/;
const PAIR_ID = /^[A-Za-z0-9_-]{22,64}$/;
const TOKEN = /^[A-Za-z0-9_-]{22,128}$/;
const OWNER_KEY = /^[\x21-\x7e]{1,512}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
// Never taken from the peer: the Mac sets Host and Origin itself, and fetch frames the body.
const REQUEST_BLOCKED = new Set(["host", "origin", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer",
  "upgrade", "content-length", "expect", "proxy-authorization", "proxy-authenticate", "forwarded", "x-forwarded-for", "x-forwarded-host",
  "x-forwarded-proto", "x-real-ip", "accept-encoding", "__proto__", "constructor", "prototype"]);
// fetch has already undone any transfer or content encoding; the frame carries the exact size.
const RESPONSE_BLOCKED = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "trailer", "upgrade", "content-length", "content-encoding"]);

const noop = () => {};

// The loopback URL for a peer path, or null when it is not under /api/ once normalised.
export function forwardTarget(path, mobilePort) {
  if (typeof path !== "string" || path.length > 4096 || !path.startsWith("/") || path.startsWith("//") || /[\\\x00-\x20\x7f]/.test(path)) return null;
  const base = `http://127.0.0.1:${mobilePort}`;
  let url;
  try { url = new URL(base + path); } catch { return null; }
  if (url.origin !== base || !url.pathname.startsWith("/api/")) return null;
  return base + url.pathname + url.search;
}

// RTCIceServer entries (from the TURN route) as the URL strings node-datachannel expects.
export function toRtcIceServers(list) {
  const out = [];
  for (const server of Array.isArray(list) ? list : []) {
    const urls = typeof server?.urls === "string" ? [server.urls] : Array.isArray(server?.urls) ? server.urls : [];
    for (const url of urls) {
      const match = typeof url === "string" && /^(stuns?|turns?):([A-Za-z0-9.-]+(?::\d{1,5})?)(\?transport=(?:udp|tcp))?$/.exec(url);
      if (!match) continue;
      if (match[1].startsWith("stun")) { out.push(`${match[1]}:${match[2]}`); continue; }
      if (typeof server.username !== "string" || typeof server.credential !== "string") continue;
      out.push(`${match[1]}:${encodeURIComponent(server.username)}:${encodeURIComponent(server.credential)}@${match[2]}${match[3] ?? ""}`);
    }
  }
  return out;
}

// TURN credentials for this pairing, falling back to Cloudflare STUN when the Worker has none or fails.
export async function turnIceServers({ signalUrl, pairId, token, fetchFn = fetch }) {
  const stun = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
  try {
    const response = await fetchFn(`${signalUrl.replace(/\/$/, "")}/v1/turn/${pairId}`, {
      method: "POST", headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return stun;
    const { iceServers } = await response.json();
    return Array.isArray(iceServers) && iceServers.length ? iceServers : stun;
  } catch { return stun; }
}

// The stored pairing written by src/link-pairing.js (Keychain entry "direct-link"), or null. The Keychain helper refuses
// quotes, so the record may be base64url-encoded JSON; plain JSON is accepted too.
export async function loadLinkRecord(secrets) {
  let raw;
  try { raw = await secrets.get("direct-link"); } catch { return null; }
  if (typeof raw !== "string" || !raw) return null;
  let record;
  try { record = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64url").toString("utf8")); } catch { return null; }
  const { signalUrl, pairId, token, key } = record ?? {};
  let url;
  try { url = new URL(signalUrl); } catch { return null; }
  const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((url.protocol !== "https:" && !loopback) || url.username || url.password || url.search || url.hash) return null;
  if (!PAIR_ID.test(pairId ?? "") || !TOKEN.test(token ?? "") || typeof key !== "string") return null;
  const keyBytes = Buffer.from(key, "base64url");
  if (keyBytes.length !== 32) return null;
  let ownerKey = null;
  try { ownerKey = await secrets.get("relay-owner-key"); } catch { ownerKey = null; }
  return { signalUrl: url.href.replace(/\/$/, ""), pairId, token, key: keyBytes, ...(typeof ownerKey === "string" && OWNER_KEY.test(ownerKey) ? { ownerKey } : {}) };
}

function errorResponse(id, status, message) {
  return { id, status, headers: { "content-type": "application/json; charset=utf-8" }, body: textBody(JSON.stringify({ error: message })) };
}

function peerHeaders(raw) {
  const headers = new Headers();
  const entries = Object.entries(raw ?? {});
  if (entries.length > MAX_HEADERS) throw new TypeError("Too many headers.");
  for (const [name, value] of entries) {
    const lower = name.toLowerCase();
    if (!HEADER_NAME.test(lower) || REQUEST_BLOCKED.has(lower)) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(lower, item); // Throws on CR, LF or NUL.
  }
  return headers;
}

function responseHeaders(headers) {
  const out = Object.create(null);
  for (const [name, value] of headers) if (!RESPONSE_BLOCKED.has(name) && HEADER_NAME.test(name)) out[name] = String(value);
  return out;
}

export function createDirectLink({ signalUrl, pairId, token, key, ownerKey, mobilePort, origin, fetchFn = fetch, rtc, iceServers = async () => [],
  log = noop, now = Date.now, tickMs = TICK_MS, counter: counterStore, onJoined = noop, onHello }) {
  if (!PAIR_ID.test(pairId ?? "") || !TOKEN.test(token ?? "")) throw new TypeError("Invalid link pairing.");
  if (!Number.isInteger(mobilePort) || mobilePort < 1 || mobilePort > 65535) throw new TypeError("Invalid mobile port.");
  if (ownerKey != null && !OWNER_KEY.test(ownerKey)) throw new TypeError("Invalid owner key.");
  const roomUrl = `${signalUrl.replace(/\/$/, "").replace(/^http/, "ws")}/v1/room/${pairId}?side=mac`;
  const loopbackHost = `127.0.0.1:${mobilePort}`;
  const say = message => { try { log(message); } catch { /* Logging must never break the link. */ } };

  let started = false;
  let ws = null;
  let reconnectTimer = null;
  let ticker = null;
  let lastTick = 0;
  let backoff = BACKOFF_MIN;
  let openedAt = 0;
  let receiver = null;
  let sendCounter = 0;
  let peer = null;
  let iceCache = null;
  let iceLoading = null;
  let bigTail = Promise.resolve();

  // The phone remembers the highest counter it accepted, so this must keep rising across restarts and clock
  // changes: the last one used is kept in `counterStore`, and the clock only ever moves it further ahead.
  function sendDetail(detail) {
    if (ws?.readyState !== 1 || !key) return false;
    let stored = 0;
    try { stored = Number(counterStore?.get()) || 0; } catch { stored = 0; }
    sendCounter = Math.max(sendCounter + 1, stored + 1, now());
    try { counterStore?.set(sendCounter); } catch (error) { say("could not save the send counter: " + error.message); }
    try {
      ws.send(JSON.stringify({ c: sendCounter, s: seal(key, detail, { pairId, direction: "to-phone", counter: sendCounter }) }));
      return true;
    } catch { return false; /* The reconnect will follow. */ }
  }

  function connectRoom() {
    reconnectTimer = null;
    if (!started) return;
    let socket;
    try {
      socket = new WebSocket(roomUrl, { headers: { authorization: "Bearer " + token, ...(ownerKey ? { "x-pa-owner": ownerKey } : {}) } });
    } catch { return scheduleReconnect(); }
    ws = socket;
    socket.addEventListener("open", () => { if (ws === socket) { openedAt = Date.now(); say("signaling room joined"); onJoined(); } });
    socket.addEventListener("message", event => { if (ws === socket && typeof event.data === "string") onSignal(event.data); });
    socket.addEventListener("error", noop); // A close event always follows.
    socket.addEventListener("close", event => {
      if (ws !== socket) return;
      ws = null;
      say(`signaling room closed (${event.code}${event.reason ? " " + String(event.reason).slice(0, 80) : ""})`);
      if (openedAt && Date.now() - openedAt > 10_000) backoff = BACKOFF_MIN;
      openedAt = 0;
      // 4000: another Mac process holds the room; do not fight it at full speed.
      if (event.code === 4000) backoff = BACKOFF_MAX;
      scheduleReconnect();
    });
  }

  function scheduleReconnect() {
    if (!started || reconnectTimer) return;
    const delay = backoff;
    backoff = Math.min(backoff * 2, BACKOFF_MAX);
    reconnectTimer = setTimeout(connectRoom, delay);
    reconnectTimer.unref?.();
  }

  // After sleep or a network change the room socket can look open while it is dead: drop it and join again now.
  function rejoinRoom() {
    const socket = ws;
    ws = null;
    try { socket?.close(); } catch {}
    clearTimeout(reconnectTimer);
    backoff = BACKOFF_MIN;
    connectRoom();
  }

  function tick() {
    const at = now();
    if (lastTick && at - lastTick > Math.max(JUMP_MS, tickMs * 6)) rejoinRoom();
    lastTick = at;
    if (peer?.open && Date.now() - peer.lastTraffic > IDLE_MS) closePeer(peer);
  }

  function onSignal(text) {
    let envelope;
    try { envelope = JSON.parse(text); } catch { return; }
    if (envelope?.c === 0 && !key && onHello && typeof envelope.s === "string" && envelope.s.length <= 128) return void acceptHello(envelope.s);
    if (!receiver || !Number.isSafeInteger(envelope?.c) || envelope.c < 1 || typeof envelope.s !== "string") return; // c 0 is the pairing hello.
    let detail;
    try { detail = receiver.accept(envelope.s, envelope.c); } catch { return; } // Forged, relabelled or replayed.
    if (!detail || typeof detail !== "object" || typeof detail.session !== "string" || !SESSION.test(detail.session)) return;
    if (detail.type === "offer" && typeof detail.sdp === "string" && detail.sdp.length <= 16_384) {
      if (peer?.session === detail.session) return;
      return void answer(detail);
    }
    if (detail.type === "ice" && peer && detail.session === peer.session && typeof detail.candidate === "string" &&
        detail.candidate.length <= 1024 && typeof detail.mid === "string" && detail.mid.length <= 64) {
      // Candidates trickle in while the answer is still being prepared; keep them until the offer is applied.
      if (peer.earlyIce) { if (peer.earlyIce.length < MAX_EARLY_ICE) peer.earlyIce.push(detail); return; }
      try { peer.pc.addRemoteCandidate(detail.candidate, detail.mid); } catch { /* A bad candidate is ignored. */ }
    }
  }

  let pairing = false;
  // The key is kept only once the welcome has gone out, so a lost welcome leaves the next hello free to try again.
  async function acceptHello(publicKey) {
    if (pairing) return;
    pairing = true;
    try {
      const accepted = onHello(publicKey);
      if (!accepted?.key) return;
      // The welcome may be a promise: pairing sends it only once the record is saved.
      const welcome = await accepted.welcome;
      key = accepted.key;
      receiver = createReceiver(key, { pairId, direction: "to-laptop" });
      if (!welcome || !sendDetail(welcome)) {
        key = null;
        receiver = null;
        say("pairing welcome was not sent; waiting for the phone to try again");
      }
    } catch (error) {
      key = null;
      receiver = null;
      say("pairing hello failed: " + error.message);
    } finally {
      pairing = false;
    }
  }

  // TURN credentials last 24 h and the Worker allows 30 requests an hour, so they are reused across offers.
  function cachedIceServers() {
    if (iceCache && now() < iceCache.until) return Promise.resolve(iceCache.list);
    iceLoading ??= Promise.resolve().then(() => iceServers()).then(list => {
      const credentialed = Array.isArray(list) && list.some(server => typeof server?.credential === "string");
      if (!credentialed) say("no TURN credentials; using STUN only for now");
      iceCache = { list, until: now() + (credentialed ? ICE_CACHE_MS : ICE_RETRY_MS) };
      return list;
    }).finally(() => { iceLoading = null; });
    return iceLoading;
  }

  function createPeerConnection(list) {
    const converted = toRtcIceServers(list);
    const stunOnly = converted.filter(url => url.startsWith("stun"));
    const tries = [converted, stunOnly, []].filter((servers, index, all) => all.findIndex(other => other.join() === servers.join()) === index);
    for (const servers of tries) {
      try { return new rtc.PeerConnection("pa-mac", { iceServers: servers }); } catch { /* Try fewer servers. */ }
    }
    return null;
  }

  async function answer({ session, sdp }) {
    if (peer) closePeer(peer);
    // The session is installed before anything is awaited, so its candidates are kept, not dropped.
    const p = { session, pc: null, earlyIce: [], channel: null, open: false, closed: false, assembler: null, inflight: new Map(),
      refused: new Set(), forwarding: 0, waiting: [], sending: 0, queue: [], lowWaiters: new Set(), lastTraffic: Date.now(), connectTimer: null };
    peer = p;
    p.connectTimer = setTimeout(() => { if (!p.open) closePeer(p); }, CONNECT_MS);
    p.connectTimer.unref?.();
    let list = [];
    try { list = await cachedIceServers(); } catch { list = []; }
    if (p.closed || !started) return;
    const pc = createPeerConnection(list);
    if (!pc) { say("could not create a peer connection"); return closePeer(p); }
    p.pc = pc;
    pc.onLocalDescription((localSdp, type) => { if (peer === p && type === "answer") sendDetail({ type: "answer", session, sdp: localSdp }); });
    pc.onLocalCandidate((candidate, mid) => { if (peer === p) sendDetail({ type: "ice", session, candidate, mid }); });
    pc.onStateChange(state => { if (state === "failed" || state === "closed") closePeer(p); });
    pc.onDataChannel(channel => {
      if (peer !== p || p.channel || channel.getLabel() !== "pa") { try { channel.close(); } catch {} return; }
      attachChannel(p, channel);
    });
    try { pc.setRemoteDescription(sdp, "offer"); } catch { return closePeer(p); }
    const early = p.earlyIce;
    p.earlyIce = null;
    for (const { candidate, mid } of early) {
      try { pc.addRemoteCandidate(candidate, mid); } catch { /* A bad candidate is ignored. */ }
    }
  }

  function attachChannel(p, channel) {
    p.channel = channel;
    p.assembler = createAssembler({ maxBytes: MAX_REQUEST_BYTES });
    channel.setBufferedAmountLowThreshold(HIGH_WATER);
    channel.onBufferedAmountLow(() => wake(p));
    channel.onClosed(() => closePeer(p));
    channel.onError(() => closePeer(p));
    channel.onMessage(frame => onFrame(p, frame));
    const opened = () => {
      if (p.open || p.closed) return;
      p.open = true;
      p.lastTraffic = Date.now();
      clearTimeout(p.connectTimer);
      say(`phone connected (${stats().path ?? "unknown"} path)`);
    };
    channel.onOpen(opened);
    if (channel.isOpen()) opened();
  }

  function wake(p) {
    for (const resolve of p.lowWaiters) resolve();
    p.lowWaiters.clear();
  }

  function closePeer(p) {
    if (p.closed) return;
    p.closed = true;
    clearTimeout(p.connectTimer);
    for (const controller of p.inflight.values()) controller.abort();
    p.inflight.clear();
    p.waiting.length = 0;
    p.assembler?.clear();
    p.earlyIce = null;
    for (const resolve of p.queue.splice(0)) resolve();
    wake(p);
    try { p.channel?.close(); } catch {}
    try { p.pc?.close(); } catch {}
    if (peer === p) { peer = null; if (p.open) say("phone disconnected"); }
  }

  function onFrame(p, frame) {
    if (p.closed) return;
    p.lastTraffic = Date.now();
    let message;
    try {
      message = p.assembler.push(frame);
    } catch (error) {
      if (!error.id) return closePeer(p); // Garbage without an id: the phone reconnects and resends.
      if (!p.refused.has(error.id)) {
        if (p.refused.size >= 256) p.refused.delete(p.refused.values().next().value);
        p.refused.add(error.id);
        const busy = error.message === "Too many unfinished messages.";
        void send(p, errorResponse(error.id, busy ? 503 : error instanceof RangeError ? 413 : 400, busy ? "The link is busy. Try again." : "The request could not be read."));
      }
      return;
    }
    if (!message || message.kind !== "req" || p.inflight.has(message.id)) return;
    const entry = { request: message, controller: new AbortController() };
    p.inflight.set(message.id, entry.controller);
    if (p.forwarding < MAX_FORWARDS) return void runForward(p, entry);
    if (p.waiting.length >= MAX_WAITING) {
      p.inflight.delete(message.id);
      return void send(p, errorResponse(message.id, 503, "The link is busy. Try again."));
    }
    p.waiting.push(entry);
  }

  async function runForward(p, { request, controller }) {
    p.forwarding += 1;
    // The timeout counts from the last progress, so a long download to a slow phone is not cut off.
    let timer = null;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), FORWARD_MS); timer.unref?.(); };
    const disarm = () => clearTimeout(timer);
    try {
      arm();
      const result = await forward(request, controller.signal);
      if (p.closed) return (result.stream ?? result.unsized)?.cancel().catch(noop);
      if (result.stream) await sendStream(p, result, arm);
      else if (result.unsized) await sendUnsized(p, result, { arm, disarm, signal: controller.signal });
      else await send(p, result);
    } catch {
      closePeer(p);
    } finally {
      disarm();
      p.forwarding -= 1;
      p.inflight.delete(request.id);
      const next = p.waiting.shift();
      if (next && !p.closed) void runForward(p, next);
    }
  }

  async function forward({ id, method, path, headers, body }, signal) {
    const target = forwardTarget(path, mobilePort);
    if (!target) return errorResponse(id, 404, "Not found.");
    if (!METHODS.has(method)) return errorResponse(id, 405, "Method not allowed.");
    const bodyless = method === "GET" || method === "HEAD";
    if (bodyless && body.length) return errorResponse(id, 400, "This request cannot have a body.");
    let outgoing;
    try { outgoing = peerHeaders(headers); } catch { return errorResponse(id, 400, "The request headers are invalid."); }
    outgoing.set("origin", origin);
    outgoing.set("host", loopbackHost);
    outgoing.set("accept-encoding", "identity");
    let response;
    try {
      response = await fetchFn(target, { method, headers: outgoing, body: bodyless ? undefined : body, signal, redirect: "manual" });
    } catch {
      return signal.aborted ? errorResponse(id, 504, "Your Mac took too long to answer.") : errorResponse(id, 502, "Your Mac could not answer.");
    }
    const status = response.status >= 100 && response.status <= 599 ? response.status : 502;
    const out = { id, status, headers: responseHeaders(response.headers) };
    if (method === "HEAD" || !response.body) { response.body?.cancel().catch(noop); return { ...out, body: new Uint8Array(0) }; }
    // The head frame carries the size, so a body can be streamed only when its exact length is known up front.
    const length = response.headers.get("content-length");
    const encoding = (response.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
    if (length !== null && /^\d{1,15}$/.test(length.trim()) && encoding === "identity") return { ...out, size: Number(length), stream: response.body };
    return { ...out, unsized: response.body };
  }

  async function sendSlot(p) {
    while (p.sending >= MAX_SENDING && !p.closed) await new Promise(resolve => p.queue.push(resolve));
    if (p.closed) return false;
    p.sending += 1;
    return true;
  }

  function freeSlot(p) {
    p.sending -= 1;
    p.queue.shift()?.();
  }

  // Waits while more than 1 MiB is queued on the channel. False once the peer is gone.
  async function writeFrame(p, frame) {
    while (!p.closed && p.channel.bufferedAmount() > HIGH_WATER) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 250); // In case the low-water event raced the check.
        p.lowWaiters.add(() => { clearTimeout(timer); resolve(); });
      });
    }
    if (p.closed) return false;
    if (typeof frame === "string") p.channel.sendMessage(frame);
    else p.channel.sendMessageBinary(frame);
    p.lastTraffic = Date.now();
    return true;
  }

  // At most MAX_SENDING responses are framed at once.
  async function send(p, response) {
    if (!await sendSlot(p)) return;
    try {
      for (const frame of encodeResponse(response)) if (!await writeFrame(p, frame)) return;
    } catch {
      closePeer(p);
    } finally { freeSlot(p); }
  }

  // Frames a body of known length as it is read. If the body ends short, "end" goes out early and the phone fails
  // only that request ("Message ended early").
  async function sendStream(p, { id, status, headers, size, stream }, arm) {
    const reader = stream.getReader();
    if (!await sendSlot(p)) return void reader.cancel().catch(noop);
    try {
      if (!await writeFrame(p, JSON.stringify({ t: "res", id, status, headers, size }))) return;
      const prefix = Uint8Array.from(id.replaceAll("-", "").match(/../g), pair => parseInt(pair, 16));
      let sent = 0;
      while (sent < size) {
        let chunk;
        try {
          const read = await reader.read();
          if (read.done) break;
          chunk = read.value;
        } catch { break; }
        arm();
        for (let offset = 0; offset < chunk.length && sent < size;) {
          const length = Math.min(CHUNK, chunk.length - offset, size - sent);
          const frame = new Uint8Array(16 + length);
          frame.set(prefix);
          frame.set(chunk.subarray(offset, offset + length), 16);
          if (!await writeFrame(p, frame)) return;
          offset += length;
          sent += length;
        }
      }
      await writeFrame(p, JSON.stringify({ t: "end", id }));
    } finally {
      reader.cancel().catch(noop);
      freeSlot(p);
    }
  }

  // Without a length the body must be read whole first. Small ones may do that side by side; past 1 MiB a response
  // waits for the one large-body turn, which it holds until it has been sent.
  async function sendUnsized(p, { id, status, headers, unsized }, { arm, disarm, signal }) {
    const reader = unsized.getReader();
    const parts = [];
    let total = 0;
    let release = null;
    try {
      for (;;) {
        let read;
        try { read = await reader.read(); } catch {
          return await send(p, signal.aborted ? errorResponse(id, 504, "Your Mac took too long to answer.") : errorResponse(id, 502, "Your Mac could not answer."));
        }
        if (read.done) break;
        parts.push(read.value);
        total += read.value.length;
        if (total > UNSIZED_MAX) return await send(p, errorResponse(id, 502, "That answer is too large to send without a size."));
        arm();
        if (!release && total > SMALL_BODY) {
          disarm();
          release = await largeTurn();
          if (p.closed) return;
          arm();
        }
      }
      const body = new Uint8Array(total);
      let offset = 0;
      for (const part of parts.splice(0)) { body.set(part, offset); offset += part.length; }
      await send(p, { id, status, headers, body });
    } finally {
      reader.cancel().catch(noop);
      release?.();
    }
  }

  function largeTurn() {
    let release;
    const previous = bigTail;
    bigTail = new Promise(resolve => { release = resolve; });
    return previous.then(() => release);
  }

  function stats() {
    if (!peer?.open) return { path: null, rttMs: null };
    let pair = null;
    let rtt = null;
    try { pair = peer.pc.getSelectedCandidatePair(); } catch { pair = null; }
    try { rtt = peer.pc.rtt(); } catch { rtt = null; }
    return {
      path: pair ? (pair.local?.type === "relay" || pair.remote?.type === "relay" ? "relay" : "direct") : null,
      rttMs: Number.isFinite(rtt) && rtt >= 0 ? rtt : null,
    };
  }

  return {
    async start() {
      if (started) return;
      started = true;
      try { rtc ??= (await import("node-datachannel")).default; } catch (error) { started = false; throw error; }
      if (!started) return; // stop() ran while the library loaded.
      if (key) receiver = createReceiver(key, { pairId, direction: "to-laptop" });
      backoff = BACKOFF_MIN;
      lastTick = now();
      ticker = setInterval(tick, tickMs);
      ticker.unref?.();
      connectRoom();
    },
    stop() {
      if (!started) return;
      started = false;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      clearInterval(ticker);
      if (peer) closePeer(peer);
      const socket = ws;
      ws = null;
      try { socket?.close(1000); } catch {}
    },
    state: () => (!started ? "idle" : peer?.open ? "connected" : "waiting"),
    stats,
  };
}
