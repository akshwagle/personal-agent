import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMobileServer } from "../src/mobile-server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

// Raw HTTP, so the framing headers are seen as the Mac link's loopback fetch receives them.
function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: headers.body ? "POST" : "GET",
      headers: { ...headers.extra, ...(headers.body ? { "content-type": "application/json", origin: "https://agent.example.test" } : {}) } }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(headers.body);
  });
}

test("every mobile response states its exact length instead of being chunked", async t => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-length-")));
  const store = createStore(join(dataDir, "tasks.sqlite"));
  const worker = createWorker(store, async () => "unused", { dataDir });
  let handle;
  const server = createServer((req, res) => handle(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  [handle] = createMobileServer({ store, worker, origin: "https://agent.example.test", port }).listeners("request");
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); rmSync(dataDir, { recursive: true, force: true }); });

  const { code } = store.mobile.createPairing();
  const paired = await get(port, "/api/pair", { body: JSON.stringify({ code, name: "Length phone" }) });
  assert.equal(paired.status, 201);
  const { token } = JSON.parse(paired.body);
  const answers = [
    await get(port, "/"), // A page file.
    await get(port, "/api/today"), // An error without a device token.
    paired,
    await get(port, "/api/sync", { extra: { authorization: "Bearer " + token } }),
  ];
  for (const answer of answers) {
    assert.equal(answer.headers["transfer-encoding"], undefined);
    assert.equal(Number(answer.headers["content-length"]), answer.body.length);
  }
  assert.ok(answers[0].body.length > 1000 && answers[3].status === 200);
});
