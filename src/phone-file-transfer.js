import { createHash } from "node:crypto";

export const phoneFileMaxBytes = 50 * 1024 * 1024;
export const phoneFileChunkBytes = 192 * 1024;
const uploadIdleMs = 24 * 60 * 60 * 1000;
const failedRetryMs = 24 * 60 * 60 * 1000;
const deviceLimit = 2;
const spoolLimit = 4;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fingerprint = /^[a-f0-9]{64}$/;

export class PhoneFileTransferError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function phoneFileName(name) {
  return typeof name === "string" && name.length > 0 && name.isWellFormed() && Buffer.byteLength(name) <= 240 &&
    name === name.trim() && !name.endsWith(".") && !/^\.phone-import-/i.test(name) && !/[\\/:*?"<>|\p{Cc}\p{Bidi_Control}]/u.test(name);
}

const validId = id => typeof id === "string" && uuid.test(id);
const unavailable = () => new PhoneFileTransferError(404, "This file transfer is unavailable.");
const closed = () => new PhoneFileTransferError(410, "This file transfer has closed. Select the file again to begin a new transfer.");
const conflict = () => new PhoneFileTransferError(409, "The transfer already has different file details or bytes.");

/** This store keeps payloads private to the owner’s paired device and its exact queued task. */
export function createPhoneFileTransfer(db, { atomic, now = Date.now, deviceCurrent, enqueue }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS phone_file_transfers (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL REFERENCES mobile_devices(id),
      name TEXT NOT NULL,
      bytes INTEGER NOT NULL CHECK(bytes >= 0 AND bytes <= ${phoneFileMaxBytes}),
      sha256 TEXT NOT NULL,
      received INTEGER NOT NULL DEFAULT 0 CHECK(received >= 0 AND received <= bytes),
      state TEXT NOT NULL DEFAULT 'uploading' CHECK(state IN ('uploading','queued','cancelled','expired')),
      expires INTEGER NOT NULL,
      payload_present INTEGER NOT NULL DEFAULT 1 CHECK(payload_present IN (0,1)),
      task_id TEXT UNIQUE REFERENCES tasks(id),
      CHECK((state='queued')=(task_id IS NOT NULL)),
      CHECK(state!='queued' OR received=bytes),
      CHECK(state!='uploading' OR payload_present=1)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS phone_file_device ON phone_file_transfers(device_id, payload_present);
    CREATE INDEX IF NOT EXISTS phone_file_expiry ON phone_file_transfers(state,expires);
    CREATE TABLE IF NOT EXISTS phone_file_chunks (
      transfer_id TEXT NOT NULL REFERENCES phone_file_transfers(id),
      offset INTEGER NOT NULL CHECK(offset >= 0 AND offset % ${phoneFileChunkBytes}=0),
      content BLOB NOT NULL CHECK(length(content) BETWEEN 1 AND ${phoneFileChunkBytes}),
      PRIMARY KEY(transfer_id,offset)
    ) STRICT;
  `);
  const get = db.prepare("SELECT * FROM phone_file_transfers WHERE id=?");
  const byTask = db.prepare("SELECT * FROM phone_file_transfers WHERE task_id=?");
  const terminalTask = `t.state IN ('cancelled','completed') OR (t.state='failed' AND t.updated_at<=?) OR g.revoked_at IS NOT NULL`;
  const taskWithGrant = "FROM tasks t LEFT JOIN grants g ON g.task_id=t.id";
  const unavailableTask = db.prepare(`SELECT 1 ${taskWithGrant} WHERE t.id=? AND (${terminalTask})`);
  const openCount = db.prepare(`SELECT count(*) AS total, count(CASE WHEN device_id=? THEN 1 END) AS device
    FROM phone_file_transfers WHERE payload_present=1`);
  const create = db.prepare(`INSERT INTO phone_file_transfers(id,device_id,name,bytes,sha256,expires) VALUES(?,?,?,?,?,?)`);
  const addChunk = db.prepare("INSERT INTO phone_file_chunks(transfer_id,offset,content) VALUES(?,?,?)");
  const getChunk = db.prepare("SELECT content FROM phone_file_chunks WHERE transfer_id=? AND offset=?");
  const allChunks = db.prepare("SELECT offset,content FROM phone_file_chunks WHERE transfer_id=? ORDER BY offset");
  const removeChunks = db.prepare("DELETE FROM phone_file_chunks WHERE transfer_id=?");
  const advance = db.prepare("UPDATE phone_file_transfers SET received=?,expires=? WHERE id=?");
  const queue = db.prepare("UPDATE phone_file_transfers SET state='queued',task_id=? WHERE id=?");
  const cancel = db.prepare("UPDATE phone_file_transfers SET state='cancelled',payload_present=0 WHERE id=?");
  const dropPayload = db.prepare("UPDATE phone_file_transfers SET payload_present=0 WHERE id=?");
  const expire = db.prepare(`UPDATE phone_file_transfers SET state='expired',payload_present=0
    WHERE state='uploading' AND expires<=? RETURNING id`);
  const releaseTerminal = db.prepare(`UPDATE phone_file_transfers SET payload_present=0 WHERE payload_present=1 AND EXISTS (
    SELECT 1 ${taskWithGrant} WHERE t.id=phone_file_transfers.task_id AND (${terminalTask})
  ) RETURNING id`);
  const revoke = db.prepare(`UPDATE phone_file_transfers SET state=CASE WHEN state='uploading' THEN 'cancelled' ELSE state END,
    payload_present=0 WHERE device_id=? AND payload_present=1 RETURNING id`);

  function requireDevice(deviceId) {
    if (typeof deviceId !== "string" || deviceCurrent(deviceId) !== true) throw new PhoneFileTransferError(401, "Pair this device again.");
  }

  function selection(deviceId, transferId) {
    requireDevice(deviceId);
    if (!validId(transferId)) throw unavailable();
    const row = get.get(transferId);
    if (!row || row.device_id !== deviceId) throw unavailable();
    if (row.state === "expired" || (row.state === "uploading" && row.expires <= now())) throw closed();
    return row;
  }

  function view(row) {
    const { id: transferId, name, bytes, sha256, received, state, task_id: taskId } = row;
    return { transferId, name, bytes, sha256, received, state, taskId };
  }

  function removePayloads(rows) {
    for (const { id } of rows) removeChunks.run(id);
    return rows.length;
  }

  function cleanup() {
    const time = now();
    return removePayloads(expire.all(time)) + removePayloads(releaseTerminal.all(time - failedRetryMs));
  }

  function verified(row) {
    const hash = createHash("sha256");
    let received = 0;
    for (const { offset, content } of allChunks.iterate(row.id)) {
      if (offset !== received || content.length !== Math.min(phoneFileChunkBytes, row.bytes - received)) return false;
      hash.update(content);
      received += content.length;
    }
    return received === row.bytes && hash.digest("hex") === row.sha256;
  }

  function readable(taskId) {
    const row = validId(taskId) && byTask.get(taskId);
    if (!row) throw unavailable();
    requireDevice(row.device_id);
    if (!row.payload_present || unavailableTask.get(taskId, now() - failedRetryMs)) throw unavailable();
    return row;
  }

  return {
    start(deviceId, proposal) {
      return atomic(() => {
        requireDevice(deviceId);
        const { transferId, name, bytes, sha256 } = proposal ?? {};
        if (!proposal || Object.keys(proposal).length !== 4 || !validId(transferId) || !phoneFileName(name) ||
            !Number.isSafeInteger(bytes) || bytes < 0 || bytes > phoneFileMaxBytes || typeof sha256 !== "string" || !fingerprint.test(sha256)) {
          throw new PhoneFileTransferError(400, "Select a file with a valid name, SHA-256 and size up to 50 MiB.");
        }
        cleanup();
        const existing = get.get(transferId);
        if (existing) {
          if (existing.device_id !== deviceId) throw unavailable();
          if (existing.state === "expired" || existing.state === "cancelled") throw closed();
          if (existing.name !== name || existing.bytes !== bytes || existing.sha256 !== sha256) throw conflict();
          return view(existing);
        }
        const usage = openCount.get(deviceId);
        if (usage.device >= deviceLimit || usage.total >= spoolLimit) {
          throw new PhoneFileTransferError(429, "Finish or cancel a waiting file transfer before starting another.");
        }
        create.run(transferId, deviceId, name, bytes, sha256, now() + uploadIdleMs);
        return view(get.get(transferId));
      });
    },
    status: (deviceId, transferId) => view(selection(deviceId, transferId)),
    append(deviceId, transferId, offset, content) {
      return atomic(() => {
        const row = selection(deviceId, transferId);
        if (row.state === "cancelled") throw closed();
        if (row.task_id) readable(row.task_id);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset >= row.bytes || offset % phoneFileChunkBytes !== 0 ||
            !(content instanceof Uint8Array) || content.length !== Math.min(phoneFileChunkBytes, row.bytes - offset)) {
          throw new PhoneFileTransferError(400, "Send one complete file chunk at its announced offset.");
        }
        if (offset < row.received) {
          const saved = getChunk.get(transferId, offset);
          if (!saved || Buffer.compare(saved.content, content) !== 0) throw conflict();
          return view(row);
        }
        if (offset !== row.received) throw new PhoneFileTransferError(409, "Resume the file transfer from the Mac’s current byte offset.");
        addChunk.run(transferId, offset, content);
        advance.run(offset + content.length, now() + uploadIdleMs, transferId);
        return view(get.get(transferId));
      });
    },
    finalize(deviceId, transferId) {
      const receipt = atomic(() => {
        const row = selection(deviceId, transferId);
        if (row.state === "queued") return view(row);
        if (row.state === "cancelled") throw closed();
        if (row.received !== row.bytes) throw new PhoneFileTransferError(409, "Finish uploading the file before saving it.");
        if (!verified(row)) {
          cancel.run(transferId);
          removeChunks.run(transferId);
          return null;
        }
        const { name, bytes, sha256 } = row;
        requireDevice(deviceId);
        const taskId = enqueue({ deviceId, transferId, name, bytes, sha256 });
        if (!validId(taskId)) throw new PhoneFileTransferError(503, "The Mac could not queue this file. Retry the same transfer.");
        requireDevice(deviceId);
        queue.run(taskId, transferId);
        return view(get.get(transferId));
      });
      if (!receipt) throw new PhoneFileTransferError(422, "The uploaded bytes did not match the selected file’s SHA-256.");
      return receipt;
    },
    cancel(deviceId, transferId) {
      return atomic(() => {
        const row = selection(deviceId, transferId);
        if (row.state === "queued") throw new PhoneFileTransferError(409, "This file already has a task. Manage it from its receipt.");
        if (row.state !== "cancelled") {
          cancel.run(transferId);
          removeChunks.run(transferId);
        }
        return view(get.get(transferId));
      });
    },
    current(taskId) {
      const row = validId(taskId) && byTask.get(taskId);
      return !!row?.payload_present && deviceCurrent(row.device_id) === true && !unavailableTask.get(taskId, now() - failedRetryMs);
    },
    read(taskId, offset) {
      const row = readable(taskId);
      if (offset === row.bytes) return null;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > row.bytes || offset % phoneFileChunkBytes !== 0) {
        throw new PhoneFileTransferError(400, "The task tried to read an invalid file offset.");
      }
      const content = getChunk.get(row.id, offset)?.content;
      if (content?.length !== Math.min(phoneFileChunkBytes, row.bytes - offset)) throw unavailable();
      readable(taskId);
      return Buffer.from(content);
    },
    discard(taskId) {
      return atomic(() => {
        const row = validId(taskId) && byTask.get(taskId);
        if (!row?.payload_present) return false;
        removeChunks.run(row.id);
        dropPayload.run(row.id);
        return true;
      });
    },
    // The device revocation already owns the transaction for the access change and this payload removal.
    revokeDevice: deviceId => removePayloads(revoke.all(deviceId)),
    cleanup: () => atomic(cleanup),
  };
}
