// The discovered-mcp adapter: an agent service found in the official MCP registry. The registry lists whoever publishes, so a hit
// is shown to the owner with its publisher and address, and nothing is sent to it (no sign-in, no tool call) until they accept that exact address.
import { lookupApp } from "../mcp-registry.js";
import { signInFlow, callThrough } from "./official-mcp.js";

export function createDiscoveredMcp({ oauth, client, lookup = lookupApp }) {
  const found = new Map();
  const find = async name => {
    const key = String(name).trim().toLowerCase();
    if (found.has(key)) return found.get(key);
    const hit = await lookup(name);
    // A failed lookup is not remembered: the registry may simply have been unreachable a moment ago.
    if (hit) found.set(key, hit);
    return hit;
  };
  const accepted = (hit, answers) => answers?.["accept-server"] === hit.endpoint;
  return {
    id: "discovered-mcp",
    home: "mac",
    available: async name => (await find(name))?.source === "registry",
    async connect({ name }, answers, ctx = {}) {
      const hit = await find(name);
      if (hit?.source !== "registry") return { status: "failed", code: "no-route" };
      if (!accepted(hit, answers)) {
        const message = `The MCP registry lists "${hit.title}" from ${hit.publisher} at ${hit.endpoint}. Nothing has been sent to it. Accept this address to continue.`;
        return { status: "needs-you", message, requirements: [{ key: "accept-server", kind: "question", label: message.slice(0, 200), done: false }] };
      }
      return signInFlow({ oauth, endpoint: hit.endpoint, remote: ctx.remote ?? null });
    },
    async listTools({ name }, answers) { const hit = await find(name); return hit && accepted(hit, answers) ? client.listTools(hit.endpoint) : []; },
    async call({ name }, tool, args, approval, answers) {
      const hit = await find(name);
      return hit && accepted(hit, answers) ? callThrough(client, hit.endpoint, tool, args, approval) : { ok: false, code: "not-connected" };
    },
    async disconnect({ name }) { const hit = await find(name); if (hit) await oauth.disconnect(hit.endpoint); },
  };
}
