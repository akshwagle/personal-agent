import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { checkGoogleRefresh, getToken, oauthCode, readGoogleDesignation, readPrivateJson, refreshGoogleToken,
  saveCredentials, validClient, verifyGoogleIdentity } from "./calendar.js";
import { privateDataDir } from "./data-dir.js";
import { gmailSendScope } from "./gmail-writer.js";

const name = ".gmail-mcp-send-credentials.json";
const scopes = `openid email ${gmailSendScope}`;
const bindingPattern = /^[a-f0-9]{48}$/;
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,4096}$/;
const refreshPattern = /^[\x21-\x7e]{1,4096}$/;
const subjectPattern = /^[A-Za-z0-9_-]{1,255}$/;
const messages = {
  gmail_mcp_setup: "Link Gmail send access with node scripts/gmail-send-account.mjs login.",
  gmail_mcp_designation: "Save the designated Google account with npm run google:account -- designate before linking Gmail send access.",
  gmail_mcp_connected: "Gmail send access is already linked. Disconnect its local authorization before replacing it.",
  gmail_mcp_reconnect: "Google rejected the saved Gmail send authorization. Disconnect it, sign in again, and approve a new message.",
  gmail_mcp_scope: "Approve the exact message with the current Gmail send connection before dispatch.",
  gmail_mcp_identity: "Google did not verify the designated account for Gmail send access.",
  gmail_mcp_policy: "Check the private Google Desktop client, agent setting, Gmail services, and Standard Tier. Gmail send access requires the exact send scope.",
  gmail_mcp_cancelled: "Gmail send account setup or access was canceled.",
  gmail_mcp_unavailable: "Google did not complete the Gmail authorization request. Check the saved Gmail send setup and try again.",
};

export class GmailMcpAccountError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GmailMcpAccountError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

function translate(error) {
  if (error instanceof GmailMcpAccountError) return error;
  const code = { ENOENT: "gmail_mcp_setup", calendar_connected: "gmail_mcp_connected", calendar_reconnect: "gmail_mcp_reconnect",
    calendar_identity: "gmail_mcp_identity", calendar_policy: "gmail_mcp_policy", calendar_cancelled: "gmail_mcp_cancelled" }[error?.code];
  return new GmailMcpAccountError(code ?? "gmail_mcp_unavailable");
}

function stop(signal) {
  if (signal?.aborted) throw new GmailMcpAccountError("gmail_mcp_cancelled");
}

export function createGmailMcpAccount({ dataDir, fetcher = fetch, callbackServer, now = Date.now } = {}) {
  const credentialPath = () => join(privateDataDir(dataDir), name);

  function designatedAccount() {
    const actor = readGoogleDesignation(dataDir);
    if (!actor) throw new GmailMcpAccountError("gmail_mcp_designation");
    return actor;
  }

  function credentials(path) {
    const actor = designatedAccount();
    const saved = readPrivateJson(path, 8192);
    if (saved?.actor !== actor) throw new GmailMcpAccountError("gmail_mcp_identity");
    if (saved?.version !== 1 || !matches(bindingPattern, saved.bindingId) || !matches(subjectPattern, saved.subject) ||
        !matches(refreshPattern, saved.refreshToken) || !validClient(saved.clientId, saved.clientSecret) ||
        saved.scopes !== scopes || saved.standardTier !== true || saved.agentEnabled !== true) {
      throw new GmailMcpAccountError("gmail_mcp_policy");
    }
    checkGoogleRefresh(path, saved.bindingId);
    return saved;
  }

  function status() {
    try {
      const { actor, bindingId } = credentials(credentialPath());
      return { status: "connected", actor, bindingId };
    } catch (error) {
      return { status: translate(error).code };
    }
  }

  function sendIdentity() {
    try {
      const { actor, bindingId, subject } = credentials(credentialPath());
      return { actor, bindingId, subject };
    } catch { return null; }
  }

  async function login({ clientId, clientSecret, agentEnabled, standardTier, openBrowser, signal } = {}) {
    try {
      stop(signal);
      const path = credentialPath();
      const actor = designatedAccount();
      const current = status().status;
      if (current !== "gmail_mcp_setup") throw new GmailMcpAccountError(current === "connected" ? "gmail_mcp_connected" : current);
      if (!validClient(clientId, clientSecret) || agentEnabled !== true || standardTier !== true || typeof openBrowser !== "function") {
        throw new GmailMcpAccountError("gmail_mcp_policy");
      }

      const client = { clientId, clientSecret };
      const oauth = await oauthCode({ clientId, openBrowser, signal, callbackServer, scopes, email: actor });
      const tokens = await getToken(fetcher, client, { grant_type: "authorization_code", ...oauth }, signal, scopes);
      const subject = await verifyGoogleIdentity(fetcher, tokens.access_token, actor, signal);
      stop(signal);
      if (designatedAccount() !== actor) throw new GmailMcpAccountError("gmail_mcp_identity");
      saveCredentials(path, { version: 1, actor, subject, ...client, scopes, standardTier, agentEnabled,
        bindingId: randomBytes(24).toString("hex"), refreshToken: tokens.refresh_token });
      return status();
    } catch (error) {
      throw translate(error);
    }
  }

  function disconnect() {
    try {
      unlinkSync(credentialPath());
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw translate(error);
    }
  }

  // Refresh only for a currently approved message. Keep the resulting token in
  // this action's closure and reload the local link on each writer check.
  async function prepareGrant(bindingId, { signal, authorize } = {}) {
    try {
      function checkApproval() {
        if (typeof authorize !== "function" || authorize() !== true) throw new GmailMcpAccountError("gmail_mcp_scope");
      }
      stop(signal);
      checkApproval();
      if (!matches(bindingPattern, bindingId)) throw new GmailMcpAccountError("gmail_mcp_scope");
      const path = credentialPath();
      const link = credentials(path);
      if (link.bindingId !== bindingId) throw new GmailMcpAccountError("gmail_mcp_scope");
      function checkLink() {
        checkApproval();
        const active = credentials(path);
        if (["bindingId", "actor", "subject", "clientId", "clientSecret", "refreshToken"].some(key => active[key] !== link[key])) {
          throw new GmailMcpAccountError("gmail_mcp_scope");
        }
      }
      const startedAt = now();
      const { access_token: token, expires_in: lifetime, scope } = await refreshGoogleToken(fetcher, link, path, signal, scopes);
      stop(signal);
      checkLink();
      if (!matches(tokenPattern, token) || typeof scope !== "string" || !Number.isSafeInteger(lifetime) || lifetime < 60 || lifetime > 86_400) {
        throw new GmailMcpAccountError("gmail_mcp_policy");
      }
      const expires = startedAt + lifetime * 1000 - 5000;
      if (now() >= expires) throw new GmailMcpAccountError("gmail_mcp_unavailable");
      const actualSubject = await verifyGoogleIdentity(fetcher, token, link.actor, signal);
      stop(signal);
      if (actualSubject !== link.subject) throw new GmailMcpAccountError("gmail_mcp_identity");
      checkLink();
      return { readGrant(expectedBindingId) {
        try {
          // The staged confirmation worker has its own cancellation signal.
          if (expectedBindingId !== bindingId) throw new GmailMcpAccountError("gmail_mcp_scope");
          checkLink();
          if (now() >= expires) throw new GmailMcpAccountError("gmail_mcp_unavailable");
          return { kind: "gmail-mcp-send", bindingId, actor: link.actor, subject: link.subject, token, scope: gmailSendScope, standardTier: true };
        } catch (error) {
          throw translate(error);
        }
      } };
    } catch (error) {
      throw translate(error);
    }
  }

  return { status, login, disconnect, prepareGrant, sendIdentity };
}
