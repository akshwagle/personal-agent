import assert from "node:assert/strict";
import test from "node:test";
import { createRelay } from "../src/relay.js";

test("a browser on another origin can pass the relay's preflight and read its answers, with no cookies involved", async t => {
  const server = await createRelay().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/v1/m/${"p".repeat(22)}/to-laptop`;
  const preflight = await fetch(base, { method: "OPTIONS", headers: { origin: "https://phone.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.match(preflight.headers.get("access-control-allow-headers"), /authorization/);
  assert.match(preflight.headers.get("access-control-allow-methods"), /POST/);
  const refused = await fetch(base, { headers: { origin: "https://phone.example" } });
  assert.equal(refused.status, 401, "CORS never replaces the token check");
  assert.equal(refused.headers.get("access-control-allow-origin"), "*", "a browser must be able to read the refusal");
  assert.equal(refused.headers.get("access-control-allow-credentials"), null);
});
