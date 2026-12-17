import test from "node:test";
import assert from "node:assert/strict";
import { createMcpClient } from "../src/mcp-client.js";
import { startMcpFixture } from "./fixtures/mcp-fixture-server.js";

test("lists tools and returns text from a read tool", async t => {
  const fixture = await startMcpFixture();
  t.after(() => fixture.close());
  const client = createMcpClient({ fetch, getToken: () => "good" });
  assert.deepEqual((await client.listTools(fixture.url)).map(tool => tool.name), ["search_restaurants", "place_order"]);
  const out = await client.callReadOnly(fixture.url, "search_restaurants", { query: "biryani" });
  assert.equal(out.ok, true);
  assert.match(out.text, /Biryani House/);
});

test("a sign-in wall returns needsSignIn and never retries in a loop", async t => {
  const fixture = await startMcpFixture({ requireToken: true });
  t.after(() => fixture.close());
  const out = await createMcpClient({ fetch, getToken: () => "stale" }).callReadOnly(fixture.url, "search_restaurants", {});
  assert.deepEqual(out, { ok: false, needsSignIn: true });
  assert.deepEqual(fixture.calls, []);
});

test("an oversized reply is cut to 20000 characters", async t => {
  const fixture = await startMcpFixture({ hugeReply: true });
  t.after(() => fixture.close());
  const out = await createMcpClient({ fetch, getToken: () => "good" }).callReadOnly(fixture.url, "search_restaurants", {});
  assert.equal(out.text.length, 20000);
});

test("a write tool is refused before any request is made", async t => {
  const fixture = await startMcpFixture();
  t.after(() => fixture.close());
  let requests = 0;
  const counting = (...args) => { requests++; return fetch(...args); };
  const client = createMcpClient({ fetch: counting, getToken: () => "good" });
  for (const tool of ["place_order", "checkout", "delete_address", "update_cart"]) {
    const out = await client.callReadOnly(fixture.url, tool, {});
    assert.equal(out.ok, false, tool);
  }
  assert.equal(requests, 0);
  assert.deepEqual(fixture.calls, []);
});

test("a dead service gives a plain error, not a throw", async () => {
  const out = await createMcpClient({ fetch, getToken: () => "good" }).callReadOnly("http://127.0.0.1:9/", "search_x", {});
  assert.equal(out.ok, false);
  assert.ok(out.error);
});
