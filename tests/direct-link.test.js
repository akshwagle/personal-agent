import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test, { after } from "node:test";
import nodeDatachannel from "node-datachannel";
import { WebSocketServer } from "ws";
import { createDirectLink, loadLinkRecord, toRtcIceServers } from "../src/direct-link.js";
import { createReceiver, seal } from "../src/e2e.js";
import { createAssembler, encodeRequest, textBody, bodyText } from "../public/mobile/link-frames.js";
import { startSignalDev } from "../scripts/signal-dev.mjs";

const ORIGIN = "https://appassets.androidplatform.net";
const BIG = 50 * 1024 * 1024;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const randomId = () => randomBytes(18).toString("base64url");

after(() => nodeDatachannel.cleanup());

function within(promise, ms = 15_000) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out waiting for the channel")), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function until(check, ms = 15_000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await wait(25);
  }
  throw new Error("Timed out waiting for " + what);
}

// Stands in for the mobile server on loopback and records what reached it.
async function fakeMobileServer() {
  const seen = [];
  const hung = [];
  const big = Buffer.alloc(BIG);
  for (let i = 0; i < BIG; i += 4) big.writeUInt32LE(i, i);
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      if (req.url === "/api/hang") { hung.push(res); res.on("close", () => { res.closedByPeer = true; }); return; }
      if (req.url === "/api/big") { res.writeHead(200, { "content-type": "application/octet-stream" }); return res.end(big); }
      res.writeHead(200, { "content-type": "application/json", "x-multi": "a" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, seen, hung, bigHash: createHash("sha256").update(big).digest("hex"),
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}

// A thin Node phone: the same room protocol, seals and frames that Task 8 implements in the WebView.
function createPhone({ signalUrl, pairId, token, key }) {
  const ws = new WebSocket(`${signalUrl.replace(/^http/, "ws")}/v1/room/${pairId}?side=phone`, { headers: { authorization: "Bearer " + token } });
  const opened = new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
  opened.catch(() => {}); // Tests that expect a refusal await it themselves.
  const receiver = createReceiver(key, { pairId, direction: "to-phone" });
  const received = [];
  let counter = Date.now();
  let current = null;
  ws.addEventListener("message", event => {
    let detail;
    try { const { c, s } = JSON.parse(event.data); detail = receiver.accept(s, c); } catch { return; }
    received.push(detail);
    if (!current || detail.session !== current.session) return;
    if (detail.type === "answer") current.pc.setRemoteDescription(detail.sdp, "answer");
    if (detail.type === "ice") current.pc.addRemoteCandidate(detail.candidate, detail.mid);
  });
  const sendRaw = text => ws.send(text);
  const sendDetail = (detail, sealKey = key, direction = "to-laptop") => {
    counter += 1;
    sendRaw(JSON.stringify({ c: counter, s: seal(sealKey, detail, { pairId, direction, counter }) }));
  };

  function connect(session = randomId()) {
    const pc = new nodeDatachannel.PeerConnection("phone", { iceServers: [] });
    const assembler = createAssembler();
    const waiting = new Map();
    const sent = { ice: 0 };
    current = { session, pc };
    pc.onLocalDescription((sdp, type) => sendDetail({ type, session, sdp }));
    pc.onLocalCandidate((candidate, mid) => { sent.ice += 1; sendDetail({ type: "ice", session, candidate, mid }); });
    const channel = pc.createDataChannel("pa");
    const open = new Promise(resolve => channel.onOpen(resolve));
    let closed = false;
    channel.onClosed(() => { closed = true; });
    channel.onMessage(frame => {
      let message;
      try { message = assembler.push(frame); } catch (error) { if (error.id) waiting.get(error.id)?.({ error: error.message }); return; }
      if (message) waiting.get(message.id)?.(message);
    });
    return {
      session, pc, open, channel, sent, isClosed: () => closed,
      async request(method, path, { headers = {}, body } = {}) {
        const id = randomUUID();
        const answer = new Promise(resolve => waiting.set(id, resolve));
        for (const frame of encodeRequest({ id, method, path, headers, body: typeof body === "string" ? textBody(body) : body })) {
          if (typeof frame === "string") channel.sendMessage(frame); else channel.sendMessageBinary(frame);
        }
        return answer;
      },
      close() { try { channel.close(); } catch {} pc.close(); },
    };
  }
  // An earlier attempt the phone has given up on: a real offer, sent but never followed up.
  function staleOffer(session) {
    const pc = new nodeDatachannel.PeerConnection("phone-stale", { iceServers: [] });
    pc.onLocalDescription((sdp, type) => { sendDetail({ type, session, sdp }); setTimeout(() => pc.close(), 50); });
    pc.createDataChannel("pa");
  }
  return { opened, received, sendDetail, sendRaw, connect, staleOffer, close: () => ws.close() };
}

// node-datachannel with hooks on each Mac PeerConnection and its channel (Proxies, since the classes are native).
function spyRtc({ create = (name, config) => new nodeDatachannel.PeerConnection(name, config), onCandidate = () => {}, onSend = () => {} } = {}) {
  const watch = channel => new Proxy(channel, { get(object, name) {
    const value = object[name];
    if (typeof value !== "function") return value;
    if (name === "sendMessageBinary" || name === "sendMessage") return frame => { onSend(object, frame); return value.call(object, frame); };
    return value.bind(object);
  } });
  return { PeerConnection: function PeerConnection(name, config) {
    const pc = create(name, config);
    return new Proxy(pc, { get(object, prop) {
      if (prop === "onDataChannel") return callback => object.onDataChannel(channel => callback(watch(channel)));
      if (prop === "addRemoteCandidate") return (candidate, mid) => { onCandidate(candidate); return object.addRemoteCandidate(candidate, mid); };
      const value = object[prop];
      return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
}

async function setup(options = {}, signalOptions = {}) {
  const signal = await startSignalDev({ port: 0, ...signalOptions });
  const mobile = await fakeMobileServer();
  const pairId = randomId(); const token = randomId(); const key = randomBytes(32);
  const mac = createDirectLink({ signalUrl: signal.url, pairId, token, key, mobilePort: mobile.port, origin: ORIGIN, log: () => {}, ...options });
  const phone = createPhone({ signalUrl: signal.url, pairId, token, key });
  return { signal, mobile, mac, phone, pairId, token, key,
    async close() { mac.stop(); phone.close(); await mobile.close(); await signal.close(); } };
}

test("a tunnelled GET reaches the mobile server with the configured origin", { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    assert.equal(s.mac.state(), "idle");
    await s.mac.start();
    await s.phone.opened;
    const link = s.phone.connect();
    await within(link.open);
    await until(() => s.mac.state() === "connected", 15_000, "connected");
    assert.equal(s.mac.stats().path, "direct");
    const res = await link.request("GET", "/api/sync?have=1", { headers: { Host: "evil.example", Origin: "https://evil.example", Connection: "close",
      "Content-Length": "999", ["__proto__"]: "x", "X-Keep": "yes" } });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(bodyText(res.body)), { ok: true, path: "/api/sync?have=1" });
    assert.equal(res.headers["content-type"], "application/json");
    assert.equal(res.headers["x-multi"], "a");
    assert.ok(Object.values(res.headers).every(value => typeof value === "string"));
    assert.ok(!("content-length" in res.headers) && !("connection" in res.headers));
    const [got] = s.mobile.seen;
    assert.equal(got.url, "/api/sync?have=1");
    assert.equal(got.headers.origin, ORIGIN);
    assert.equal(got.headers.host, "127.0.0.1:" + s.mobile.port);
    assert.equal(got.headers["x-keep"], "yes");
    assert.equal(got.headers.connection === "close", false);
    const post = await link.request("POST", "/api/commands", { headers: { "content-type": "application/json" }, body: '{"text":"hi"}' });
    assert.equal(post.status, 200);
    assert.equal(s.mobile.seen[1].body, '{"text":"hi"}');
    assert.equal(s.mobile.seen[1].headers.origin, ORIGIN);
  } finally { await s.close(); }
});

test("a 50 MB response streams with back-pressure", { timeout: 120_000 }, async () => {
  let maxBuffered = 0;
  // Watch the Mac's channel: every send must happen with at most 1 MiB queued.
  const watch = target => new Proxy(target, { get(object, name) {
    const value = object[name];
    if (typeof value !== "function") return value;
    if (name === "sendMessageBinary" || name === "sendMessage") return frame => { maxBuffered = Math.max(maxBuffered, object.bufferedAmount()); return value.call(object, frame); };
    return value.bind(object);
  } });
  const rtc = { PeerConnection: function PeerConnection(name, config) {
    const pc = new nodeDatachannel.PeerConnection(name, config);
    return new Proxy(pc, { get(object, prop) {
      if (prop === "onDataChannel") return callback => object.onDataChannel(channel => callback(watch(channel)));
      const value = object[prop];
      return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
  const s = await setup({ rtc });
  try {
    await s.mac.start();
    await s.phone.opened;
    const link = s.phone.connect();
    await within(link.open);
    const res = await link.request("GET", "/api/big");
    assert.equal(res.status, 200);
    assert.equal(res.body.length, BIG);
    assert.equal(createHash("sha256").update(res.body).digest("hex"), s.mobile.bigHash);
    assert.ok(maxBuffered > 0, "The test saw the channel.");
    assert.ok(maxBuffered <= 1024 * 1024, `bufferedAmount reached ${maxBuffered}`);
  } finally { await s.close(); }
});

test("paths outside /api/ are refused with 404", { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    await s.mac.start();
    await s.phone.opened;
    const link = s.phone.connect();
    await within(link.open);
    for (const path of ["/", "/index.html", "//evil.example/api/x", "/api/../index.html", "/api/%2e%2e/app.js", "/apix", "/api\\..\\x", "/ api/x"]) {
      const res = await link.request("GET", path);
      assert.equal(res.status, 404, path);
      assert.equal(typeof JSON.parse(bodyText(res.body)).error, "string");
    }
    assert.equal(s.mobile.seen.length, 0, "Nothing reached the mobile server.");
    const ok = await link.request("GET", "/api/x/../y");
    assert.equal(ok.status, 200);
    assert.equal(s.mobile.seen[0].url, "/api/y", "The normalised path is forwarded.");
  } finally { await s.close(); }
});

test("a forged offer from the room is ignored", { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    await s.mac.start();
    await s.phone.opened;
    const sdp = "v=0\r\n";
    s.phone.sendDetail({ type: "offer", session: randomId(), sdp }, randomBytes(32));
    s.phone.sendDetail({ type: "offer", session: randomId(), sdp }, s.key, "to-phone");
    s.phone.sendRaw(JSON.stringify({ c: 0, s: "A".repeat(59) }));
    s.phone.sendRaw(JSON.stringify({ c: 99, s: Buffer.from(JSON.stringify({ type: "offer", sdp })).toString("base64url") }));
    await wait(1000);
    assert.equal(s.phone.received.length, 0, "The Mac answered nothing.");
    assert.equal(s.mac.state(), "waiting");
    const link = s.phone.connect();
    await within(link.open);
    assert.equal((await link.request("GET", "/api/ping")).status, 200, "A genuine offer still works.");
  } finally { await s.close(); }
});

test("a stale queued offer from an earlier attempt does not block the newest one", { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    await s.phone.opened;
    const stale = "stale-session-0000000";
    s.phone.staleOffer(stale); // Queued in the room while the Mac is away.
    await wait(300);
    await s.mac.start(); // The room flushes it on join; the Mac answers into the void.
    await until(() => s.phone.received.some(detail => detail.type === "answer" && detail.session === stale), 10_000, "stale answer");
    assert.equal(s.mac.state(), "waiting");
    const link = s.phone.connect(); // The newest attempt must replace the half-open one.
    await within(link.open);
    assert.equal((await link.request("GET", "/api/ping")).status, 200);
    assert.equal(s.mac.state(), "connected");
  } finally { await s.close(); }
});

test("closing the channel aborts an in-flight forward and the link waits again", { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    await s.mac.start();
    await s.phone.opened;
    const link = s.phone.connect();
    await within(link.open);
    void link.request("GET", "/api/hang");
    await until(() => s.mobile.hung.length === 1, 10_000, "forward");
    link.close();
    await until(() => s.mobile.hung[0].closedByPeer === true, 10_000, "aborted forward");
    await until(() => s.mac.state() === "waiting", 10_000, "waiting");
    assert.deepEqual(s.mac.stats(), { path: null, rttMs: null });
  } finally { await s.close(); }
});

test("the room join sends the bearer token and owner key headers", { timeout: 20_000 }, async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise(resolve => wss.on("listening", resolve));
  const joins = [];
  wss.on("connection", (ws, req) => { joins.push({ url: req.url, authorization: req.headers.authorization, owner: req.headers["x-pa-owner"] }); });
  const signalUrl = `http://127.0.0.1:${wss.address().port}`;
  const base = { signalUrl, pairId: randomId(), token: randomId(), key: randomBytes(32), mobilePort: 4211, origin: ORIGIN, log: () => {} };
  const withKey = createDirectLink({ ...base, ownerKey: "owner-key-0123456789abcdef" });
  const without = createDirectLink(base);
  try {
    await withKey.start();
    await until(() => joins.length === 1, 5000, "join");
    withKey.stop();
    await without.start();
    await until(() => joins.length === 2, 5000, "second join");
    assert.equal(joins[0].url, `/v1/room/${base.pairId}?side=mac`);
    assert.equal(joins[0].authorization, "Bearer " + base.token);
    assert.equal(joins[0].owner, "owner-key-0123456789abcdef");
    assert.equal(joins[1].owner, undefined);
  } finally {
    withKey.stop(); without.stop();
    for (const client of wss.clients) client.terminate();
    await new Promise(resolve => wss.close(resolve));
  }
});

test("the Mac claims an owner-keyed room so the phone can join", { timeout: 60_000 }, async () => {
  const ownerKey = randomId();
  const s = await setup({ ownerKey }, { ownerKey });
  let phone;
  try {
    await assert.rejects(s.phone.opened, "A phone cannot open an unclaimed room.");
    await s.mac.start();
    await wait(500); // The Mac's join claims the room.
    phone = createPhone({ signalUrl: s.signal.url, pairId: s.pairId, token: s.token, key: s.key });
    await phone.opened;
    const link = phone.connect();
    await within(link.open);
    assert.equal((await link.request("GET", "/api/ping")).status, 200);
  } finally { phone?.close(); await s.close(); }
});

test("trickled candidates that arrive while the answer is prepared are kept", { timeout: 60_000 }, async () => {
  let added = 0;
  const s = await setup({ rtc: spyRtc({ onCandidate: () => { added += 1; } }), iceServers: () => wait(500).then(() => []) });
  try {
    await s.mac.start();
    await s.phone.opened;
    const link = s.phone.connect();
    await within(link.open);
    await wait(300);
    assert.ok(link.sent.ice > 0, "The phone trickled candidates.");
    assert.equal(added, link.sent.ice, "Every remote candidate reached the Mac's peer connection.");
  } finally { await s.close(); }
});

test("TURN servers are fetched once for repeated offers", { timeout: 60_000 }, async () => {
  let calls = 0;
  const s = await setup({ iceServers: async () => { calls += 1; return [{ urls: ["stun:127.0.0.1:3478"] }]; } });
  try {
    await s.mac.start();
    await s.phone.opened;
    const first = s.phone.connect();
    await within(first.open);
    first.close();
    await until(() => s.mac.state() === "waiting", 10_000, "waiting");
    const second = s.phone.connect();
    await within(second.open);
    assert.equal((await second.request("GET", "/api/ping")).status, 200);
    assert.equal(calls, 1);
  } finally { await s.close(); }
});

test("a peer connection that refuses the TURN servers retries with STUN only", { timeout: 60_000 }, async () => {
  const configs = [];
  const rtc = spyRtc({ create: (name, config) => {
    configs.push(config.iceServers);
    if (config.iceServers.some(url => url.startsWith("turn"))) throw new Error("bad TURN URL");
    return new nodeDatachannel.PeerConnection(name, config);
  } });
  const s = await setup({ rtc, iceServers: async () => [{ urls: ["stun:127.0.0.1:3478"] }, { urls: ["turn:127.0.0.1:3478?transport=udp"], username: "u", credential: "p" }] });
  try {
    await s.mac.start();
    await s.phone.opened;
    const link = s.phone.connect();
    await within(link.open);
    assert.equal((await link.request("GET", "/api/ping")).status, 200);
    assert.deepEqual(configs, [["stun:127.0.0.1:3478", "turn:u:p@127.0.0.1:3478?transport=udp"], ["stun:127.0.0.1:3478"]]);
  } finally { await s.close(); }
});

test("at most 16 forwards run at once and the rest wait their turn", { timeout: 60_000 }, async () => {
  let active = 0; let most = 0; let release; const gate = new Promise(resolve => { release = resolve; });
  const fetchFn = async (...args) => {
    active += 1; most = Math.max(most, active);
    try { await gate; return await fetch(...args); } finally { active -= 1; }
  };
  const s = await setup({ fetchFn });
  try {
    await s.mac.start();
    await s.phone.opened;
    const link = s.phone.connect();
    await within(link.open);
    const answers = Array.from({ length: 40 }, (_, i) => link.request("GET", "/api/ping?n=" + i));
    await until(() => active === 16, 10_000, "16 forwards");
    await wait(300);
    assert.equal(most, 16);
    release();
    const results = await Promise.all(answers);
    assert.deepEqual(results.map(result => result.status), Array(40).fill(200));
    assert.equal(s.mobile.seen.length, 40);
  } finally { release(); await s.close(); }
});

test("a request body over 8 MiB is refused with 413", { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    await s.mac.start();
    await s.phone.opened;
    const link = s.phone.connect();
    await within(link.open);
    const res = await link.request("POST", "/api/commands", { headers: { "content-type": "application/json" }, body: new Uint8Array(8 * 1024 * 1024 + 1) });
    assert.equal(res.status, 413);
    assert.equal(s.mobile.seen.length, 0);
    assert.equal((await link.request("GET", "/api/ping")).status, 200, "The link keeps working.");
  } finally { await s.close(); }
});

test("a response with Content-Length streams without being held whole", { timeout: 60_000 }, async () => {
  const size = 20 * 1024 * 1024;
  let pulled = 0; let sentBytes = 0; let lead = 0;
  const hash = createHash("sha256");
  const fetchFn = async () => new Response(new ReadableStream({ pull(controller) {
    if (pulled >= size) return controller.close();
    const chunk = new Uint8Array(Math.min(65536, size - pulled)).map((_, i) => (pulled + i) & 255);
    hash.update(chunk);
    pulled += chunk.length;
    lead = Math.max(lead, pulled - sentBytes);
    controller.enqueue(chunk);
  } }), { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(size) } });
  const rtc = spyRtc({ onSend: (_, frame) => { if (typeof frame !== "string") sentBytes += frame.length - 16; } });
  const s = await setup({ fetchFn, rtc });
  try {
    await s.mac.start();
    await s.phone.opened;
    const link = s.phone.connect();
    await within(link.open);
    const res = await link.request("GET", "/api/files/1");
    assert.equal(res.status, 200);
    assert.equal(res.body.length, size);
    assert.equal(createHash("sha256").update(res.body).digest("hex"), hash.digest("hex"));
    assert.ok(lead <= 2 * 1024 * 1024, `The Mac read ${lead} bytes ahead of the channel.`);
  } finally { await s.close(); }
});

test("a streamed body shorter than its Content-Length fails that request only", { timeout: 60_000 }, async () => {
  let calls = 0;
  const fetchFn = async (url, init) => {
    calls += 1;
    if (calls > 1) return fetch(url, init);
    let sent = false;
    return new Response(new ReadableStream({ pull(controller) {
      if (sent) return controller.error(new Error("upstream reset"));
      sent = true; controller.enqueue(new Uint8Array(500));
    } }), { status: 200, headers: { "content-length": "1000" } });
  };
  const s = await setup({ fetchFn });
  try {
    await s.mac.start();
    await s.phone.opened;
    const link = s.phone.connect();
    await within(link.open);
    const failed = await within(link.request("GET", "/api/files/1"));
    assert.equal(failed.error, "Message ended early.");
    assert.equal((await link.request("GET", "/api/ping")).status, 200);
  } finally { await s.close(); }
});

test("a jump in time (sleep or network change) rejoins the room at once", { timeout: 20_000 }, async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise(resolve => wss.on("listening", resolve));
  let joins = 0;
  wss.on("connection", () => { joins += 1; });
  let clock = Date.now();
  const mac = createDirectLink({ signalUrl: `http://127.0.0.1:${wss.address().port}`, pairId: randomId(), token: randomId(), key: randomBytes(32),
    mobilePort: 4211, origin: ORIGIN, log: () => {}, now: () => clock, tickMs: 50 });
  try {
    await mac.start();
    await until(() => joins === 1, 5000, "join");
    await wait(300);
    assert.equal(joins, 1, "No rejoin without a jump.");
    clock += 10 * 60_000;
    await until(() => joins === 2, 5000, "rejoin after the jump");
  } finally {
    mac.stop();
    for (const client of wss.clients) client.terminate();
    await new Promise(resolve => wss.close(resolve));
  }
});

test("TURN credentials become node-datachannel server URLs", () => {
  assert.deepEqual(toRtcIceServers([
    { urls: ["stun:stun.cloudflare.com:3478"] },
    { urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:5349?transport=tcp", "https://bad"], username: "u:1", credential: "p@ss/w" },
    { urls: "turn:no-credential.example:3478" },
  ]), [
    "stun:stun.cloudflare.com:3478",
    "turn:u%3A1:p%40ss%2Fw@turn.cloudflare.com:3478?transport=udp",
    "turns:u%3A1:p%40ss%2Fw@turn.cloudflare.com:5349?transport=tcp",
  ]);
  assert.deepEqual(toRtcIceServers(null), []);
});

test("the link record loads only when complete", async () => {
  const pairId = randomId(); const token = randomId(); const key = randomBytes(32);
  const record = { signalUrl: "https://signal.example.workers.dev", pairId, token, key: key.toString("base64url") };
  const store = values => ({ get: async name => values[name] ?? null });
  assert.equal(await loadLinkRecord(store({})), null);
  assert.equal(await loadLinkRecord(store({ "direct-link": "not json" })), null);
  assert.equal(await loadLinkRecord(store({ "direct-link": JSON.stringify({ ...record, key: "short" }) })), null);
  assert.equal(await loadLinkRecord(store({ "direct-link": JSON.stringify({ ...record, signalUrl: "http://signal.example" }) })), null);
  assert.equal(await loadLinkRecord({ get: async () => { throw new Error("locked"); } }), null);
  const plain = await loadLinkRecord(store({ "direct-link": JSON.stringify(record) }));
  assert.deepEqual({ ...plain, key: plain.key.toString("base64url") }, record);
  assert.ok(Buffer.isBuffer(plain.key));
  // The Keychain helper refuses quotes, so the record may be stored as base64url JSON.
  const encoded = await loadLinkRecord(store({ "direct-link": Buffer.from(JSON.stringify(record)).toString("base64url"), "relay-owner-key": "owner-key-0123456789abcdef" }));
  assert.equal(encoded.pairId, pairId);
  assert.equal(encoded.ownerKey, "owner-key-0123456789abcdef");
});

test("the Mac's send counter keeps rising across restarts and clock changes", async t => {
  const signal = await startSignalDev({ port: 0 });
  const mobile = await fakeMobileServer();
  const pairId = randomId(), token = randomId(), key = randomBytes(32);
  let stored = 5_000_000_000_000; // Left by a run whose clock was ahead.
  const counter = { get: () => stored, set: value => { stored = value; } };
  const counters = [];
  const run = async clock => {
    const link = createDirectLink({ signalUrl: signal.url, pairId, token, key, mobilePort: mobile.port, origin: ORIGIN, counter, now: () => clock });
    await link.start();
    const ws = new WebSocket(`${signal.url.replace(/^http/, "ws")}/v1/room/${pairId}?side=phone`, { headers: { authorization: "Bearer " + token } });
    await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
    const mine = [];
    ws.addEventListener("message", event => mine.push(JSON.parse(event.data).c));
    const pc = new nodeDatachannel.PeerConnection("phone", { iceServers: [] });
    let sent = Date.now();
    pc.onLocalDescription((sdp, type) => {
      sent += 1;
      ws.send(JSON.stringify({ c: sent, s: seal(key, { type, session: randomId(), sdp }, { pairId, direction: "to-laptop", counter: sent }) }));
    });
    pc.createDataChannel("pa");
    await until(() => mine.length >= 1, 15_000, "an answer");
    await wait(100);
    counters.push(...mine);
    pc.close();
    ws.close();
    link.stop();
  };
  t.after(async () => { await signal.close(); await mobile.close(); });
  await run(1_000);
  await run(500); // The clock was set back and the process restarted.
  assert.ok(counters[0] > 5_000_000_000_000);
  for (let i = 1; i < counters.length; i += 1) assert.ok(counters[i] > counters[i - 1], `${counters[i]} after ${counters[i - 1]}`);
  assert.equal(stored, counters.at(-1) >= stored ? counters.at(-1) : stored);
  stored = 10;
  const before = counters.length;
  await run(7_000_000_000_000); // The clock moved ahead.
  assert.ok(counters[before] >= 7_000_000_000_000);
});
