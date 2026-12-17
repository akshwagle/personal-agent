import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import test from "node:test";
import { createPhoneFileTransfer, phoneFileChunkBytes, phoneFileMaxBytes, phoneFileName } from "../src/phone-file-transfer.js";

const size = phoneFileChunkBytes;
const idle = 24 * 60 * 60 * 1000;
const phone = "phone-1";
const secondPhone = "phone-2";
const hash = body => createHash("sha256").update(body).digest("hex");
const proposal = (content, fields = {}) => ({ transferId: randomUUID(), name: "Fixture.zip", bytes: content.length, sha256: hash(content), ...fields });
const status = code => ({ status: code });

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "phone-file-transfer-"));
  const filename = path.join(root, "transfer.sqlite");
  let db;
  let spool;
  let now = 2_000_000_000_000;
  const atomic = work => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  function reopen() {
    db?.close();
    db = new DatabaseSync(filename);
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS mobile_devices (id TEXT PRIMARY KEY, revoked INTEGER) STRICT;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, input TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS grants (task_id TEXT PRIMARY KEY REFERENCES tasks(id), revoked_at INTEGER) STRICT;`);
    const device = db.prepare("INSERT INTO mobile_devices(id) VALUES(?) ON CONFLICT DO NOTHING");
    for (const id of [phone, secondPhone, "phone-3"]) device.run(id);
    spool = createPhoneFileTransfer(db, {
      atomic, now: () => now,
      deviceCurrent: id => !!db.prepare("SELECT 1 FROM mobile_devices WHERE id=? AND revoked IS NULL").get(id),
      enqueue(input) {
        const taskId = randomUUID();
        db.prepare("INSERT INTO tasks(id,input,state,updated_at) VALUES(?,?,'queued',?)").run(taskId, JSON.stringify(input), now);
        db.prepare("INSERT INTO grants(task_id) VALUES(?)").run(taskId);
        return taskId;
      },
    });
  }
  t.after(() => { db?.close(); rmSync(root, { recursive: true, force: true }); });
  reopen();
  return {
    reopen, atomic, advance: ms => { now += ms; },
    get db() { return db; },
    get spool() { return spool; },
    state: (id, state) => db.prepare("UPDATE tasks SET state=?,updated_at=? WHERE id=?").run(state, now, id),
    revokeGrant: id => db.prepare("UPDATE grants SET revoked_at=? WHERE task_id=?").run(now, id),
    tasks: () => db.prepare("SELECT id,input FROM tasks").all().map(({ id, input }) => ({ id, input: JSON.parse(input) })),
    chunks: () => db.prepare("SELECT count(*) AS count FROM phone_file_chunks").get().count,
  };
}

test("a full 50 MiB file survives interruption and publishes one task with ordered, exact bytes", t => {
  const host = fixture(t);
  const chunk = offset => Buffer.alloc(Math.min(size, phoneFileMaxBytes - offset), (offset / size) % 251);
  const checksum = createHash("sha256");
  for (let offset = 0; offset < phoneFileMaxBytes; offset += size) checksum.update(chunk(offset));
  const selected = { transferId: randomUUID(), name: "Fixture 50 MiB.bin", bytes: phoneFileMaxBytes, sha256: checksum.digest("hex") };
  const { transferId } = selected;
  const initial = { ...selected, received: 0, state: "uploading", taskId: null };
  assert.deepEqual(host.spool.start(phone, selected), initial);
  assert.deepEqual(host.spool.start(phone, selected), initial);
  assert.throws(() => host.spool.finalize(phone, transferId), status(409));
  assert.throws(() => host.spool.append(phone, transferId, size, chunk(size)), status(409));
  assert.throws(() => host.spool.append(phone, transferId, 0, chunk(0).subarray(1)), status(400));
  host.spool.append(phone, transferId, 0, chunk(0));
  host.reopen();
  assert.equal(host.spool.status(phone, transferId).received, size);
  assert.equal(host.spool.append(phone, transferId, 0, chunk(0)).received, size);
  assert.throws(() => host.spool.append(phone, transferId, 0, chunk(size)), status(409));
  for (let offset = size; offset < phoneFileMaxBytes; offset += size) host.spool.append(phone, transferId, offset, chunk(offset));
  assert.equal(host.chunks(), Math.ceil(phoneFileMaxBytes / size));
  assert.deepEqual(host.tasks(), []);
  host.spool.finalize(phone, transferId); // Simulate losing the successful response.
  host.reopen();
  const receipt = host.spool.finalize(phone, transferId);
  assert.equal(receipt.state, "queued");
  assert.equal(receipt.received, phoneFileMaxBytes);
  assert.deepEqual(host.spool.start(phone, selected), receipt);
  assert.deepEqual(host.tasks(), [{ id: receipt.taskId, input: { deviceId: phone, ...selected } }]);
  assert.equal(host.spool.current(receipt.taskId), true);
  assert.throws(() => host.spool.read(transferId, 0), status(404));
  assert.throws(() => host.spool.read(receipt.taskId, 1), status(400));
  const readBack = createHash("sha256");
  let offset = 0;
  for (; offset < phoneFileMaxBytes;) {
    const content = host.spool.read(receipt.taskId, offset);
    assert(Buffer.isBuffer(content));
    readBack.update(content);
    offset += content.length;
  }
  assert.equal(readBack.digest("hex"), selected.sha256);
  assert.equal(offset, phoneFileMaxBytes);
  assert.equal(host.spool.read(receipt.taskId, offset), null);
  assert.throws(() => host.spool.cancel(phone, transferId), status(409));
  assert.equal(host.spool.discard(receipt.taskId), true);
  assert.equal(host.chunks(), 0);
  assert.equal(host.spool.current(receipt.taskId), false);
  assert.throws(() => host.spool.read(receipt.taskId, offset), status(404));
  assert.deepEqual(host.spool.finalize(phone, transferId), receipt);
  assert.equal(host.tasks().length, 1);
});

test("an exact upload is bound to its active device, including revoke after finalize", t => {
  const host = fixture(t);
  const bytes = Buffer.from("fixture");
  const selected = proposal(bytes);
  const pending = proposal(bytes);
  host.spool.start(phone, selected);
  for (const operation of [
    () => host.spool.start(secondPhone, selected),
    () => host.spool.status(secondPhone, selected.transferId),
    () => host.spool.append(secondPhone, selected.transferId, 0, bytes),
    () => host.spool.finalize(secondPhone, selected.transferId),
    () => host.spool.cancel(secondPhone, selected.transferId),
  ]) assert.throws(operation, status(404));
  assert.throws(() => host.spool.start(phone, { ...selected, name: "changed.bin" }), status(409));
  host.spool.append(phone, selected.transferId, 0, bytes);
  const receipt = host.spool.finalize(phone, selected.transferId);
  host.spool.start(phone, pending);
  host.spool.append(phone, pending.transferId, 0, bytes);
  host.atomic(() => {
    host.db.prepare("UPDATE mobile_devices SET revoked=1 WHERE id=?").run(phone);
    assert.equal(host.spool.revokeDevice(phone), 2);
  });
  assert.equal(host.chunks(), 0);
  assert.equal(host.spool.current(receipt.taskId), false);
  assert.throws(() => host.spool.read(receipt.taskId, 0), status(401));
  assert.throws(() => host.spool.status(phone, pending.transferId), status(401));
  assert.throws(() => host.spool.finalize(phone, selected.transferId), status(401));
  assert.equal(host.tasks().length, 1);
});

test("a wrong digest never creates a task or retains its bytes, and an empty file works", t => {
  const host = fixture(t);
  const bytes = Buffer.from("same size");
  const selected = proposal(bytes, { sha256: hash(Buffer.from("different")) });
  host.spool.start(phone, selected);
  host.spool.append(phone, selected.transferId, 0, bytes);
  assert.throws(() => host.spool.finalize(phone, selected.transferId), status(422));
  assert.equal(host.spool.status(phone, selected.transferId).state, "cancelled");
  assert.throws(() => host.spool.finalize(phone, selected.transferId), status(410));
  assert.equal(host.chunks(), 0);
  assert.deepEqual(host.tasks(), []);
  const empty = proposal(Buffer.alloc(0));
  host.spool.start(phone, empty);
  const receipt = host.spool.finalize(phone, empty.transferId);
  assert.equal(receipt.received, 0);
  assert.equal(host.spool.read(receipt.taskId, 0), null);
  assert.equal(host.tasks().length, 1);
});

test("cancellation and idle expiry release capacity without reusing the selected transfer ID", t => {
  const host = fixture(t);
  const bytes = Buffer.from("fixture");
  const [first, second, third, fourth, fifth] = [1, 2, 3, 4, 5].map(() => proposal(bytes));
  host.spool.start(phone, first);
  host.spool.start(phone, second);
  host.spool.append(phone, first.transferId, 0, bytes);
  assert.throws(() => host.spool.start(phone, third), status(429));
  host.spool.start(secondPhone, third);
  host.spool.start(secondPhone, fourth);
  assert.throws(() => host.spool.start("phone-3", fifth), status(429));
  host.advance(idle - 1);
  host.spool.append(phone, first.transferId, 0, bytes); // A replay cannot extend the idle clock.
  const cancelled = host.spool.cancel(phone, second.transferId);
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(host.spool.cancel(phone, second.transferId), cancelled);
  assert.throws(() => host.spool.start(phone, second), status(410));
  host.spool.start("phone-3", fifth);
  host.advance(1);
  assert.equal(host.spool.cleanup(), 3);
  assert.equal(host.chunks(), 0);
  assert.throws(() => host.spool.append(phone, first.transferId, 0, bytes), status(410));
  assert.throws(() => host.spool.start(phone, first), status(410));
  assert.equal(host.spool.status("phone-3", fifth.transferId).state, "uploading");
});

test("a failed commit rolls back both the queued task and its receipt, keeping the same upload retryable", t => {
  const host = fixture(t);
  const bytes = Buffer.from("fixture");
  const selected = proposal(bytes);
  const { transferId } = selected;
  host.spool.start(phone, selected);
  host.spool.append(phone, transferId, 0, bytes);
  host.db.exec(`CREATE TABLE missing_ref (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE commit_probe (missing INTEGER REFERENCES missing_ref(id) DEFERRABLE INITIALLY DEFERRED) STRICT;
    CREATE TRIGGER prevent_commit AFTER INSERT ON tasks BEGIN INSERT INTO commit_probe VALUES(1); END;`);
  assert.throws(() => host.spool.finalize(phone, transferId), /FOREIGN KEY/);
  assert.deepEqual(host.tasks(), []);
  assert.equal(host.spool.status(phone, transferId).state, "uploading");
  assert.equal(host.chunks(), 1);
  host.db.exec("DROP TRIGGER prevent_commit");
  const receipt = host.spool.finalize(phone, transferId);
  assert.deepEqual(host.spool.finalize(phone, transferId), receipt);
  assert.equal(host.tasks().length, 1);
});

test("terminal tasks and revoked grants release quota without erasing their transfer receipts", t => {
  const host = fixture(t);
  const content = Buffer.from("fixture");
  function upload(device) {
    const { transferId } = host.spool.start(device, proposal(content));
    host.spool.append(device, transferId, 0, content);
    return host.spool.finalize(device, transferId);
  }
  const cancelled = upload(phone);
  const revoked = upload(phone);
  const completed = upload(secondPhone);
  host.state(cancelled.taskId, "cancelled");
  host.state(revoked.taskId, "blocked");
  host.revokeGrant(revoked.taskId);
  host.state(completed.taskId, "completed"); // The worker stopped after saving the receipt and before discarding.
  for (const { taskId } of [cancelled, revoked, completed]) {
    assert.equal(host.spool.current(taskId), false);
    assert.throws(() => host.spool.read(taskId, 0), status(404));
  }
  assert.throws(() => host.spool.append(phone, revoked.transferId, 0, content), status(404));
  assert.equal(host.chunks(), 3);
  assert.equal(host.spool.start(phone, proposal(content)).state, "uploading");
  assert.equal(host.chunks(), 0);
  assert.equal(host.spool.cleanup(), 0);
  assert.deepEqual(host.spool.finalize(phone, cancelled.transferId), cancelled);
  assert.deepEqual(host.spool.finalize(phone, revoked.transferId), revoked);
  assert.deepEqual(host.spool.finalize(secondPhone, completed.transferId), completed);
  assert.equal(host.tasks().length, 3);
});

test("failed tasks retain their spool for one day and pause does not release data", t => {
  const host = fixture(t);
  const content = Buffer.from("fixture");
  const [failed, retried, paused] = [phone, phone, secondPhone].map(device => {
    const { transferId } = host.spool.start(device, proposal(content));
    host.spool.append(device, transferId, 0, content);
    return host.spool.finalize(device, transferId);
  });
  host.state(failed.taskId, "failed");
  host.state(retried.taskId, "failed");
  host.state(paused.taskId, "blocked");
  host.advance(idle - 1);
  assert.equal(host.spool.cleanup(), 0);
  assert.deepEqual(host.spool.read(failed.taskId, 0), content);
  host.state(retried.taskId, "queued");
  host.advance(1);
  assert.equal(host.spool.current(failed.taskId), false);
  assert.throws(() => host.spool.read(failed.taskId, 0), status(404));
  assert.equal(host.spool.cleanup(), 1);
  assert.deepEqual(host.spool.read(retried.taskId, 0), content);
  assert.deepEqual(host.spool.read(paused.taskId, 0), content);
  host.state(retried.taskId, "failed");
  host.advance(idle);
  assert.equal(host.spool.cleanup(), 1);
  assert.equal(host.chunks(), 1);
  assert.deepEqual(host.spool.finalize(phone, failed.transferId), failed);
  assert.deepEqual(host.spool.finalize(phone, retried.transferId), retried);
});

test("the exact start has bounded metadata and a safe basename", t => {
  const host = fixture(t);
  const selected = proposal(Buffer.from("fixture"));
  for (const name of ["../escape.bin", "a/b.bin", "a\\b.bin", "a:b.bin", "\0file", "look\u202emoji", ".", "..", " space", "a.",
    ".phone-import-private.part", ".Phone-Import-Private.part", "é".repeat(121)]) {
    assert.equal(phoneFileName(name), false);
    assert.throws(() => host.spool.start(phone, { ...selected, name }), status(400));
  }
  for (const fields of [{ bytes: phoneFileMaxBytes + 1 }, { bytes: -1 }, { bytes: 0.2 }, { path: "foreign" }, { sha256: "bad" }]) {
    assert.throws(() => host.spool.start(phone, { ...selected, ...fields }), status(400));
  }
  const name = "Résumé №2 📎.bin";
  assert.equal(host.spool.start(phone, { ...selected, name }).name, name);
});
