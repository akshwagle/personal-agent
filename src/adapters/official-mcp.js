// The official-mcp adapter: the vendor's own agent endpoint (from src/mcp-directory.json), signed in with OAuth 2.1 and PKCE.
// The token stays in the Mac keychain (service-oauth.js). This adapter hands back only its keychain name.
import defaultDirectory from "../mcp-directory.json" with { type: "json" };

const lower = name => String(name).trim().toLowerCase();
const refusal = new Set(["refused-by-service", "needs-registration"]);

/** Starts or continues the sign-in for one endpoint. Shared with the discovered-mcp adapter. */
export async function signInFlow({ oauth, endpoint, remote = null }) {
  const waiting = session => ({ status: "connecting", message: session.message, requirements: [{ key: "sign-in", kind: "sign-in", label: remote ? "Open the sign-in page on your phone" : "Finish signing in on the page that opened in your browser.", done: false, ...(session.url ? { url: session.url } : {}) }] });
  const now = await oauth.status(endpoint);
  if (now.state === "connected") return { status: "connected", tokenRef: oauth.tokenRef(endpoint), requirements: [] };
  if (now.state === "waiting") return waiting(now);
  const begun = await oauth.begin(endpoint, remote ? { remote } : {});
  if (begun.state === "waiting") return waiting(begun);
  if (begun.state === "connected") return { status: "connected", tokenRef: oauth.tokenRef(endpoint), requirements: [] };
  return { status: refusal.has(begun.code) ? "refused" : "failed", code: begun.code, message: begun.message };
}

export const callThrough = async (client, endpoint, tool, args, approval) => {
  const out = await client.call(endpoint, tool, args, { approved: Boolean(approval) });
  return out.needsSignIn ? { ok: false, code: "sign-in-expired" } : out;
};

export function createOfficialMcp({ oauth, client, directory = defaultDirectory, existing = () => false }) {
  const entryFor = name => directory.entries.find(entry => entry.names.includes(lower(name))) ?? null;
  return {
    id: "official-mcp",
    home: "mac",
    available: name => Boolean(entryFor(name)),
    async connect({ name }, _answers, ctx = {}) {
      const entry = entryFor(name);
      if (!entry) return { status: "failed", code: "no-route" };
      if (entry.via === "existing-connection") {
        if (existing(entry.connection)) return { status: "connected" };
        return { status: "needs-you", message: `Sign in to your ${entry.publisher} account on the Mac first.`, requirements: [{ key: `sign-in:${entry.connection}`, kind: "sign-in", label: `Sign in to your ${entry.publisher} account on the Mac`, done: false }] };
      }
      return signInFlow({ oauth, endpoint: entry.endpoint, remote: ctx.remote ?? null });
    },
    async listTools({ name }) { const entry = entryFor(name); return entry && !entry.via ? client.listTools(entry.endpoint) : []; },
    async call({ name }, tool, args, approval) {
      const entry = entryFor(name);
      if (!entry || entry.via) return { ok: false, code: "no-route" };
      return callThrough(client, entry.endpoint, tool, args, approval);
    },
    async disconnect({ name }) { const entry = entryFor(name); if (entry && !entry.via) await oauth.disconnect(entry.endpoint); },
  };
}
