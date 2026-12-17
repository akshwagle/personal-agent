// Append-only audit log. Each row's hash covers the previous hash, so any edit or deletion breaks the chain.
import { createHash } from "node:crypto";
import { redactSecrets } from "./secrets.js";

export const genesisHash = "0".repeat(64);

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function entryHash(prev, entry) {
  return createHash("sha256").update(prev).update("\n").update(canonical(entry)).digest("hex");
}

export function createAuditLog(db, now = Date.now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
      detail TEXT NOT NULL, prev TEXT NOT NULL, hash TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
  `);
  const last = db.prepare("SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1");
  const insert = db.prepare("INSERT INTO audit_log (at, actor, action, detail, prev, hash) VALUES (?, ?, ?, ?, ?, ?)");
  return {
    append({ actor, action, detail = {} }) {
      if (typeof actor !== "string" || typeof action !== "string" || !actor || !action) throw new TypeError("actor and action are required");
      const text = redactSecrets(canonical(detail));
      db.exec("BEGIN IMMEDIATE");
      try {
        const prev = last.get()?.hash ?? genesisHash;
        const at = now();
        const hash = entryHash(prev, { at, actor, action, detail: text });
        const { lastInsertRowid } = insert.run(at, actor, action, text, prev, hash);
        db.exec("COMMIT");
        return { seq: Number(lastInsertRowid), hash };
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    // Walks the whole chain. `brokenAt` is the first row whose link or content no longer matches.
    verify() {
      let prev = genesisHash; let count = 0;
      for (const row of db.prepare("SELECT * FROM audit_log ORDER BY seq").all()) {
        count += 1;
        if (row.prev !== prev || row.hash !== entryHash(prev, { at: row.at, actor: row.actor, action: row.action, detail: row.detail })) return { ok: false, brokenAt: row.seq, count };
        prev = row.hash;
      }
      return { ok: true, brokenAt: null, count };
    },
    recent(limit = 50) { return db.prepare("SELECT seq, at, actor, action, detail FROM audit_log ORDER BY seq DESC LIMIT ?").all(Math.min(Math.max(limit, 1), 500)); },
  };
}
