import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentRegistry } from "../src/agents/registry.js";
import { createMobileServer } from "../src/mobile-server.js";
import { createStore } from "../src/store.js";
import { startA2aFixture } from "./fixtures/agents/a2a-agent.js";

const folder = fileURLToPath(new URL("fixtures/agents/folder", import.meta.url));

async function phone(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "agent-routes-"));
  const store = createStore(join(dataDir, "tasks.sqlite"));
  const registry = createAgentRegistry({ store, dataDir, secrets: { set: async () => {}, get: async () => null, remove: async () => {} } });
  const origin = "https://agent.example.ts.net";
  const [handler] = createMobileServer({ store, worker: { abort() {} }, agents: registry, origin, port: 4212 }).listeners("request");
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const call = async (url, { method = "GET", body, token, from = origin } = {}) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const input = Object.assign(Readable.from(chunks), { method, url, headers: { host: "agent.example.ts.net", ...(from ? { origin: from } : {}),
      ...(chunks.length ? { "content-type": "application/json" } : {}), ...(token ? { authorization: "Bearer " + token } : {}) } });
    const output = { writeHead(status) { this.status = status; }, end(raw) { this.data = JSON.parse(String(raw)); } };
    await handler(input, output);
    return output;
  };
  const pair = async () => (await call("/api/pair", { method: "POST", body: { code: store.mobile.createPairing().code, name: "Fixture" } })).data;
  return { store, registry, call, pair };
}

test("a paired phone adds by link only, bound to the preview, and cannot change a local agent", async t => {
  const fixture = await startA2aFixture();
  t.after(fixture.close);
  const { call, pair, registry, store } = await phone(t);
  assert.equal((await call("/api/agents")).status, 401);
  assert.equal((await call("/api/agents/preview", { method: "POST", body: { url: fixture.url } })).status, 401);
  const { token, deviceId } = await pair();
  assert.equal((await call("/api/agents/preview", { method: "POST", token, body: { folder } })).status, 403);
  const preview = (await call("/api/agents/preview", { method: "POST", token, body: { url: fixture.url } })).data;
  assert.equal(preview.name, "Fixture agent");
  assert.equal((await call("/api/agents", { method: "POST", token, body: { url: fixture.url } })).status, 400);
  assert.equal((await call("/api/agents", { method: "POST", token, body: { url: fixture.url, digest: "0".repeat(64) } })).status, 409);
  const added = await call("/api/agents", { method: "POST", token, body: { url: fixture.url, digest: preview.digest } });
  assert.equal(added.status, 201);
  assert.equal((await call("/api/agents", { token })).data.agents[0].enabled, true);
  assert.equal((await call(`/api/agents/${added.data.id}/enabled`, { method: "POST", token, body: { enabled: false } })).status, 200);
  await call(`/api/agents/${added.data.id}/enabled`, { method: "POST", token, body: { enabled: true } });

  const view = (await call("/api/commands/preview", { method: "POST", token,
    body: { requestId: "11111111-1111-4111-8111-111111111111", mode: "chat", runner: "business", prompt: "@Fixture agent say hello" } })).data;
  assert.equal(view.scope, "Send this message: say hello");
  assert.match(view.destination, /Fixture agent at http:\/\/127\.0\.0\.1/);

  const local = await registry.add(await registry.preview({ folder }), { approvedBy: "owner" });
  assert.equal((await call("/api/agents", { token })).data.agents[1].where, "On your Mac");
  assert.equal((await call(`/api/agents/${local.id}`, { method: "DELETE", token })).status, 403);
  assert.equal((await call(`/api/agents/${local.id}/enabled`, { method: "POST", token, body: { enabled: false } })).status, 403);
  assert.equal((await call(`/api/agents/${added.data.id}`, { method: "DELETE", token, from: "https://elsewhere.example" })).status, 403);
  assert.equal((await call(`/api/agents/${added.data.id}`, { method: "DELETE", token })).status, 200);

  store.mobile.revoke(deviceId);
  assert.equal((await call("/api/agents", { token })).status, 401);
});
