import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAccessPolicy } from "../src/access-policy.js";
import { buildFolderBody } from "../src/folder-request.js";
import { buildGcpBody } from "../src/gcp-reader.js";
import { createStore } from "../src/store.js";
import { createAgentServer, directTask } from "../src/server.js";
import { createCommandUnderstanding } from "../src/intent.js";
import { createVoiceDeduper, createVoiceRoute, loopbackAddress } from "../src/voice-route.js";

const TOKEN = "a".repeat(64);
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function fixture(t, { secret = TOKEN, paused = () => false, businessAllowed = () => true } = {}) {
  const store = createStore(":memory:");
  const data = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-voice-")));
  let clock = Date.now();
  const understand = createCommandUnderstanding({ clock: () => clock });
  const keychain = { reads: 0, value: secret, async get(name) { assert.equal(name, "voice-listener"); this.reads++; return this.value; } };
  const voice = createVoiceRoute({ store, understand, secrets: keychain, paused, businessAllowed, now: () => clock,
    prepare: body => directTask(body, store, data) });
  const server = createAgentServer({ store, worker: {}, token: "b".repeat(64), understand, voice, dataDir: data });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); store.close(); });
  const port = server.address().port;
  const call = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const sent = request({ host: "127.0.0.1", port, method, path, headers: { authorization: "Bearer " + TOKEN,
      ...(payload ? { "content-type": "application/json" } : {}), ...headers } }, response => {
      let text = "";
      response.on("data", chunk => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: text.startsWith("{") ? JSON.parse(text) : text }));
    });
    sent.on("error", reject);
    sent.end(payload);
  });
  const say = (n, text, device = "mac") => call("POST", "/api/voice/command", { utteranceId: id(n), text, heardAt: clock, device });
  return { store, voice, server, port, call, say, keychain, advance: ms => { clock += ms; } };
}

test("listener token is required and only loopback is accepted", async t => {
  const f = await fixture(t);
  const body = { utteranceId: id(1), text: "make a file hello.txt saying hi", heardAt: Date.now(), device: "mac" };
  for (const headers of [{ authorization: "" }, { authorization: "Bearer " + "c".repeat(64) }, { authorization: TOKEN }, { authorization: "Bearer " + "b".repeat(64) }]) {
    assert.equal((await f.call("POST", "/api/voice/command", body, headers)).status, 401, JSON.stringify(headers));
  }
  // A web page cannot use the token: anything a browser adds to a request is refused.
  for (const headers of [{ origin: `http://127.0.0.1:${f.port}` }, { origin: "null" }, { "sec-fetch-site": "same-origin" }, { "sec-fetch-mode": "cors" },
    { referer: "https://example.invalid/" }, { "x-forwarded-for": "10.0.0.2" }, { host: "example.invalid" }]) {
    assert.equal((await f.call("POST", "/api/voice/command", body, headers)).status, 403, JSON.stringify(headers));
  }
  assert.equal((await f.call("OPTIONS", "/api/voice/command", undefined, { origin: "https://example.invalid" })).status, 403);
  // The socket is checked too, not the Host header alone.
  for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) assert.ok(loopbackAddress(address), address);
  for (const address of ["192.168.1.9", "::ffff:10.0.0.1", "100.64.0.1", "", undefined]) assert.ok(!loopbackAddress(address), String(address));
  const accepted = await f.call("POST", "/api/voice/command", body);
  assert.equal(accepted.status, 200);
  assert.deepEqual(Object.keys(accepted.body), ["intent"]);
  assert.equal(accepted.body.intent.kind, "file");
  assert.equal(accepted.headers["set-cookie"], undefined);
  assert.equal((await f.call("POST", "/api/voice/command", { ...body, utteranceId: "x" })).status, 400);
  assert.equal((await f.call("POST", "/api/voice/command", { ...body, device: "tv" })).status, 400);
  // Owner routes never accept the listener token.
  for (const [method, path] of [["GET", "/api/tasks"], ["POST", "/api/tasks"], ["GET", "/api/access"], ["GET", "/api/mac-listener"],
    ["POST", "/api/mac-listener"], ["POST", "/api/voice/review/take"], ["POST", "/tasks"], ["POST", "/api/safety/resume"]]) {
    assert.equal((await f.call(method, path, method === "GET" ? undefined : {})).status, 401, `${method} ${path}`);
  }
  assert.equal(f.store.list().tasks.length, 0);
});

test("a missing Keychain token refuses every request and is not read on each one", async t => {
  const f = await fixture(t, { secret: null });
  for (let i = 0; i < 4; i++) assert.equal((await f.call("GET", "/api/voice/status")).status, 401);
  assert.equal(f.keychain.reads, 1);
  f.keychain.value = TOKEN; // Installed while the worker was running.
  f.advance(6_000);
  assert.equal((await f.call("GET", "/api/voice/status")).status, 200);
  f.keychain.value = null; // Removed again.
  f.advance(61_000);
  assert.equal((await f.call("GET", "/api/voice/status")).status, 401);
});

test("the same command heard by phone and Mac runs once", async t => {
  let now = 1_000_000;
  const deduper = createVoiceDeduper({ now: () => now });
  const heard = (device, text, heardAt = now) => deduper.accept({ text, heardAt, device });
  assert.equal(heard("mac", "Make a file a.txt saying hi."), true);
  assert.equal(heard("phone", "hey baby, make a file a.txt saying hi", now + 4_000), false);
  // A lost answer makes the phone ask again; it is still the same hearing.
  assert.equal(heard("phone", "hey baby, make a file a.txt saying hi", now + 4_000), false);
  assert.equal(heard("mac", "Make a file a.txt saying hi."), true, "the Mac retrying its own command is not a duplicate");
  now += 60_000;
  assert.equal(heard("phone", "buy milk"), true);
  now += 6_000;
  assert.equal(heard("mac", "buy milk"), true, "outside the window");
  // A command queued on the phone is compared by when it was heard, not when it arrived.
  const said = now;
  assert.equal(heard("mac", "water the plants"), true);
  now += 120_000;
  assert.equal(heard("phone", "water the plants", said + 1_000), false);

  const f = await fixture(t);
  const first = await f.say(1, "make a file hello.txt saying hi", "mac");
  f.advance(2_000);
  const second = await f.say(2, "Make a file hello.txt saying hi.", "phone");
  assert.equal(first.body.duplicateOf, undefined);
  assert.equal(second.body.duplicateOf.device, "mac");
  assert.equal((await f.call("POST", "/api/voice/preview", { utteranceId: id(2) })).status, 409);
});

test("a different command within 5 s runs as well", async t => {
  let now = 1_000_000;
  const deduper = createVoiceDeduper({ now: () => now });
  assert.equal(deduper.accept({ text: "make a file a.txt saying hi", heardAt: now, device: "mac" }), true);
  assert.equal(deduper.accept({ text: "make a file b.txt saying hi", heardAt: now + 1_000, device: "phone" }), true);
  // The same device saying it again is a new command, even after the other device's copy was dropped.
  assert.equal(deduper.accept({ text: "make a file a.txt saying hi", heardAt: now + 1_000, device: "mac" }), true);
  assert.equal(deduper.accept({ text: "buy milk", heardAt: now, device: "mac" }), true);
  assert.equal(deduper.accept({ text: "buy milk", heardAt: now, device: "phone" }), false);
  assert.equal(deduper.accept({ text: "buy milk", heardAt: now + 2_000, device: "phone" }), true, "a repeat only the phone heard");
  assert.equal(deduper.accept({ text: "दूध खरीदना", heardAt: now, device: "mac" }), true);
  assert.equal(deduper.accept({ text: "दूध खरीदा", heardAt: now, device: "phone" }), true);
});

test("the listener previews and approves only a safe local task it heard, once", async t => {
  const f = await fixture(t);
  await f.say(1, "make a file hello.txt saying hi");
  const view = (await f.call("POST", "/api/voice/preview", { utteranceId: id(1) })).body;
  assert.deepEqual([view.kind, view.auto, view.title], ["local-safe", true, "Create the file hello.txt"]);
  assert.match(view.digest, /^[a-f0-9]{64}$/);
  assert.equal(f.store.list().tasks.length, 0, "a preview runs nothing");
  assert.equal((await f.call("POST", "/api/voice/approve", { utteranceId: id(1), digest: "0".repeat(64) })).status, 409);
  const first = await f.call("POST", "/api/voice/approve", { utteranceId: id(1), digest: view.digest });
  const again = await f.call("POST", "/api/voice/approve", { utteranceId: id(1), digest: view.digest });
  assert.equal(first.body.taskId, again.body.taskId);
  assert.equal(f.store.list().tasks.length, 1);
  const detail = f.store.detail(first.body.taskId);
  assert.equal(detail.title, "make a file hello.txt saying hi");
  const task = await f.call("GET", "/api/voice/tasks/" + first.body.taskId);
  assert.deepEqual(Object.keys(task.body).sort(), ["needsOk", "state", "text"]);
  // Only tasks this listener made can be read.
  const other = f.store.enqueue({ source: "direct", title: "private", input: { prompt: "private", mode: "chat", runner: "ollama" } });
  assert.equal((await f.call("GET", "/api/voice/tasks/" + other.taskId)).status, 404);
  assert.equal((await f.call("POST", "/api/voice/approve", { utteranceId: id(9), digest: view.digest })).status, 409);
});

test("an external send is never approvable by the listener and opens a review", async t => {
  const f = await fixture(t);
  await f.say(1, "email ravi@example.com subject hello saying see you");
  const view = (await f.call("POST", "/api/voice/preview", { utteranceId: id(1) })).body;
  assert.equal(view.kind, "external");
  assert.equal(view.digest, undefined);
  assert.equal((await f.call("POST", "/api/voice/approve", { utteranceId: id(1), digest: "0".repeat(64) })).status, 409);
  assert.equal(f.store.list().tasks.length, 0);
  assert.equal(f.voice.takeReview(), null);
  assert.equal((await f.call("POST", "/api/voice/review", { utteranceId: id(1) })).status, 200);
  const review = f.voice.takeReview();
  assert.deepEqual([review.text, review.intent.kind], ["email ravi@example.com subject hello saying see you", "gmail-send"]);
  assert.equal(f.voice.takeReview(), null);

  await f.say(2, "remind me to stretch in 5 minutes");
  assert.equal((await f.call("POST", "/api/voice/preview", { utteranceId: id(2) })).body.kind, "review-only");
  await f.say(3, "research https://example.com/post");
  const research = (await f.call("POST", "/api/voice/preview", { utteranceId: id(3) })).body;
  assert.deepEqual([research.kind, research.auto], ["local-safe", false], "asks before it runs");
  await f.say(4, "check my gmail for the invoice");
  assert.equal((await f.call("POST", "/api/voice/preview", { utteranceId: id(4) })).body.kind, "review-only", "a read of a linked app is never a chat that cannot read it");
  await f.say(5, "what is on my calendar tomorrow");
  assert.equal((await f.call("POST", "/api/voice/preview", { utteranceId: id(5) })).body.kind, "review-only");
});

test("a Business chat asks first when Business use is off, and an old approval expires", async t => {
  const f = await fixture(t, { businessAllowed: () => false });
  await f.say(1, "what is a good dinner");
  const view = (await f.call("POST", "/api/voice/preview", { utteranceId: id(1) })).body;
  assert.deepEqual([view.kind, view.auto], ["local-safe", false]);
  f.advance(16 * 60_000);
  assert.equal((await f.call("POST", "/api/voice/approve", { utteranceId: id(1), digest: view.digest })).status, 409);
  assert.equal(f.store.list().tasks.length, 0);
});

test("the Settings switch and the Mac's battery policy decide whether to listen", async t => {
  let low = false;
  const f = await fixture(t, { paused: () => low });
  assert.deepEqual(f.voice.listener.view(), { enabled: true, active: false });
  assert.deepEqual((await f.call("GET", "/api/voice/status")).body, { listen: true });
  assert.deepEqual(f.voice.listener.view(), { enabled: true, active: true });
  low = true;
  assert.deepEqual((await f.call("GET", "/api/voice/status")).body, { listen: false });
  assert.equal((await f.say(1, "make a file unseen.txt saying hi")).status, 409);
  low = false;
  f.voice.listener.save(false);
  assert.deepEqual((await f.call("GET", "/api/voice/status")).body, { listen: false });
  assert.equal((await f.call("POST", "/api/voice/review", { utteranceId: id(1) })).status, 409);
  f.advance(120_000);
  assert.deepEqual(f.voice.listener.view(), { enabled: false, active: false });
});

test("a late copy from the other device is still a duplicate, even after a worker restart", () => {
  let now = 1_000_000_000;
  let saved = [];
  const memory = { load: () => saved, save: value => { saved = JSON.parse(JSON.stringify(value)); } };
  const first = createVoiceDeduper({ now: () => now, memory });
  const said = now;
  assert.equal(first.accept({ text: "water the plants", heardAt: said, device: "mac" }), true);
  assert.doesNotMatch(JSON.stringify(saved), /water/, "the words themselves are not saved");
  now += 6 * 86_400_000; // The phone was offline for days.
  const restarted = createVoiceDeduper({ now: () => now, memory });
  assert.equal(restarted.accept({ text: "water the plants", heardAt: said + 1_000, device: "phone" }), false);
  assert.equal(restarted.accept({ text: "water the plants", heardAt: said + 1_000, device: "phone" }), false, "its retry too");
  assert.equal(restarted.accept({ text: "water the plants", heardAt: said, device: "mac" }), true, "the Mac's own retry keeps its answer");
  // A late first copy is matched on when it was heard, so the other device's late copy is refused.
  const earlier = now - 3_600_000;
  assert.equal(restarted.accept({ text: "buy milk", heardAt: earlier, device: "phone" }), true);
  now += 1_000;
  assert.equal(restarted.accept({ text: "buy milk", heardAt: earlier + 2_000, device: "mac" }), false);
});

test("Review on a command that already has a task opens that task and offers nothing to run", async t => {
  const f = await fixture(t);
  await f.say(1, "make a file hello.txt saying hi");
  const view = (await f.call("POST", "/api/voice/preview", { utteranceId: id(1) })).body;
  const { taskId } = (await f.call("POST", "/api/voice/approve", { utteranceId: id(1), digest: view.digest })).body;
  assert.equal((await f.call("POST", "/api/voice/review", { utteranceId: id(1) })).status, 200);
  assert.deepEqual(f.voice.takeReview(), { taskId });
});

test("requests that arrive while the Keychain is being read wait for it", async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const voice = createVoiceRoute({ store: createStore(":memory:"), secrets: { get: () => slow } });
  const request = { method: "GET", headers: { authorization: "Bearer " + TOKEN }, socket: { remoteAddress: "127.0.0.1" } };
  const both = [voice.handle(request, "/api/voice/status"), voice.handle(request, "/api/voice/status")];
  release(TOKEN);
  assert.deepEqual((await Promise.all(both)).map(([status]) => status), [200, 200]);
});

function standingFixture(t, { pause, prepare, understand = createCommandUnderstanding(), projects = [] } = {}) {
  const store = createStore(":memory:");
  t.after(() => store.close());
  const access = createAccessPolicy({ store });
  let bindingId = "a".repeat(48);
  const inputs = [];
  const reads = {
    rows: () => [{ id: "gmail", state: "connected", bindingId, requiresQuery: false, requiresRange: true }],
    grant: access.readGrant,
    current: access.isCurrentRead,
    configured: source => access.reads().includes(source),
    projects: () => projects,
    folderBody: (fields, prompt) => buildFolderBody({ fields, prompt, home: "/Users/fixture" }),
    gcpBody: (fields, prompt) => buildGcpBody({ fields, prompt }),
  };
  const route = createVoiceRoute({ store, understand, secrets: { get: async () => TOKEN }, reads,
    paused: pause, businessAllowed: () => false,
    async prepare(body, pin) {
      inputs.push(body);
      const standingRead = prepare ? await prepare(body, pin) : pin;
      return { source: "direct", title: "Local read", input: { ...body, standingRead }, grant: false };
    } });
  const request = { socket: { remoteAddress: "127.0.0.1" }, headers: { authorization: "Bearer " + TOKEN }, method: "POST" };
  const send = (operation, body) => route.handle(request, "/api/voice/" + operation, async () => body);
  const say = (n, text) => send("command", { utteranceId: id(n), text, heardAt: Date.now(), device: "mac" });
  const preview = n => send("preview", { utteranceId: id(n) });
  const approve = (n, digest) => send("approve", { utteranceId: id(n), digest });
  return { route, access, inputs, store, say, preview, approve, relink: next => { bindingId = next; } };
}

test("spoken provider reads need the exact source and linked binding, use the local runner and recheck before approval", async t => {
  const f = standingFixture(t);
  const bindingId = "a".repeat(48);
  f.access.grantRead("drive", { bindingId });
  await f.say(1, "check my gmail");
  assert.equal((await f.preview(1))[1].kind, "review-only");
  assert.deepEqual(f.inputs, []);
  f.access.grantRead("gmail", { bindingId });
  const [, ran] = await f.preview(1);
  assert.deepEqual([ran.kind, ran.auto], ["local-safe", true]);
  assert.equal(f.inputs[0].runner, "local");
  assert.equal(f.inputs[0].connection.bindingId, bindingId);
  f.access.revokeRead("gmail", { bindingId });
  f.access.grantRead("gmail", { bindingId });
  assert.equal((await f.approve(1, ran.digest))[0], 409);
  f.relink("b".repeat(48));
  assert.equal((await f.preview(1))[1].kind, "review-only");
  assert.deepEqual(f.store.list().tasks, []);
});

test("a spoken folder read only queues its local selector under the files grant", async t => {
  const f = standingFixture(t);
  const prompt = "what is on my desktop";
  await f.say(2, prompt);
  assert.equal((await f.preview(2))[1].kind, "review-only");
  f.access.grantRead("files");
  const [, ran] = await f.preview(2);
  assert.deepEqual([ran.kind, ran.auto], ["local-safe", true]);
  assert.deepEqual(f.inputs, [{ mode: "source-read", runner: "local", prompt, read: { source: "files", path: "/Users/fixture/Desktop" } }]);
  const first = await f.approve(2, ran.digest);
  assert.equal(first[0], 200);
  assert.deepEqual(await f.approve(2, ran.digest), first);
  assert.equal(f.store.list().tasks.length, 1);
});

test("a spoken Google Cloud read requires the GCP grant and an eligible local account", async t => {
  let signedIn = true;
  const selection = { bindingId: "owner@example.invalid" };
  const f = standingFixture(t, { prepare(body) {
    assert.equal(body.read.source, "gcp");
    if (!signedIn) throw Object.assign(new Error("Sign in to GCP"), { status: 409 });
    return f.access.readGrant("gcp", selection);
  } });
  await f.say(3, "list my gcp projects");
  f.access.grantRead("gmail", { bindingId: "a".repeat(48) });
  assert.equal((await f.preview(3))[1].kind, "review-only");
  assert.deepEqual(f.inputs, []);
  f.access.grantRead("gcp", selection);
  const [, ran] = await f.preview(3);
  assert.deepEqual([ran.kind, ran.auto], ["local-safe", true]);
  assert.deepEqual(f.inputs[0].read, { source: "gcp", what: "projects" });
  signedIn = false;
  assert.equal((await f.preview(3))[1].kind, "review-only");
  assert.equal((await f.approve(3, ran.digest))[0], 409);
});

test("a pause during asynchronous source preparation cannot issue an approval", async t => {
  let paused = false;
  const { promise, resolve } = Promise.withResolvers();
  const f = standingFixture(t, { pause: () => paused, async prepare(_body, pin) { await promise; return pin; } });
  f.access.grantRead("files");
  await f.say(4, "what is on my desktop");
  const pending = f.preview(4);
  while (!f.inputs.length) await new Promise(resolve => setImmediate(resolve));
  paused = true;
  resolve();
  assert.equal((await pending)[0], 409);
  assert.deepEqual(f.store.list().tasks, []);
});

test("a spoken project name attaches that project to the chat task; an ambiguous word attaches none", async t => {
  const projects = [{ id: id(901), name: "CabRoach", relevantPeople: "" }, { id: id(902), name: "ReelMind Report", relevantPeople: "" }, { id: id(903), name: "School Report", relevantPeople: "" }];
  const f = standingFixture(t, { projects });
  await f.say(40, "how is CabRoach doing this week");
  await f.preview(40);
  assert.equal(f.inputs.at(-1).projectProfileId, id(901));
  await f.say(41, "what is a good report format");
  await f.preview(41);
  assert.equal(f.inputs.at(-1).projectProfileId, undefined);
  assert.equal(f.inputs.at(-1).prompt, "what is a good report format");
});

test("a plain chat turn is flagged to be spoken and keeps the conversation open; a folder read is not", async t => {
  const f = standingFixture(t);
  await f.say(50, "how is the weather in general in bangalore in december");
  const [, chat] = await f.preview(50);
  assert.equal(chat.speak, true);
  assert.equal(chat.keepOpen, true);
  await f.say(51, "what is a good report format");
  const [, second] = await f.preview(51);
  assert.equal(second.speak, true);
});
