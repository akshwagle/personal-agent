import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createMcpClient } from "../src/agents/mcp-client.js";
import { startMcpFixture } from "./fixtures/agents/mcp-server.js";

const mcp = createMcpClient();
const program = fileURLToPath(new URL("fixtures/agents/folder/server.mjs", import.meta.url));

for (const legacy of [false, true]) {
  test(`lists and calls tools on a ${legacy ? "legacy" : "2026-07-28"} server`, async t => {
    const fixture = await startMcpFixture({ legacy });
    t.after(fixture.close);
    const tools = await mcp.listTools({ url: fixture.url });
    assert.deepEqual(tools.map(tool => tool.name), ["lookup", "send_email"]);
    assert.equal(tools[0].annotations, undefined, "hints are not read");
    const result = await mcp.callTool({ url: fixture.url, token: "tok-2" }, "lookup", { query: "x" });
    assert.equal(result.text, 'lookup got {"query":"x"}');
    assert.equal(fixture.requests.at(-1).headers.authorization, "Bearer tok-2");
  });
}

test("tools with bad names or header mirroring are left out", async t => {
  const fixture = await startMcpFixture();
  t.after(fixture.close);
  fixture.state.tools = [{ name: "ok" }, { name: "bad name" }, { name: "../x" },
    { name: "mirrored", inputSchema: { type: "object", properties: { a: { type: "string", "x-mcp-header": "A" } } } }];
  assert.deepEqual((await mcp.listTools({ url: fixture.url })).map(tool => tool.name), ["ok"]);
});

test("a local program gets only the given environment and its whole group is killed on abort", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-stdio-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const target = { command: [process.execPath, program], cwd, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: cwd } };
  const seen = JSON.parse((await mcp.callTool(target, "environment", {})).text);
  assert.deepEqual(seen.env.filter(name => name !== "__CF_USER_TEXT_ENCODING"), ["HOME", "PATH"]);
  assert.equal((await mcp.callTool(target, "echo", { text: "hi" })).text, "echo: hi");

  const stop = new AbortController();
  const call = mcp.callTool(target, "wait", {}, { signal: stop.signal });
  const marker = join(cwd, "waiting");
  while (!existsSync(marker)) await wait(20);
  const pids = readFileSync(marker, "utf8").split(" ").map(Number);
  stop.abort(new Error("stopped"));
  await assert.rejects(call, /stopped/);
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 100 && pids.some(alive); i++) await wait(20);
  assert.deepEqual(pids.filter(alive), [], "the program and its child are gone");
});

test("a program that cannot start or writes noise is reported", async () => {
  await assert.rejects(mcp.listTools({ command: ["/nonexistent"], cwd: tmpdir(), env: {} }), { code: "agent_start" });
  await assert.rejects(mcp.listTools({ command: [process.execPath, "-e", "console.log('hi')"], cwd: tmpdir(), env: {} }), { code: "agent_protocol" });
});
