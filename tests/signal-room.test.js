import assert from "node:assert/strict";
import test from "node:test";
import { PROTOCOL, createRoom, parseRequest, pickIceServers } from "../relay/worker/src/room.js";
import worker, { Room } from "../relay/worker/src/index.js";
import { startSignalDev } from "../scripts/signal-dev.mjs";

const TOKEN = "t".repeat(32);
const OWNER_KEY = "K".repeat(43);
const OTHER = "x".repeat(32);
const PAIR = "p".repeat(22);
const msg = (c, fill = "A") => JSON.stringify({ c, s: fill.repeat(60) });
const clock = (start = 1_000_000) => { let t = start; const now = () => t; now.add = ms => { t += ms; }; return now; };
const CLAIM = { claim: true }; // only the owner's Mac may claim (adapters decide; the pure room is told)
const inbox = () => { const got = []; const send = m => got.push(m); send.got = got; return send; };

test("forwards between sides and queues while the other side is away", () => {
  const room = createRoom();
  const mac = inbox();
  room.join("mac", TOKEN, mac, CLAIM);
  assert.equal(room.deliver("mac", TOKEN, msg(1)), "queued", "The phone is not here yet.");
  assert.equal(room.deliver("mac", TOKEN, msg(2)), "queued");
  const phone = inbox();
  const leavePhone = room.join("phone", TOKEN, phone);
  assert.deepEqual(phone.got, [msg(1), msg(2)], "Queued messages arrive in order when the phone joins.");
  assert.equal(room.deliver("phone", TOKEN, msg(1, "B")), "sent");
  assert.deepEqual(mac.got, [msg(1, "B")]);
  assert.equal(room.deliver("mac", TOKEN, msg(3)), "sent");
  assert.deepEqual(phone.got, [msg(1), msg(2), msg(3)]);
  leavePhone();
  assert.equal(room.deliver("mac", TOKEN, msg(4)), "queued");
  const again = inbox();
  room.join("phone", TOKEN, again);
  assert.deepEqual(again.got, [msg(4)], "Each queued message is delivered once.");

  // A newer connection for a side replaces the older one; leaving the old one does not unhook the new one.
  const newer = inbox();
  const leaveNewer = room.join("mac", TOKEN, newer);
  assert.equal(room.deliver("phone", TOKEN, msg(2, "B")), "sent");
  assert.deepEqual(newer.got, [msg(2, "B")]);
  assert.deepEqual(mac.got, [msg(1, "B")]);
  leaveNewer();

  // A send that throws (a socket that just died) keeps the message.
  const broken = () => { throw new Error("closed"); };
  room.join("mac", TOKEN, broken);
  assert.equal(room.deliver("phone", TOKEN, msg(3, "B")), "queued");
  const late = inbox();
  room.join("mac", TOKEN, late);
  assert.deepEqual(late.got, [msg(3, "B")]);
});

test("a wrong token is rejected after the first join", () => {
  const room = createRoom();
  assert.equal(room.deliver("phone", TOKEN, msg(1)), "rejected", "Nobody may post into an unclaimed room.");
  assert.equal(room.check(TOKEN), false);
  room.join("mac", TOKEN, inbox(), CLAIM);
  assert.equal(room.check(TOKEN), true);
  assert.equal(room.check(OTHER), false);
  assert.throws(() => room.join("phone", OTHER, inbox()), /rejected/);
  assert.equal(room.deliver("phone", OTHER, msg(1)), "rejected");
  assert.throws(() => room.join("phone", "short", inbox()), /rejected/);
  assert.throws(() => room.join("laptop", TOKEN, inbox()), /rejected/);
  assert.equal(room.deliver("laptop", TOKEN, msg(1)), "rejected");
  const phone = inbox();
  room.join("phone", TOKEN, phone);
  assert.equal(room.deliver("mac", TOKEN, msg(1)), "sent");
  assert.deepEqual(phone.got, [msg(1)]);
  assert.doesNotMatch(JSON.stringify(room.snapshot()), new RegExp(TOKEN), "Only a hash of the token is kept.");
});

test("a room is claimed only when the caller may claim it", () => {
  const room = createRoom();
  assert.throws(() => room.join("mac", TOKEN, inbox()), /rejected/, "Claiming is never the default.");
  assert.throws(() => room.join("phone", TOKEN, inbox()), /rejected/);
  assert.equal(room.authorize(TOKEN), false);
  assert.equal(room.deliver("phone", TOKEN, msg(1)), "rejected");
  assert.equal(room.snapshot().tokenHash, null, "Nothing was claimed or stored.");
  assert.equal(room.authorize(TOKEN, CLAIM), true);
  assert.equal(room.authorize(OTHER, CLAIM), false, "A claimed room cannot be claimed again, even by a claimer.");
  const phone = inbox();
  room.join("phone", TOKEN, phone);
  room.join("mac", TOKEN, inbox());
  assert.equal(room.deliver("mac", TOKEN, msg(1)), "sent");
  assert.deepEqual(phone.got, [msg(1)]);
});

test("oversize messages are rejected", () => {
  const room = createRoom({ maxBytes: 200 });
  const phone = inbox();
  room.join("mac", TOKEN, inbox(), CLAIM);
  room.join("phone", TOKEN, phone);
  assert.equal(room.deliver("mac", TOKEN, JSON.stringify({ c: 1, s: "A".repeat(200) })), "rejected");
  assert.equal(room.deliver("mac", TOKEN, msg(1)), "sent");
  // Only sealed details {"c":<counter>,"s":"<base64url>"} pass; the room is not a general pipe.
  for (const bad of ["hello", JSON.stringify({ s: "A".repeat(60), c: 1 }), JSON.stringify({ c: -1, s: "A".repeat(60) }),
    JSON.stringify({ c: 1, s: "A+/".repeat(20) }), JSON.stringify({ c: 1, s: "A".repeat(10) }), JSON.stringify({ c: 1, s: "A".repeat(60), x: 1 }), 42, null]) {
    assert.equal(room.deliver("mac", TOKEN, bad), "rejected", String(bad));
  }
  assert.deepEqual(phone.got, [msg(1)]);
});

test("queued messages expire", () => {
  const now = clock();
  const room = createRoom({ now, ttlMs: 1000 });
  room.join("mac", TOKEN, inbox(), CLAIM);
  room.deliver("mac", TOKEN, msg(1));
  now.add(600);
  room.deliver("mac", TOKEN, msg(2));
  now.add(500);
  const phone = inbox();
  room.join("phone", TOKEN, phone);
  assert.deepEqual(phone.got, [msg(2)], "Only the message younger than the TTL is delivered.");

  // Abandoned queues: prune() drops expired entries without anyone joining; nextExpiry() says when to look again.
  const saved = [];
  const idle = createRoom({ now, ttlMs: 1000, save: state => saved.push(state) });
  idle.join("mac", TOKEN, inbox(), CLAIM);
  assert.equal(idle.nextExpiry(), null);
  const firstAt = now();
  idle.deliver("mac", TOKEN, msg(1));
  now.add(300);
  idle.deliver("mac", TOKEN, msg(2));
  assert.equal(idle.nextExpiry(), firstAt + 1000);
  now.add(800);
  assert.equal(idle.prune(), true);
  assert.deepEqual(saved.at(-1).queues.phone.map(item => item.msg), [msg(2)]);
  assert.equal(idle.nextExpiry(), firstAt + 1300);
  now.add(500);
  idle.prune();
  assert.equal(idle.nextExpiry(), null);
  assert.deepEqual(saved.at(-1).queues, { mac: [], phone: [] });
  assert.match(saved.at(-1).tokenHash, /^[0-9a-f]{64}$/, "Pruning never removes the claim.");
  assert.equal(idle.prune(), false);
});

test("a full queue drops the oldest message", () => {
  const room = createRoom({ maxQueued: 3 });
  room.join("mac", TOKEN, inbox(), CLAIM);
  for (let c = 1; c <= 5; c++) assert.equal(room.deliver("mac", TOKEN, msg(c)), "queued");
  assert.equal(room.snapshot().queues.phone.length, 3);
  const phone = inbox();
  room.join("phone", TOKEN, phone);
  assert.deepEqual(phone.got, [msg(3), msg(4), msg(5)]);
});

test("room state survives a snapshot and restore", () => {
  const now = clock();
  const saved = [];
  const first = createRoom({ now, ttlMs: 1000, save: state => saved.push(structuredClone(state)) });
  first.join("mac", TOKEN, inbox(), CLAIM);
  first.deliver("mac", TOKEN, msg(1));
  assert.ok(saved.length >= 2, "Claiming and queueing are saved.");
  const state = saved.at(-1);
  assert.equal(state.v, 1);
  assert.match(state.tokenHash, /^[0-9a-f]{64}$/);

  const second = createRoom({ now, ttlMs: 1000, state: structuredClone(state) });
  assert.equal(second.check(TOKEN), true);
  assert.equal(second.check(OTHER), false);
  assert.throws(() => second.join("phone", OTHER, inbox()), /rejected/, "A restored room cannot be claimed again.");
  // An already authenticated socket is re-attached without its token (the Worker never keeps tokens).
  const phone = inbox();
  second.resume("phone", phone);
  assert.deepEqual(phone.got, [msg(1)]);
  assert.equal(second.forward("phone", msg(1, "B")), "queued");

  now.add(2000);
  const third = createRoom({ now, ttlMs: 1000, state: second.snapshot() });
  const mac = inbox();
  third.resume("mac", mac);
  assert.deepEqual(mac.got, [], "Expiry still holds after a restore.");
  const damaged = createRoom({ state: { v: 1, tokenHash: "zz", queues: "bad" } });
  assert.equal(damaged.check(TOKEN), false, "A damaged stored hash never lets anyone in, and the room cannot be re-claimed.");
  assert.throws(() => damaged.join("mac", TOKEN, inbox(), CLAIM), /rejected/);
});

test("the request parser accepts only strict pair ids, sides and bearer tokens", () => {
  const headers = map => name => map[name.toLowerCase()] ?? null;
  const auth = { authorization: `Bearer ${TOKEN}`, upgrade: "websocket" };
  assert.deepEqual(parseRequest({ method: "GET", url: `https://s.example/v1/room/${PAIR}?side=mac`, header: headers(auth) }),
    { route: "room", pairId: PAIR, side: "mac", token: TOKEN, protocol: null, upgrade: true, owner: null });
  assert.deepEqual(parseRequest({ method: "GET", url: `https://s.example/v1/room/${PAIR}?side=phone`, header: headers({ "sec-websocket-protocol": `${PROTOCOL}, bearer.${TOKEN}` }) }),
    { route: "room", pairId: PAIR, side: "phone", token: TOKEN, protocol: PROTOCOL, upgrade: false, owner: null });
  assert.deepEqual(parseRequest({ method: "POST", url: `https://s.example/v1/turn/${PAIR}`, header: headers(auth) }),
    { route: "turn", pairId: PAIR, token: TOKEN });
  assert.equal(parseRequest({ method: "GET", url: `https://s.example/v1/room/${PAIR}?side=mac`, header: headers({ ...auth, "x-pa-owner": "o".repeat(43) }) }).owner, "o".repeat(43));
  const status = (method, path, map = auth) => parseRequest({ method, url: `https://s.example${path}`, header: headers(map) }).error;
  assert.equal(status("GET", `/v1/room/${"p".repeat(21)}?side=mac`), 404, "A pair id shorter than 22 characters is refused.");
  assert.equal(status("GET", `/v1/room/${"p".repeat(65)}?side=mac`), 404);
  assert.equal(status("GET", `/v1/room/${"p".repeat(21)}.?side=mac`), 404);
  assert.equal(status("GET", `/v1/room/${PAIR}/x?side=mac`), 404);
  assert.equal(status("GET", `/v1/room/${PAIR}?side=laptop`), 400);
  assert.equal(status("GET", `/v1/room/${PAIR}?side=mac`, {}), 401);
  assert.equal(status("GET", `/v1/room/${PAIR}?side=mac`, { authorization: "Bearer short" }), 401);
  assert.equal(status("GET", `/v1/room/${PAIR}?side=mac`, { "sec-websocket-protocol": `bearer.${TOKEN}` }), 401, "Token-in-protocol needs the pa.v1 protocol too.");
  assert.equal(status("POST", `/v1/room/${PAIR}?side=mac`), 405);
  assert.equal(status("GET", `/v1/turn/${PAIR}`), 405);
  assert.equal(status("POST", `/v1/turn/${PAIR}`, { "sec-websocket-protocol": `${PROTOCOL}, bearer.${TOKEN}` }), 401, "TURN takes the Authorization header only.");
  assert.equal(status("GET", "/"), 404);
});

test("ICE servers from Cloudflare are checked and port 53 is dropped", () => {
  const answer = { iceServers: [
    { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] },
    { urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turn:turn.cloudflare.com:53?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"], username: "u", credential: "c" },
  ] };
  assert.deepEqual(pickIceServers(answer), [
    { urls: ["stun:stun.cloudflare.com:3478"] },
    { urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"], username: "u", credential: "c" },
  ]);
  assert.throws(() => pickIceServers({}), /iceServers/);
  assert.throws(() => pickIceServers({ iceServers: [{ urls: ["http://evil"] }] }), /iceServers/);
  assert.deepEqual(pickIceServers({ iceServers: [{ urls: "stun:a.example:3478" }] }), [{ urls: ["stun:a.example:3478"] }]);
});

// --- local signaling server (Node WebSocket client, as Tasks 7 and 8 tests will use) ---

const open = (url, init) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url, init);
  const got = [];
  ws.addEventListener("message", event => got.push(event.data));
  ws.addEventListener("open", () => resolve(Object.assign(ws, { got })));
  ws.addEventListener("error", () => reject(new Error("WebSocket refused")));
});
const until = async (check, ms = 2000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error("timed out"); await new Promise(r => setTimeout(r, 5)); } };
const closed = ws => new Promise(resolve => ws.readyState === 3 ? resolve(ws.closeCode) : ws.addEventListener("close", event => resolve(event.code)));

test("the local signaling server forwards over WebSockets and serves the TURN route", async t => {
  const server = await startSignalDev({ port: 0 });
  t.after(() => server.close());
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const ws = server.url.replace(/^http/, "ws");
  const bearer = token => ({ headers: { authorization: `Bearer ${token}` } });

  const turnBefore = await fetch(`${server.url}/v1/turn/${PAIR}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(turnBefore.status, 401, "TURN never claims a room.");

  const mac = await open(`${ws}/v1/room/${PAIR}?side=mac`, bearer(TOKEN));
  mac.send(msg(1));
  await new Promise(r => setTimeout(r, 30));
  // The phone authenticates the way a browser must: the token rides in the subprotocol list.
  const phone = await open(`${ws}/v1/room/${PAIR}?side=phone`, [PROTOCOL, `bearer.${TOKEN}`]);
  assert.equal(phone.protocol, PROTOCOL);
  await until(() => phone.got.length === 1);
  assert.deepEqual(phone.got, [msg(1)]);
  phone.send(msg(1, "B"));
  await until(() => mac.got.length === 1);
  assert.deepEqual(mac.got, [msg(1, "B")]);

  await assert.rejects(open(`${ws}/v1/room/${PAIR}?side=phone`, bearer(OTHER)), /refused/);
  const bad = await open(`${ws}/v1/room/${PAIR}?side=phone`, bearer(TOKEN));
  assert.equal(await closed(phone), 4000, "A newer connection for the same side replaces the older one.");
  bad.send("not sealed");
  assert.equal(await closed(bad), 1008);

  const turn = await fetch(`${server.url}/v1/turn/${PAIR}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(turn.status, 200);
  assert.equal(turn.headers.get("cache-control"), "no-store");
  assert.deepEqual(await turn.json(), { iceServers: [] });
  assert.equal((await fetch(`${server.url}/v1/turn/${PAIR}`, { method: "POST", headers: { authorization: `Bearer ${OTHER}` } })).status, 401);
  assert.equal((await fetch(`${server.url}/v1/turn/${PAIR}`, { method: "OPTIONS" })).status, 204);
  assert.equal((await fetch(`${server.url}/v1/room/${PAIR}?side=mac`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 426);
  mac.close();
});

test("with an owner key, the local server lets only the owner's Mac claim a room", async t => {
  const server = await startSignalDev({ port: 0, ownerKey: OWNER_KEY });
  t.after(() => server.close());
  const ws = server.url.replace(/^http/, "ws");
  const join = (side, headers) => open(`${ws}/v1/room/${PAIR}?side=${side}`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } });
  await assert.rejects(join("phone", { "x-pa-owner": OWNER_KEY }), /refused/, "A phone never claims, even with the key.");
  await assert.rejects(join("mac", {}), /refused/, "A Mac without the key cannot claim.");
  await assert.rejects(join("mac", { "x-pa-owner": "W".repeat(43) }), /refused/);
  assert.equal((await fetch(`${server.url}/v1/turn/${PAIR}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-pa-owner": OWNER_KEY } })).status, 401, "TURN never claims.");
  const mac = await join("mac", { "x-pa-owner": OWNER_KEY });
  const phone = await join("phone", {});
  const macAgain = await join("mac", {});
  assert.equal(await closed(mac), 4000, "Once claimed, the Mac may rejoin with the room token alone.");
  await assert.rejects(join("mac", { "x-pa-owner": "W".repeat(43) }), /refused/, "A wrong owner key is refused even for a claimed room.");
  macAgain.send(msg(1));
  await until(() => phone.got.length === 1);
  assert.equal((await fetch(`${server.url}/v1/turn/${PAIR}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
  phone.close(); macAgain.close();
});

// --- Worker adapter against a fake Durable Object runtime ---

function fakeSocket() {
  const sock = { readyState: 1, sent: [], closedWith: null, attachment: null,
    send(m) { if (sock.readyState !== 1) throw new Error("closed"); sock.sent.push(m); },
    close(code, reason) { sock.readyState = 3; sock.closedWith = code ?? 1005; sock.reason = reason; },
    serializeAttachment(v) { sock.attachment = structuredClone(v); },
    deserializeAttachment() { return structuredClone(sock.attachment); } };
  return sock;
}
function fakeRuntime() {
  const data = new Map(); const sockets = [];
  const runtime = { data, sockets, alarm: null,
    makeCtx() {
      let pending = Promise.resolve();
      return {
        get ready() { return pending; },
        storage: { get: async key => structuredClone(data.get(key)), put: async (key, value) => { data.set(key, structuredClone(value)); },
          getAlarm: async () => runtime.alarm, setAlarm: async at => { runtime.alarm = at; }, deleteAlarm: async () => { runtime.alarm = null; } },
        blockConcurrencyWhile(fn) { pending = fn(); return pending; },
        acceptWebSocket(ws, tags) { ws.tags = tags; sockets.push(ws); },
        getWebSockets(tag) { return sockets.filter(ws => ws.readyState === 1 && (!tag || ws.tags.includes(tag))); },
        getTags(ws) { return ws.tags; },
      };
    } };
  return runtime;
}

test("the Worker keeps the claim and the queue across hibernation", async t => {
  const saved = { makePair: Room.makePair, upgradeResponse: Room.upgradeResponse };
  t.after(() => Object.assign(Room, saved));
  Room.makePair = () => [{ client: true }, fakeSocket()];
  Room.upgradeResponse = (client, headers) => ({ status: 101, headers });
  const runtime = fakeRuntime();
  const wake = async () => { const ctx = runtime.makeCtx(); const obj = new Room(ctx, { OWNER_KEY }); await ctx.ready; return obj; };
  const upgrade = (side, token, extra = {}) => new Request(`https://s.example/v1/room/${PAIR}?side=${side}`, { headers: { authorization: `Bearer ${token}`, upgrade: "websocket", ...extra } });

  let obj = await wake();
  assert.equal((await obj.fetch(upgrade("mac", TOKEN, { "x-pa-owner": OWNER_KEY }))).status, 101);
  const mac = runtime.sockets[0];
  await obj.webSocketMessage(mac, msg(1));
  assert.match(JSON.stringify([...runtime.data.values()]), /"c\\":1/, "The queued message is in Durable Object storage.");
  assert.doesNotMatch(JSON.stringify([...runtime.data.values()]) + JSON.stringify(mac.attachment), new RegExp(TOKEN), "The token itself is never stored.");

  obj = await wake(); // hibernated: memory is gone, sockets and storage remain
  assert.equal((await obj.fetch(upgrade("phone", OTHER))).status, 401, "The claim survived.");
  const response = await obj.fetch(new Request(`https://s.example/v1/room/${PAIR}?side=phone`, { headers: { upgrade: "websocket", "sec-websocket-protocol": `${PROTOCOL}, bearer.${TOKEN}` } }));
  assert.equal(response.status, 101);
  assert.equal(response.headers["Sec-WebSocket-Protocol"], PROTOCOL);
  const phone = runtime.sockets.at(-1);
  assert.deepEqual(phone.sent, [msg(1)]);

  obj = await wake();
  await obj.webSocketMessage(phone, msg(1, "B"));
  assert.deepEqual(mac.sent, [msg(1, "B")], "A resumed socket still forwards.");
  await obj.webSocketMessage(phone, new ArrayBuffer(4));
  assert.equal(phone.closedWith, 1003, "Binary frames are refused.");
  await obj.webSocketClose(phone, 1000, "bye", true);
  await obj.webSocketMessage(mac, msg(2));
  const phone2Response = await obj.fetch(upgrade("phone", TOKEN));
  assert.equal(phone2Response.status, 101);
  assert.deepEqual(runtime.sockets.at(-1).sent, [msg(2)]);
  await obj.webSocketMessage(mac, "x".repeat(9000));
  assert.equal(mac.closedWith, 1008);
  assert.equal((await obj.fetch(new Request(`https://s.example/v1/room/${PAIR}?side=mac`, { headers: { authorization: `Bearer ${TOKEN}` } }))).status, 426);
});

test("the Worker mints TURN credentials only for the room's token", async t => {
  const savedFetch = Room.fetchFn;
  t.after(() => { Room.fetchFn = savedFetch; });
  const calls = [];
  Room.fetchFn = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ iceServers: [{ urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turn:turn.cloudflare.com:53?transport=udp"], username: "u", credential: "c" }] }), { status: 201 }); };
  const runtime = fakeRuntime();
  const ctx = runtime.makeCtx();
  const env = { TURN_KEY_ID: "key-id", TURN_KEY_API_TOKEN: "api-token" };
  const turn = token => new Request(`https://s.example/v1/turn/${PAIR}`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  let obj = new Room(ctx, env); await ctx.ready;
  assert.equal((await obj.fetch(turn(TOKEN))).status, 401, "An unclaimed room mints nothing.");
  runtime.data.set("room", createRoomState());
  obj = new Room(runtime.makeCtx(), env); await new Promise(r => setTimeout(r, 0));
  assert.equal((await obj.fetch(turn(OTHER))).status, 401);
  const ok = await obj.fetch(turn(TOKEN));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(ok.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await ok.json(), { iceServers: [{ urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "u", credential: "c" }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://rtc.live.cloudflare.com/v1/turn/keys/key-id/credentials/generate-ice-servers");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer api-token");
  assert.deepEqual(JSON.parse(calls[0].init.body), { ttl: 86400 });
  assert.ok(calls[0].init.signal instanceof AbortSignal, "The upstream call has a timeout.");
  Room.fetchFn = async (url, init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const savedTimeout = Room.turnTimeoutMs;
  Room.turnTimeoutMs = 20;
  // AbortSignal.timeout does not keep Node's event loop alive, so hold it open until the timeout has fired.
  const keepAlive = setInterval(() => {}, 50);
  try { assert.equal((await obj.fetch(turn(TOKEN))).status, 502, "A hung TURN service ends in 502, not a hung request."); }
  finally { clearInterval(keepAlive); Room.turnTimeoutMs = savedTimeout; }

  Room.fetchFn = async () => new Response("no", { status: 500 });
  assert.equal((await obj.fetch(turn(TOKEN))).status, 502);
  const noSecrets = new Room(runtime.makeCtx(), {}); await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(await (await noSecrets.fetch(turn(TOKEN))).json(), { iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }] }, "Without TURN secrets only free STUN is offered.");

  // The Worker entry checks the route before waking a Durable Object.
  const env2 = { ROOM: { idFromName: name => ({ name }), get: () => { throw new Error("must not wake"); } } };
  assert.equal((await worker.fetch(new Request("https://s.example/v1/room/short?side=mac"), env2)).status, 404);
  assert.equal((await worker.fetch(new Request(`https://s.example/v1/turn/${PAIR}`, { method: "OPTIONS" }), env2)).status, 204);
  const routed = [];
  const env3 = { ROOM: { idFromName: name => ({ name }), get: id => ({ fetch: request => { routed.push([id.name, new URL(request.url).pathname]); return new Response("{}"); } }) } };
  await worker.fetch(turn(TOKEN), env3);
  assert.deepEqual(routed, [[PAIR, `/v1/turn/${PAIR}`]]);
});

function createRoomState() {
  const room = createRoom();
  room.join("mac", TOKEN, () => {}, CLAIM);
  return room.snapshot();
}

test("only the owner's Mac can claim a room in the Worker", async t => {
  const saved = { makePair: Room.makePair, upgradeResponse: Room.upgradeResponse, fetchFn: Room.fetchFn };
  t.after(() => Object.assign(Room, saved));
  Room.makePair = () => [{ client: true }, fakeSocket()];
  Room.upgradeResponse = (client, headers) => ({ status: 101, headers });
  const minted = [];
  Room.fetchFn = async () => { minted.push(1); return new Response(JSON.stringify({ iceServers: [{ urls: ["stun:a.example:3478"] }] }), { status: 201 }); };
  const upgrade = (side, extra = {}) => new Request(`https://s.example/v1/room/${PAIR}?side=${side}`, { headers: { authorization: `Bearer ${TOKEN}`, upgrade: "websocket", ...extra } });
  const turn = (extra = {}) => new Request(`https://s.example/v1/turn/${PAIR}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...extra } });
  const secrets = { OWNER_KEY, TURN_KEY_ID: "id", TURN_KEY_API_TOKEN: "tok" };

  // Durable Object: nothing but a Mac with the owner key claims; refused attempts store nothing.
  const runtime = fakeRuntime();
  const ctx = runtime.makeCtx();
  const room = new Room(ctx, secrets); await ctx.ready;
  assert.equal((await room.fetch(upgrade("phone"))).status, 401);
  assert.equal((await room.fetch(upgrade("phone", { "x-pa-owner": OWNER_KEY }))).status, 401, "A phone never claims, even with the key.");
  assert.equal((await room.fetch(upgrade("mac"))).status, 401, "A Mac without the owner key cannot claim.");
  assert.equal((await room.fetch(upgrade("mac", { "x-pa-owner": "W".repeat(43) }))).status, 401);
  assert.equal((await room.fetch(turn({ "x-pa-owner": OWNER_KEY }))).status, 401, "TURN never claims.");
  assert.equal(minted.length, 0, "No TURN credentials for an unclaimed room.");
  assert.equal(runtime.data.size, 0, "Refused attempts leave no storage behind.");
  assert.equal(runtime.sockets.length, 0);

  // Fail closed: without OWNER_KEY configured nobody can claim, not even with a header.
  const bare = fakeRuntime(); const bareCtx = bare.makeCtx();
  const unconfigured = new Room(bareCtx, {}); await bareCtx.ready;
  assert.equal((await unconfigured.fetch(upgrade("mac", { "x-pa-owner": OWNER_KEY }))).status, 401);
  assert.equal((await unconfigured.fetch(upgrade("mac", { "x-pa-owner": "" }))).status, 401);
  assert.equal(bare.data.size, 0);

  assert.equal((await room.fetch(upgrade("mac", { "x-pa-owner": OWNER_KEY }))).status, 101, "The owner's Mac claims.");
  assert.equal((await room.fetch(upgrade("phone"))).status, 101, "The phone joins with the room token only.");
  assert.equal((await room.fetch(upgrade("mac"))).status, 101, "A claimed room needs only the token from the Mac too.");
  assert.equal((await room.fetch(turn())).status, 200);
  assert.equal(minted.length, 1);
  // Once claimed, the room keeps working even if OWNER_KEY is later removed.
  const later = new Room(runtime.makeCtx(), {}); await new Promise(r => setTimeout(r, 0));
  assert.equal((await later.fetch(upgrade("phone"))).status, 101);

  // Worker entry: a wrong owner key is refused without touching a Durable Object; so is anything malformed.
  const asleep = { OWNER_KEY, ROOM: { idFromName: name => ({ name }), get: () => { throw new Error("must not wake"); } } };
  assert.equal((await worker.fetch(upgrade("mac", { "x-pa-owner": "W".repeat(43) }), asleep)).status, 401);
  assert.equal((await worker.fetch(upgrade("mac", { "x-pa-owner": "short" }), asleep)).status, 401);
  assert.equal((await worker.fetch(new Request(`https://s.example/v1/room/${PAIR}?side=mac`, { headers: { upgrade: "websocket" } }), asleep)).status, 401);
  const woke = [];
  const awake = { OWNER_KEY, ROOM: { idFromName: name => ({ name }), get: id => ({ fetch: request => { woke.push(request.headers.get("x-pa-owner")); return new Response("{}"); } }) } };
  await worker.fetch(upgrade("mac", { "x-pa-owner": OWNER_KEY }), awake);
  await worker.fetch(upgrade("phone"), awake);
  assert.deepEqual(woke, [OWNER_KEY, null]);
});

test("an alarm prunes expired queue entries of an abandoned room and keeps its claim", async t => {
  const saved = { makePair: Room.makePair, upgradeResponse: Room.upgradeResponse, now: Room.now };
  t.after(() => Object.assign(Room, saved));
  Room.makePair = () => [{ client: true }, fakeSocket()];
  Room.upgradeResponse = (client, headers) => ({ status: 101, headers });
  let now = 5_000_000;
  Room.now = () => now;
  const runtime = fakeRuntime();
  const wake = async () => { const ctx = runtime.makeCtx(); const obj = new Room(ctx, { OWNER_KEY }); await ctx.ready; return obj; };
  const fire = async obj => { runtime.alarm = null; await obj.alarm(); }; // Cloudflare clears an alarm when it runs
  let obj = await wake();
  await obj.fetch(new Request(`https://s.example/v1/room/${PAIR}?side=mac`, { headers: { authorization: `Bearer ${TOKEN}`, upgrade: "websocket", "x-pa-owner": OWNER_KEY } }));
  const mac = runtime.sockets[0];
  assert.equal(runtime.alarm, null, "Nothing queued, no alarm.");
  await obj.webSocketMessage(mac, msg(1));
  assert.equal(runtime.alarm, 5_000_000 + 600_000, "Queueing sets an alarm for the first expiry.");
  now += 1000;
  await obj.webSocketMessage(mac, msg(2));
  assert.equal(runtime.alarm, 5_600_000, "A later message does not push the alarm back.");
  await obj.webSocketClose(mac, 1000, "bye", true);

  now = 5_600_000;
  obj = await wake(); // the alarm wakes a hibernated room
  await fire(obj);
  assert.deepEqual(runtime.data.get("room").queues.phone.map(item => item.msg), [msg(2)]);
  assert.equal(runtime.alarm, 5_601_000, "The alarm is set again for the next expiry.");
  now = 5_601_000;
  obj = await wake();
  await fire(obj);
  assert.deepEqual(runtime.data.get("room").queues, { mac: [], phone: [] }, "Expired entries are deleted from storage.");
  assert.match(runtime.data.get("room").tokenHash, /^[0-9a-f]{64}$/, "The paired room's claim survives.");
  assert.equal(runtime.alarm, null, "Nothing left, no new alarm.");
  assert.equal((await obj.fetch(new Request(`https://s.example/v1/room/${PAIR}?side=phone`, { headers: { authorization: `Bearer ${TOKEN}`, upgrade: "websocket" } }))).status, 101);
  assert.deepEqual(runtime.sockets.at(-1).sent, []);
});
