// Finds the agent service for an app by name: first the curated directory in this repo, then the official MCP registry.
// A registry hit is only a suggestion. The owner sees its publisher and address and must accept it before anything is sent to it.
import directory from "./mcp-directory.json" with { type: "json" };

const registry = "https://registry.modelcontextprotocol.io/v0.1/servers";
const lower = name => String(name).trim().toLowerCase();
const isHttps = value => { try { return new URL(value).protocol === "https:"; } catch { return false; } };

export const directoryEntry = name => directory.entries.find(entry => entry.names.includes(lower(name))) ?? null;

export async function lookupApp(name, { fetch: send = fetch, timeoutMs = 10_000 } = {}) {
  const entry = directoryEntry(name);
  if (entry) return { source: "directory", ...entry };
  try {
    const response = await send(`${registry}?search=${encodeURIComponent(String(name).trim())}&version=latest&limit=10`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const wanted = lower(name);
    for (const item of (await response.json())?.servers ?? []) {
      const server = item?.server ?? item;
      const last = lower(String(server?.name ?? "").split("/").pop());
      const title = lower(server?.title ?? "");
      if (!(last === wanted || title === wanted || last.startsWith(`${wanted}-`) || last.startsWith(`${wanted}_`))) continue;
      const remote = (server.remotes ?? []).find(item => item?.type === "streamable-http" && isHttps(item.url));
      if (!remote) continue;
      return { source: "registry", endpoint: remote.url, publisher: String(server.name), title: String(server.title ?? server.name), sourceUrl: isHttps(server.websiteUrl) ? server.websiteUrl : null };
    }
  } catch { /* offline or a bad reply: the next adapter takes over */ }
  return null;
}
