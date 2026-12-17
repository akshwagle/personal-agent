import test from "node:test";
import assert from "node:assert/strict";
import { checkBaseUrl, createCloudRuntime } from "../src/cloud-runtime.js";

function harness({ fetchFn } = {}) {
  const settings = new Map(); const keys = new Map(); const log = [];
  const store = { setting: (name, fallback) => settings.has(name) ? structuredClone(settings.get(name)) : fallback, saveSetting: (name, value) => settings.set(name, structuredClone(value)) };
  const secrets = { get: async name => keys.get(name) ?? null, set: async (name, value) => keys.set(name, value), remove: async name => keys.delete(name) };
  const audit = { append: entry => log.push(entry) };
  const ok = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "hello" } }] }) });
  const runtime = createCloudRuntime({ store, secrets, audit, fetchFn: fetchFn ?? ok, machine: () => ({ ramGb: 8, freeGb: 3, cores: 8, arch: "arm64", platform: "darwin" }), now: () => 1000 });
  return { runtime, settings, keys, log };
}

test("only public https host names are accepted as a provider address", () => {
  assert.equal(checkBaseUrl("https://api.example.com/v1/"), "https://api.example.com/v1");
  for (const bad of ["http://api.example.com", "https://127.0.0.1", "https://192.168.1.4/v1", "https://localhost", "https://box.local", "https://user:pw@x.example.com", "https://x.example.com:8443", "https://x.example.com/?k=1", "nope", "https://x"])
    assert.throws(() => checkBaseUrl(bad), error => error.code === "bad_address", bad);
});

test("a provider is configured, approved once, used with a badge, then revoked", async () => {
  const { runtime, settings, keys, log } = harness();
  await runtime.configure({ id: "gemini", model: "some-model", key: "AIzaSECRETSECRETSECRET1234" });
  assert.equal(keys.get("model-gemini"), "AIzaSECRETSECRETSECRET1234");
  assert.ok(!JSON.stringify([...settings]).includes("SECRET"), "the key is never stored in settings");
  assert.equal(runtime.scope("gemini"), null);
  await assert.rejects(runtime.run("gemini", "hi"), error => error.code === "not_approved");
  await runtime.approve("gemini");
  assert.match(runtime.scope("gemini"), /^cloud:gemini:some-model:generativelanguage\.googleapis\.com$/);
  const result = await runtime.run("gemini", "hello there");
  assert.deepEqual(result.via, { provider: "gemini", label: "Google Gemini (free tier)", model: "some-model", leavesDevice: true });
  await runtime.revoke("gemini");
  assert.equal(runtime.scope("gemini"), null);
  await assert.rejects(runtime.run("gemini", "hi"), error => error.code === "not_approved");
  assert.deepEqual(log.map(entry => entry.action), ["model.configure", "model.approve", "model.run", "model.revoke"]);
  assert.ok(!JSON.stringify(log).includes("hello there") && !JSON.stringify(log).includes("SECRET"), "the audit log has no prompt text or key");
});

test("changing the model clears the approval, and keeping it keeps the approval", async () => {
  const { runtime } = harness();
  await runtime.configure({ id: "own", label: "My provider", baseUrl: "https://api.example.com/v1", model: "m1", key: "k".repeat(20) });
  await runtime.approve("own");
  await runtime.configure({ id: "own", baseUrl: "https://api.example.com/v1", model: "m1" });
  assert.ok(runtime.scope("own"));
  await runtime.configure({ id: "own", baseUrl: "https://api.example.com/v1", model: "m2" });
  assert.equal(runtime.scope("own"), null);
  await runtime.approve("own");
  await runtime.configure({ id: "own", baseUrl: "https://other.example.com/v1", model: "m2" });
  assert.equal(runtime.scope("own"), null);
});

test("setup mistakes get plain errors and a removed provider leaves no key", async () => {
  const { runtime, keys } = harness();
  await assert.rejects(runtime.configure({ id: "Bad Id", baseUrl: "https://x.example.com", model: "m", key: "k" }), error => error.code === "bad_id");
  await assert.rejects(runtime.configure({ id: "own", baseUrl: "https://x.example.com", model: "bad model!", key: "k" }), error => error.code === "bad_model");
  await assert.rejects(runtime.configure({ id: "own", baseUrl: "https://x.example.com", model: "m" }), error => error.code === "no_key");
  await assert.rejects(runtime.approve("own"), error => error.code === "unknown_provider");
  await runtime.configure({ id: "own", baseUrl: "https://x.example.com", model: "m", key: "k".repeat(20) });
  assert.equal(await runtime.remove("own"), true);
  assert.equal(keys.size, 0);
  assert.equal(await runtime.remove("own"), false);
});

test("provider failures become plain messages and are audited without detail", async () => {
  const limited = harness({ fetchFn: async () => ({ ok: false, status: 429 }) });
  await limited.runtime.configure({ id: "gemini", model: "m", key: "k".repeat(20) }); await limited.runtime.approve("gemini");
  await assert.rejects(limited.runtime.run("gemini", "hi"), error => error.code === "rate_limited" && /free allowance/.test(error.message));
  const broken = harness({ fetchFn: async () => ({ ok: false, status: 500 }) });
  await broken.runtime.configure({ id: "gemini", model: "m", key: "k".repeat(20) }); await broken.runtime.approve("gemini");
  await assert.rejects(broken.runtime.run("gemini", "hi"), error => error.code === "provider_error");
  assert.equal(broken.log.at(-1).action, "model.run.failed");
});

test("status lists providers without keys and recommends the local model for this machine", async () => {
  const { runtime } = harness();
  await runtime.configure({ id: "gemini", model: "m", key: "AIzaSECRETSECRETSECRET1234" });
  const status = await runtime.status();
  assert.deepEqual(status.providers.map(p => [p.id, p.hasKey, p.approved, p.ready]), [["gemini", true, false, false]]);
  assert.ok(!JSON.stringify(status).includes("SECRET"));
  assert.equal(status.localModel.tier, "small");
  assert.equal(status.presets[0].id, "gemini");
});

test("status reads the Keychain once per provider and again only after this process changes that key", async () => {
  const { runtime, keys } = harness();
  await runtime.configure({ id: "gemini", model: "some-model", key: "AIzaSECRETSECRETSECRET1234" });
  const original = keys.get.bind(keys);
  let reads = 0;
  keys.get = name => { if (name === "model-gemini") reads++; return original(name); };
  for (let i = 0; i < 5; i++) assert.equal((await runtime.status()).providers.find(item => item.id === "gemini").hasKey, true);
  assert.equal(reads, 1, "repeated phone refreshes do not start a Keychain process each time");
  await runtime.remove("gemini");
  assert.equal((await runtime.status()).providers.find(item => item.id === "gemini"), undefined);
});

test("a cloud approval revoked while reading the key cannot dispatch the task", async () => {
  let release;
  let dispatches = 0;
  const { runtime, keys } = harness({ fetchFn: async () => { dispatches += 1; } });
  await runtime.configure({ id: "gemini", model: "some-model", key: "fixture-only" });
  await runtime.approve("gemini");
  const original = keys.get.bind(keys);
  keys.get = name => new Promise(resolve => { release = () => resolve(original(name)); });
  const result = runtime.run("gemini", "fixture prompt");
  await runtime.revoke("gemini");
  release();
  await assert.rejects(result, error => error.code === "not_approved");
  assert.equal(dispatches, 0);
});
