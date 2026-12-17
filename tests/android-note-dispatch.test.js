import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createAgentServer } from "../src/server.js";
import { createMobileServer } from "../src/mobile-server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

function fixture(t) {
  let time = Date.now();
  const directory = mkdtempSync(join(tmpdir(), "android-note-"));
  let store;
  let handleMac;
  let handlePhone;
  let worker;
  const http = "127.0.0.1:4191";
  const mobile = "127.0.0.1:4192";
  const origin = "https://appassets.androidplatform.net";
  function reopen() {
    store?.close();
    store = createStore(join(directory, "tasks.sqlite"), () => time);
    worker = createWorker(store, () => assert.fail("Android notes must only run on the selected phone."), { dataDir: directory });
    const server = createAgentServer({ store, worker, dataDir: directory });
    server.address = () => ({ port: 4191 });
    [handleMac] = server.listeners("request");
    [handlePhone] = createMobileServer({ store, worker, origin, port: 4192 }).listeners("request");
  }
  async function send(handler, { method, url, headers, body }) {
    const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url,
      headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) } });
    const response = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end(raw) {
      if (this.headers?.["Content-Type"]?.startsWith("application/json")) this.body = JSON.parse(String(raw));
    } };
    await handler(request, response);
    return response;
  }
  reopen();
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    reopen, advance: milliseconds => { time += milliseconds; }, get store() { return store; }, tick: () => worker.tick(),
    pair: name => store.mobile.pair(store.mobile.createPairing().code, name),
    async mac(body, authenticated = true) {
      const headers = { host: http, origin: `http://${http}` };
      if (authenticated) {
        const response = await send(handleMac, { method: "GET", url: "/", headers });
        headers.cookie = response.headers["Set-Cookie"].split(";")[0];
      }
      return send(handleMac, { method: "POST", url: "/api/mobile/android-notes", body, headers });
    },
    phone(token, url, body) {
      return send(handlePhone, { method: body === undefined ? "GET" : "POST", url, body, headers: { host: mobile, origin,
        authorization: "Bearer " + token } });
    },
  };
}

test("an Android note has one shared receipt, fences another device, and replays without a new effect", async t => {
  const app = fixture(t);
  const first = app.pair("Android fixture");
  const second = app.pair("Other phone");
  const note = { requestId: randomUUID(), deviceId: first.deviceId, title: "Fixture note 🧩", text: "Exact private fixture\nDetails go here.", approved: true };
  assert.equal((await app.mac(note, false)).status, 401);
  assert.equal((await app.mac({ ...note, approved: false })).status, 400);
  const intake = await app.mac(note);
  assert.equal(intake.status, 201);
  const { taskId } = intake.body;
  assert.equal((await app.mac(note)).body.taskId, taskId);
  assert.equal((await app.mac({ ...note, text: "changed" })).status, 409);
  assert.equal(app.store.detail(taskId).reason, "android_note_waiting");
  await app.tick();
  assert.equal(app.store.detail(taskId).state, "blocked");
  assert.deepEqual((await app.phone(first.token, "/api/android-notes")).body.notes, [{ taskId, title: note.title }]);
  assert.deepEqual((await app.phone(second.token, "/api/android-notes")).body.notes, []);
  const path = `/api/android-notes/${taskId}`;
  assert.equal((await app.phone(second.token, path + "/claim", {})).status, 404);
  const claim = (await app.phone(first.token, path + "/claim", {})).body;
  const digest = createHash("sha256").update(JSON.stringify([taskId, note.deviceId, note.title, note.text])).digest("hex");
  assert.deepEqual([claim.deviceId, claim.title, claim.text, claim.digest], [first.deviceId, note.title, note.text, digest]);
  assert.equal((await app.phone(first.token, path + "/claim", {})).body.lease, claim.lease);
  app.reopen();
  app.advance(46_000);
  assert.equal((await app.phone(first.token, path + "/ack", { lease: claim.lease, digest, saved: true })).status, 404);
  const renewed = (await app.phone(first.token, path + "/claim", {})).body;
  assert.notEqual(renewed.lease, claim.lease);
  assert.equal(renewed.digest, digest);
  const ack = { lease: renewed.lease, digest, saved: true };
  assert.equal((await app.phone(first.token, path + "/ack", { ...ack, digest: "b".repeat(64) })).status, 404);
  assert.deepEqual((await app.phone(first.token, path + "/ack", ack)).body, { taskId, created: true });
  app.reopen();
  assert.deepEqual((await app.phone(first.token, path + "/ack", ack)).body, { taskId, created: false });
  const mac = app.store.detail(taskId);
  const phone = (await app.phone(first.token, `/api/tasks/${taskId}`)).body;
  assert.equal(mac.state, "completed");
  assert.deepEqual(phone.result.androidNote, { title: note.title, digest });
  assert.equal(JSON.stringify(phone).includes(note.text), false);
  assert.equal(mac.timeline.filter(event => event.kind === "completed").length, 1);
});

test("stop or revoke prevents future Android note claims and preserves the effect uncertainty", async t => {
  const app = fixture(t);
  const first = app.pair("Android fixture");
  const input = { requestId: randomUUID(), deviceId: first.deviceId, title: "Fixture", text: "A checked note", approved: true };
  const { taskId } = (await app.mac(input)).body;
  const path = `/api/android-notes/${taskId}`;
  app.store.saveSetting("safety:stopped", { reason: "Stopped" });
  assert.equal((await app.phone(first.token, path + "/claim", {})).status, 409);
  app.store.saveSetting("safety:stopped", null);
  const { lease, digest } = (await app.phone(first.token, path + "/claim", {})).body;
  assert.equal(app.store.revoke(taskId), true);
  assert.equal((await app.phone(first.token, path + "/ack", { lease, digest, saved: true })).status, 404);
  assert.match(app.store.detail(taskId).result.text, /may already have saved/);
  assert.equal(app.store.detail(taskId).result.verified, undefined);
  assert.equal(app.store.mobile.revoke(first.deviceId), true);
  assert.equal((await app.phone(first.token, "/api/android-notes")).status, 401);
});
