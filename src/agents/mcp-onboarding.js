import { createServer } from "node:http";
import { join } from "node:path";
import { readPrivateJson } from "../calendar.js";
import { createMcpOAuth, OAuthError } from "../mcp-oauth.js";
import { AgentError, cleanText, digestOf, isPlainObject, limits } from "./limits.js";

const callbackPath = "/hosted-mcp/callback";
const connectorIdFormat = /^[a-z0-9][a-z0-9-]{0,39}$/;
const toolName = /^[A-Za-z0-9_.-]{1,128}$/;
const scopeFormat = /^[\x21\x23-\x5B\x5D-\x7E]{1,128}$/;
const callbackState = /^[A-Za-z0-9_-]{32}$/;
const ownerOnly = () => new AgentError("Open your private dashboard on the Mac to set up a hosted connector.", "agent_auth");
const unavailable = () => new AgentError("The hosted connector configuration is unavailable.", "agent_auth");
const exactKeys = (record, fields) => isPlainObject(record) && Object.keys(record).length === fields.length && fields.every(key => Object.hasOwn(record, key));

function publicUrl(value) {
  try {
    const url = new URL(value);
    return typeof value === "string" && value.length <= 2048 && url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search &&
      !url.port && /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname) && !/\.(?:local|internal|localhost)$/i.test(url.hostname) &&
      (url.href === value || `${value}/` === url.href) ? url : null;
  } catch { return null; }
}

export function loadHostedMcpConfiguration(dataDir) {
  try { return readPrivateJson(join(dataDir, ".hosted-mcp.json"), 32_768); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw unavailable();
  }
}

function readCatalog(configuration) {
  if (!exactKeys(configuration, ["version", "callbackPort", "connectors"]) || configuration.version !== 1 ||
      !Number.isInteger(configuration.callbackPort) || configuration.callbackPort < 1024 || configuration.callbackPort > 65_535 ||
      !Array.isArray(configuration.connectors) || configuration.connectors.length < 1 || configuration.connectors.length > 8) throw unavailable();
  const entries = new Map();
  for (const entry of configuration.connectors) {
    if (!exactKeys(entry, ["connectorId", "name", "resource", "issuer", "clientId", "jwksUri", "scopes", "subject", "tools"]) ||
        typeof entry.connectorId !== "string" || !connectorIdFormat.test(entry.connectorId) || entries.has(entry.connectorId) ||
        !entry.name || !/^[a-z0-9]/i.test(entry.name) || cleanText(entry.name, limits.name, { lines: false }) !== entry.name ||
        [...entries.values()].some(item => item.name.toLowerCase() === entry.name.toLowerCase()) ||
        !publicUrl(entry.resource) || !publicUrl(entry.issuer) || publicUrl(entry.jwksUri)?.origin !== publicUrl(entry.issuer)?.origin ||
        typeof entry.clientId !== "string" || !/^[\x21-\x7e]{1,255}$/.test(entry.clientId) ||
        typeof entry.subject !== "string" || !/^[\x21-\x7e]{1,255}$/.test(entry.subject) ||
        !Array.isArray(entry.scopes) || entry.scopes.length > 16 || !entry.scopes.includes("openid") ||
        entry.scopes.some(scope => typeof scope !== "string" || !scopeFormat.test(scope)) || new Set(entry.scopes).size !== entry.scopes.length ||
        !Array.isArray(entry.tools) || !entry.tools.length || entry.tools.length > 8 ||
        entry.tools.some(tool => typeof tool !== "string" || !toolName.test(tool)) || new Set(entry.tools).size !== entry.tools.length) throw unavailable();
    const pinned = { ...entry, scopes: Object.freeze([...entry.scopes].sort()), tools: Object.freeze([...entry.tools]) };
    entries.set(entry.connectorId, Object.freeze({ ...pinned, digest: digestOf(pinned) }));
  }
  return entries;
}

export function createHostedMcpOnboarding({ configuration, secrets, fetchFn, now = Date.now } = {}) {
  if (!configuration) return null;
  const catalog = readCatalog(configuration);
  const origin = `http://127.0.0.1:${configuration.callbackPort}`;
  const pending = new Map();
  const starts = new Set();
  const results = new Map();
  const oauth = createMcpOAuth({ secrets, fetchFn, now, redirectUri: origin + callbackPath, connectors: Object.fromEntries(catalog) });
  let listener;
  let listening;
  let closed = false;

  function expire() {
    for (const [state, attempt] of pending) if (closed || attempt.expiresAt <= now() || !attempt.ownerCurrent()) {
      oauth.cancel({ state, ownerBinding: attempt.account.ownerBinding });
      pending.delete(state);
    }
  }

  async function callback(request, response) {
    const reply = (status, message) => {
      response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'",
        "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", Connection: "close" });
      response.end(message);
    };
    if (closed || request.method !== "GET" || request.headers.host !== new URL(origin).host || !request.url?.startsWith("/") ||
        request.url.startsWith("//") || request.url.length > 8192) return reply(400, "Invalid connector callback.");
    const url = new URL(request.url, origin);
    const state = url.searchParams.get("state");
    if (url.origin !== origin || url.pathname !== callbackPath || !callbackState.test(state ?? "") || url.searchParams.getAll("state").length !== 1) {
      return reply(400, "Invalid connector callback.");
    }
    expire();
    const attempt = pending.get(state);
    if (!attempt) return reply(400, "This connector sign-in expired. Return to Personal Agent.");
    pending.delete(state);
    starts.add(attempt.account.connectorId);
    try {
      const code = url.searchParams.get("code");
      if (!code || url.searchParams.has("error") || url.searchParams.getAll("code").length !== 1 || url.searchParams.getAll("iss").length > 1) {
        results.set(attempt.account.connectorId, "sign-in-cancelled");
        return reply(400, "Connector sign-in was not completed. Return to Personal Agent.");
      }
      const authorize = () => !closed && attempt.expiresAt > now() && attempt.ownerCurrent();
      const connected = await oauth.complete({ state, code, iss: url.searchParams.get("iss") ?? undefined, ownerBinding: attempt.account.ownerBinding, authorize });
      try {
        await attempt.onComplete(connected, { ...attempt.account, authorize });
      } catch (error) {
        await oauth.forget(connected.id, attempt.account);
        throw error;
      }
      results.delete(attempt.account.connectorId);
      return reply(200, "Connector linked. Return to Personal Agent.");
    } catch (error) {
      results.set(attempt.account.connectorId, error instanceof OAuthError ? error.code : "link-failed");
      return reply(400, "Connector sign-in could not be verified. Return to Personal Agent.");
    } finally {
      oauth.cancel({ state, ownerBinding: attempt.account.ownerBinding });
      starts.delete(attempt.account.connectorId);
    }
  }

  async function listen() {
    if (closed) throw unavailable();
    if (!listening) {
      listener = createServer({ headersTimeout: 5000, requestTimeout: 7000 }, (request, response) => {
        void callback(request, response).catch(() => response.destroy());
      });
      listening = new Promise((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(configuration.callbackPort, "127.0.0.1", () => { listener.unref(); resolve(); });
      }).catch(() => { listening = null; throw unavailable(); });
    }
    await listening;
  }

  return {
    connectors() {
      expire();
      return [...catalog.values()].map(({ connectorId, name, resource, issuer, scopes, tools, digest }) => ({ connectorId, name, resource, issuer, scopes, tools, digest,
        status: starts.has(connectorId) || [...pending.values()].some(value => value.account.connectorId === connectorId) ? "awaiting-sign-in" : results.get(connectorId) ?? "configured" }));
    },
    get: connectorId => catalog.get(connectorId),
    async begin({ connectorId, digest, ownerBinding, ownerCurrent, onComplete }) {
      if (typeof ownerCurrent !== "function" || ownerCurrent() !== true) throw ownerOnly();
      const connector = catalog.get(connectorId);
      if (!connector || connector.digest !== digest) throw new AgentError("Review the current connector setup before signing in.", "agent_changed");
      expire();
      if (starts.has(connectorId) || [...pending.values()].some(value => value.account.connectorId === connectorId)) {
        throw new AgentError("A sign-in is already waiting for this connector.", "agent_changed");
      }
      starts.add(connectorId);
      const account = { connectorId, ownerBinding, subject: connector.subject };
      try {
        await listen();
        const { state, authorizeUrl, expiresAt } = await oauth.begin({ ...account, authorize: () => !closed && ownerCurrent() });
        if (closed || !ownerCurrent()) { oauth.cancel({ state, ownerBinding }); throw ownerOnly(); }
        pending.set(state, { account, ownerCurrent, expiresAt, onComplete });
        results.delete(connectorId);
        return { authorizeUrl, expiresAt };
      } catch (error) {
        if (error instanceof OAuthError) throw new AgentError(error.message, "agent_auth");
        throw error;
      } finally { starts.delete(connectorId); }
    },
    token: oauth.token,
    status: oauth.status,
    forget: oauth.forget,
    close() {
      closed = true;
      expire();
      if (listener) {
        listener.close();
        listener.closeAllConnections();
      }
    },
  };
}
