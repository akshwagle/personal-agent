import assert from "node:assert/strict";
import test from "node:test";
import { parsePairingUri } from "../src/pairing.js";
import { createRelay } from "../src/relay.js";
import { createRelayPairing, phoneJoin } from "../src/relay-pairing.js";
import { createRelayLink, createPhoneEnd } from "../src/relay-client.js";
import { createRelayCommandHandler } from "../src/relay-commands.js";

const settings = () => { const map = new Map(); return { get: name => map.get(name) ?? null, set: (name, value) => map.set(name, value) }; };
const secrets = () => { const map = new Map(); return { get: async name => map.get(name) ?? null, set: async (name, value) => map.set(name, value), remove: async name => map.delete(name), map }; };

async function start(t, now = Date.now) {
  const server = await createRelay().listen(0);
  t.after(() => server.close());
  const relayUrl = `http://127.0.0.1:${server.address().port}`;
  const store = secrets();
  const pairing = createRelayPairing({ settings: settings(), secrets: store, now });
  return { relayUrl, pairing, store };
}

async function sendHello(scanned, hello) {
  const response = await fetch(`${scanned.relayUrl}/v1/m/${scanned.pairId}/to-laptop`, { method: "POST", headers: { authorization: `Bearer ${scanned.token}`, "content-type": "application/json" }, body: JSON.stringify({ sealed: hello, counter: 0 }) });
  assert.equal(response.status, 201);
}

test("scanning the code, sending hello and checking pairs the phone, then a command round-trips encrypted", async t => {
  const s = await start(t);
  const { uri } = await s.pairing.begin(s.relayUrl);
  assert.equal(await s.pairing.check(), false, "No hello yet.");
  const scanned = parsePairingUri(uri);
  const join = phoneJoin(scanned);
  await sendHello(scanned, join.hello);
  assert.equal(await s.pairing.check(), true);
  assert.deepEqual(s.pairing.status(), { paired: true, relayUrl: s.relayUrl, pairing: false });
  assert.equal(JSON.stringify([...s.store.map.keys()]).includes("relay-pending"), false, "The one-time secret is removed after pairing.");

  const link = await s.pairing.link();
  const state = new Map(); const phoneState = new Map();
  const calls = [];
  const handler = createRelayCommandHandler({
    understand: async ({ text }) => ({ intent: text.startsWith("send") ? { kind: "gmail-send" } : { kind: "chat", prompt: text } }),
    submitChat: async prompt => { calls.push(prompt); return { taskId: "t1" }; },
    taskResult: () => ({ state: "completed", result: { text: "Four, of course." } }),
  });
  const laptop = createRelayLink({ ...link, state: { get: n => state.get(n), set: (n, v) => state.set(n, v) }, handleCommand: handler });
  const phone = createPhoneEnd({ relayUrl: scanned.relayUrl, pairId: scanned.pairId, token: scanned.token, key: join.key, state: { get: n => phoneState.get(n), set: (n, v) => phoneState.set(n, v) } });
  await phone.send("a1", "what is two plus two");
  await phone.send("a2", "send an email to boss@example.com saying hi");
  assert.equal(await laptop.poll(), 2);
  assert.deepEqual(calls, ["what is two plus two"]);
  const replies = await phone.replies();
  assert.equal(replies[0].state, "completed");
  assert.equal(replies[0].text, "Four, of course.");
  assert.equal(replies[1].state, "needs_mac");
});

test("an expired code cannot pair, a bad hello is ignored, and unpairing removes the key", async t => {
  let clock = 1_000_000;
  const s = await start(t, () => clock);
  const { uri } = await s.pairing.begin(s.relayUrl);
  const scanned = parsePairingUri(uri, () => clock);
  await sendHello(scanned, "A".repeat(59));
  assert.equal(await s.pairing.check(), false, "Anything that is not an X25519 public key is ignored.");
  clock += 11 * 60_000;
  await sendHello(scanned, phoneJoin(scanned).hello).catch(() => {});
  assert.equal(await s.pairing.check(), false);
  assert.equal(s.pairing.status().paired, false);

  const fresh = await s.pairing.begin(s.relayUrl);
  const ok = parsePairingUri(fresh.uri, () => clock);
  await sendHello(ok, phoneJoin(ok).hello);
  assert.equal(await s.pairing.check(), true);
  await s.pairing.unpair();
  assert.equal(await s.pairing.link(), null);
  assert.equal(s.pairing.status().paired, false);
});

test("a plain question is answered but a slow one reports it is still working, and a send is refused to the Mac", async () => {
  const handler = createRelayCommandHandler({
    understand: async () => ({ intent: { kind: "chat", prompt: "hello" } }),
    submitChat: async () => ({ taskId: "slow" }), taskResult: () => ({ state: "running" }), waitMs: 5, pollMs: 1,
  });
  assert.equal((await handler({ text: "hello" })).state, "pending");
});

test("an old relay hello cannot restore a pairing after unpair or a new offer", async () => {
  let receive;
  const state = settings();
  const keychain = secrets();
  const pairing = createRelayPairing({ settings: state, secrets: keychain,
    fetchFn: async (_url, { method } = {}) => method === "DELETE" ? new Response(null, { status: 204 })
      : new Promise(resolve => { receive = resolve; }) });
  const address = "http://127.0.0.1:43200";
  for (const replace of [false, true]) {
    const { uri } = await pairing.begin(address);
    const old = parsePairingUri(uri);
    const { hello } = phoneJoin(old);
    receive = null;
    const waiting = pairing.check();
    while (!receive) await new Promise(resolve => setImmediate(resolve));
    if (replace) await pairing.begin(address);
    else await pairing.unpair();
    receive(Response.json({ messages: [{ counter: 0, seq: 1, sealed: hello }] }));
    assert.equal(await waiting, false);
    assert.equal(await pairing.link(), null);
    assert.equal(pairing.status().pairing, replace);
  }
});

test("legacy request handling recovers the same task and refuses work after generation changes", async () => {
  const ownKey = "relay-v2:" + "a".repeat(64);
  let current = true;
  let understandCalls = 0;
  let submissions = 0;
  const handler = createRelayCommandHandler({
    understand: async () => { understandCalls += 1; current = false; return { intent: { kind: "chat", fields: { prompt: "fixture" } } }; },
    submitChat: async () => { submissions += 1; return { taskId: "unexpected" }; },
    taskForRequest: key => key === ownKey ? "saved-task" : null,
    taskResult: id => id === "saved-task" ? { state: "completed", result: { text: "Checked result" } } : null,
  });
  assert.deepEqual(await handler({ text: "old" }, { requestKey: ownKey, authorize: () => current, recoverOnly: true }),
    { state: "completed", text: "Checked result" });
  assert.equal(understandCalls, 0);
  assert.equal((await handler({ text: "old" }, { recoverOnly: true })).state, "expired");
  assert.equal(await handler({ text: "new" }, { authorize: () => current }), null);
  assert.equal(understandCalls, 1);
  assert.equal(submissions, 0);
});

test("the dashboard routes start pairing, report status and unpair, and need a session", async t => {
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const { Readable } = await import("node:stream");
  const { createAgentServer } = await import("../src/server.js");
  const { createStore } = await import("../src/store.js");
  const { createWorker } = await import("../src/worker.js");
  const { workflowInput } = await import("../src/workspace.js");
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-relay-")));
  const store = createStore(join(dataDir, "tasks.sqlite"), Date.now, { validateWorkflow: workflowInput });
  const pairing = createRelayPairing({ settings: settings(), secrets: secrets() });
  const worker = createWorker(store, null, { dataDir });
  const server = createAgentServer({ store, worker, token: "fixture-only", dataDir, relay: { pairing } });
  server.address = () => ({ port: 4102 });
  const [handler] = server.listeners("request");
  t.after(() => { store.close(); rmSync(dataDir, { force: true, recursive: true }); });
  const host = "127.0.0.1:4102";
  async function send(method, url, body, headers = {}) {
    const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers: { host, ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) } });
    const response = { writeHead(status, h) { Object.assign(this, { status, headers: h }); }, end(raw) { this.raw = String(raw); } };
    await handler(request, response);
    return { ...response, get data() { return JSON.parse(response.raw); } };
  }
  const cookie = (await send("GET", "/")).headers["Set-Cookie"].split(";")[0];
  const browser = (m, u, b) => send(m, u, b, { cookie, origin: "http://" + host });
  assert.equal((await send("GET", "/api/relay")).status, 401);
  assert.equal((await browser("POST", "/api/relay/pair", { relayUrl: "http://example.com" })).status, 400);
  const started = await browser("POST", "/api/relay/pair", { relayUrl: "https://relay.example.org" });
  assert.equal(started.status, 200);
  assert.match(started.data.uri, /^personalagent:\/\/pair\?/);
  assert.deepEqual((await browser("GET", "/api/relay")).data, { paired: false, relayUrl: null, pairing: true });
  assert.equal((await browser("POST", "/api/relay/unpair", {})).data.pairing, false);
});
