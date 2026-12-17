// The "what I remember" list. Returns [status, body]. Only a forget is allowed: answers are stored when a command needs them.
export function memoryRoute({ method, input = {}, memory }) {
  if (!memory) return [503, { error: "Memory is not ready on this Mac yet." }];
  const view = () => ({ items: memory.list() });
  if (method === "GET") return [200, view()];
  if (input?.op !== "forget" || typeof input.key !== "string") return [400, { error: "Choose an item to forget." }];
  return memory.forget(input.key) ? [200, view()] : [404, { error: "That item is already gone." }];
}
