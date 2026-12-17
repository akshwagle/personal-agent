import { createHash, randomUUID } from "node:crypto";
import { MobileError } from "./mobile-store.js";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const requestIdPattern = /^[A-Za-z0-9_-]{12,90}$/;

function filesFor(entry) {
  const operations = entry.input.operations ?? [entry.input.operation];
  return operations.map(({ path, check }) => ({ path, check }));
}

function bindInput(entry, grant) {
  return { ...entry.input, mobileDeviceId: grant.device_id, mobileRoutineGrantId: grant.id };
}

function entryDigest(entry) {
  return createHash("sha256").update(JSON.stringify(entry)).digest("hex");
}

export function createMobileRoutines(db, { now, atomic, enqueueRecord, event, learning }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mobile_routine_grants (
      id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES mobile_devices(id),
      workflow_id TEXT NOT NULL, workflow_version INTEGER NOT NULL CHECK(workflow_version>0),
      title TEXT NOT NULL, entry_digest TEXT NOT NULL, granted_at INTEGER NOT NULL, revoked_at INTEGER,
      FOREIGN KEY(workflow_id, workflow_version) REFERENCES learning_versions(entry_id,version)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS mobile_routine_active_grant
      ON mobile_routine_grants(device_id, workflow_id, workflow_version) WHERE revoked_at IS NULL;
  `);

  const activeDevice = db.prepare("SELECT 1 FROM mobile_devices WHERE id=? AND revoked IS NULL");
  const byId = db.prepare("SELECT * FROM mobile_routine_grants WHERE id=?");
  const activeGrants = db.prepare(`SELECT * FROM mobile_routine_grants WHERE device_id=? AND revoked_at IS NULL
    ORDER BY title COLLATE NOCASE,id`);
  const grantedRevision = db.prepare(`SELECT * FROM mobile_routine_grants
    WHERE device_id=? AND workflow_id=? AND workflow_version=? AND revoked_at IS NULL`);
  const command = db.prepare("SELECT hash,task_id FROM mobile_commands WHERE device_id=? AND request_id=?");
  const saveReceipt = db.prepare(`INSERT INTO mobile_commands(device_id,request_id,hash,expires,task_id) VALUES(?,?,?,0,?)`);

  function approvedEntry(workflowId, version) {
    const entry = learning.workflowReplayEntry(workflowId, version);
    if (entry?.input.mode !== "workspace" || entry.input.runner !== "local" ||
        entry.grant.kind !== "workspace" || entry.grant.scope !== "Isolated task workspace") return null;
    return entry;
  }

  function pinnedEntry(row) {
    const entry = approvedEntry(row.workflow_id, row.workflow_version);
    return entry && entryDigest(entry) === row.entry_digest ? entry : null;
  }

  function desktopView(row) {
    const entry = pinnedEntry(row);
    return {
      id: row.id, deviceId: row.device_id, workflowId: row.workflow_id, workflowVersion: row.workflow_version,
      title: row.title, files: entry ? filesFor(entry) : [], grantedAt: row.granted_at, revokedAt: row.revoked_at,
      available: row.revoked_at === null && !!entry && !!activeDevice.get(row.device_id),
    };
  }

  function grant(value) {
    if (!value || typeof value !== "object" || Object.keys(value).length !== 4) return null;
    const { deviceId, workflowId, workflowVersion, approved } = value;
    if (approved !== true || typeof deviceId !== "string" || !uuid.test(deviceId) ||
        typeof workflowId !== "string" || !uuid.test(workflowId)) return null;

    return atomic(() => {
      if (!activeDevice.get(deviceId)) return null;
      const entry = approvedEntry(workflowId, workflowVersion);
      if (!entry) return null;
      const previous = grantedRevision.get(deviceId, workflowId, workflowVersion);
      if (previous) return desktopView(previous);

      const id = randomUUID();
      db.prepare(`INSERT INTO mobile_routine_grants(id,device_id,workflow_id,workflow_version,title,entry_digest,granted_at)
        VALUES(?,?,?,?,?,?,?)`).run(id, deviceId, workflowId, workflowVersion, entry.title, entryDigest(entry), now());
      return desktopView(byId.get(id));
    });
  }

  function revoke(grantId) {
    return typeof grantId === "string" && uuid.test(grantId) && db.prepare(`UPDATE mobile_routine_grants SET revoked_at=?
      WHERE id=? AND revoked_at IS NULL`).run(now(), grantId).changes === 1;
  }

  function list(deviceId) {
    if (typeof deviceId !== "string" || !uuid.test(deviceId)) return [];
    return atomic(() => {
      if (!activeDevice.get(deviceId)) return [];
      const visible = [];
      for (const row of activeGrants.all(deviceId)) {
        const entry = pinnedEntry(row);
        if (entry) visible.push({ id: row.id, workflowVersion: row.workflow_version, title: row.title, files: filesFor(entry) });
      }
      return visible;
    });
  }

  function invocation(deviceId, grantId, requestId, scheduled = false) {
    if (typeof deviceId !== "string" || !uuid.test(deviceId)) throw new MobileError(401, "Pair this device again.");
    if (typeof grantId !== "string" || !uuid.test(grantId) || typeof requestId !== "string" || !requestIdPattern.test(requestId) ||
        requestId.startsWith("scheduled-") !== scheduled) {
      throw new MobileError(400, "Choose an approved routine and include its request ID.");
    }

    if (!activeDevice.get(deviceId)) throw new MobileError(401, "Pair this device again.");
    const row = byId.get(grantId);
    if (row?.device_id !== deviceId) throw new MobileError(404, "This routine is unavailable.");
    // A routine receipt is separate from a preview digest, so the request ID cannot cross approval paths.
    const receiptKey = `routine:${row.id}`;
    const receipt = command.get(deviceId, requestId);
    if (receipt) {
      if (receipt.hash !== receiptKey || !receipt.task_id) throw new MobileError(409, "This request ID is already in use.");
      return { taskId: receipt.task_id };
    }
    const entry = row.revoked_at === null && pinnedEntry(row);
    if (!entry) throw new MobileError(409, "Approve the current routine from the Mac before running it.");
    return { row, receiptKey, entry };
  }

  function receipt(deviceId, grantId, requestId) {
    const { taskId } = invocation(deviceId, grantId, requestId);
    return { taskId: taskId ?? null, created: false };
  }

  function run(deviceId, grantId, requestId, scheduled = false) {
    const { taskId, entry, receiptKey, row } = invocation(deviceId, grantId, requestId, scheduled);
    if (taskId) return { taskId, created: false };
    const task = enqueueRecord({ ...entry, input: bindInput(entry, row) });
    saveReceipt.run(deviceId, requestId, receiptKey, task.taskId);
    event(task.taskId, "workflow-replay", { workflowId: row.workflow_id, version: row.workflow_version });
    return task;
  }

  function current(grantId, workflowId, version) {
    if (typeof grantId !== "string" || !uuid.test(grantId)) return false;
    const row = byId.get(grantId);
    return row?.workflow_id === workflowId && row.workflow_version === version && row.revoked_at === null &&
      !!activeDevice.get(row.device_id) && !!pinnedEntry(row);
  }

  function canRun(input) {
    if (typeof input?.mobileRoutineGrantId !== "string" || !uuid.test(input.mobileRoutineGrantId)) return false;
    const row = byId.get(input.mobileRoutineGrantId);
    if (!row || row.revoked_at !== null || row.device_id !== input.mobileDeviceId || !activeDevice.get(row.device_id)) return false;
    const entry = pinnedEntry(row);
    return !!entry && JSON.stringify(bindInput(entry, row)) === JSON.stringify(input);
  }

  return { grant, revoke, grants: () => db.prepare(`SELECT * FROM mobile_routine_grants
    ORDER BY granted_at DESC,id`).all().map(desktopView), list, receipt,
    run: (deviceId, grantId, requestId) => atomic(() => run(deviceId, grantId, requestId)), canRun,
    schedule: { current, run(grantId, requestId) { return run(byId.get(grantId).device_id, grantId, requestId, true); } } };
}
