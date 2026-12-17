import { createHash, randomUUID } from "node:crypto";
import { fileGrant, validateOperation } from "./workspace.js";

const title = "File shared from Mac";
const savedCheck = "Saved file matches the approved content";
const noMobileOwner = "NOT EXISTS (SELECT 1 FROM mobile_commands m WHERE m.task_id=t.id)";
const visible = `FROM mobile_mac_file_shares s
  JOIN mobile_devices d ON d.id=s.device_id
  JOIN tasks t ON t.id=s.task_id
  JOIN grants g ON g.task_id=t.id
  WHERE d.revoked IS NULL AND t.source='direct' AND t.state='completed' AND g.kind='workspace'
    AND g.revoked_at IS NULL AND ${noMobileOwner}`;

// This is separate from ownership of a mobile command or any other task.
export const activeMacFileShareForEvent = `EXISTS (SELECT 1 ${visible}
  AND s.share_id=e.file_share_id AND s.device_id=e.device_id AND s.task_id=e.task_id)`;

export function createMobileMacFiles(db, { atomic, now, onShare, onRevoke }) {
  atomic(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mobile_mac_file_shares (
        task_id TEXT NOT NULL REFERENCES tasks(id),
        device_id TEXT NOT NULL REFERENCES mobile_devices(id),
        name TEXT NOT NULL, content BLOB NOT NULL, sha256 TEXT NOT NULL, shared_at INTEGER NOT NULL,
        share_id TEXT,
        PRIMARY KEY(task_id,device_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS mobile_mac_files_device ON mobile_mac_file_shares(device_id,shared_at DESC);
    `);
    if (!db.prepare("PRAGMA table_info(mobile_mac_file_shares)").all().some(row => row.name === "share_id")) {
      db.exec("ALTER TABLE mobile_mac_file_shares ADD COLUMN share_id TEXT");
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS mobile_mac_files_generation ON mobile_mac_file_shares(share_id) WHERE share_id IS NOT NULL");
  });
  const source = db.prepare(`SELECT t.input,t.result,g.scope FROM tasks t JOIN grants g ON g.task_id=t.id
    WHERE t.id=? AND t.source='direct' AND t.state='completed' AND g.kind='workspace' AND g.revoked_at IS NULL AND ${noMobileOwner}`);
  const list = db.prepare(`SELECT s.task_id AS id,s.name,s.shared_at AS created_at ${visible}
    AND s.device_id=? ORDER BY s.shared_at DESC,s.task_id DESC LIMIT 50`);
  // Existing task links stay valid for an active share. Inbox links carry the
  // generation ID, so an old alert cannot open a later share of the same task.
  const selected = "AND s.device_id=? AND (s.share_id=? OR s.task_id=?)";
  const detail = db.prepare(`SELECT s.name,length(s.content) AS bytes,s.sha256,s.shared_at AS created_at ${visible} ${selected}`);
  const download = db.prepare(`SELECT s.name,s.content ${visible} ${selected} AND s.name=?`);
  const recipients = db.prepare(`SELECT s.device_id AS deviceId,d.name AS deviceName FROM mobile_mac_file_shares s
    JOIN mobile_devices d ON d.id=s.device_id
    WHERE s.task_id=? AND d.revoked IS NULL ORDER BY d.name,d.id`);
  const activeDevice = db.prepare("SELECT 1 FROM mobile_devices WHERE id=? AND revoked IS NULL");
  const insert = db.prepare(`INSERT INTO mobile_mac_file_shares (task_id,device_id,name,content,sha256,shared_at,share_id)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(task_id,device_id) DO NOTHING`);
  const revoke = db.prepare("DELETE FROM mobile_mac_file_shares WHERE task_id=? AND device_id=? AND sha256=? RETURNING share_id");
  const revokeTask = db.prepare("DELETE FROM mobile_mac_file_shares WHERE task_id=? RETURNING share_id");
  const revokeDevice = db.prepare("DELETE FROM mobile_mac_file_shares WHERE device_id=? RETURNING share_id");

  function checkedFile(id) {
    const row = source.get(id);
    if (!row) return null;
    const input = JSON.parse(row.input);
    if (input.mode !== "workspace" || input.runner !== "local" || input.mobileDeviceId !== undefined ||
        input.workflow !== undefined || input.operations !== undefined || input.update !== undefined ||
        row.scope !== fileGrant(input).scope) return null;
    const operation = validateOperation(input.operation);
    const result = JSON.parse(row.result);
    const artifact = result?.artifacts?.[0];
    if (!operation || result?.verified !== true || !Array.isArray(result.artifacts) || result.artifacts.length !== 1 ||
        artifact?.name !== operation.path || artifact.text !== operation.content ||
        !Array.isArray(result.checks) || !result.checks.some(check => check?.name === savedCheck && check.passed === true) ||
        !result.checks.every(check => check?.passed === true)) return null;
    const content = Buffer.from(operation.content, "utf8");
    if (content.toString("utf8") !== operation.content) return null;
    const file = { name: operation.path, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") };
    return { file, content };
  }

  function summary({ id, name, created_at }) {
    return { id, title, state: "completed", created_at, reason: null, sharedFromMac: true, sharedFileName: name };
  }

  function revokeShares(statement, ...parameters) {
    const shares = statement.all(...parameters);
    for (const { share_id } of shares) {
      if (share_id) onRevoke(share_id);
    }
    return shares.length > 0;
  }

  return {
    status(id) {
      const checked = checkedFile(id);
      return checked && { file: checked.file, shares: recipients.all(id) };
    },
    set(id, { deviceId, sha256, allowed }) {
      return atomic(() => {
        if (!activeDevice.get(deviceId)) return false;
        if (!allowed) return revokeShares(revoke, id, deviceId, sha256);
        const checked = checkedFile(id);
        if (checked?.file.sha256 !== sha256) return false;
        const shareId = randomUUID();
        const at = now();
        if (insert.run(id, deviceId, checked.file.name, checked.content, sha256, at, shareId).changes !== 1) return false;
        onShare({ shareId, taskId: id, deviceId, at });
        return true;
      });
    },
    revokeTask: id => revokeShares(revokeTask, id),
    revokeDevice: id => revokeShares(revokeDevice, id),
    tasks: deviceId => list.all(deviceId).map(summary),
    task(deviceId, id) {
      const shared = detail.get(deviceId, id, id);
      if (!shared) return null;
      const { name, bytes, sha256, created_at } = shared;
      return { ...summary({ id, name, created_at }), updated_at: created_at, mode: "workspace", runner: "local",
        sharedFile: { name, bytes, sha256 },
        result: { text: "A checked file was shared from your Mac.", verified: true, checks: [{ name: savedCheck, passed: true }], files: [name] } };
    },
    download(deviceId, id, name) {
      return typeof name === "string" ? download.get(deviceId, id, id, name) : null;
    },
  };
}
