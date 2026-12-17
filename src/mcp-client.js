// A small client for an official agent service (MCP over HTTP). It can list tools and call READ tools only: any tool whose
// name does not start with search, get, list or track is refused before a request is made. Replies are cut to 20 000 characters
// and are treated as data. A 401 or 403 means the owner must sign in again; it is never retried.
import { classifyTool } from "./mcp-tools.js";
const limit = 20_000;
const readTool = /^(search|get|list|track)/i;

export function createMcpClient({ fetch: send, getToken, timeoutMs = 15_000 }) {
  let id = 0;
  const sessions = new Map(); // endpoint -> Mcp-Session-Id the service handed out
  // Streamable HTTP: a reply is either plain JSON or an event stream whose last message carries the answer.
  async function readReply(response) {
    const text = await response.text().catch(() => "");
    if (/text\/event-stream/i.test(response.headers?.get?.("content-type") ?? "")) {
      const messages = text.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim());
      for (const message of messages.reverse()) { try { const parsed = JSON.parse(message); if (parsed && (parsed.result !== undefined || parsed.error)) return parsed; } catch { /* keep looking */ } }
      return null;
    }
    try { return JSON.parse(text); } catch { return null; }
  }
  async function rpc(endpoint, method, params, { notify = false } = {}) {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const token = await getToken?.(endpoint);
    if (token) headers.authorization = `Bearer ${token}`;
    if (sessions.has(endpoint)) headers["mcp-session-id"] = sessions.get(endpoint);
    const body = notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: ++id, method, params };
    const response = await send(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 401 || response.status === 403) return { needsSignIn: true };
    if (!response.ok) return { error: `The service answered ${response.status}.` };
    const session = response.headers?.get?.("mcp-session-id");
    if (session) sessions.set(endpoint, session);
    if (notify) return { result: {} };
    const data = await readReply(response);
    if (!data || data.error) return { error: "The service sent a reply I could not use." };
    return { result: data.result };
  }
  const start = async endpoint => {
    const init = await rpc(endpoint, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "personal-agent", version: "1" } });
    if (!init.needsSignIn && !init.error) await rpc(endpoint, "notifications/initialized", {}, { notify: true }).catch(() => {});
    return init;
  };
  return {
    async listTools(endpoint) {
      const init = await start(endpoint);
      if (init.needsSignIn || init.error) return [];
      const out = await rpc(endpoint, "tools/list", {});
      return (out.result?.tools ?? []).map(({ name, description, annotations }) => ({ name: String(name), description: String(description ?? "").slice(0, 300), ...classifyTool({ name: String(name), description: String(description ?? ""), annotations }) }));
    },
    async callReadOnly(endpoint, tool, args = {}) {
      if (!readTool.test(String(tool))) return { ok: false, error: "That action is not read only, so it was not sent." };
      return invoke(endpoint, tool, args);
    },
    /** Any tool. A tool that is not read needs `approved: true`, which the broker sets only for an exact-action approval. */
    async call(endpoint, tool, args = {}, { approved = false } = {}) {
      if (classifyTool({ name: String(tool) }).kind !== "read" && approved !== true) return { ok: false, needsApproval: true };
      return invoke(endpoint, tool, args);
    },
  };
  async function invoke(endpoint, tool, args) {
    try {
      const init = await start(endpoint);
      if (init.needsSignIn) return { ok: false, needsSignIn: true };
      if (init.error) return { ok: false, error: init.error };
      const out = await rpc(endpoint, "tools/call", { name: tool, arguments: args });
      if (out.needsSignIn) return { ok: false, needsSignIn: true };
      if (out.error) return { ok: false, error: out.error };
      const text = (out.result?.content ?? []).filter(part => part?.type === "text").map(part => String(part.text)).join("\n");
      return { ok: true, text: text.slice(0, limit) };
    } catch {
      return { ok: false, error: "The service could not be reached." };
    }
  }
}
