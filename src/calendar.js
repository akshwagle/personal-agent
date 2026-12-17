import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, closeSync, fstatSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { privateDataDir } from "./data-dir.js";

const authEndpoint = "https://accounts.google.com/o/oauth2/v2/auth";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const identityUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const calendarEndpoint = "https://www.googleapis.com/calendar/v3/calendars/";
const googleScope = "https://www.googleapis.com/auth/calendar.events.owned.readonly";
const accountFile = ".google-account.json";
const credentialsName = ".google-calendar-credentials.json";
const calendarPattern = /^(?:primary|[a-zA-Z0-9._%+@-]{1,254})$/;
const googleClientId = /^[a-zA-Z0-9-]{6,140}\.apps\.googleusercontent\.com$/;
const opaqueToken = /^[\x21-\x7e]{1,4096}$/;
const emailPattern = /^[^\s@\p{Cc}\p{Cf}]{1,100}@[^\s@\p{Cc}\p{Cf}]{1,100}\.[^\s@\p{Cc}\p{Cf}]{1,30}$/u;
const timestampPattern = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const maxRange = 31 * 86_400_000;
const maxEvents = 40;
const maxResponse = 100_000;

const messages = {
  calendar_setup: "Connect the chosen Google Calendar from a local Mac terminal first.",
  calendar_reconnect: "Google no longer accepts the saved Calendar authorization. On the Mac, run npm run calendar:account -- disconnect, then npm run calendar:account -- login. Approve a new read after reconnecting.",
  calendar_mcp_read_reconnect: "Google rejected the Calendar MCP read authorization. Run npm run calendar:mcp-read-account -- disconnect, then run its login command and approve a new read.",
  calendar_designation: "Designate your Google account first with node scripts/google-account.mjs designate.",
  calendar_identity: "The Calendar connection does not match the designated Google account. Disconnect it and link it again.",
  calendar_policy: "Google Calendar could not confirm the approved read-only connection and no-charge tier.",
  calendar_scope: "Approve the exact connected calendar and an end-exclusive time range of up to 31 days.",
  calendar_unavailable: "Google Calendar did not return a usable response. Review the connection and retry.",
  calendar_quota: "Google Calendar reached its request limit. Try again later.",
  calendar_cancelled: "The Calendar operation stopped.",
  calendar_connected: "A Google Calendar connection already exists. Disconnect it explicitly before changing calendars.",
};

export class CalendarError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "CalendarError";
    this.code = code;
  }
}

function dateOnly(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.valueOf()) && date.toISOString().startsWith(value);
}

function timestamp(value) {
  if (typeof value !== "string") return null;
  const date = timestampPattern.exec(value)?.[1];
  if (!dateOnly(date)) return null;
  const time = new Date(value);
  return Number.isFinite(time.valueOf()) ? time.toISOString() : null;
}

function validCalendar(id) {
  return typeof id === "string" && calendarPattern.test(id) && id !== "." && id !== "..";
}

export function calendarRange(input) {
  if (!input || !validCalendar(input.calendarId)) return null;
  const timeMin = timestamp(input.timeMin);
  const timeMax = timestamp(input.timeMax);
  const duration = Date.parse(timeMax) - Date.parse(timeMin);
  // Google Calendar ignores fractional seconds in events.list time bounds.
  if (!(duration > 0 && duration <= maxRange) || !timeMin.endsWith(".000Z") || !timeMax.endsWith(".000Z")) return null;
  return { calendarId: input.calendarId, timeMin, timeMax };
}

export function calendarScope(input) {
  const range = calendarRange(input);
  if (!range) return null;
  const scope = `${range.calendarId} · ${range.timeMin} to ${range.timeMax}`;
  return input.source === "mcp" ? `Calendar MCP ${input.bindingId} · ${scope}` : scope;
}

export function readPrivateJson(path, maxBytes) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid() || stat.size > maxBytes) {
      throw new CalendarError("calendar_policy");
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

export function validClient(clientId, clientSecret) {
  return typeof clientId === "string" && googleClientId.test(clientId) &&
    typeof clientSecret === "string" && /^[a-zA-Z0-9_-]{6,256}$/.test(clientSecret);
}

export function loadCalendarClient(path) {
  try {
    const bundle = readPrivateJson(path, 8192);
    const clientId = bundle.installed?.client_id;
    const clientSecret = bundle.installed?.client_secret;
    if (!validClient(clientId, clientSecret)) throw new CalendarError("calendar_policy");
    return { clientId, clientSecret };
  } catch {
    throw new CalendarError("calendar_policy");
  }
}

export function validateGoogleEmail(email) {
  if (typeof email !== "string" || !emailPattern.test(email)) throw new CalendarError("calendar_identity");
  return email.toLowerCase();
}

export function readGoogleDesignation(dataDir) {
  try {
    const record = readPrivateJson(join(privateDataDir(dataDir), accountFile), 1024);
    if (record?.version !== 1) throw new CalendarError("calendar_policy");
    return validateGoogleEmail(record.email);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error instanceof CalendarError ? error : new CalendarError("calendar_policy");
  }
}

export function saveGoogleDesignation(dataDir, email) {
  email = validateGoogleEmail(email);
  const existing = readGoogleDesignation(dataDir);
  if (existing && existing !== email) throw new CalendarError("calendar_identity");
  if (!existing) saveCredentials(join(privateDataDir(dataDir), accountFile), { version: 1, email });
}

function validSubject(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,255}$/.test(value);
}

export async function verifyGoogleIdentity(fetcher, token, email, signal) {
  const identity = await googleJson(fetcher, identityUrl, {
    method: "GET", headers: { Authorization: "Bearer " + token, Accept: "application/json" },
  }, signal);
  if (identity?.email_verified !== true || !validSubject(identity.sub) || validateGoogleEmail(identity.email) !== email) {
    throw new CalendarError("calendar_identity");
  }
  return identity.sub;
}

function calendarScopes(email) {
  return email ? "openid email " + googleScope : googleScope;
}

function loadCredentials(path, dataDir) {
  try {
    const result = readPrivateJson(path, 8192);
    if (result.version !== 1 || !validClient(result.clientId, result.clientSecret) ||
        !validCalendar(result.calendarId) || typeof result.refreshToken !== "string" ||
        !opaqueToken.test(result.refreshToken) || typeof result.bindingId !== "string" ||
        !/^[a-f0-9]{48}$/.test(result.bindingId) || result.scope !== calendarScopes(result.email) || result.standardTier !== true) {
      throw new CalendarError("calendar_policy");
    }
    const email = readGoogleDesignation(dataDir);
    if ((result.email ?? null) !== email || (email && !validSubject(result.subject))) {
      throw new CalendarError("calendar_identity");
    }
    return result;
  } catch (error) {
    if (error instanceof CalendarError) throw error;
    throw new CalendarError(error.code === "ENOENT" ? "calendar_setup" : "calendar_policy");
  }
}

export function saveCredentials(path, value) {
  const pending = path + "." + randomBytes(12).toString("hex");
  try {
    writeFileSync(pending, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx", flush: true });
    try { linkSync(pending, path); } finally { unlinkSync(pending); }
  } catch (error) {
    throw new CalendarError(error.code === "EEXIST" ? "calendar_connected" : "calendar_policy");
  }
}

function reconnectMarker(path, bindingId) {
  return path + ".reconnect-" + bindingId;
}

export function checkGoogleRefresh(path, bindingId) {
  try {
    readPrivateJson(reconnectMarker(path, bindingId), 64);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw new CalendarError("calendar_policy");
  }
  throw new CalendarError("calendar_reconnect");
}

async function readGoogleBody(response) {
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json" || !response.body || Number(response.headers.get("content-length")) > maxResponse) {
    await response.body?.cancel();
    throw new CalendarError("calendar_unavailable");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = response.body.getReader();
  let bytes = 0;
  let json = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > maxResponse) throw new CalendarError("calendar_unavailable");
      json += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  return JSON.parse(json + decoder.decode());
}

export async function googleJson(fetcher, url, options, signal) {
  try {
    const timeout = AbortSignal.timeout(9000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetcher(url, {
      ...options, redirect: "error", cache: "no-store", signal: combined,
    });
    if (!response.ok) {
      if (response.status === 400 && String(url) === tokenEndpoint) {
        if (options.body?.get("grant_type") === "refresh_token") {
          const failure = await readGoogleBody(response).catch(() => null);
          if (signal?.aborted) throw new CalendarError("calendar_cancelled");
          if (failure?.error === "invalid_grant") throw new CalendarError("calendar_reconnect");
        } else {
          await response.body?.cancel();
        }
        throw new CalendarError("calendar_setup");
      }
      await response.body?.cancel();
      if (response.status === 429) throw new CalendarError("calendar_quota");
      if (response.status === 401) throw new CalendarError("calendar_setup");
      if (response.status === 403) throw new CalendarError("calendar_policy");
      throw new CalendarError("calendar_unavailable");
    }
    return await readGoogleBody(response);
  } catch (error) {
    if (signal?.aborted) throw new CalendarError("calendar_cancelled");
    if (error instanceof CalendarError) throw error;
    throw new CalendarError("calendar_unavailable");
  }
}

function sameGoogleScopes(received, expected) {
  if (typeof received !== "string") return false;
  const normalize = scope => scope === "https://www.googleapis.com/auth/userinfo.email" ? "email" : scope;
  const actual = received.split(/\s+/).map(normalize).sort().join(" ");
  return actual === expected.split(/\s+/).map(normalize).sort().join(" ");
}

export async function getToken(fetcher, client, params, signal, scopes = googleScope) {
  const result = await googleJson(fetcher, tokenEndpoint, {
    method: "POST",
    body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...params }),
    headers: { Accept: "application/json" },
  }, signal);
  const codeExchange = params.grant_type === "authorization_code";
  if (typeof result?.access_token !== "string" || !opaqueToken.test(result.access_token) ||
      typeof result.token_type !== "string" || result.token_type.toLowerCase() !== "bearer" ||
      ((codeExchange || result.scope != null) && !sameGoogleScopes(result.scope, scopes)) ||
      (codeExchange && (typeof result.refresh_token !== "string" || !opaqueToken.test(result.refresh_token)))) {
    throw new CalendarError("calendar_policy");
  }
  return result;
}

export async function refreshGoogleToken(fetcher, connection, path, signal, scopes) {
  try {
    return await getToken(fetcher, connection, {
      grant_type: "refresh_token", refresh_token: connection.refreshToken,
    }, signal, scopes);
  } catch (error) {
    if (error.code === "calendar_reconnect") {
      // Key the marker to this binding so a concurrent relink stays usable.
      try { saveCredentials(reconnectMarker(path, connection.bindingId), {}); } catch { /* Keep the provider error. */ }
    }
    throw error;
  }
}

function localBoundary(value, zone) {
  const format = new Intl.DateTimeFormat("en", {
    timeZone: zone, calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hourCycle: "h23", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3,
  });
  const parts = Object.fromEntries(format.formatToParts(new Date(value)).map(part => [part.type, part.value]));
  return {
    day: `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`,
    midnight: parts.hour === "00" && parts.minute === "00" && parts.second === "00" && parts.fractionalSecond === "000",
  };
}

function approvedEvent(item, range, boundaries) {
  if (!item || item.status === "cancelled") return null;
  const dateStart = item.start?.date;
  const dateEnd = item.end?.date;
  let start;
  let end;
  let allDay = false;
  if (dateStart || dateEnd) {
    if (!dateOnly(dateStart) || !dateOnly(dateEnd)) return null;
    start = dateStart;
    end = dateEnd;
    allDay = true;
    // All-day bounds are calendar-local dates and the end is exclusive.
    if (!boundaries || end <= boundaries.min.day || start > boundaries.max.day ||
        (start === boundaries.max.day && boundaries.max.midnight)) return null;
  } else {
    start = timestamp(item.start?.dateTime);
    end = timestamp(item.end?.dateTime);
    if (!start || !end || start >= range.timeMax || end <= range.timeMin) return null;
  }
  if (start >= end) return null;
  const title = typeof item.summary === "string"
    ? item.summary.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 240)
    : "";
  return { title: title || "Untitled event", start, end, allDay };
}

export function projectCalendarEvents(items, range, timeZone) {
  let boundaries;
  if (items.some(item => item?.start?.date || item?.end?.date)) {
    try {
      if (typeof timeZone !== "string" || !timeZone || timeZone.length > 100) throw new CalendarError("calendar_unavailable");
      boundaries = { min: localBoundary(range.timeMin, timeZone), max: localBoundary(range.timeMax, timeZone) };
    } catch { throw new CalendarError("calendar_unavailable"); }
  }
  return items.map(item => approvedEvent(item, range, boundaries)).filter(Boolean);
}

export function createCalendarReader({ dataDir, fetcher = fetch, callbackServer = createServer } = {}) {
  const credentialPath = () => join(privateDataDir(dataDir), credentialsName);

  function status() {
    let bindingId;
    try {
      const path = credentialPath();
      const link = loadCredentials(path, dataDir);
      bindingId = link.bindingId;
      checkGoogleRefresh(path, bindingId);
      return { status: "connected", calendarId: link.calendarId, bindingId };
    } catch (error) {
      const status = error instanceof CalendarError ? error.code : "calendar_policy";
      const result = { status };
      if (status === "calendar_reconnect" && bindingId) Object.defineProperty(result, "reauthorizationBindingId", { value: bindingId });
      return result;
    }
  }

  async function read({ calendarId, timeMin, timeMax, bindingId, signal, authorize } = {}) {
    const range = calendarRange({ calendarId, timeMin, timeMax });
    if (!range || typeof authorize !== "function") throw new CalendarError("calendar_scope");
    if (signal?.aborted) throw new CalendarError("calendar_cancelled");
    const path = credentialPath();
    const connection = loadCredentials(path, dataDir);
    if (connection.calendarId !== range.calendarId || connection.bindingId !== bindingId) throw new CalendarError("calendar_scope");
    function check() {
      if (signal?.aborted) throw new CalendarError("calendar_cancelled");
      if (loadCredentials(path, dataDir).bindingId !== connection.bindingId) throw new CalendarError("calendar_policy");
      checkGoogleRefresh(path, bindingId);
      const approved = authorize(range);
      if (approved !== undefined && approved !== true) throw new CalendarError("calendar_scope");
    }
    check();
    const { access_token: accessToken } = await refreshGoogleToken(fetcher, connection, path, signal, connection.scope);
    if (connection.email) {
      check();
      if (await verifyGoogleIdentity(fetcher, accessToken, connection.email, signal) !== connection.subject) {
        throw new CalendarError("calendar_identity");
      }
    }
    check();
    const url = new URL(calendarEndpoint + encodeURIComponent(range.calendarId) + "/events");
    url.search = new URLSearchParams({
      timeMin: range.timeMin, timeMax: range.timeMax, singleEvents: "true", orderBy: "startTime",
      showDeleted: "false", maxResults: String(maxEvents),
      fields: "nextPageToken,timeZone,items(summary,status,start(date,dateTime),end(date,dateTime))",
    });
    const response = await googleJson(fetcher, url, {
      method: "GET", headers: { Authorization: "Bearer " + accessToken, Accept: "application/json" },
    }, signal);
    check();
    if (!Array.isArray(response?.items) || response.items.length > maxEvents) throw new CalendarError("calendar_unavailable");
    return {
      timeMin: range.timeMin, timeMax: range.timeMax, truncated: Boolean(response.nextPageToken),
      events: projectCalendarEvents(response.items, range, response.timeZone),
    };
  }

  async function login({ clientId, clientSecret, calendarId, standardTier, openBrowser, signal, requireDesignation = false }) {
    if (!validClient(clientId, clientSecret) || !validCalendar(calendarId) || standardTier !== true ||
        typeof openBrowser !== "function") throw new CalendarError("calendar_policy");
    const path = credentialPath();
    const current = status().status;
    if (current !== "calendar_setup") throw new CalendarError(current === "connected" ? "calendar_connected" : current);
    const email = readGoogleDesignation(dataDir);
    if (requireDesignation && !email) throw new CalendarError("calendar_designation");
    const scopes = calendarScopes(email);
    const result = await oauthCode({ clientId, openBrowser, signal, callbackServer, scopes, email });
    const tokens = await getToken(fetcher, { clientId, clientSecret }, {
      grant_type: "authorization_code", ...result,
    }, signal, scopes);
    const subject = email ? await verifyGoogleIdentity(fetcher, tokens.access_token, email, signal) : null;
    if (email !== readGoogleDesignation(dataDir)) throw new CalendarError("calendar_identity");
    if (signal?.aborted) throw new CalendarError("calendar_cancelled");
    saveCredentials(path, {
      version: 1, bindingId: randomBytes(24).toString("hex"), clientId, clientSecret, calendarId,
      refreshToken: tokens.refresh_token, scope: scopes, standardTier: true,
      ...(email ? { email, subject } : {}),
    });
  }

  function disconnect() {
    try { unlinkSync(credentialPath()); } catch (error) {
      if (error.code !== "ENOENT") throw new CalendarError("calendar_policy");
    }
  }

  return { status, read, login, disconnect };
}

export async function oauthCode({ clientId, openBrowser, signal, callbackServer = createServer, scopes = googleScope, email,
  folderPicker = false, textFilePicker = false }) {
  if (signal?.aborted) throw new CalendarError("calendar_cancelled");
  const picker = folderPicker || textFilePicker;
  if ((picker && scopes !== "https://www.googleapis.com/auth/drive.file") || (folderPicker && textFilePicker)) {
    throw new CalendarError("calendar_policy");
  }
  const verification = randomBytes(48).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  let accept;
  let fail;
  const completed = new Promise((resolve, reject) => { accept = resolve; fail = reject; });
  // The callback can fail while the browser launch is still settling.
  void completed.catch(() => {});
  const callback = callbackServer({ headersTimeout: 5000, requestTimeout: 6000 }, (request, response) => {
    const reply = (status, message, done) => {
      response.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'", "Referrer-Policy": "no-referrer", Connection: "close",
      });
      response.end(message, done);
    };
    if (request.method !== "GET" || request.headers.host !== `127.0.0.1:${callback.address()?.port}` ||
        !request.url || request.url.length > 8192) return reply(400, "Invalid callback.");
    let url;
    try { url = new URL(request.url, "http://127.0.0.1"); } catch { return reply(400, "Invalid callback."); }
    const received = url.searchParams.get("state");
    if (url.origin !== "http://127.0.0.1" || url.pathname !== "/" ||
        !received || !/^[a-zA-Z0-9_-]{43}$/.test(received) || url.searchParams.getAll("state").length !== 1 ||
        !timingSafeEqual(Buffer.from(received), Buffer.from(state))) return reply(400, "Invalid callback.");
    const code = url.searchParams.get("code");
    const pickedFileId = picker ? url.searchParams.get("picked_file_ids") : null;
    if (url.searchParams.has("error") || !code || !opaqueToken.test(code) ||
        url.searchParams.getAll("code").length !== 1 || (picker && (!pickedFileId || !/^[A-Za-z0-9_-]{1,200}$/.test(pickedFileId) ||
          ["root", "appDataFolder"].includes(pickedFileId) || url.searchParams.getAll("picked_file_ids").length !== 1 ||
          url.searchParams.get("scope") !== scopes || url.searchParams.getAll("scope").length !== 1))) {
      reply(400, "Google authorization did not finish. Return to the terminal.");
      fail(new CalendarError("calendar_setup"));
      return;
    }
    reply(200, "Google authorization received. Return to the terminal to check the result.", () => accept({ code, ...(picker ? { pickedFileId } : {}) }));
  });
  const cancel = () => fail(new CalendarError("calendar_cancelled"));
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 180_000);
  try {
    await new Promise((resolve, reject) => {
      callback.once("error", reject);
      callback.listen(0, "127.0.0.1", resolve);
    });
    const redirect = `http://127.0.0.1:${callback.address().port}`;
    const auth = new URL(authEndpoint);
    auth.search = new URLSearchParams({
      client_id: clientId, response_type: "code", scope: scopes,
      redirect_uri: redirect, state, access_type: "offline", prompt: "select_account consent",
      code_challenge: createHash("sha256").update(verification).digest("base64url"), code_challenge_method: "S256",
    });
    if (email) auth.searchParams.set("login_hint", email);
    if (picker) {
      auth.searchParams.set("prompt", "consent");
      auth.searchParams.set("trigger_onepick", "true");
      if (folderPicker) auth.searchParams.set("allow_folder_selection", "true");
      auth.searchParams.set("mimetypes", folderPicker ? "application/vnd.google-apps.folder" : "text/plain");
    }
    if (signal?.aborted) cancel();
    else void Promise.resolve().then(() => openBrowser(auth.href)).catch(() => fail(new CalendarError("calendar_unavailable")));
    return { ...await completed, redirect_uri: redirect, code_verifier: verification };
  } catch (error) {
    throw error instanceof CalendarError ? error : new CalendarError("calendar_unavailable");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    callback.close();
    callback.closeAllConnections();
  }
}
