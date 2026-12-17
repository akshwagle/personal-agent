import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { CalendarError, checkGoogleRefresh, getToken, oauthCode, readGoogleDesignation, readPrivateJson, refreshGoogleToken,
  saveCredentials, validClient, verifyGoogleIdentity } from "./calendar.js";
import { calendarMcpScopes, createCalendarMcpTransport, validMcpCalendarId, verifyCalendarMcpPrimary } from "./calendar-mcp-transport.js";
import { privateDataDir } from "./data-dir.js";

export const calendarMcpReadScopes = "openid email https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.calendarlist.readonly";
const bindingPattern = /^[a-f0-9]{48}$/;
const subjectPattern = /^[A-Za-z0-9_-]{1,255}$/;
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,4096}$/;
const refreshPattern = /^[\x21-\x7e]{1,4096}$/;
const messages = {
  calendar_mcp_setup: "Link Calendar create access with node scripts/calendar-write-account.mjs login.",
  calendar_mcp_designation: "Save the designated Google account before linking Calendar create access.",
  calendar_mcp_connected: "Calendar create access is already linked. Disconnect the local authorization before replacing it.",
  calendar_mcp_reconnect: "Google rejected the saved Calendar create authorization. Disconnect it, sign in again, and approve a new task.",
  calendar_mcp_scope: "Approve this exact event for the current Calendar create connection.",
  calendar_mcp_identity: "Google did not verify the designated account and its primary calendar.",
  calendar_mcp_policy: "Check the private Desktop client, agent setting, Calendar services and Standard Tier for this Calendar create connection.",
  calendar_mcp_cancelled: "The Calendar account operation stopped.",
  calendar_mcp_unavailable: "Google did not complete the Calendar authorization request. Check the saved setup and try again.",
};

export class CalendarMcpAccountError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "CalendarMcpAccountError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

function translate(error) {
  if (error instanceof CalendarMcpAccountError) return error;
  const code = { ENOENT: "calendar_mcp_setup", calendar_connected: "calendar_mcp_connected", calendar_reconnect: "calendar_mcp_reconnect",
    calendar_identity: "calendar_mcp_identity", calendar_policy: "calendar_mcp_policy", calendar_cancelled: "calendar_mcp_cancelled" }[error?.code];
  return new CalendarMcpAccountError(code ?? "calendar_mcp_unavailable");
}

function checkCancellation(signal) {
  if (signal?.aborted) throw new CalendarMcpAccountError("calendar_mcp_cancelled");
}

export function createCalendarMcpAccount({ dataDir, fetcher = fetch, callbackServer, now = Date.now } = {}) {
  const account = createAccount({ dataDir, fetcher, callbackServer, now, name: ".calendar-mcp-write-credentials.json", scopes: calendarMcpScopes });

  async function prepareTransport(bindingId, { signal, authorize } = {}) {
    const { grant, check } = await account.prepare(bindingId, { signal, authorize });
    const credentialVersion = randomBytes(24).toString("hex");
    const transport = createCalendarMcpTransport({ fetcher, readGrant(expected) {
      if (expected !== bindingId) throw new CalendarMcpAccountError("calendar_mcp_scope");
      // Provider confirmation can be handled by a fresh worker signal.
      check();
      const { actor, subject, calendarId, token } = grant;
      return { bindingId, actor, subject, calendarId, token, credentialVersion, scopes: calendarMcpScopes, standardTier: true };
    } });
    return { transport };
  }

  const { status, login, disconnect } = account;
  return { status, login, disconnect, prepareTransport };
}

export function createCalendarMcpReadAccount({ dataDir, fetcher = fetch, callbackServer, now = Date.now } = {}) {
  const account = createAccount({ dataDir, fetcher, callbackServer, now, name: ".calendar-mcp-read-credentials.json", scopes: calendarMcpReadScopes });
  const readError = error => new CalendarError(error.code?.replace(/^calendar_mcp_/, "calendar_").replace(/^calendar_reconnect$/, "calendar_mcp_read_reconnect") ?? "calendar_unavailable");
  function status() {
    const { status, bindingId, calendarId } = account.status();
    return status === "connected" ? { status, bindingId, calendarId } : { status: readError({ code: status }).code };
  }
  async function login(options) {
    try { await account.login(options); return status(); }
    catch (error) { throw readError(error); }
  }
  function disconnect() {
    try { return account.disconnect(); }
    catch (error) { throw readError(error); }
  }
  async function prepareRead(bindingId, options) {
    // Worker approval errors retain their task-level codes across the OAuth layer.
    let approvalError;
    const authorize = () => {
      try { return options?.authorize?.(); }
      catch (error) { approvalError = error; throw error; }
    };
    try {
      const { grant, check } = await account.prepare(bindingId, { ...options, authorize });
      return { ...grant, check() {
        if (options?.signal?.aborted) throw new CalendarError("calendar_cancelled");
        try { check(); return true; }
        catch (error) { throw approvalError ?? readError(translate(error)); }
      } };
    } catch (error) { throw approvalError ?? readError(error); }
  }
  return { status, login, disconnect, prepareRead };
}

function createAccount({ dataDir, fetcher, callbackServer, now, name, scopes }) {
  const credentialPath = () => join(privateDataDir(dataDir), name);

  function designation() {
    const actor = readGoogleDesignation(dataDir);
    if (!actor) throw new CalendarMcpAccountError("calendar_mcp_designation");
    return actor;
  }

  function credentials(path) {
    const actor = designation();
    const saved = readPrivateJson(path, 8192);
    if (saved?.actor !== actor || !validMcpCalendarId(saved.calendarId)) throw new CalendarMcpAccountError("calendar_mcp_identity");
    if (saved.version !== 1 || !matches(bindingPattern, saved.bindingId) || !matches(subjectPattern, saved.subject) ||
        !matches(refreshPattern, saved.refreshToken) || !validClient(saved.clientId, saved.clientSecret) ||
        saved.scopes !== scopes || saved.standardTier !== true || saved.agentEnabled !== true) {
      throw new CalendarMcpAccountError("calendar_mcp_policy");
    }
    checkGoogleRefresh(path, saved.bindingId);
    return saved;
  }

  function status() {
    try {
      const { actor, bindingId, calendarId, subject } = credentials(credentialPath());
      return { status: "connected", actor, bindingId, calendarId, subject };
    } catch (error) {
      return { status: translate(error).code };
    }
  }

  async function login({ clientId, clientSecret, agentEnabled, standardTier, openBrowser, signal } = {}) {
    try {
      checkCancellation(signal);
      const path = credentialPath();
      const actor = designation();
      const current = status().status;
      if (current !== "calendar_mcp_setup") throw new CalendarMcpAccountError(current === "connected" ? "calendar_mcp_connected" : current);
      if (!validClient(clientId, clientSecret) || agentEnabled !== true || standardTier !== true || typeof openBrowser !== "function") {
        throw new CalendarMcpAccountError("calendar_mcp_policy");
      }
      const client = { clientId, clientSecret };
      const oauth = await oauthCode({ clientId, openBrowser, signal, callbackServer, scopes, email: actor });
      const { access_token: token, refresh_token: refreshToken } = await getToken(fetcher, client, { grant_type: "authorization_code", ...oauth }, signal, scopes);
      const subject = await verifyGoogleIdentity(fetcher, token, actor, signal);
      checkCancellation(signal);
      const calendarId = await verifyCalendarMcpPrimary(fetcher, token, signal).catch(error => {
        if (error?.code) throw error;
        throw new CalendarMcpAccountError("calendar_mcp_identity");
      });
      checkCancellation(signal);
      if (designation() !== actor) throw new CalendarMcpAccountError("calendar_mcp_identity");
      saveCredentials(path, { version: 1, actor, subject, calendarId, ...client, scopes, standardTier, agentEnabled,
        bindingId: randomBytes(24).toString("hex"), refreshToken });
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

  async function prepare(bindingId, { signal, authorize } = {}) {
    try {
      function checkApproval() {
        if (typeof authorize !== "function" || authorize() !== true) throw new CalendarMcpAccountError("calendar_mcp_scope");
      }
      checkCancellation(signal);
      checkApproval();
      if (!matches(bindingPattern, bindingId)) throw new CalendarMcpAccountError("calendar_mcp_scope");
      const path = credentialPath();
      const link = credentials(path);
      if (link.bindingId !== bindingId) throw new CalendarMcpAccountError("calendar_mcp_scope");

      function checkLink() {
        checkApproval();
        const active = credentials(path);
        if (["bindingId", "actor", "subject", "calendarId", "clientId", "clientSecret", "refreshToken"].some(key => active[key] !== link[key])) {
          throw new CalendarMcpAccountError("calendar_mcp_scope");
        }
      }

      const started = now();
      const { access_token: token, expires_in: lifetime, scope } = await refreshGoogleToken(fetcher, link, path, signal, scopes);
      checkCancellation(signal);
      checkLink();
      if (!matches(tokenPattern, token) || typeof scope !== "string" || !Number.isSafeInteger(lifetime) || lifetime < 60 || lifetime > 86_400) {
        throw new CalendarMcpAccountError("calendar_mcp_policy");
      }
      const expiry = started + lifetime * 1000 - 5000;
      if (now() >= expiry) throw new CalendarMcpAccountError("calendar_mcp_unavailable");
      const { actor, subject, calendarId } = link;
      return { grant: { actor, subject, calendarId, token }, check() {
        checkLink();
        if (now() >= expiry) throw new CalendarMcpAccountError("calendar_mcp_unavailable");
      } };
    } catch (error) {
      throw translate(error);
    }
  }

  return { status, login, disconnect, prepare };
}
