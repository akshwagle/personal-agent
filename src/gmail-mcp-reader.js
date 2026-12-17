import { CalendarError, validateGoogleEmail, verifyGoogleIdentity } from "./calendar.js";
import { GoogleConnectionError, googleReadRequest } from "./google-connections.js";
import { callGoogleMcp } from "./google-mcp-transport.js";

const endpoint = "https://gmailmcp.googleapis.com/mcp/v1self";
const pageSize = 8;
const bindingPattern = /^[a-f0-9]{48}$/;
const gmailIdPattern = /^[A-Za-z0-9_-]{1,100}$/;
const subjectPattern = /^[A-Za-z0-9_-]{1,255}$/;
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,4096}$/;
const timePattern = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/;
const unavailable = () => new GoogleConnectionError("google_unavailable", "gmail");
const omittedReasons = new Set(["OMISSION_REASON_UNSPECIFIED", "SPAM", "CONFIDENTIAL", "ENCRYPTED", "SUSPICIOUS_SENDER",
  "SUSPICIOUS_CONTENT", "PROMPT_INJECTION_SUSPECTED", "DATA_PROTECTION_POLICY"]);
const excludedLabels = ["SPAM", "TRASH", "DRAFT"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

function inboxPage(reply) {
  if (reply?.resultType !== "complete" || (reply.isError !== undefined && reply.isError !== false)) throw unavailable();
  let page = reply.structuredContent;
  if (page === undefined && Array.isArray(reply.content) && reply.content.length === 1 && reply.content[0]?.type === "text" &&
      typeof reply.content[0].text === "string") {
    try { page = JSON.parse(reply.content[0].text); } catch { throw unavailable(); }
  }
  if (!object(page) || (page.threads !== undefined && (!Array.isArray(page.threads) || page.threads.length > pageSize)) ||
      (page.nextPageToken !== undefined && (typeof page.nextPageToken !== "string" || page.nextPageToken.length > 8192))) {
    throw unavailable();
  }
  return { threads: page.threads ?? [], hasMore: Boolean(page.nextPageToken), omissions: omissionCounts(page.omittedContent) };
}

function omissionCounts(value) {
  if (value === undefined) return [];
  const entries = value?.omittedReasonCounts;
  if (!object(value) || !Array.isArray(entries) || !entries.length || entries.length > omittedReasons.size) throw unavailable();
  const seen = new Set();
  const counts = new Map();
  for (const entry of entries) {
    const { reason = "OMISSION_REASON_UNSPECIFIED", omittedCount: count } = entry ?? {};
    if (!object(entry) || !matches(/^[A-Z][A-Z0-9_]{0,63}$/, reason) || seen.has(reason) ||
        !Number.isInteger(count) || count <= 0 || count > 2_147_483_647) throw unavailable();
    seen.add(reason);
    const key = omittedReasons.has(reason) ? reason : "OMISSION_REASON_UNSPECIFIED";
    counts.set(key, (counts.get(key) ?? 0) + count);
  }
  return [...counts].map(([reason, count]) => ({ reason, count }));
}

function header(value) {
  return typeof value === "string" ? value.toWellFormed().replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 250).toWellFormed() : "";
}

function messageDate(value) {
  if (!matches(timePattern, value)) return "";
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  const parsed = new Date(time).toISOString();
  return parsed.slice(0, 19) === value.slice(0, 19) ? parsed : "";
}

function projectInboxThread(thread, includeThreadRefs) {
  if (!object(thread) || !matches(gmailIdPattern, thread.id) ||
      (thread.messages !== undefined && (!Array.isArray(thread.messages) || thread.messages.length > 1))) throw unavailable();
  const message = thread.messages?.[0];
  if (message === undefined) return null;
  if (!object(message) || !matches(gmailIdPattern, message.id) ||
      (message.threadId !== undefined && message.threadId !== thread.id)) throw unavailable();
  // An older message can match the Inbox search while the summary's latest message does not.
  const labels = message.labelIds;
  if (!Array.isArray(labels) || !labels.every(label => typeof label === "string") ||
      !labels.includes("INBOX") || excludedLabels.some(label => labels.includes(label))) return null;
  const from = header(message.sender);
  const subject = header(message.subject);
  const date = messageDate(message.date);
  return from || subject || date ? { from, subject, date, ...(includeThreadRefs ? { threadId: thread.id } : {}) } : null;
}

export function createGmailMcpReader({ fetcher = fetch, prepareRead } = {}) {
  async function read({ service, bindingId, query, includeThreadRefs, signal, authorize } = {}) {
    const requested = googleReadRequest({ service, query, includeThreadRefs });
    if (service !== "gmail" || !requested || !matches(bindingPattern, bindingId)) throw new GoogleConnectionError("google_scope", "gmail");
    const request = Object.freeze(requested);
    function approved() {
      if (signal?.aborted) throw new GoogleConnectionError("google_cancelled", "gmail");
      if (typeof authorize !== "function" || authorize(request) !== true) throw new GoogleConnectionError("google_scope", "gmail");
      return true;
    }
    approved();
    if (typeof prepareRead !== "function") throw new GoogleConnectionError("google_setup", "gmail");
    const prepared = await prepareRead(bindingId, { signal, authorize: approved });
    const { actor, subject, token, check } = prepared ?? {};
    function current() {
      approved();
      if (typeof check !== "function" || check() !== true) throw new GoogleConnectionError("google_scope", "gmail");
    }
    current();
    let observed;
    try {
      if (!matches(subjectPattern, subject) || !matches(tokenPattern, token) || validateGoogleEmail(actor) !== actor) {
        throw new CalendarError("calendar_identity");
      }
      observed = await verifyGoogleIdentity(fetcher, token, actor, signal);
    } catch (error) {
      current();
      if (error.code === "calendar_identity") throw new GoogleConnectionError("google_identity", "gmail");
      if (error.code === "calendar_quota") throw new GoogleConnectionError("google_quota", "gmail");
      throw unavailable();
    }
    current();
    if (observed !== subject) throw new GoogleConnectionError("google_identity", "gmail");

    let reply;
    try {
      reply = await callGoogleMcp({ fetcher, endpoint, token, signal, allowElicitation: false,
        params: { name: "search_threads", arguments: { pageSize, query: "in:inbox", includeTrash: false, view: "THREAD_VIEW_SUMMARY" } } });
    } catch {
      current();
      throw unavailable();
    }
    current();
    const { threads, hasMore, omissions } = inboxPage(reply);
    const items = threads.map(thread => projectInboxThread(thread, request.includeThreadRefs)).filter(Boolean);
    if (new Set(threads.map(thread => thread.id)).size !== threads.length) throw unavailable();
    const skippedThreads = threads.length - items.length;
    return { items, truncated: hasMore || skippedThreads > 0 || omissions.length > 0,
      coverage: { pageSize, hasMore, skippedThreads, omissions } };
  }
  return { read };
}
