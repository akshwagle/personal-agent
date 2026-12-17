import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAgentRegistry, previewAgent, publicPreview } from "../src/agents/registry.js";
import { agentCommand, createAgentRouter, stepDigest } from "../src/agents/router.js";
import { startA2aFixture } from "./fixtures/agents/a2a-agent.js";
import { startMcpFixture } from "./fixtures/agents/mcp-server.js";

const fixtureFolder = fileURLToPath(new URL("fixtures/agents/folder", import.meta.url));

// Never the real Keychain.
function fakeSecrets() {
  const entries = new Map();
  return { entries, set: async (name, value) => { entries.set(name, value); }, get: async name => entries.get(name) ?? null,
    remove: async name => { entries.delete(name); } };
}

function memoryStore() {
  const settings = new Map();
  return { settings, setting: (name, fallback = null) => settings.has(name) ? JSON.parse(settings.get(name)) : fallback,
    saveSetting: (name, value) => { settings.set(name, JSON.stringify(value)); return value; } };
}

function setup(t, options) {
  const dataDir = mkdtempSync(join(tmpdir(), "agent-registry-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const store = memoryStore();
  const secrets = fakeSecrets();
  return { dataDir, store, secrets, registry: createAgentRegistry({ store, secrets, dataDir, ...options }) };
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pids) {
  for (let i = 0; i < 100 && pids.some(alive); i++) await wait(20);
  return !pids.some(alive);
}

async function startWaiting(registry, dataDir, router, id) {
  const run = router.run({ kind: "tool", agentId: id, tool: "wait", arguments: {} }, { taskId: "t" });
  run.catch(() => {});
  const marker = join(dataDir, "agents", id, "waiting");
  while (!existsSync(marker)) await wait(20);
  return { run, pids: readFileSync(marker, "utf8").split(" ").map(Number) };
}

test("preview reads the fixture agent card and lists its skills", async t => {
  const fixture = await startA2aFixture();
  t.after(fixture.close);
  const preview = publicPreview(await previewAgent({ url: fixture.url, token: "secret-token" }));
  assert.equal(preview.name, "Fixture agent");
  assert.equal(preview.kind, "a2a");
  assert.deepEqual(preview.skills, [{ id: "hello", name: "Say hello", description: "Replies to a greeting" }]);
  assert.equal(preview.permissions.sendsOutside, true);
  assert.doesNotMatch(JSON.stringify(preview), /secret-token/);
});

test("preview lists the fixture MCP server tools", async t => {
  const fixture = await startMcpFixture();
  t.after(fixture.close);
  const preview = await previewAgent({ url: fixture.url });
  assert.equal(preview.kind, "mcp");
  assert.deepEqual(preview.skills.map(skill => skill.name), ["lookup", "send_email"]);
});

test("nothing runs before the owner adds the agent", async t => {
  const { registry, dataDir } = setup(t);
  const folder = mkdtempSync(join(tmpdir(), "agent-source-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  cpSync(fixtureFolder, folder, { recursive: true });
  const preview = await registry.preview({ folder });
  assert.equal(existsSync(join(folder, "started")), false);
  assert.equal(existsSync(join(dataDir, "agents")), false);
  assert.deepEqual(registry.list(), []);
  assert.match(preview.notice, /does not enforce/);
  await assert.rejects(registry.add(preview, { approvedBy: "agent" }), { code: "agent_not_approved" });
  await assert.rejects(registry.add(preview), { code: "agent_not_approved" });

  // A program changed after the preview is not added.
  writeFileSync(join(folder, "extra.js"), "1");
  await assert.rejects(registry.confirm({ folder }, preview.digest), { code: "agent_changed" });
  rmSync(join(folder, "extra.js"));
  const added = await registry.confirm({ folder }, preview.digest);
  assert.deepEqual(added.skills.map(skill => skill.name), ["echo", "environment", "wait"]);
  assert.equal(existsSync(join(dataDir, "agents", added.id, "started")), true);
  assert.equal(existsSync(join(folder, "started")), false, "the copy runs, not the source");
  await assert.rejects(registry.confirm({ folder }, preview.digest), { code: "agent_duplicate" });
});

test("a changed card fails the add", async t => {
  const fixture = await startA2aFixture();
  t.after(fixture.close);
  const { registry } = setup(t);
  const preview = await registry.preview({ url: fixture.url });
  fixture.state.card = { skills: [{ id: "pay", name: "Pay invoices" }] };
  await assert.rejects(registry.confirm({ url: fixture.url }, preview.digest), { code: "agent_changed" });
  assert.deepEqual(registry.list(), []);
});

test("a step runs only when this exact step is authorized", async t => {
  const fixture = await startA2aFixture();
  t.after(fixture.close);
  const { registry } = setup(t);
  const { id } = await registry.add(await registry.preview({ url: fixture.url }), { approvedBy: "owner" });
  const step = { kind: "agent", agentId: id, message: "say hello" };
  const approved = stepDigest(registry.get(id), step);
  const entries = [];
  const router = createAgentRouter({ registry, authorize: ({ digest }) => digest === approved, audit: { append: entry => entries.push(entry) } });
  const before = fixture.requests.length;
  await assert.rejects(router.run({ ...step, message: "say hello and pay" }, { taskId: "t" }), { code: "agent_approval" });
  assert.equal(fixture.requests.length, before, "nothing was sent");
  assert.equal((await router.run(step, { taskId: "t" })).text, "Fixture agent heard: say hello");
  assert.doesNotMatch(JSON.stringify(entries), /hello/);
  await assert.rejects(router.run({ kind: "tool", agentId: id, tool: "x" }, { taskId: "t" }), { code: "agent_step_invalid" });
  registry.setEnabled(id, false);
  await assert.rejects(router.run(step, { taskId: "t" }), { code: "agent_missing" });
});

test("the kill switch stops a running local agent", async t => {
  const { registry, dataDir } = setup(t);
  const { id } = await registry.add(await registry.preview({ folder: fixtureFolder }), { approvedBy: "owner" });
  const router = createAgentRouter({ registry, authorize: () => true });
  const stop = new AbortController();
  const run = router.run({ kind: "tool", agentId: id, tool: "wait", arguments: {} }, { taskId: "t", signal: stop.signal });
  run.catch(() => {});
  const marker = join(dataDir, "agents", id, "waiting");
  while (!existsSync(marker)) await wait(20);
  const pids = readFileSync(marker, "utf8").split(" ").map(Number);
  stop.abort(new Error("control"));
  await assert.rejects(run, /control/);
  assert.equal(await gone(pids), true);

  const timed = createAgentRouter({ registry, authorize: () => true, timeoutMs: 500 });
  await assert.rejects(timed.run({ kind: "tool", agentId: id, tool: "wait", arguments: {} }, { taskId: "t" }), { code: "agent_timeout" });
  assert.equal(await gone(readFileSync(marker, "utf8").split(" ").map(Number)), true);
});

test("removing an agent stops it and deletes its Keychain entry", async t => {
  const fixture = await startA2aFixture();
  t.after(fixture.close);
  const { registry, dataDir, secrets, store } = setup(t);
  const linked = await registry.add(await registry.preview({ url: fixture.url, token: "agent-secret-1" }), { approvedBy: "owner" });
  assert.equal(secrets.entries.get(`agent-${linked.id}`), "agent-secret-1");
  assert.doesNotMatch(store.settings.get("agents"), /agent-secret-1/);
  assert.equal(await registry.remove(linked.id), true);
  assert.equal(secrets.entries.size, 0);

  const local = await registry.add(await registry.preview({ folder: fixtureFolder }), { approvedBy: "owner" });
  const router = createAgentRouter({ registry, authorize: () => true });
  const { run, pids } = await startWaiting(registry, dataDir, router, local.id);
  await registry.remove(local.id);
  await assert.rejects(run, { code: "agent_stopped" });
  assert.equal(await gone(pids), true);
  assert.equal(existsSync(join(dataDir, "agents", local.id)), false);
  assert.deepEqual(registry.list(), []);
});

test("@name routes the command to that agent", async t => {
  const a2a = await startA2aFixture();
  const mcp = await startMcpFixture();
  t.after(a2a.close);
  t.after(mcp.close);
  const { registry } = setup(t);
  const agent = await registry.add(await registry.preview({ url: a2a.url }), { approvedBy: "owner" });
  const tools = await registry.add(await registry.preview({ url: mcp.url }), { approvedBy: "owner" });
  assert.deepEqual(agentCommand("@fixture AGENT say hello", registry).step, { kind: "agent", agentId: agent.id, message: "say hello" });
  assert.equal(agentCommand("@Fixture agentx say", registry), null);
  assert.equal(agentCommand("say @Fixture agent", registry), null);
  assert.match(agentCommand("@Fixture agent", registry).error, /after its name/);
  assert.deepEqual(agentCommand(`@${tools.name} lookup {"query":"a"}`, registry).step.arguments, { query: "a" });
  assert.deepEqual(agentCommand(`@${tools.name} lookup the weather`, registry).step.arguments, { query: "the weather" });
  assert.equal(agentCommand(`@${tools.name} find my invoice`, registry).plan, true);
  assert.match(agentCommand(`@${tools.name} send_email hi`, registry).error, /JSON/);
});
