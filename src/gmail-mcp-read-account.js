import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  CalendarError, checkGoogleRefresh, getToken, oauthCode, readGoogleDesignation, readPrivateJson,
  refreshGoogleToken, saveCredentials, validClient, verifyGoogleIdentity,
} from "./calendar.js";
import { privateDataDir } from "./data-dir.js";
import { GoogleConnectionError } from "./google-connections.js";

export const gmailMcpReadScopes = "openid email https://www.googleapis.com/auth/gmail.messages.readonly";

const name = ".gmail-mcp-read-credentials.json";
const kind = "gmail-mcp-read";
const bindingPattern = /^[a-f0-9]{48}$/;
const subjectPattern = /^[A-Za-z0-9_-]{1,255}$/;
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,4096}$/;
const refreshPattern = /^[\x21-\x7e]{1,4096}$/;
const linkFields = ["bindingId", "actor", "subject", "clientId", "clientSecret", "refreshToken"];
const command = "npm run gmail:mcp-read-account --";
const messages = {
  setup: `Link read-only Gmail MCP access with ${command} login.`,
  designation: "Save the designated Google account with npm run google:account -- designate before linking Gmail MCP reads.",
  connected: "Gmail MCP read access is already linked. Disconnect that local authorization before replacing it.",
  scope: "Approve a new exact read with the current Gmail MCP connection.",
  identity: "Google did not verify the designated account for Gmail MCP reads.",
  policy: "Check the private Desktop OAuth client, Gmail MCP agent setting, Standard Tier, and exact read-only scope.",
  unavailable: "Google did not complete the Gmail MCP authorization request. Check the connection and try again.",
  cancelled: "The Gmail MCP read operation stopped.",
  reconnect: `Google rejected the saved Gmail MCP read authorization. Run ${command} disconnect, then ${command} login and approve a new read.`,
  quota: "Google Gmail reached its request limit. Try again later.",
};

export class GmailMcpReadAccountError extends GoogleConnectionError {
  constructor(reason) {
    super("google_unavailable", "gmail");
    this.name = "GmailMcpReadAccountError";
    this.message = messages[reason];
    this.code = `google_gmail_mcp_${reason}`;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const failure = reason => new GmailMcpReadAccountError(reason);

function accountError(error, fallback = "unavailable") {
  if (error instanceof GmailMcpReadAccountError) return error;
  const reason = error instanceof CalendarError ? error.code.slice("calendar_".length) : error?.code === "ENOENT" ? "setup" : fallback;
  return failure(Object.hasOwn(messages, reason) ? reason : fallback);
}

export function createGmailMcpReadAccount({ dataDir, fetcher = fetch, callbackServer, now = Date.now } = {}) {
  function credentialPath() {
    try { return join(privateDataDir(dataDir), name); }
    catch (error) { throw accountError(error, "policy"); }
  }

  function designation() {
    const actor = readGoogleDesignation(dataDir);
    if (!actor) throw failure("designation");
    return actor;
  }

  function credentials(path) {
    try {
      const actor = designation();
      const link = readPrivateJson(path, 8192);
      if (link?.actor !== actor) throw failure("identity");
      if (link.kind !== kind || link.version !== 1 || !matches(bindingPattern, link.bindingId) || !matches(subjectPattern, link.subject) ||
          !matches(refreshPattern, link.refreshToken) || !validClient(link.clientId, link.clientSecret) || link.scopes !== gmailMcpReadScopes ||
          link.standardTier !== true || link.agentEnabled !== true) throw failure("policy");
      return link;
    } catch (error) { throw accountError(error, "policy"); }
  }

  function status() {
    let bindingId;
    try {
      const path = credentialPath();
      ({ bindingId } = credentials(path));
      checkGoogleRefresh(path, bindingId);
      return { status: "connected", bindingId };
    } catch (error) {
      const result = { status: accountError(error).code };
      if (result.status === "google_gmail_mcp_reconnect" && bindingId) {
        Object.defineProperty(result, "reauthorizationBindingId", { value: bindingId });
      }
      return result;
    }
  }

  function readIdentity() {
    try {
      const path = credentialPath();
      const { actor, subject, bindingId } = credentials(path);
      checkGoogleRefresh(path, bindingId);
      return { actor, subject, bindingId };
    } catch { return null; }
  }

  async function login({ clientId, clientSecret, agentEnabled, standardTier, openBrowser, signal } = {}) {
    try {
      const actor = designation();
      const path = credentialPath();
      const current = status().status;
      function checkSetup() {
        if (signal?.aborted) throw failure("cancelled");
        if (designation() !== actor) throw failure("identity");
      }
      checkSetup();
      if (current === "connected") throw failure("connected");
      if (current !== "google_gmail_mcp_setup") throw failure(current.slice("google_gmail_mcp_".length));
      if (!validClient(clientId, clientSecret) || agentEnabled !== true || standardTier !== true || typeof openBrowser !== "function") throw failure("policy");

      const scopes = gmailMcpReadScopes;
      const client = { clientId, clientSecret };
      const oauth = await oauthCode({ clientId, openBrowser, signal, callbackServer, scopes, email: actor });
      checkSetup();
      const { access_token: token, refresh_token: refreshToken } = await getToken(fetcher, client, { grant_type: "authorization_code", ...oauth }, signal, scopes);
      checkSetup();
      if (!matches(tokenPattern, token)) throw failure("policy");
      const subject = await verifyGoogleIdentity(fetcher, token, actor, signal);
      checkSetup();
      saveCredentials(path, { kind, version: 1, actor, subject, bindingId: randomBytes(24).toString("hex"), ...client, refreshToken,
        scopes, standardTier, agentEnabled });
      return status();
    } catch (error) { throw accountError(error); }
  }

  function disconnect() {
    try { unlinkSync(credentialPath()); return true; }
    catch (error) {
      if (error?.code === "ENOENT") return false;
      throw accountError(error);
    }
  }

  async function prepareRead(bindingId, { signal, authorize } = {}) {
    function checkApproval() {
      if (signal?.aborted) throw failure("cancelled");
      if (typeof authorize !== "function" || authorize() !== true || !matches(bindingPattern, bindingId)) throw failure("scope");
      if (signal?.aborted) throw failure("cancelled");
    }
    checkApproval();
    const path = credentialPath();
    const link = credentials(path);
    if (link.bindingId !== bindingId) throw failure("scope");
    function checkLink() {
      checkApproval();
      let current;
      try { current = credentials(path); }
      catch (error) {
        if (error.code === "google_gmail_mcp_setup") throw failure("scope");
        throw error;
      }
      if (linkFields.some(field => current[field] !== link[field])) throw failure("scope");
    }
    function checkMarker() {
      try { checkGoogleRefresh(path, bindingId); }
      catch (error) { throw accountError(error); }
    }
    checkLink();
    checkMarker();
    const started = now();
    let result;
    try { result = await refreshGoogleToken(fetcher, link, path, signal, gmailMcpReadScopes); }
    catch (error) {
      checkLink();
      throw accountError(error);
    }
    checkLink();
    checkMarker();
    const { access_token: token, expires_in: lifetime, scope } = result;
    if (!matches(tokenPattern, token) || typeof scope !== "string" || !Number.isSafeInteger(lifetime) || lifetime < 60 || lifetime > 86_400) throw failure("policy");
    const expires = started + lifetime * 1000 - 5000;
    function checkExpiry() {
      if (now() >= expires) throw failure("unavailable");
    }
    checkExpiry();
    return Object.freeze({ actor: link.actor, subject: link.subject, token, check() {
      checkLink();
      checkMarker();
      checkExpiry();
      return true;
    } });
  }

  return { status, login, disconnect, readIdentity, prepareRead };
}
