import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { createDirectLink, loadLinkRecord } from "../src/direct-link.js";
import { deriveKey, open } from "../src/e2e.js";
import { createLinkOffer, createLinkPairing, phoneJoinV2 } from "../src/link-pairing.js";
import { qrMatrix } from "../public/qr.js";
import { createKeychainSecrets } from "../src/secrets.js";
import { createAgentServer } from "../src/server.js";
import { startSignalDev } from "../scripts/signal-dev.mjs";

const signalUrl = "https://personal-agent-signal.example-subdomain.workers.dev";

test("an expired code is refused", async () => {
  const offer = createLinkOffer({ signalUrl, now: () => 1_000 });
  assert.equal(offer.expiresAt, 1_000 + 10 * 60_000);
  await assert.rejects(phoneJoinV2(offer.uri, offer.expiresAt), /expired/);
  await phoneJoinV2(offer.uri, offer.expiresAt - 1);
});

test("both sides derive the same key", async () => {
  const offer = createLinkOffer({ signalUrl });
  const joined = await phoneJoinV2(offer.uri, Date.now());
  assert.deepEqual([joined.pairId, joined.token, joined.signalUrl], [offer.pairId, offer.token, signalUrl]);
  assert.equal(joined.key, deriveKey(offer.privateKey, joined.hello, offer.pairId).toString("base64url"));
});

test("the URI never contains the private key", () => {
  const offer = createLinkOffer({ signalUrl });
  assert.match(offer.uri, /^pa2:\/\/pair\?s=[^&]+&p=[A-Za-z0-9_-]{22}&t=[A-Za-z0-9_-]{32}&k=[A-Za-z0-9_-]{59}&e=\d{13}$/);
  const secret = Buffer.from(offer.privateKey, "base64url");
  const raw = secret.subarray(secret.length - 32).toString("base64url");
  for (const text of [offer.privateKey, raw.slice(0, 20)]) assert.ok(!offer.uri.includes(text) && !decodeURIComponent(offer.uri).includes(text));
  qrMatrix(offer.uri); // Fits the dashboard's QR encoder.
});

test("only an https connection server, or http on loopback, is accepted", async () => {
  for (const bad of ["http://example.com", "ftp://example.com", "https://user:x@example.com", "https://example.com/?a=1", "nonsense", ""]) {
    assert.throws(() => createLinkOffer({ signalUrl: bad }), TypeError, bad);
  }
  assert.throws(() => createLinkOffer({ signalUrl: `https://${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.dev` }), /too long/);
  createLinkOffer({ signalUrl: "http://127.0.0.1:8788" });
  const offer = createLinkOffer({ signalUrl });
  for (const bad of ["pa2://other?x=1", "personalagent://pair?v=1", offer.uri.replace(/k=[^&]+/, "k=abc"),
    offer.uri.replace(/s=[^&]+/, "s=http%3A%2F%2Fexample.com")]) await assert.rejects(phoneJoinV2(bad, Date.now()), Error, bad);
});

// The Keychain helper refuses quotes, backslashes and line breaks.
function memorySecrets(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values,
    get: async name => values.get(name) ?? null,
    set: async (name, value) => { if (/[\r\n"\\]/.test(value)) throw new TypeError("Invalid secret value."); values.set(name, value); },
    remove: async name => { values.delete(name); } };
}
const memorySettings = () => {
  const values = new Map();
  return { values, get: name => values.get(name) ?? null, set: (name, value) => values.set(name, value) };
};
const until = async (check, what) => {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail("Timed out waiting for " + what);
};
const noRtc = { PeerConnection: function () { throw new Error("no peer in this test"); } };

async function service(t, { ownerKey = randomBytes(32).toString("base64url"), secrets, ...extra } = {}) {
  const signal = await startSignalDev({ port: 0, ownerKey });
  secrets ??= memorySecrets({ "relay-owner-key": ownerKey });
  const settings = memorySettings();
  const links = [];
  const createLink = options => { const link = createDirectLink({ ...options, rtc: noRtc }); links.push({ link, options }); return link; };
  const make = more => createLinkPairing({ secrets, settings, gateway: () => ({ port: 4211, origin: "https://appassets.androidplatform.net" }),
    deviceCode: () => "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF", createLink, joinTimeout: 1_000, ...extra, ...more });
  const pairing = make();
  t.after(async () => { await pairing.stop(); await signal.close(); });
  return { signal, secrets, settings, pairing, links, make, ownerKey };
}

async function phone(signal, joined) {
  const ws = new WebSocket(`${signal.url.replace("http", "ws")}/v1/room/${joined.pairId}?side=phone`, ["pa.v1", "bearer." + joined.token]);
  const messages = [];
  ws.addEventListener("message", event => messages.push(JSON.parse(event.data)));
  await once(ws, "open");
  return { ws, messages };
}

test("the Mac claims the room before the code is shown, then keeps the pairing only in the Keychain", async t => {
  const { signal, secrets, settings, pairing, links } = await service(t);
  const { uri, expiresAt } = await pairing.begin(signal.url);
  assert.ok(expiresAt > Date.now());
  assert.equal((await pairing.status()).pairing, true);
  const joined = await phoneJoinV2(uri, Date.now());
  // Only a claimed room lets the phone in, so the Mac has already joined.
  const side = await phone(signal, joined);
  side.ws.send(JSON.stringify({ c: 0, s: joined.hello }));
  await until(() => secrets.values.has("direct-link"), "the record");
  await until(() => side.messages.length, "the device code");
  const key = Buffer.from(joined.key, "base64url");
  const welcome = open(key, side.messages[0].s, { pairId: joined.pairId, direction: "to-phone", counter: side.messages[0].c });
  assert.deepEqual(welcome, { type: "pair", code: "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF" });
  side.ws.close();
  assert.match(secrets.values.get("direct-link"), /^[A-Za-z0-9_-]+$/);
  const record = await loadLinkRecord(secrets);
  assert.deepEqual([record.signalUrl, record.pairId, record.token, record.key.toString("base64url")], [signal.url, joined.pairId, joined.token, joined.key]);
  const kept = JSON.stringify([...settings.values]);
  assert.ok(!kept.includes(joined.token) && !kept.includes(joined.key), "settings hold no pairing secret");
  const status = await pairing.status();
  assert.deepEqual([status.paired, status.pairing, status.state, status.missing], [true, false, "waiting", []]);
  assert.equal(links.length, 1, "the pairing link itself keeps running");
  assert.equal(settings.get("counter"), side.messages[0].c, "the send counter is kept");

  await pairing.unpair();
  assert.equal(secrets.values.has("direct-link"), false);
  assert.equal(links[0].link.state(), "idle");
  assert.equal((await pairing.status()).paired, false);
});

test("a saved pairing starts again with the worker", async t => {
  const { signal, secrets, pairing, make, links } = await service(t);
  const { uri } = await pairing.begin(signal.url);
  const side = await phone(signal, await phoneJoinV2(uri, Date.now()));
  const joined = await phoneJoinV2(uri, Date.now()); // A second hello is ignored: the first one wins.
  side.ws.send(JSON.stringify({ c: 0, s: joined.hello }));
  await until(() => secrets.values.has("direct-link"), "the record");
  side.ws.close();
  await pairing.stop();
  const restarted = make();
  t.after(() => restarted.stop());
  await restarted.start();
  assert.equal(links.at(-1).link.state(), "waiting");
  assert.equal(links.at(-1).options.ownerKey != null, true);
});

test("without the address or the owner key nothing is shown and the card says what is missing", async t => {
  const { signal, secrets, pairing, links, make } = await service(t, { secrets: memorySecrets() });
  const status = await pairing.status();
  assert.match(status.missing.join(" "), /connection server address/i);
  assert.match(status.missing.join(" "), /relay-owner-key\.mjs/);
  await assert.rejects(pairing.begin(signal.url), /owner key/i);
  assert.equal(links.length, 0);
  assert.equal((await pairing.status()).signalUrl, signal.url, "the address is kept");
  await assert.rejects(pairing.begin("http://example.com"), TypeError);
  assert.match((await make({ gateway: () => null }).status()).missing.join(" "), /AGENT_MOBILE_PORT/);
  assert.equal(secrets.values.size, 0);
});

test("a code that the server refuses, or that expires, leaves nothing behind", async t => {
  const wrong = await service(t, { secrets: memorySecrets({ "relay-owner-key": "not-the-servers-key" }) });
  await assert.rejects(wrong.pairing.begin(wrong.signal.url), /connection server/);
  assert.equal(wrong.links[0].link.state(), "idle");

  const short = await service(t, { ttl: 150 });
  const { uri } = await short.pairing.begin(short.signal.url);
  await until(async () => !(await short.pairing.status()).pairing, "expiry");
  assert.equal(short.links[0].link.state(), "idle");
  await assert.rejects(phoneJoinV2(uri, Date.now()), /expired/);
  assert.equal(short.secrets.values.has("direct-link"), false);
});

// Pairs a fixture phone over a new code and waits for the sealed device code.
async function scan(signal, pairing) {
  const joined = await phoneJoinV2((await pairing.begin(signal.url)).uri, Date.now());
  const side = await phone(signal, joined);
  side.ws.send(JSON.stringify({ c: 0, s: joined.hello }));
  return { joined, side };
}

test("unpair, and a new link pairing, revoke the phone that the link had paired", async t => {
  const revoked = [];
  const { signal, pairing, settings } = await service(t, { revokeDevice: id => revoked.push(id) });
  const first = await scan(signal, pairing);
  await until(() => first.side.messages.length, "the device code");
  pairing.devicePaired("phone-1");
  assert.deepEqual(revoked, []);
  const second = await scan(signal, pairing);
  await until(() => second.side.messages.length, "the second device code");
  assert.deepEqual(revoked, ["phone-1"], "revoked before the new phone can redeem its code");
  pairing.devicePaired("phone-2");
  pairing.devicePaired("phone-3"); // Paired again over the same link.
  assert.deepEqual(revoked, ["phone-1", "phone-2"]);
  await pairing.unpair();
  assert.deepEqual(revoked, ["phone-1", "phone-2", "phone-3"]);
  assert.equal(settings.get("deviceId"), null);
  pairing.devicePaired("stray");
  assert.equal(settings.get("deviceId"), null, "without a link no device belongs to it");
  first.side.ws.close();
  second.side.ws.close();
});

test("a pairing that cannot be saved keeps the old one and says so", async t => {
  const revoked = [];
  const { signal, secrets, settings, pairing, links } = await service(t, { revokeDevice: id => revoked.push(id) });
  const first = await scan(signal, pairing);
  await until(() => first.side.messages.length, "the device code");
  pairing.devicePaired("phone-1");
  const saved = secrets.values.get("direct-link");
  const pairedAt = settings.get("pairedAt");
  secrets.set = async () => { throw new Error("The keychain refused to save the key."); };
  const second = await scan(signal, pairing);
  await until(async () => (await pairing.status()).missing.length, "the failure");
  const status = await pairing.status();
  assert.match(status.missing.join(" "), /could not save the pairing/i);
  assert.equal(secrets.values.get("direct-link"), saved);
  assert.deepEqual([status.paired, status.pairing, status.state, settings.get("pairedAt"), revoked], [true, false, "waiting", pairedAt, []]);
  assert.equal(links[0].link.state(), "waiting", "the old link keeps running");
  assert.equal(links[1].link.state(), "idle");
  assert.equal(second.side.messages.length, 0, "no device code for an unsaved pairing");
  first.side.ws.close();
  second.side.ws.close();
});

test("unpair fails when the Keychain keeps the pairing, and nothing changes", async t => {
  const revoked = [];
  const { signal, secrets, pairing, links } = await service(t, { revokeDevice: id => revoked.push(id) });
  const first = await scan(signal, pairing);
  await until(() => first.side.messages.length, "the device code");
  pairing.devicePaired("phone-1");
  secrets.remove = async () => { throw new Error("The keychain refused to remove the key."); };
  await assert.rejects(pairing.unpair(), /refused to remove/);
  const status = await pairing.status();
  assert.deepEqual([status.paired, links[0].link.state(), revoked], [true, "waiting", []]);
  first.side.ws.close();
});

test("the keychain reports a refused removal, and a missing item is not one", async () => {
  const secrets = code => createKeychainSecrets({ exec: async () => ({ code, out: "" }) });
  await secrets(0).remove("direct-link");
  await secrets(44).remove("direct-link");
  await assert.rejects(secrets(51).remove("direct-link"), /refused to remove/);
});

test("link routes need the owner session, and writes need the same origin", async t => {
  const calls = [];
  const link = { status: async () => ({ paired: false }), begin: async () => { calls.push("pair"); return { uri: "pa2://pair" }; },
    unpair: async () => { calls.push("unpair"); } };
  const ownerSession = { isCurrent: () => true, consume: () => true };
  const server = createAgentServer({ store: {}, token: "fixture-token", ownerSession, link });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = (path, method, headers = {}) => fetch(origin + path, { method, headers: { "content-type": "application/json", ...headers },
    ...(method === "POST" ? { body: "{}" } : {}) });
  const routes = [["/api/link", "GET"], ["/api/link/pair", "POST"], ["/api/link/unpair", "POST"]];
  for (const [path, method] of routes) {
    assert.equal((await call(path, method, { origin })).status, 401, path);
    assert.equal((await call(path, method, { origin, authorization: "Bearer " + "a".repeat(64) })).status, 401, path);
  }
  const { token } = await (await fetch(origin + "/api/owner/session", { method: "POST", headers: { origin, "content-type": "application/json" }, body: '{"ticket":1}' })).json();
  const authorization = "Bearer " + token;
  for (const [path, method] of routes.slice(1)) {
    for (const headers of [{}, { origin: "https://evil.example" }, { origin, "sec-fetch-site": "cross-site" }]) {
      assert.equal((await call(path, method, { authorization, ...headers })).status, 403, path);
    }
  }
  assert.deepEqual(calls, []);
  for (const [path, method] of routes) assert.equal((await call(path, method, { authorization, origin })).status, 200, path);
  assert.deepEqual(calls, ["pair", "unpair"]);
  link.unpair = async () => { throw new Error("The keychain refused to remove the key."); };
  const failed = await call("/api/link/unpair", "POST", { authorization, origin });
  assert.equal(failed.status, 500);
  assert.match((await failed.json()).error, /still paired/);
});

test("a hello that fails, or whose welcome is lost, leaves the next hello free to pair", async t => {
  const ownerKey = randomBytes(32).toString("base64url");
  const signal = await startSignalDev({ port: 0, ownerKey });
  const pairId = randomBytes(16).toString("base64url");
  const token = randomBytes(16).toString("base64url");
  const key = randomBytes(32);
  const calls = [];
  const behaviours = [
    () => { throw new Error("the record could not be saved"); },
    () => ({ key, welcome: Promise.reject(new Error("the save failed")) }),
    () => ({ key, welcome: Promise.resolve({ type: "pair", code: "AAAA-BBBB" }) }),
  ];
  const logs = [];
  const mac = createDirectLink({ signalUrl: signal.url, pairId, token, key: null, ownerKey, mobilePort: 4211, rtc: noRtc, log: line => logs.push(line),
    onHello: publicKey => { calls.push(publicKey); return behaviours[calls.length - 1](); } });
  t.after(async () => { mac.stop(); await signal.close(); });
  await mac.start();
  const side = await phone(signal, { pairId, token });
  t.after(() => side.ws.close());
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    side.ws.send(JSON.stringify({ c: 0, s: "h".repeat(40) }));
    await until(() => calls.length === attempt, "hello " + attempt);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await until(() => side.messages.length === 1, "the welcome");
  const welcome = open(key, side.messages[0].s, { pairId, direction: "to-phone", counter: side.messages[0].c });
  assert.deepEqual(welcome, { type: "pair", code: "AAAA-BBBB" });
  assert.equal(calls.length, 3, "each hello was tried because no key was kept after a failure");
  assert.ok(logs.some(line => /pairing hello failed/.test(line)), "the failure is logged");
});
