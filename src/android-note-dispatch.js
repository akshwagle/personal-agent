import { createHash, randomUUID } from "node:crypto";

export const androidNoteMode = "android-note";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{64}$/;
const leaseDuration = 45_000;
const digest = values => createHash("sha256").update(JSON.stringify(values), "utf8").digest("hex");
const exact = (value, fields) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

export class AndroidNoteError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function createAndroidNoteDispatch(db, { atomic, now, mobile, enqueue, setReason, event, stopped }) {
  db.exec(`CREATE TABLE IF NOT EXISTS android_note_dispatch (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id),
    device_id TEXT NOT NULL REFERENCES mobile_devices(id),
    digest TEXT NOT NULL,
    lease TEXT,
    expires INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS android_note_device ON android_note_dispatch(device_id);`);
  const noteRows = `FROM android_note_dispatch n JOIN tasks t ON t.id=n.task_id JOIN grants g ON g.task_id=t.id`;
  const get = db.prepare(`SELECT n.*, t.state, t.input, g.revoked_at, g.kind, g.scope ${noteRows} WHERE n.task_id=? AND n.device_id=?`);
  const pending = db.prepare(`SELECT n.task_id,t.title,n.digest,n.lease,n.expires ${noteRows} WHERE n.device_id=? AND t.state='blocked'
    AND g.revoked_at IS NULL ORDER BY t.created_at,n.task_id LIMIT 8`);
  const insert = db.prepare("INSERT INTO android_note_dispatch(task_id,device_id,digest) VALUES(?,?,?)");
  const mapTask = db.prepare("INSERT INTO mobile_commands(device_id,request_id,hash,expires,task_id) VALUES(?,?,?,?,?)");
  const existing = db.prepare(`SELECT t.id,t.input FROM tasks t JOIN android_note_dispatch n ON t.id=n.task_id WHERE t.handoff_key=?`);
  const occupy = db.prepare("SELECT 1 FROM mobile_commands WHERE device_id=? AND request_id=?");
  const dispatched = db.prepare("SELECT 1 FROM android_note_dispatch WHERE task_id=? AND lease IS NOT NULL");
  const blocked = db.prepare("UPDATE tasks SET state='blocked',updated_at=? WHERE id=? AND state='queued'");
  const lease = db.prepare("UPDATE android_note_dispatch SET lease=?,expires=? WHERE task_id=?");
  const complete = db.prepare("UPDATE tasks SET state='completed',updated_at=?,result=? WHERE id=? AND state='blocked'");
  const unavailable = () => new AndroidNoteError(404, "This Android note is unavailable on this device.");

  function live(deviceId) {
    if (!mobile.isActive(deviceId)) throw new AndroidNoteError(401, "Pair this device again.");
  }

  function current(deviceId, taskId) {
    live(deviceId);
    const row = get.get(taskId, deviceId);
    if (!row || row.revoked_at !== null || row.kind !== androidNoteMode) throw unavailable();
    const { note } = JSON.parse(row.input);
    if (!note || row.scope !== digest([deviceId, note.title, note.text]) || row.digest !== digest([taskId, deviceId, note.title, note.text])) {
      throw unavailable();
    }
    return { row, note };
  }

  return {
    dispatched: taskId => Boolean(dispatched.get(taskId)),
    start(value) {
      if (!exact(value, ["requestId", "deviceId", "title", "text", "approved"]) || value.approved !== true || !uuid.test(value.requestId) ||
          !uuid.test(value.deviceId) || typeof value.title !== "string" || !value.title.isWellFormed() || value.title.trim() !== value.title ||
          !value.title || value.title.length > 120 || /[\p{Cc}\p{Cf}]/u.test(value.title) || typeof value.text !== "string" ||
          !value.text.isWellFormed() || !value.text.trim() || value.text.includes("\0") || Buffer.byteLength(value.text) > 8000) {
        throw new AndroidNoteError(400, "Review an exact phone, title and note of up to 8,000 UTF-8 bytes.");
      }
      return atomic(() => {
        const { requestId, deviceId, title, text } = value;
        live(deviceId);
        const key = `${androidNoteMode}:${requestId}`;
        const saved = existing.get(key);
        if (saved) {
          const input = JSON.parse(saved.input);
          if (input.mobileDeviceId !== deviceId || input.note?.title !== title || input.note.text !== text) {
            throw new AndroidNoteError(409, "That request ID has different approved details.");
          }
          return { taskId: saved.id, created: false };
        }
        if (stopped()) throw new AndroidNoteError(409, "Resume work on the Mac first.");
        if (pending.all(deviceId).length >= 8 || occupy.get(deviceId, requestId)) {
          throw new AndroidNoteError(409, "Complete or cancel a pending phone request before adding another.");
        }
        const receipt = enqueue({ source: "direct", title, key, input: { mode: androidNoteMode, runner: "local",
          mobileDeviceId: deviceId, prompt: "Save an approved note on Android.", note: { title, text } },
        grant: { kind: androidNoteMode, scope: digest([deviceId, title, text]) } });
        if (!receipt?.created || blocked.run(now(), receipt.taskId).changes !== 1) throw unavailable();
        const proof = digest([receipt.taskId, deviceId, title, text]);
        insert.run(receipt.taskId, deviceId, proof);
        mapTask.run(deviceId, requestId, proof, now(), receipt.taskId);
        setReason(receipt.taskId, "android_note_waiting");
        event(receipt.taskId, "waiting-for-android", {}, "blocked");
        return receipt;
      });
    },
    list(deviceId) {
      live(deviceId);
      return pending.all(deviceId).map(({ task_id: taskId, title }) => ({ taskId, title }));
    },
    claim(deviceId, taskId) {
      return atomic(() => {
        const { row, note } = current(deviceId, taskId);
        if (row.state !== "blocked") throw unavailable();
        if (stopped()) throw new AndroidNoteError(409, "Work is stopped on the Mac.");
        const time = now();
        const expiresAt = row.expires > time ? row.expires : time + leaseDuration;
        const token = row.expires > time ? row.lease : randomUUID();
        if (token !== row.lease) {
          lease.run(token, expiresAt, taskId);
          event(taskId, "android-note-claimed");
        }
        return { taskId, deviceId, ...note, digest: row.digest, lease: token, expiresAt };
      });
    },
    acknowledge(deviceId, taskId, value) {
      if (!exact(value, ["lease", "digest", "saved"]) || value.saved !== true || !uuid.test(value.lease) || !sha.test(value.digest)) {
        throw new AndroidNoteError(400, "The phone did not return an exact note receipt.");
      }
      return atomic(() => {
        const { row, note } = current(deviceId, taskId);
        if (row.lease !== value.lease || row.digest !== value.digest) throw unavailable();
        if (row.state === "completed") return { taskId, created: false };
        if (row.state !== "blocked" || row.expires <= now()) throw unavailable();
        const result = { text: "The selected Android app verified this note in its private storage.", verified: true,
          androidNote: { title: note.title, digest: row.digest }, checks: [{ name: "Android reported the exact saved note digest", passed: true }] };
        if (complete.run(now(), JSON.stringify(result), taskId).changes !== 1) throw unavailable();
        setReason(taskId, null);
        event(taskId, "completed");
        return { taskId, created: true };
      });
    },
  };
}
