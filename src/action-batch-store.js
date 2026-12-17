export function createActionBatchStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS action_batch_steps (
      task_id TEXT NOT NULL REFERENCES tasks(id), step_index INTEGER NOT NULL CHECK(step_index>=0),
      effect TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('reserved','dispatched','verified','released')),
      result TEXT, PRIMARY KEY(task_id,step_index), CHECK((state='verified')=(result IS NOT NULL))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS action_batch_effect ON action_batch_steps(effect) WHERE state!='released';
  `);
  const active = db.prepare("SELECT 1 FROM action_batch_steps WHERE effect=? AND state!='released'");
  const insert = db.prepare("INSERT INTO action_batch_steps(task_id,step_index,effect,state) VALUES(?,?,?,'reserved')");
  const select = db.prepare("SELECT step_index AS 'index',state,result FROM action_batch_steps WHERE task_id=? ORDER BY step_index");
  const dispatch = db.prepare(`UPDATE action_batch_steps SET state='dispatched' WHERE task_id=? AND step_index=? AND state='reserved'
    AND NOT EXISTS(SELECT 1 FROM action_batch_steps s WHERE s.task_id=? AND s.step_index<? AND s.state!='verified')`);
  const verify = db.prepare("UPDATE action_batch_steps SET state='verified',result=? WHERE task_id=? AND step_index=? AND state='dispatched'");
  const verified = db.prepare("SELECT result FROM action_batch_steps WHERE task_id=? AND step_index=? AND state='verified'");
  const enrich = db.prepare("UPDATE action_batch_steps SET result=? WHERE task_id=? AND step_index=? AND state='verified'");
  const release = db.prepare("UPDATE action_batch_steps SET state='released' WHERE task_id=? AND state='reserved'");
  return {
    occupies: effect => !!active.get(effect),
    reserve(id, effects) { effects.forEach((effect, index) => insert.run(id, index, effect)); },
    steps(id) { return select.all(id).map(({ index, state, result }) => ({ index, state, result: result ? JSON.parse(result) : null })); },
    begin: (id, index) => dispatch.run(id, index, id, index).changes === 1,
    record(id, index, result) {
      const encoded = JSON.stringify(result);
      if (verify.run(encoded, id, index).changes === 1) return "verified";
      const existing = verified.get(id, index);
      if (!existing) return null;
      const saved = JSON.parse(existing.result).receipt;
      const { receipt } = result;
      if (["provider", "channelId", "timestamp", "recipientId"].some(key => saved[key] !== receipt[key]) ||
          (saved.permalink && receipt.permalink && saved.permalink !== receipt.permalink)) return null;
      if (!saved.permalink && receipt.permalink) enrich.run(encoded, id, index);
      return "current";
    },
    release: id => release.run(id).changes,
  };
}
