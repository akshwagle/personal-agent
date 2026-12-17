import assert from "node:assert/strict";
import test from "node:test";
import { createA2aClient } from "../src/agents/a2a-client.js";
import { agentUrl } from "../src/agents/http.js";
import { startA2aFixture } from "./fixtures/agents/a2a-agent.js";

const a2a = createA2aClient({ pollMs: 5 });

test("only https, or http on this Mac, is accepted", () => {
  for (const url of ["https://agent.example/x", "http://127.0.0.1:9/", "http://localhost:9", "http://[::1]:9"]) agentUrl(url);
  for (const url of ["http://agent.example", "http://127.0.0.1.example", "file:///etc/passwd", "https://u:p@agent.example", "nope"]) {
    assert.throws(() => agentUrl(url), { code: "agent_url" }, url);
  }
});

test("reads the card, sends a message with only its own headers, and polls a task", async t => {
  const fixture = await startA2aFixture();
  t.after(fixture.close);
  const card = await a2a.card(fixture.url);
  assert.equal(card.endpoint, `${fixture.url}/rpc`);
  assert.equal(card.skills[0].name, "Say hello");
  assert.deepEqual(await a2a.send({ ...card, token: "tok-1" }, "say hello"), { text: "Fixture agent heard: say hello", artifacts: [] });
  const sent = fixture.requests.at(-1);
  assert.equal(sent.headers["a2a-version"], "1.0");
  assert.equal(sent.headers.authorization, "Bearer tok-1");
  assert.equal(sent.headers.cookie, undefined);
  assert.equal(sent.body.method, "SendMessage");

  const slow = await startA2aFixture({ task: true });
  t.after(slow.close);
  const done = await a2a.send(await a2a.card(slow.url), "go");
  assert.equal(done.text, "done");
  assert.deepEqual(done.artifacts.map(item => item.name), ["out.csv"]);
});

test("a redirect or a card that points elsewhere is refused", async t => {
  const fixture = await startA2aFixture({ card: { supportedInterfaces: [{ url: "https://elsewhere.example/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" }] } });
  t.after(fixture.close);
  await assert.rejects(a2a.card(fixture.url), { code: "agent_origin" });
  fixture.state.redirect = "https://elsewhere.example/";
  await assert.rejects(a2a.card(fixture.url), { code: "agent_redirect" });
});

test("a send is stopped by its signal", async t => {
  const fixture = await startA2aFixture({ delayMs: 30_000 });
  t.after(fixture.close);
  const card = await a2a.card(fixture.url);
  await assert.rejects(a2a.send(card, "hi", { signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
});
