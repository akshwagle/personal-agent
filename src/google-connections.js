import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  checkGoogleRefresh, getToken, googleJson, loadCalendarClient, oauthCode, readGoogleDesignation, readPrivateJson,
  refreshGoogleToken, saveCredentials, saveGoogleDesignation, validClient, validateGoogleEmail, verifyGoogleIdentity,
} from "./calendar.js";
import { privateDataDir } from "./data-dir.js";

const services = {
  gmail: { name: "Gmail", scope: "https://www.googleapis.com/auth/gmail.metadata" },
  contacts: { name: "Google Contacts", scope: "https://www.googleapis.com/auth/contacts.readonly" },
  drive: { name: "Google Drive", scope: "https://www.googleapis.com/auth/drive.metadata.readonly" },
};
const messagesUrl = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const contactsUrl = "https://people.googleapis.com/v1/people:searchContacts";
const contactDetailsUrl = "https://people.googleapis.com/v1/people:batchGet";
const filesUrl = "https://www.googleapis.com/drive/v3/files";
const idPattern = /^[a-f0-9]{48}$/;
const maxGmail = 8;
const gmailIdPattern = /^[A-Za-z0-9_-]{1,100}$/;
const maxContacts = 20;
const contactIdPattern = /^people\/c[a-zA-Z0-9_-]{1,100}$/;
const maxDrive = 20;

const errors = {
  google_setup: "Designate and link this Google service from a local Mac terminal first.",
  google_reconnect: "Google no longer accepts the saved authorization. Disconnect and link this service again on the Mac, then approve a new read.",
  google_identity: "The Google account does not match the designated verified email.",
  google_policy: "The Google read-only connection or no-charge tier could not be confirmed.",
  google_scope: "Approve the exact linked service and requested read.",
  google_unavailable: "Google did not return a usable response. Review the connection and retry.",
  google_quota: "Google reached its request limit. Try again later.",
  google_cancelled: "The Google operation stopped.",
  google_connected: "This service is already linked. Disconnect it explicitly before re-linking.",
};

export class GoogleConnectionError extends Error {
  constructor(code, service) {
    const guide = code === "google_reconnect" && Object.hasOwn(services, service)
      ? ` Run npm run google:account -- ${service} disconnect, then npm run google:account -- ${service} login.` : "";
    super(errors[code] + guide);
    this.name = "GoogleConnectionError";
    this.code = code;
  }
}

export const googleServices = Object.freeze(Object.keys(services));

export function googleReadRequest({ service, query, includeThreadRefs } = {}) {
  if (!Object.hasOwn(services, service)) return null;
  if (service === "gmail") {
    if ((query != null && query !== "") || (includeThreadRefs !== undefined && typeof includeThreadRefs !== "boolean")) return null;
    return { service, query: "", ...(includeThreadRefs === true ? { includeThreadRefs } : {}) };
  }
  if (includeThreadRefs !== undefined || typeof query !== "string" || !query.trim() || query.trim().length > 100 || /[\p{Cc}\p{Cf}]/u.test(query)) return null;
  return { service, query: query.trim().normalize("NFC") };
}

export function googleReadScope(input) {
  const request = googleReadRequest(input);
  if (!request) return null;
  if (input.source === "mcp") {
    if (typeof input.bindingId !== "string" || !idPattern.test(input.bindingId)) return null;
    if (request.service === "gmail") {
      return `Gmail MCP ${input.bindingId} · First page of up to 8 Inbox thread summaries` + (request.includeThreadRefs ? " and verified thread references" : "");
    }
    if (request.service === "drive") return `Drive MCP ${input.bindingId} · First page of eligible owned files beginning with ${request.query}`;
    return null;
  }
  switch (request.service) {
    case "gmail": return "Gmail · latest 8 Inbox message headers" + (request.includeThreadRefs ? " and verified thread references" : "");
    case "contacts": return "Google Contacts · names beginning with " + request.query + " and one phone number each";
    case "drive": return "Google Drive · owned file names beginning with " + request.query;
  }
}

function translate(error, service) {
  if (error instanceof GoogleConnectionError) return error;
  const code = typeof error?.code === "string" ? error.code.replace(/^calendar_/, "google_") : undefined;
  if (code && Object.hasOwn(errors, code)) return new GoogleConnectionError(code, service);
  return new GoogleConnectionError(error?.name === "AbortError" ? "google_cancelled" : "google_policy");
}

function designatedGoogleEmail(dataDir) {
  try {
    const email = readGoogleDesignation(dataDir);
    if (!email) throw new GoogleConnectionError("google_setup");
    return email;
  } catch (error) { throw translate(error); }
}

function scopesFor(service) {
  if (!Object.hasOwn(services, service)) throw new GoogleConnectionError("google_scope");
  return "openid email " + services[service].scope;
}

function loadLink(path, email, service) {
  try {
    const saved = readPrivateJson(path, 8192);
    if (saved?.version !== 1 || saved.email !== email || saved.service !== service || saved.scopes !== scopesFor(service) ||
        saved.standardTier !== true || !idPattern.test(saved.bindingId) || !validClient(saved.clientId, saved.clientSecret) ||
        typeof saved.refreshToken !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(saved.refreshToken) ||
        typeof saved.subject !== "string" || !/^[a-zA-Z0-9_-]{1,255}$/.test(saved.subject)) {
      throw new GoogleConnectionError("google_policy");
    }
    return saved;
  } catch (error) {
    if (error?.code === "ENOENT") throw new GoogleConnectionError("google_setup");
    throw translate(error);
  }
}

function endpoint(path, params) {
  const url = new URL(path);
  url.search = new URLSearchParams(params);
  return url;
}

function boundedArray(value, max) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > max) throw new GoogleConnectionError("google_unavailable");
  return value;
}

function field(value, max = 250) {
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, max) : "";
}

function prefix(value, query) {
  return value.normalize("NFC").toLocaleLowerCase("en").startsWith(query.toLocaleLowerCase("en"));
}

async function readGmail(get, includeThreadRefs) {
  const summary = await get(endpoint(messagesUrl, {
    labelIds: "INBOX", includeSpamTrash: "false", maxResults: String(maxGmail), fields: "messages(id),nextPageToken",
  }));
  const items = [];
  const fields = (includeThreadRefs ? "id,threadId," : "") + "labelIds,payload(headers(name,value))";
  for (const row of boundedArray(summary.messages, maxGmail)) {
    if (typeof row?.id !== "string" || !gmailIdPattern.test(row.id)) {
      throw new GoogleConnectionError("google_unavailable");
    }
    const url = endpoint(messagesUrl + "/" + row.id, { format: "metadata", fields });
    for (const key of ["From", "Subject", "Date"]) url.searchParams.append("metadataHeaders", key);
    const detail = await get(url);
    if (includeThreadRefs && detail.id !== row.id) throw new GoogleConnectionError("google_unavailable");
    if (!Array.isArray(detail.labelIds) || !detail.labelIds.includes("INBOX")) continue;
    const headers = boundedArray(detail.payload?.headers, 12);
    const value = name => field(headers.find(header => typeof header?.name === "string" && header.name.toLowerCase() === name)?.value);
    const item = { from: value("from"), subject: value("subject"), date: value("date") };
    if (includeThreadRefs) {
      if (detail.labelIds.some(label => label === "SPAM" || label === "TRASH")) continue;
      if (typeof detail.threadId !== "string" || !gmailIdPattern.test(detail.threadId)) throw new GoogleConnectionError("google_unavailable");
      item.threadId = detail.threadId;
    }
    items.push(item);
  }
  return { items, truncated: Boolean(summary.nextPageToken) };
}

async function readContacts(get, query, signal, warmup) {
  await get(endpoint(contactsUrl, { query: "", readMask: "metadata", fields: "results(person(metadata(deleted)))", pageSize: "1" }));
  await warmup(3000, undefined, { signal }).catch(error => { throw translate(error); });
  const result = await get(endpoint(contactsUrl, {
    query, readMask: "names", pageSize: String(maxContacts), sources: "READ_SOURCE_TYPE_CONTACT",
    fields: "results(person(resourceName,names(displayName,metadata(primary))))",
  }));
  const rows = boundedArray(result.results, maxContacts);
  const primary = values => Array.isArray(values) && (values.find(value => value?.metadata?.primary === true) ?? values[0]);
  const matchingName = person => {
    const name = field(primary(person?.names)?.displayName);
    return name && prefix(name, query) ? name : null;
  };
  const ids = new Set();
  for (const row of rows) {
    const id = row?.person?.resourceName;
    if (typeof id === "string" && contactIdPattern.test(id) && matchingName(row.person)) ids.add(id);
  }
  const truncated = rows.length === maxContacts;
  if (!ids.size) return { items: [], truncated };
  const detailsUrl = endpoint(contactDetailsUrl, {
    personFields: "names,phoneNumbers", sources: "READ_SOURCE_TYPE_CONTACT",
    fields: "responses(requestedResourceName,person(resourceName,names(displayName,metadata(primary)),phoneNumbers(value,metadata(primary))))",
  });
  for (const id of ids) detailsUrl.searchParams.append("resourceNames", id);
  const details = await get(detailsUrl);
  const found = new Map();
  for (const row of boundedArray(details.responses, ids.size)) {
    const id = row?.person?.resourceName;
    if (!ids.has(id) || row.requestedResourceName !== id) continue;
    const name = matchingName(row.person);
    const phone = field(primary(row.person.phoneNumbers)?.value, 80);
    if (name && phone) found.set(id, { name, phone });
  }
  const items = [...ids].map(id => found.get(id)).filter(Boolean);
  return { items, truncated };
}

async function readDrive(get, query) {
  const escaped = query.replace(/[\\']/g, "\\$&");
  const result = await get(endpoint(filesUrl, {
    q: "'me' in owners and trashed = false and name contains '" + escaped + "'",
    corpora: "user", includeItemsFromAllDrives: "false", orderBy: "name", pageSize: String(maxDrive),
    fields: "nextPageToken,incompleteSearch,files(name,mimeType,modifiedTime,ownedByMe,trashed)",
  }));
  const items = [];
  for (const row of boundedArray(result.files, maxDrive)) {
    if (row?.ownedByMe !== true || row.trashed !== false) continue;
    const name = field(row.name);
    if (name && prefix(name, query)) items.push({ name, mimeType: field(row.mimeType), modifiedTime: field(row.modifiedTime, 40) });
  }
  return { items, truncated: Boolean(result.nextPageToken || result.incompleteSearch) };
}

export function loadGoogleClient(path) {
  try { return loadCalendarClient(path); } catch (error) { throw translate(error); }
}

export async function verifyDrivePermissionIdentity(fetcher, token, actor, signal) {
  const url = endpoint("https://www.googleapis.com/drive/v3/about", { fields: "user(me,emailAddress,permissionId)" });
  const { user } = await googleJson(fetcher, url, {
    method: "GET", headers: { Authorization: "Bearer " + token, Accept: "application/json" },
  }, signal);
  if (user?.me !== true || validateGoogleEmail(user.emailAddress) !== actor || typeof user.permissionId !== "string" ||
      !/^[A-Za-z0-9_-]{1,255}$/.test(user.permissionId)) throw new GoogleConnectionError("google_identity");
  return user.permissionId;
}

export function createGoogleConnections({ dataDir, fetcher = fetch, callbackServer, warmup = wait } = {}) {
  function pathFor(service) {
    if (!Object.hasOwn(services, service)) throw new GoogleConnectionError("google_scope");
    return join(privateDataDir(dataDir), ".google-" + service + "-credentials.json");
  }

  function designate(email) {
    try { saveGoogleDesignation(dataDir, email); } catch (error) { throw translate(error); }
  }

  function hasDesignation() {
    try { return !!readGoogleDesignation(dataDir); }
    catch { return false; }
  }

  function designatedEmail() {
    try { return readGoogleDesignation(dataDir); }
    catch { return null; }
  }

  function status(service) {
    let bindingId;
    try {
      const path = pathFor(service);
      bindingId = loadLink(path, designatedGoogleEmail(dataDir), service).bindingId;
      checkGoogleRefresh(path, bindingId);
      return { status: "connected", bindingId };
    } catch (error) {
      const status = translate(error, service).code;
      const result = { status };
      if (status === "google_reconnect" && bindingId) Object.defineProperty(result, "reauthorizationBindingId", { value: bindingId });
      return result;
    }
  }

  function gmailReadIdentity() {
    try {
      const path = pathFor("gmail");
      const { bindingId, email, subject } = loadLink(path, designatedGoogleEmail(dataDir), "gmail");
      checkGoogleRefresh(path, bindingId);
      return { bindingId, actor: email, subject };
    } catch { return null; }
  }

  async function login({ service, clientId, clientSecret, standardTier, openBrowser, signal }) {
    const path = pathFor(service);
    const email = designatedGoogleEmail(dataDir);
    const current = status(service).status;
    if (current !== "google_setup") throw new GoogleConnectionError(current === "connected" ? "google_connected" : current, service);
    if (!validClient(clientId, clientSecret) || standardTier !== true || typeof openBrowser !== "function") {
      throw new GoogleConnectionError("google_policy");
    }
    const scopes = scopesFor(service);
    const client = { clientId, clientSecret };
    try {
      const result = await oauthCode({ clientId, openBrowser, signal, callbackServer, scopes, email });
      const token = await getToken(fetcher, client, { grant_type: "authorization_code", ...result }, signal, scopes);
      const subject = await verifyGoogleIdentity(fetcher, token.access_token, email, signal);
      if (email !== designatedGoogleEmail(dataDir)) throw new GoogleConnectionError("google_identity");
      if (signal?.aborted) throw new GoogleConnectionError("google_cancelled");
      saveCredentials(path, {
        version: 1, service, email, subject, ...client, standardTier, scopes,
        refreshToken: token.refresh_token, bindingId: randomBytes(24).toString("hex"),
      });
    } catch (error) { throw translate(error); }
  }

  function disconnect(service) {
    try { unlinkSync(pathFor(service)); }
    catch (error) { if (error?.code !== "ENOENT") throw translate(error); }
  }

  async function driveIdentity({ signal } = {}) {
    try {
      const path = pathFor("drive");
      const actor = designatedGoogleEmail(dataDir);
      const connection = loadLink(path, actor, "drive");
      const { bindingId, subject } = connection;
      function check() {
        if (signal?.aborted) throw new GoogleConnectionError("google_cancelled");
        const active = loadLink(path, designatedGoogleEmail(dataDir), "drive");
        if (active.bindingId !== bindingId || active.subject !== subject || active.email !== actor ||
            active.clientId !== connection.clientId || active.refreshToken !== connection.refreshToken) {
          throw new GoogleConnectionError("google_identity");
        }
        checkGoogleRefresh(path, bindingId);
      }
      check();
      const { access_token: token } = await refreshGoogleToken(fetcher, connection, path, signal, connection.scopes);
      check();
      if (await verifyGoogleIdentity(fetcher, token, actor, signal) !== subject) throw new GoogleConnectionError("google_identity");
      check();
      const permissionId = await verifyDrivePermissionIdentity(fetcher, token, actor, signal);
      check();
      return { actor, subject, permissionId };
    } catch (error) { throw translate(error, "drive"); }
  }

  async function read({ service, query, includeThreadRefs, bindingId, signal, authorize } = {}) {
    const request = googleReadRequest({ service, query, includeThreadRefs });
    if (!request || typeof authorize !== "function" || !idPattern.test(bindingId)) throw new GoogleConnectionError("google_scope");
    Object.freeze(request);
    const path = pathFor(service);
    const email = designatedGoogleEmail(dataDir);
    const connection = loadLink(path, email, service);
    function check() {
      if (signal?.aborted) throw new GoogleConnectionError("google_cancelled");
      const active = loadLink(path, designatedGoogleEmail(dataDir), service);
      if (active.bindingId !== bindingId || active.subject !== connection.subject || active.email !== connection.email) {
        throw new GoogleConnectionError("google_scope");
      }
      const approved = authorize(request);
      if (approved !== true && approved !== undefined) throw new GoogleConnectionError("google_scope");
      try { checkGoogleRefresh(path, bindingId); } catch (error) { throw translate(error, service); }
    }
    check();
    const token = await refreshGoogleToken(fetcher, connection, path, signal, connection.scopes)
      .catch(error => { throw translate(error, service); });
    check();
    const subject = await verifyGoogleIdentity(fetcher, token.access_token, email, signal).catch(error => { throw translate(error); });
    if (subject !== connection.subject) throw new GoogleConnectionError("google_identity");
    const get = async url => {
      check();
      const result = await googleJson(fetcher, url, {
        method: "GET", headers: { Authorization: "Bearer " + token.access_token, Accept: "application/json" },
      }, signal).catch(error => { throw translate(error); });
      if (!result || typeof result !== "object") throw new GoogleConnectionError("google_unavailable");
      return result;
    };
    let result;
    switch (service) {
      case "gmail": result = await readGmail(get, request.includeThreadRefs); break;
      case "contacts": result = await readContacts(get, request.query, signal, warmup); break;
      case "drive": result = await readDrive(get, request.query); break;
    }
    check();
    return result;
  }

  return { designate, hasDesignation, designatedEmail, status, login, disconnect, read, driveIdentity, gmailReadIdentity };
}
