// Says honestly whether a finished action can be undone. A take-back is offered only when the provider operation really exists.
// Everything else says it cannot be taken back, so the owner is never promised an undo that would not work.

const takeBacks = new Map([
  ["calendar.create", { operation: "calendar.cancel", label: "Cancel this event", needs: "eventId", missing: "The event id was not recorded, so the event cannot be cancelled from here." }],
]);

const cannot = "This cannot be taken back. Ask the person or open the destination to fix it.";

export function takeBackFor(receipt) {
  if (!receipt || typeof receipt.operation !== "string") return { available: false, reason: cannot };
  if (receipt.state !== "done") return { available: false, reason: "This action did not finish." };
  const entry = takeBacks.get(receipt.operation);
  if (!entry) return { available: false, reason: cannot };
  if (typeof receipt[entry.needs] !== "string" || !receipt[entry.needs]) return { available: false, reason: entry.missing };
  return { available: true, operation: entry.operation, label: entry.label };
}
