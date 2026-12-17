import assert from "node:assert/strict";
import test from "node:test";
import { createNativeLink, LinkError } from "../public/mobile/direct-link.js";

// A twin of the Android bridge: records what the page posts and answers when told to.
function fakeBridge(answer) {
  const sent = [];
  const bridge = {
    onmessage: null,
    postMessage(text) {
      const message = JSON.parse(text);
      sent.push(message);
      const reply = answer?.(message);
      if (reply) queueMicrotask(() => bridge.onmessage({ data: JSON.stringify({ id: message.id, ...reply }) }));
    },
  };
  return { bridge, sent, emit: event => bridge.onmessage({ data: JSON.stringify(event) }) };
}

test("a request crosses the bridge with its bytes and comes back as a link answer", async () => {
  const { bridge, sent } = fakeBridge(message => ({ ok: true, status: 201, headers: { "content-type": "application/json" },
    body: Buffer.from('{"title":"नमस्ते"}').toString("base64") }));
  const link = createNativeLink(bridge);
  const result = await link.request("POST", "/api/commands/approve", '{"x":"✓"}', { headers: { Authorization: "Bearer t" }, timeout: 15_000 });
  assert.equal(result.status, 201);
  assert.equal(new TextDecoder().decode(result.body), '{"title":"नमस्ते"}');
  const [message] = sent;
  assert.deepEqual([message.action, message.method, message.path, message.timeout], ["request", "POST", "/api/commands/approve", 15_000]);
  assert.equal(Buffer.from(message.body, "base64").toString(), '{"x":"✓"}');
  assert.equal(message.headers.authorization, "Bearer t");
});

test("a lost request is the same status 0 failure the outbox already understands", async () => {
  const { bridge } = fakeBridge(() => ({ ok: false }));
  await assert.rejects(createNativeLink(bridge).request("GET", "/api/sync"), error => error instanceof LinkError && error.status === 0);
});

test("pairing is handed over once and never asked back; state and the device code arrive as events", async () => {
  const codes = [];
  const states = [];
  const { bridge, sent, emit } = fakeBridge(message => message.action === "status" ? { ok: true, linked: true, state: "connecting" } : { ok: true });
  const link = createNativeLink(bridge, { onPair: code => codes.push(code) });
  link.onState(state => states.push(state));
  assert.equal(link.linked(), false);
  assert.equal(await link.save({ pairId: "p" }), true);
  assert.equal(link.linked(), true);
  await link.status();
  assert.equal(link.state(), "connecting");
  emit({ event: "state", state: "connected" });
  emit({ event: "pair", code: "abc" });
  assert.deepEqual([states, codes], [["connecting", "connected"], ["abc"]]);
  assert.equal(await link.setDevice({ token: "t", deviceId: "d", other: "never sent" }), true);
  assert.equal(await link.forgetDevice("d"), true);
  await link.forget();
  assert.equal(link.linked(), false);
  assert.deepEqual(sent.map(message => message.action), ["save", "status", "device", "forget-device", "forget"]);
  assert.deepEqual(Object.keys(sent[2]).sort(), ["action", "deviceId", "id", "token"]);
  assert.equal(sent[3].deviceId, "d");
});

test("failed pairing replacement and stale device clearing leave the acknowledged state intact", async () => {
  const { bridge, sent } = fakeBridge(message => message.action === "status"
    ? { ok: true, linked: true, state: "connected", deviceId: "current-device" }
    : message.action === "save" && message.migration === true ? { ok: true, deviceId: "d" } : { ok: false });
  const link = createNativeLink(bridge);
  await link.status();
  assert.equal(await link.save({ pairId: "new-pairing" }), false);
  assert.equal(await link.setDevice({ token: "candidate", deviceId: "candidate-device" }), false);
  assert.equal(await link.forgetDevice("stale-device"), false);
  assert.equal(await link.forget(), false);
  assert.equal(link.linked(), true);
  assert.equal(link.state(), "connected");
  assert.equal(link.deviceId(), "current-device");
  assert.equal(await link.save({ pairId: "legacy-pairing" }, { migration: true, device: { token: "t", deviceId: "d", extra: true } }), true);
  assert.equal(sent.at(-1).migration, true);
  assert.deepEqual(sent.at(-1).device, { token: "t", deviceId: "d" });
  assert.equal(link.deviceId(), "d");
});

test("authenticated peer observations follow the native pairing and never survive replacement", async () => {
  const seen = Date.now() - 1000;
  const states = [];
  const { bridge, emit } = fakeBridge(message => message.action === "status"
    ? { ok: true, linked: true, state: "connecting", peerSeenAt: seen }
    : { ok: true });
  const link = createNativeLink(bridge);
  link.onState(state => states.push([state, link.peerSeenAt()]));
  emit({ event: "state", state: "connecting", peerSeenAt: seen });
  assert.equal(link.peerSeenAt(), null, "an unlinked bridge event does not establish presence");
  await link.status();
  assert.deepEqual(states.at(-1), ["connecting", seen]);
  emit({ event: "state", state: "connecting", peerSeenAt: seen + 100 });
  assert.deepEqual(states.at(-1), ["connecting", seen + 100], "an answer can arrive before the channel opens");
  emit({ event: "state", state: "offline", peerSeenAt: Date.now() + 60_000 });
  assert.equal(link.peerSeenAt(), null);
  emit({ event: "state", state: "connected", peerSeenAt: seen + 200 });
  assert.equal(link.peerSeenAt(), seen + 200);
  assert.equal(await link.save({ pairId: "replacement" }), true);
  assert.equal(link.peerSeenAt(), null);
  emit({ event: "state", state: "connecting", peerSeenAt: seen + 300 });
  assert.equal(link.peerSeenAt(), seen + 300);
  assert.equal(await link.forget(), true);
  assert.equal(link.peerSeenAt(), null);
});

test("forgetting says so when the app did not confirm, and the page still counts as linked", async () => {
  let refuse = false;
  const { bridge } = fakeBridge(message => message.action === "forget" && refuse ? { ok: false } : { ok: true });
  const link = createNativeLink(bridge);
  assert.equal(await link.save({ pairId: "p" }), true);
  refuse = true;
  assert.equal(await link.forget(), false);
  assert.equal(link.linked(), true);
  refuse = false;
  assert.equal(await link.forget(), true);
  assert.equal(link.linked(), false);
  assert.equal(link.managed(), true);
});
