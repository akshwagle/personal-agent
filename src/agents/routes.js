// The /api/agents routes, shared by the Mac dashboard and the phone server. Each server authenticates first.
// A phone may add a link, never a folder, and a program on the Mac is turned on, off or removed only on the Mac.
import { AgentError, isPlainObject } from "./limits.js";
import { publicPreview } from "./registry.js";

const item = /^\/api\/agents\/([a-f0-9-]{36})(\/enabled)?$/;
const conflicts = new Set(["agent_changed", "agent_duplicate", "agent_limit"]);

export async function agentRoute({ registry, method, path, request, readBody, phone, ownerCurrent = () => false, commit = work => work(), fail }) {
  if (path !== "/api/agents" && !path.startsWith("/api/agents/")) return null;
  if (!registry) {
    if (path === "/api/agents" && method === "GET") return [200, { agents: [] }];
    throw fail(503, "Your agents are unavailable.");
  }
  const source = body => {
    const { url, folder, token } = body;
    if (typeof folder === "string") {
      if (phone) throw fail(403, "Add a folder on your Mac. On the phone, paste a link.");
      if (url !== undefined || token !== undefined || !folder.startsWith("/") && !folder.startsWith("~/") || folder.length > 1000) {
        throw fail(400, "Enter the full path of the agent's folder.");
      }
      return { folder };
    }
    if (typeof url !== "string") throw fail(400, "Paste the agent's link.");
    return { url: url.trim(), ...(token ? { token } : {}) };
  };
  const body = async keys => {
    const value = await readBody(request, 8192);
    if (!isPlainObject(value) || Object.keys(value).some(key => !keys.includes(key))) throw fail(400, "Check the request and try again.");
    return value;
  };
  try {
    if (path === "/api/agents/hosted" || path.startsWith("/api/agents/hosted/")) {
      if (phone) throw fail(404, "Not found.");
      if (ownerCurrent() !== true) throw fail(401, "Open the private dashboard on your Mac first.");
      if (path === "/api/agents/hosted" && method === "GET") {
        const connectors = await registry.hostedStatus();
        if (ownerCurrent() !== true) throw fail(401, "Open the private dashboard on your Mac first.");
        return [200, { connectors }];
      }
      if (path === "/api/agents/hosted/start" && method === "POST") {
        const value = await body(["connectorId", "digest"]);
        if (typeof value.connectorId !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(value.connectorId) ||
            typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest)) throw fail(400, "Review the connector before signing in.");
        return [201, await registry.startHosted({ ...value, ownerCurrent })];
      }
      throw fail(404, "Not found.");
    }
    if (path === "/api/agents" && method === "GET") return [200, { agents: registry.list({ phone }) }];
    if (path === "/api/agents/preview" && method === "POST") {
      return [200, publicPreview(await registry.preview(source(await body(["url", "folder", "token"]))))];
    }
    if (path === "/api/agents" && method === "POST") {
      const value = await body(["url", "folder", "token", "digest"]);
      if (typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest)) throw fail(400, "Preview the agent before adding it.");
      return [201, await registry.confirm(source(value), value.digest, { commit })];
    }
    const found = item.exec(path);
    if (found) {
      const [, id, enabled] = found;
      const record = registry.get(id);
      const change = !enabled && method === "DELETE" ? "remove" : enabled && method === "POST" ? "enable" : null;
      if (change) {
        const value = change === "enable" ? await body(["enabled"]) : null;
        if (value && typeof value.enabled !== "boolean") throw fail(400, "Choose on or off.");
        if (!record) throw fail(404, "That agent was already removed.");
        if (phone && (record.local || record.hostedOAuth)) throw fail(403, "Change this agent on your Mac.");
        if (record.hostedOAuth && ownerCurrent() !== true) throw fail(401, "Open the private dashboard on your Mac first.");
        commit(() => true);
        if (change === "remove") await registry.remove(id);
        else registry.setEnabled(id, value.enabled);
        return [200, { id, ...(value ? { enabled: value.enabled } : { removed: true }) }];
      }
    }
    throw fail(404, "Not found.");
  } catch (error) {
    if (error instanceof AgentError) throw fail(conflicts.has(error.code) ? 409 : 400, error.message);
    throw error;
  }
}
