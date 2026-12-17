import assert from "node:assert/strict";
import test from "node:test";
import { createRelay } from "../src/relay.js";
import { createRelayLink } from "../src/relay-client.js";
import { createRelayPairing } from "../src/relay-pairing.js";
import { deriveKey, generateIdentity, open as nodeOpen, seal as nodeSeal } from "../src/e2e.js";
import { connectLink, deriveKey as webDeriveKey, generateIdentity as webIdentity, joinFromCode, open, parsePairingUri, seal, toB64 } from "../public/mobile/relay.js";

const memory = () => { const map = new Map(); return { get: key => map.get(key), set: (key, value) => map.set(key, value) }; };
const context = { pairId: "p".repeat(22), direction: "to-laptop", counter: 5 };

test("the browser module and the Mac module open each other's messages", async () => {
  const mac = generateIdentity();
  const phone = await webIdentity();
  const macKey = deriveKey(mac.privateKey, phone.publicKey, context.pairId);
  const webKey = await webDeriveKey(phone.privateKey, mac.publicKey, context.pairId);
  assert.equal(toB64(new Uint8Array(await crypto.subtle.exportKey("raw", webKey))), macKey.toString("base64url"));
  assert.deepEqual(nodeOpen(macKey, await seal(webKey, { type: "command", text: "hi" }, context), context), { type: "command", text: "hi" });
  assert.deepEqual(await open(webKey, nodeSeal(macKey, { ok: 1 }, context), context), { ok: 1 });
  await assert.rejects(open(webKey, nodeSeal(macKey, { ok: 1 }, context), { ...context, direction: "to-phone" }));
  await assert.rejects(open(webKey, nodeSeal(macKey, { ok: 1 }, context), { ...context, counter: 6 }));
});

test("pairing codes are checked for shape, expiry and relay address", () => {
  const good = "personalagent://pair?v=1&r=https%3A%2F%2Frelay.example&p=" + "a".repeat(22) + "&k=" + "b".repeat(60) + "&t=" + "c".repeat(32) + "&e=";
  assert.equal(parsePairingUri(good + (Date.now() + 60_000)).relayUrl, "https://relay.example");
  assert.throws(() => parsePairingUri(good + (Date.now() - 1)), /expired/);
  assert.throws(() => parsePairingUri("https://example.com"), /not a pairing code/);
  assert.throws(() => parsePairingUri(good.replace("v=1", "v=2") + (Date.now() + 1000)), /different version/);
  assert.throws(() => parsePairingUri(good.replace("a".repeat(22), "a") + (Date.now() + 1000)), /damaged/);
});

test("a phone pairs through a real relay, sends a command, and reads the Mac's sealed reply", async t => {
  const relay = await createRelay().listen(0);
  t.after(() => relay.close());
  const relayUrl = `http://127.0.0.1:${relay.address().port}`;
  const settingsMap = new Map(); const secretMap = new Map();
  const pairing = createRelayPairing({ settings: { get: key => settingsMap.get(key) ?? null, set: (key, value) => settingsMap.set(key, value) },
    secrets: { get: async key => secretMap.get(key) ?? null, set: async (key, value) => secretMap.set(key, value), remove: async key => secretMap.delete(key) } });
  const { uri } = await pairing.begin(relayUrl);
  const link = await joinFromCode(uri);
  assert.equal(await pairing.check(), true, "The Mac finds the phone's hello and derives the same key.");
  const mac = await pairing.link();
  assert.equal(mac.key.toString("base64url"), link.key);

  const received = [];
  const macLink = createRelayLink({ relayUrl, pairId: mac.pairId, token: mac.token, key: mac.key, state: memory(),
    handleCommand: async command => { received.push(command.text); return { state: "completed", text: "Hello from the Mac" }; } });
  const phone = await connectLink(link, { store: memory() });
  await phone.send("cmd-1", "Say hello");
  assert.equal(await macLink.poll(), 1);
  assert.deepEqual(received, ["Say hello"]);
  const replies = await phone.replies();
  assert.deepEqual(replies.map(item => [item.id, item.state, item.text]), [["cmd-1", "completed", "Hello from the Mac"]]);
  assert.deepEqual(await phone.replies(), [], "A reply is delivered once.");
});
