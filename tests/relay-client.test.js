import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createKillSwitch } from "../src/permissions.js";
import { createPairingOffer, parsePairingUri } from "../src/pairing.js";
import { deriveKey, generateIdentity } from "../src/e2e.js";
import { createRelay } from "../src/relay.js";
import { createPhoneEnd, createRelayLink } from "../src/relay-client.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const memory = () => { const map = new Map(); return { get: name => map.get(name), set: (name, value) => map.set(name, value), values: () => [...map.values()] }; };

async function pair(t, options = {}) {
  const server = await createRelay().listen(0);
  t.after(() => server.close());
  const relayUrl = `http://127.0.0.1:${server.address().port}`;
  const laptop = generateIdentity(); const phone = generateIdentity();
  const offer = createPairingOffer({ relayUrl, publicKey: laptop.publicKey });
  const scanned = parsePairingUri(offer.uri);
  const laptopKey = deriveKey(laptop.privateKey, phone.publicKey, scanned.pairId);
  const phoneKey = deriveKey(phone.privateKey, scanned.publicKey, scanned.pairId);
  assert.deepEqual(laptopKey, phoneKey);
  const handled = []; const audit = []; const kill = createKillSwitch();
  const common = { relayUrl: scanned.relayUrl, pairId: scanned.pairId, token: scanned.token };
  const state = options.state ?? memory();
  const newLink = overrides => createRelayLink({ ...common, key: laptopKey, state, kill, audit: { append: entry => audit.push(entry) },
    handleCommand: options.handle ?? (async command => { handled.push(command); return { state: "completed", text: "Done: " + command.text.length }; }), ...overrides });
  const link = newLink();
  const end = createPhoneEnd({ ...common, key: phoneKey, state: memory() });
  const messages = async direction => {
    const response = await fetch(`${relayUrl}/v1/m/${scanned.pairId}/${direction}?after=0`, { headers: { authorization: `Bearer ${scanned.token}` } });
    assert.equal(response.status, 200);
    return (await response.json()).messages;
  };
  return { link, newLink, end, handled, audit, kill, common, laptopKey, phoneKey, state, messages };
}

test("a command sent from the phone is run once on the laptop and the sealed reply comes back", async t => {
  const p = await pair(t);
  await p.end.send("cmd-1", "make a file note.txt saying hi");
  assert.equal(await p.link.poll(), 1);
  assert.deepEqual(p.handled, [{ id: "cmd-1", text: "make a file note.txt saying hi", source: "phone-relay" }]);
  assert.deepEqual(await p.end.replies(), [{ type: "result", id: "cmd-1", state: "completed", text: "Done: 30" }]);
  assert.equal(await p.link.poll(), 0, "The mailbox was cleared, so nothing runs twice.");
});

test("while the laptop is stopped, commands wait in the mailbox and run once it is resumed", async t => {
  const p = await pair(t);
  p.kill.engage();
  await p.end.send("cmd-2", "remind me to stretch");
  assert.equal(await p.link.poll(), 0);
  assert.equal(p.handled.length, 0);
  p.kill.release();
  assert.equal(await p.link.poll(), 1);
  assert.equal(p.handled[0].id, "cmd-2");
});

test("a duplicate id, a replayed message and a forged message never run", async t => {
  const p = await pair(t);
  await p.end.send("same", "first");
  await p.end.send("same", "again");
  assert.equal(await p.link.poll(), 1);
  assert.equal(p.handled.length, 1);
  // A message sealed with a different key is dropped and logged.
  const forged = memory(); forged.set("sendCounter", 10);
  const stranger = createPhoneEnd({ ...p.common, key: Buffer.alloc(32, 7), state: forged });
  await stranger.send("evil", "delete everything");
  assert.equal(await p.link.poll(), 0);
  assert.equal(p.handled.some(command => command.id === "evil"), false);
  assert.ok(p.audit.some(entry => entry.action === "relay_rejected" && entry.detail.reason === "bad_seal"));
  assert.ok(p.audit.some(entry => entry.action === "relay_rejected" && entry.detail.reason === "duplicate"));
});

test("a command that waited too long is answered as expired instead of running", async t => {
  const p = await pair(t);
  const aged = createRelayLink({ ...p.common, key: p.laptopKey, state: memory(), now: () => Date.now() + 25 * 3_600_000, handleCommand: async () => { throw new Error("must not run"); } });
  await p.end.send("old", "do something");
  assert.equal(await aged.poll(), 0);
  assert.equal((await p.end.replies())[0].state, "expired");
});

test("a failing command reports a plain failure and a restart keeps counters so nothing is reused", async t => {
  const state = memory();
  const p = await pair(t, { state, handle: async () => { throw new Error("secret internal detail"); } });
  await p.end.send("boom", "x");
  await p.link.poll();
  const [reply] = await p.end.replies();
  assert.equal(reply.state, "failed");
  assert.ok(!reply.text.includes("secret internal detail"));
  const restarted = createRelayLink({ ...p.common, key: p.laptopKey, state, handleCommand: async () => ({ state: "completed", text: "ok" }) });
  await p.end.send("after-restart", "y");
  assert.equal(await restarted.poll(), 1);
  assert.deepEqual((await p.messages("to-phone")).map(message => message.counter), [1, 2]);
});

test("a reply send failure retains the inbox command and restarts with the same encrypted reply", async t => {
  const p = await pair(t);
  const attempts = [];
  const fetchFn = async (url, options) => {
    if (options.method === "POST" && url.endsWith("/to-phone")) {
      attempts.push(options.body);
      if (attempts.length === 1) throw new Error("fixture connection was lost before POST");
    }
    return fetch(url, options);
  };
  await p.end.send("first", "private fixture command");
  await assert.rejects(p.newLink({ fetchFn }).poll(), /before POST/);
  assert.equal((await p.messages("to-laptop")).length, 1);
  assert.equal(p.handled.length, 1);
  assert.doesNotMatch(JSON.stringify(p.state.values()), /private fixture command|Done: /);

  assert.equal(await p.newLink({ fetchFn }).poll(), 1);
  assert.equal(p.handled.length, 1);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1], attempts[0]);
  assert.equal((await p.messages("to-laptop")).length, 0);
  assert.equal((await p.end.replies())[0].id, "first");
});

test("a lost reply receipt and a failed acknowledgment reconcile without posting or running again", async t => {
  const p = await pair(t);
  let posts = 0;
  let deletes = 0;
  const fetchFn = async (url, options) => {
    if (options.method === "POST" && url.endsWith("/to-phone")) {
      posts += 1;
      const response = await fetch(url, options);
      assert.equal(response.status, 201);
      await response.text();
      throw new Error("fixture accepted the reply before losing the connection");
    }
    if (options.method === "DELETE" && ++deletes === 1) throw new Error("fixture acknowledgment connection was lost");
    return fetch(url, options);
  };
  await p.end.send("one", "answer this once");
  await assert.rejects(p.newLink({ fetchFn }).poll(), /accepted the reply/);
  await assert.rejects(p.newLink({ fetchFn }).poll(), /acknowledgment connection/);
  assert.equal((await p.messages("to-laptop")).length, 1);
  assert.equal(await p.newLink({ fetchFn }).poll(), 0);
  assert.equal((await p.messages("to-laptop")).length, 0);
  assert.equal(posts, 1);
  assert.equal(deletes, 2);
  assert.equal(p.handled.length, 1);
  assert.equal((await p.end.replies()).length, 1);
});

test("pair rotation isolates progress, while an installed phone keeps its legacy outbound counter floor", async t => {
  const state = memory();
  state.set("lastSeq", 50);
  state.set("recvCounter", 75);
  state.set("sendCounter", 29);
  state.set("seen", ["same"]);
  const first = await pair(t, { state });
  await first.end.send("same", "first pair's command");
  assert.equal(await first.link.poll(), 1);
  assert.equal((await first.messages("to-phone"))[0].counter, 30);
  const replacement = await pair(t, { state });
  await replacement.end.send("same", "new pair's command");
  assert.equal(await replacement.link.poll(), 1);
  assert.equal(replacement.handled[0].text, "new pair's command");
  assert.equal((await replacement.end.replies())[0].id, "same");
  assert.equal(state.get("lastSeq"), 50, "An older installed client still owns the unscoped state.");
});

test("overlapping poll calls share one invocation and revocation fences late reply and acknowledgment", async t => {
  const p = await pair(t);
  let current = true;
  let requests = 0;
  let invocations = 0;
  const started = Promise.withResolvers();
  const outcome = Promise.withResolvers();
  const link = p.newLink({ isCurrent: () => current,
    fetchFn: (url, options) => { requests += 1; return fetch(url, options); },
    handleCommand: async (_command, context) => {
      invocations += 1;
      started.resolve(context);
      return outcome.promise;
    } });
  await p.end.send("once", "a slow question");
  const poll = link.poll();
  assert.equal(link.poll(), poll);
  const context = await started.promise;
  assert.equal(context.authorize(), true);
  current = false;
  assert.equal(context.authorize(), false);
  outcome.resolve({ state: "completed", text: "answer after revocation" });
  assert.equal(await poll, 0);
  assert.equal(await link.poll(), 0);
  assert.equal(requests, 1);
  assert.equal(invocations, 1);
  assert.equal((await p.messages("to-laptop")).length, 1);
  assert.equal((await p.end.replies()).length, 0);
});

test("closing a relay link aborts its current poll without consuming any command", async t => {
  const p = await pair(t);
  const link = p.newLink({ fetchFn: (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }) });
  await p.end.send("waiting", "leave this command in the mailbox");
  const started = link.poll();
  link.close();
  await assert.rejects(started, { name: "AbortError" });
  assert.equal(await link.poll(), 0);
  assert.equal((await p.messages("to-laptop")).length, 1);
  assert.equal(await p.link.poll(), 1);
});

test("interrupted non-idempotent handlers report uncertainty without running again", async t => {
  const p = await pair(t);
  let current = true;
  const oldLink = p.newLink({ isCurrent: () => current, handleCommand: async () => {
    current = false;
    return { state: "completed", text: "Lost local outcome" };
  } });
  await p.end.send("maybe-started", "interrupted fixture command");
  assert.equal(await oldLink.poll(), 0);
  assert.equal(await p.link.poll(), 0);
  assert.equal(p.handled.length, 0);
  assert.equal((await p.end.replies())[0].state, "unconfirmed");
});

test("a recoverable handler exception retains the encrypted command and its request identity", async t => {
  const p = await pair(t);
  const attempts = [];
  const handleCommand = async (_command, context) => {
    attempts.push([context.requestKey, context.recoverOnly]);
    if (attempts.length === 1) throw new Error("temporary private storage failure");
    return { state: "expired", text: "The saved request is too old to start now." };
  };
  await p.end.send("failed-then-recovered", "a private fixture question");
  await assert.rejects(p.newLink({ retryHandling: true, handleCommand }).poll(), { code: "relay_handler_retry" });
  assert.equal((await p.messages("to-laptop")).length, 1);
  assert.deepEqual(await p.end.replies(), []);
  const aged = p.newLink({ retryHandling: true, handleCommand, now: () => Date.now() + 25 * 3_600_000 });
  assert.equal(await aged.poll(), 1);
  assert.deepEqual(attempts, [[attempts[0][0], false], [attempts[0][0], true]]);
  assert.equal((await p.end.replies())[0].state, "expired");
});

test("an interrupted idempotent handler recovers one durable task and checked reply after reopening SQLite", async t => {
  const directory = mkdtempSync(join(tmpdir(), "personal-relay-journal-"));
  let store = createStore(join(directory, "relay.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const state = { get: id => store.setting(id, null), set: (id, value) => store.saveSetting(id, value) };
  const p = await pair(t, { state });
  const taskIds = [];
  let current = true;
  const enqueue = (text, { requestKey, authorize }) => {
    assert.ok(authorize());
    assert.match(requestKey, /^relay-v2:[a-f0-9]{64}$/);
    const { taskId } = store.enqueue({ source: "direct", key: requestKey, title: "Relay fixture", grant: { kind: "none", scope: "none" },
      input: { prompt: text, mode: "chat", runner: "ollama", allowExternal: false, attachments: [] } });
    taskIds.push(taskId);
    return taskId;
  };
  const interrupted = p.newLink({ retryHandling: true, isCurrent: () => current,
    handleCommand: async ({ text }, context) => {
      enqueue(text, context);
      current = false;
      return { state: "pending" };
    },
  });
  await p.end.send("stable-request", "a checked fixture reply");
  assert.equal(await interrupted.poll(), 0);
  assert.equal((await p.messages("to-laptop")).length, 1);
  store.close();
  store = createStore(join(directory, "relay.sqlite"));
  const worker = createWorker(store, async () => "checked reply", { dataDir: directory });
  const restarted = p.newLink({ retryHandling: true,
    handleCommand: async ({ text }, context) => {
      const taskId = enqueue(text, context);
      await worker.tick();
      const detail = store.detail(taskId);
      return { state: detail.state, text: detail.result.text };
    } });
  assert.equal(await restarted.poll(), 1);
  assert.deepEqual(taskIds, [taskIds[0], taskIds[0]]);
  assert.deepEqual((await p.end.replies()).map(item => [item.id, item.state, item.text]), [["stable-request", "completed", "checked reply"]]);
  assert.equal(await restarted.poll(), 0);
});
