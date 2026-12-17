// Connection records in SQLite: one table, created on first use. Rows are checked again on the way out, so a row altered on disk is ignored.
import { validateRecord } from "./connection-record.js";

export function createConnectionStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS connections (
    id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at TEXT NOT NULL, generation INTEGER NOT NULL
  )`);
  const read = row => {
    try { const checked = validateRecord(JSON.parse(row.body)); return checked.ok && checked.record.id === row.id ? checked.record : null; }
    catch { return null; }
  };
  return {
    get(id) { const row = db.prepare("SELECT id, body FROM connections WHERE id = ?").get(id); return row ? read(row) : null; },
    list() { return db.prepare("SELECT id, body FROM connections").all().map(read).filter(Boolean).sort((a, b) => a.appKey.localeCompare(b.appKey) || a.device.localeCompare(b.device)); },
    put(record) {
      if (!validateRecord(record).ok) return false;
      db.prepare("INSERT INTO connections (id, body, updated_at, generation) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at, generation = excluded.generation")
        .run(record.id, JSON.stringify(record), record.updatedAt, record.generation);
      return true;
    },
    remove(id) { db.prepare("DELETE FROM connections WHERE id = ?").run(id); },
  };
}
