import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { phoneFileChunkBytes, phoneFileMaxBytes } from "../src/phone-file-transfer.js";
import { createMobileServer } from "../src/mobile-server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const origin = "https://appassets.androidplatform.net";
const base = "/api/phone-transfers";
const sha = value => createHash("sha256").update(value).digest("hex");

function fixture(t) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "phone-file-import-")));
  const filename = join(dataDir, "worker.sqlite");
  let store;
  let worker;
  let handler;
  function reopen() {
    store?.close();
    store = createStore(filename);
    worker = createWorker(store, () => assert.fail("An imported file must stay in the private workspace."), { dataDir });
    [handler] = createMobileServer({ store, worker, origin, port: 4211 }).listeners("request");
  }
  reopen();
  t.after(() => { store.close(); rmSync(dataDir, { force: true, recursive: true }); });
  return {
    reopen, dataDir,
    get store() { return store; },
    tick: () => worker.tick(),
    pair: name => store.mobile.pair(store.mobile.createPairing().code, name),
    async send(method, url, token, body) {
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
      const request = Object.assign(Readable.from(chunks), { method, url, headers: { host: "127.0.0.1:4211", origin,
        ...(token ? { authorization: "Bearer " + token } : {}), ...(chunks.length ? { "content-type": "application/json" } : {}) } });
      const response = { writeHead(status) { this.status = status; }, end(raw) { this.body = JSON.parse(String(raw)); } };
      await handler(request, response);
      return response;
    },
  };
}

test("a 50 MiB upload resumes through the paired API and produces one checked Mac receipt", async t => {
  const app = fixture(t);
  const phone = app.pair("Fixture phone");
  const other = app.pair("Another fixture phone");
  const chunks = Array.from({ length: Math.ceil(phoneFileMaxBytes / phoneFileChunkBytes) }, (_, index) =>
    Buffer.alloc(Math.min(phoneFileChunkBytes, phoneFileMaxBytes - index * phoneFileChunkBytes), index & 255));
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  const file = { transferId: randomUUID(), name: "fixture.bin", bytes: phoneFileMaxBytes, sha256: hash.digest("hex") };
  const path = `${base}/${file.transferId}`;
  const send = (method, url, body) => app.send(method, url, phone.token, body);
  assert.equal((await app.send("POST", base, null, file)).status, 401);
  assert.equal((await send("POST", base, file)).body.received, 0);
  assert.equal((await app.send("GET", path, other.token)).status, 404);
  assert.equal((await send("POST", path + "/finalize", {})).status, 409);
  for (const [index, chunk] of chunks.entries()) {
    const offset = index * phoneFileChunkBytes;
    const body = { offset, content: chunk.toString("base64") };
    const result = await send("POST", path + "/chunk", body);
    assert.equal(result.status, 200);
    assert.equal(result.body.received, offset + chunk.length);
    if (index === 40) {
      app.reopen();
      assert.equal((await send("POST", base, file)).body.received, offset + chunk.length);
      assert.deepEqual((await send("POST", path + "/chunk", body)).body, result.body);
    }
  }
  const first = (await send("POST", path + "/finalize", {})).body;
  assert.equal(first.state, "queued");
  app.reopen();
  assert.deepEqual((await send("POST", path + "/finalize", {})).body, first);
  assert.equal(app.store.list().tasks.length, 1);
  await app.tick();
  const mac = app.store.detail(first.taskId);
  const android = (await send("GET", `/api/tasks/${first.taskId}`)).body;
  const receivedFile = join(app.dataDir, "workspaces", first.taskId, file.name);
  assert.equal(mac.state, "completed");
  assert.equal(android.id, mac.id);
  assert.deepEqual(android.result.fileImport, { name: file.name, bytes: file.bytes, sha256: file.sha256 });
  assert.equal(statSync(receivedFile).size, file.bytes);
  const checked = createHash("sha256");
  for await (const chunk of createReadStream(receivedFile)) checked.update(chunk);
  assert.equal(checked.digest("hex"), file.sha256);
  assert.equal(app.store.phoneTransfers.current(mac.id), false, "Completed work has released its staged bytes.");
  assert.equal((await app.send("GET", `/api/tasks/${mac.id}`, other.token)).status, 404);
});

test("device revocation before import invalidates both the uploaded bytes and the phone receipt", async t => {
  const app = fixture(t);
  const phone = app.pair("Revoking fixture");
  const content = Buffer.from("a private fixture");
  const file = { transferId: randomUUID(), name: "revoked.txt", bytes: content.length, sha256: sha(content) };
  const path = `${base}/${file.transferId}`;
  const send = (method, url, body) => app.send(method, url, phone.token, body);
  assert.equal((await send("POST", base, file)).status, 200);
  assert.equal((await send("POST", path + "/chunk", { offset: 0, content: content.toString("base64") })).status, 200);
  const { taskId } = (await send("POST", path + "/finalize", {})).body;
  assert.equal(app.store.mobile.revoke(phone.deviceId), true);
  await app.tick();
  assert.equal(app.store.phoneTransfers.current(taskId), false);
  assert.equal(existsSync(join(app.dataDir, "workspaces", taskId, file.name)), false);
  assert.equal((await send("GET", `/api/tasks/${taskId}`)).status, 401);
});
