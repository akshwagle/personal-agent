import test from "node:test";
import assert from "node:assert/strict";
import { describeMachine, recommendLocalModel, pickInstalledModel, createModelUnloader } from "../src/hardware.js";
import { createModelRouter, createOpenAiCompatible, createOllamaProvider, routeOrder, RouterError } from "../src/model-router.js";
import { createKeychainSecrets, redactSecrets } from "../src/secrets.js";

const fake = (kind, { ready = true, fail, costsMoney = false, text = kind } = {}) => ({
  id: kind, kind, costsMoney, available: async () => ready,
  run: async () => { if (fail) throw fail; return text; },
});

test("an 8 GB laptop gets the small local model and a speed note only when it matters", () => {
  const eight = recommendLocalModel({ ramGb: 8 });
  assert.equal(eight.tier, "small");
  assert.ok(eight.approxGb <= 2);
  assert.equal(recommendLocalModel({ ramGb: 4 }).tier, "none");
  assert.equal(recommendLocalModel({ ramGb: 16 }).tier, "medium");
  assert.match(recommendLocalModel({ ramGb: 16 }).speedNote, /slow/);
  assert.equal(recommendLocalModel({ ramGb: 16, gpu: true }).speedNote, "");
  assert.equal(recommendLocalModel({ ramGb: 32 }).tier, "large");
  assert.throws(() => recommendLocalModel({ ramGb: -1 }), TypeError);
});

test("machine details come from the system and the installed model is picked by size", () => {
  const info = describeMachine({ totalmem: () => 8 * 2 ** 30, freemem: () => 3 * 2 ** 30, cpus: () => [1, 2, 3, 4], arch: () => "arm64", platform: () => "darwin" });
  assert.deepEqual([info.ramGb, info.freeGb, info.cores], [8, 3, 4]);
  const models = [{ name: "big", sizeBytes: 5 * 2 ** 30 }, { name: "tiny", sizeBytes: 1.5 * 2 ** 30 }, { name: "mid", sizeBytes: 2.2 * 2 ** 30 }];
  assert.equal(pickInstalledModel(models, recommendLocalModel({ ramGb: 8 })), "mid");
  assert.equal(pickInstalledModel(models, recommendLocalModel({ ramGb: 4 })), null);
});

test("the model is unloaded after it is idle and at once under memory pressure", () => {
  const timers = []; let unloads = 0;
  const unloader = createModelUnloader({ unload: () => { unloads += 1; }, idleMs: 100, setTimer: fn => { timers.push(fn); return {}; }, clearTimer: () => timers.pop() });
  unloader.used(); unloader.used();
  assert.equal(timers.length, 1);
  timers[0](); assert.equal(unloads, 1);
  unloader.used(); unloader.pressure(); assert.equal(unloads, 2);
});

test("simple commands try local first and hard ones try a key first", () => {
  assert.deepEqual(routeOrder(undefined, "simple"), ["local", "free-key", "own-key", "business"]);
  assert.deepEqual(routeOrder(undefined, "hard"), ["free-key", "own-key", "business", "local"]);
  assert.deepEqual(routeOrder(["local", "own-key"], "hard"), ["own-key", "local"]);
});

test("a fallback is reported, never silent, and a paid model needs approval", async () => {
  const switched = [];
  const router = createModelRouter({ providers: [fake("local", { fail: new Error("down") }), fake("free-key", { fail: new RouterError("rate_limited", "x") }), fake("own-key", { costsMoney: true })], onSwitch: event => switched.push(event) });
  await assert.rejects(router.run("hi"), error => error.code === "needs_approval" && error.provider === "own-key" && error.skipped.length === 2);
  const answer = await router.run("hi", { approvePaid: true });
  assert.equal(answer.provider, "own-key");
  assert.deepEqual(answer.skipped.map(item => item.reason), ["failed", "rate_limited"]);
  assert.equal(switched.length, 1);
});

test("no ready model gives a setup message and ready status is listed", async () => {
  const router = createModelRouter({ providers: [fake("local", { ready: false }), fake("free-key", { ready: false })] });
  await assert.rejects(router.run("hi"), error => error.code === "no_model");
  assert.deepEqual((await router.status()).map(item => item.ready), [false, false]);
});

test("an OpenAI-compatible provider sends the key only in the header and redacts it from errors", async () => {
  const calls = [];
  const ok = createOpenAiCompatible({ id: "g", kind: "free-key", baseUrl: "https://example.test/v1/", model: "m", getKey: async () => "AIzaSECRETSECRETSECRET1234",
    fetchFn: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "hello" } }] }) }; } });
  assert.equal(await ok.run("hi"), "hello");
  assert.equal(calls[0].url, "https://example.test/v1/chat/completions");
  assert.ok(!calls[0].init.body.includes("SECRET"));
  const limited = createOpenAiCompatible({ id: "g", kind: "free-key", baseUrl: "https://example.test", model: "m", getKey: async () => "k".repeat(20), fetchFn: async () => ({ ok: false, status: 429 }) });
  await assert.rejects(limited.run("hi"), error => error.code === "rate_limited");
  const noKey = createOpenAiCompatible({ id: "g", kind: "own-key", baseUrl: "https://example.test", model: "m", getKey: async () => null });
  assert.equal(await noKey.available(), false);
});

test("the local provider is unavailable without a model or a running server", async () => {
  assert.equal(await createOllamaProvider({ model: "" }).available(), false);
  assert.equal(await createOllamaProvider({ model: "m", fetchFn: async () => { throw new Error("refused"); } }).available(), false);
  const local = createOllamaProvider({ model: "m", fetchFn: async () => ({ ok: true, json: async () => ({ message: { content: "ok" } }) }) });
  assert.equal(await local.run("hi"), "ok");
});

test("keys go to the keychain over stdin and are redacted from text", async () => {
  const calls = [];
  const secrets = createKeychainSecrets({ exec: async (cmd, args, input) => { calls.push({ cmd, args, input }); return { code: 0, out: "stored-key\n" }; } });
  await secrets.set("gemini", "AIzaSECRETSECRETSECRET1234");
  assert.deepEqual(calls[0].args, ["-i"]);
  assert.ok(calls[0].input.includes("add-generic-password") && !calls[0].args.join(" ").includes("SECRET"));
  assert.equal(await secrets.get("gemini"), "stored-key");
  await assert.rejects(secrets.set("Bad Name", "abcdefgh"), TypeError);
  await assert.rejects(secrets.set("ok", 'a"b'), TypeError);
  assert.equal(redactSecrets("failed with AIzaSECRETSECRETSECRET1234 here"), "failed with [key] here");
  assert.equal(redactSecrets("token mysecretvalue1 x", ["mysecretvalue1"]), "token [key] x");
});
