// Moves connection records between the Mac and the phone. The phone asks (`sync`): it sends what it has and gets the Mac's records
// back in the sealed reply. The Mac answers through `receive`. Merging is the broker's job, so a stale copy can never undo a revoke.
export const MAX_RECORDS = 100;

export function createConnectionSync({ broker, send = null }) {
  return {
    /** Mac side: take the phone's records and answer with ours. */
    receive(records) {
      broker.apply(records);
      return broker.records().slice(0, MAX_RECORDS);
    },
    /** Phone side: one round trip. Returns the ids that changed here. */
    async sync() {
      if (!send) throw new Error("This device has no way to reach the other one.");
      const remote = await send(broker.records().slice(0, MAX_RECORDS));
      return broker.apply(remote);
    },
  };
}
