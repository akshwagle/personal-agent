import { CalendarError, validateGoogleEmail, verifyGoogleIdentity } from "./calendar.js";
import { GoogleConnectionError, googleReadRequest } from "./google-connections.js";
import { callGoogleMcp } from "./google-mcp-transport.js";

const endpoint = "https://drivemcp.googleapis.com/mcp/v1self";
const pageSize = 20;
const bindingPattern = /^[a-f0-9]{48}$/;
const fileIdPattern = /^[A-Za-z0-9_-]{1,255}$/;
const subjectPattern = /^[A-Za-z0-9_-]{1,255}$/;
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,4096}$/;
const unsafeTitleCharacters = /[\p{Cc}\p{Cf}]/u;
const mimePattern = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(?:\d{3}|\d{6}|\d{9}))?Z$/;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const driveError = code => new GoogleConnectionError(code, "drive");

function filePage(reply) {
  if (reply?.resultType !== "complete" || (reply.isError !== undefined && reply.isError !== false)) throw driveError("google_unavailable");
  let page = reply.structuredContent;
  if (page === undefined && Array.isArray(reply.content) && reply.content.length === 1 && reply.content[0]?.type === "text" &&
      typeof reply.content[0].text === "string") {
    try { page = JSON.parse(reply.content[0].text); } catch { throw driveError("google_unavailable"); }
  }
  if (!object(page) || (Object.keys(page).length && !Object.hasOwn(page, "files") && !Object.hasOwn(page, "nextPageToken")) ||
      (page.files !== undefined && (!Array.isArray(page.files) || page.files.length > pageSize)) ||
      (page.nextPageToken !== undefined && (typeof page.nextPageToken !== "string" || page.nextPageToken.length > 8192))) {
    throw driveError("google_unavailable");
  }
  return { files: page.files ?? [], hasMore: Boolean(page.nextPageToken) };
}

function validModifiedTime(value) {
  if (!matches(timestampPattern, value) || value.startsWith("0000-")) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

function projectFile(file, actor, prefix) {
  if (!object(file) || typeof file.owner !== "string" || file.owner.toLowerCase() !== actor || file.trashed !== false ||
      (file.sharedDriveId !== undefined && file.sharedDriveId !== "")) return null;
  // Check the actual name before projecting it so removing characters cannot create an approved prefix.
  const { title: name, mimeType, modifiedTime } = file;
  if (typeof name !== "string" || name.length > 512 || !name.isWellFormed() || unsafeTitleCharacters.test(name) ||
      !name.normalize("NFC").toLocaleLowerCase("en").startsWith(prefix) || !matches(mimePattern, mimeType) ||
      !validModifiedTime(modifiedTime)) return null;
  // An eligible shortcut can contribute its own metadata. Its target may have a different owner.
  const shortcut = mimeType.toLowerCase() === "application/vnd.google-apps.shortcut";
  if ((shortcut && !matches(fileIdPattern, file.id)) || (!shortcut && file.shortcutDetails !== undefined)) return null;
  return { name, mimeType, modifiedTime };
}

export function createDriveMcpReader({ fetcher = fetch, prepareRead } = {}) {
  async function read({ service, bindingId, query, signal, authorize } = {}) {
    const request = googleReadRequest({ service, query });
    if (service !== "drive" || !request || !request.query.isWellFormed() || request.query.length > 100 || !matches(bindingPattern, bindingId)) {
      throw driveError("google_scope");
    }
    Object.freeze(request);
    function approved() {
      if (signal?.aborted) throw driveError("google_cancelled");
      if (typeof authorize !== "function" || authorize(request) !== true) throw driveError("google_scope");
      return true;
    }
    approved();
    if (typeof prepareRead !== "function") throw driveError("google_setup");
    const { actor, subject, token, check } = (await prepareRead(bindingId, { signal, authorize: approved })) ?? {};
    function current() {
      approved();
      if (typeof check !== "function" || check() !== true) throw driveError("google_scope");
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
      if (error.code === "calendar_identity") throw driveError("google_identity");
      if (error.code === "calendar_quota") throw driveError("google_quota");
      throw driveError("google_unavailable");
    }
    current();
    if (observed !== subject) throw driveError("google_identity");

    const escaped = request.query.replace(/[\\']/g, "\\$&");
    let reply;
    try {
      reply = await callGoogleMcp({ fetcher, endpoint, token, signal, allowElicitation: false, params: {
        name: "search_files", arguments: { query: "owner = 'me' and trashed = false and title contains '" + escaped + "'", pageSize,
          excludeContentSnippets: true },
      } });
    } catch {
      current();
      throw driveError("google_unavailable");
    }
    current();
    const { files, hasMore } = filePage(reply);
    const prefix = request.query.toLocaleLowerCase("en");
    const items = files.map(file => projectFile(file, actor, prefix)).filter(Boolean);
    const skippedFiles = files.length - items.length;
    return { items, truncated: hasMore || skippedFiles > 0, coverage: { pageSize, hasMore, skippedFiles } };
  }
  return { read };
}
