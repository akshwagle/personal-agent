import { createHash } from "node:crypto";
import { validateGoogleEmail } from "./calendar.js";
import { driveBlobFileName } from "./drive-blob-revision.js";
import { driveFileId, readDriveMcpResult } from "./drive-limited-folder.js";
import { callDriveMcp } from "./drive-mcp-transport.js";
import { driveWriteScope } from "./drive-writer.js";
import { completeGoogleMcpWriteResult, googleApprovalState, googleMcpDenial, googleOneTimeChoices } from "./google-mcp-approval.js";
import { safeText } from "./workspace.js";

export const driveFileShareOperation = "drive.file.shareReader";
const mimeType = "text/plain";
const recipientAudience = "address-user-or-group";
const maxBytes = 16_384;
const approvalLifetime = 90_000;
const targetFields = ["bindingId", "actor", "subject", "fileId"];
const fileFields = ["parentId", "name", "mimeType", "etag", "contentSha256", "bytes", "ownerPermissionId"];
const actionFields = ["operation", ...targetFields, ...fileFields, "recipientEmail", "recipientAudience", "role", "acceptSharingRisks"];
const grantFields = ["parentId", "fileName", "ownerPermissionId", "token", "credentialVersion"];
const idPattern = /^[A-Za-z0-9_-]{1,255}$/;
const ownerVersion = /^[\x21-\x7e]{1,512}$/;
const localPart = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const messages = {
  drive_share_setup: "Link a Google Drive plain-text file on this Mac first.",
  drive_share_scope: "Review the exact file and viewer address, and acknowledge the sharing risks before approving.",
  drive_share_identity: "Google Drive could not verify the approved owner and selected-file grant.",
  drive_share_stale: "The approved file, content version, or access changed. Review the current file before sharing.",
  drive_share_cancelled: "Drive sharing stopped before dispatch.",
  drive_share_confirmation: "Google’s confirmation is unavailable or expired. Check the task before approving again.",
  drive_share_denied: "Google Drive declined to share the file.",
  drive_share_policy: "Google policy blocked the file share.",
  drive_share_unknown: "Drive may have shared the file. Check Manage access on the approved file before considering another share.",
};

export class DriveFileShareError extends Error {
  constructor(code, evidence) {
    super(messages[code]);
    this.name = "DriveFileShareError";
    this.code = code;
    if (evidence) this.evidence = Object.freeze({ ...evidence });
  }
}

const fail = (code, evidence) => { throw new DriveFileShareError(code, evidence); };
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const same = (left, right, fields) => fields.every(key => left[key] === right[key]);
const project = (value, fields) => Object.fromEntries(fields.map(key => [key, value[key]]));
const permissionId = value => matches(idPattern, value) && value !== "anyoneWithLink";

function email(value) {
  try { return validateGoogleEmail(value); } catch { return null; }
}

export function driveFileShareRecipient(value) {
  if (typeof value !== "string" || value.length > 254 || value !== value.toLowerCase()) return false;
  const [local, domain, extra] = value.split("@");
  if (extra !== undefined || !domain || local.length > 64 || !localPart.test(local)) return false;
  const labels = domain.split(".");
  return labels.length > 1 && labels.every(label => domainLabel.test(label));
}

function selectedTarget(value) {
  return object(value) && matches(/^[a-f0-9]{48}$/, value.bindingId) && matches(idPattern, value.subject) &&
    typeof value.actor === "string" && email(value.actor) === value.actor && driveFileId(value.fileId);
}

export function driveFileShareAction(value) {
  if (!selectedTarget(value) || Object.keys(value).length !== actionFields.length || !actionFields.every(key => Object.hasOwn(value, key)) ||
      value.operation !== driveFileShareOperation || !driveFileId(value.parentId) || value.parentId === value.fileId ||
      !driveBlobFileName(value.name) || value.mimeType !== mimeType || !matches(ownerVersion, value.etag) ||
      !matches(/^[a-f0-9]{64}$/, value.contentSha256) || !Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.bytes > maxBytes ||
      !permissionId(value.ownerPermissionId) || !driveFileShareRecipient(value.recipientEmail) || value.recipientEmail === value.actor ||
      value.recipientAudience !== recipientAudience || value.role !== "reader" || value.acceptSharingRisks !== true) return null;
  return Object.freeze(project(value, actionFields));
}

function requireApproval(callback, value) {
  try {
    const allowed = callback(value);
    if (allowed === true) return;
    if (allowed instanceof Promise) void allowed.catch(() => {});
  } catch { /* A failed guard cannot approve a provider write. */ }
  fail("drive_share_scope");
}

function fileVersion(file, target, proof, code) {
  if (file.id !== target.fileId || file.parentId !== proof.parentId || file.title !== proof.fileName || email(file.owner) !== target.actor ||
      file.mimeType !== mimeType || !matches(ownerVersion, file.etag) || file.visibility !== "PRIVATE" || file.trashed !== false ||
      file.sharedDriveId != null || file.shortcutDetails != null || file.publishMetadata != null ||
      !matches(/^(?:0|[1-9][0-9]{0,4})$/, file.fileSize) || Number(file.fileSize) > maxBytes) fail(code);
  return { parentId: file.parentId, name: file.title, mimeType, etag: file.etag, bytes: Number(file.fileSize) };
}

function contentHash(file, target, version, code) {
  if (file.id !== target.fileId || file.title !== version.name || file.mimeType !== mimeType ||
      typeof file.content !== "string" || file.content.length !== 4 * Math.ceil(version.bytes / 3)) fail(code);
  const bytes = Buffer.from(file.content, "base64");
  if (bytes.length !== version.bytes || bytes.toString("base64") !== file.content) fail(code);
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { fail(code); }
  if (!safeText(text, maxBytes) || !Buffer.from(text, "utf8").equals(bytes)) fail(code);
  return createHash("sha256").update(bytes).digest("hex");
}

function permissionsSnapshot(value, target, proof, recipient, code) {
  const { permissions } = value;
  if (!Array.isArray(permissions) || permissions.length !== (recipient ? 2 : 1) || value.nextPageToken || permissions.some(item =>
    !object(item) || !permissionId(item.id) || item.view || item.chatSpaceId || item.expirationTime || item.pendingOwner === true ||
    item.deleted === true || item.allowFileDiscovery === true)) fail(code);
  const owner = permissions.find(item => item.id === proof.ownerPermissionId);
  if (owner?.type !== "user" || owner.role !== "owner" || email(owner.emailAddress) !== target.actor) fail(code);
  if (!recipient) return {};
  const reader = permissions.find(item => item.id !== owner.id);
  if (!reader || !["user", "group"].includes(reader.type) || reader.role !== "reader" ||
      typeof reader.emailAddress !== "string" || reader.emailAddress.toLowerCase() !== recipient) fail(code);
  return { recipientType: reader.type, permissionId: reader.id };
}

function shareResponse(result) {
  if (!completeGoogleMcpWriteResult(result) || result.isError === true) return false;
  if (result.structuredContent === undefined && Array.isArray(result.content) && result.content.length === 0) return true;
  try {
    const value = readDriveMcpResult(result);
    return Object.keys(value).every(key => key === "shareableLink") && (value.shareableLink === undefined || value.shareableLink === "");
  } catch { return false; }
}

export function createDriveFileShareWriter({ fetcher = fetch, readGrant, now = Date.now } = {}) {
  function session(target, authority) {
    if (typeof readGrant !== "function" || typeof fetcher !== "function") fail("drive_share_setup");
    let proof;

    function current({ signal, authorize }) {
      if (signal?.aborted) fail("drive_share_cancelled");
      requireApproval(authorize, authority);
      if (signal?.aborted) fail("drive_share_cancelled");
      let grant;
      try { grant = readGrant(target.bindingId); } catch { fail("drive_share_identity"); }
      if (!selectedTarget(grant) || !same(grant, target, targetFields) || grant.scope !== driveWriteScope ||
          grant.standardTier !== true || grant.consumerAccount !== true || grant.parentAccess !== "user-selected" ||
          !driveFileId(grant.parentId) || grant.parentId === target.fileId || grant.mimeType !== mimeType || !driveBlobFileName(grant.fileName) ||
          !permissionId(grant.ownerPermissionId) || !matches(/^[A-Za-z0-9_-]{16,128}$/, grant.credentialVersion) ||
          !matches(/^[A-Za-z0-9._~+/=-]{16,4096}$/, grant.token) || (proof && !same(grant, proof, grantFields)) ||
          (authority.operation && (grant.ownerPermissionId !== authority.ownerPermissionId || grant.parentId !== authority.parentId ||
            grant.fileName !== authority.name))) fail("drive_share_identity");
      proof ??= project(grant, grantFields);
      return proof;
    }

    async function read(options, name, args, code) {
      const { token } = current(options);
      try {
        const result = await callDriveMcp({ fetcher, token, signal: options.signal, params: { name, arguments: args } });
        current(options);
        return readDriveMcpResult(result);
      } catch (error) {
        if (error instanceof DriveFileShareError) throw error;
        current(options);
        fail(code);
      }
    }

    async function observe(options, { expected, recipient, code = "drive_share_stale" } = {}) {
      const { fileId } = target;
      const file = async () => fileVersion(await read(options, "get_file_metadata", {
        fileId, excludeContentSnippets: true, includeRichMetadata: true,
      }, code), target, proof, code);
      const permissions = async () => permissionsSnapshot(await read(options, "get_file_permissions", { fileId }, code), target, proof, recipient, code);
      const before = await file();
      if (expected && (!same(before, expected, ["parentId", "name", "mimeType", "bytes"]) || (!recipient && before.etag !== expected.etag))) fail(code);
      const acl = await permissions();
      const contentSha256 = contentHash(await read(options, "download_file_content", { fileId }, code), target, before, code);
      if (expected && contentSha256 !== expected.contentSha256) fail(code);
      if (!same(await permissions(), acl, ["recipientType", "permissionId"]) || !same(await file(), before, ["parentId", "name", "mimeType", "etag", "bytes"])) fail(code);
      current(options);
      return { ...before, contentSha256, ownerPermissionId: proof.ownerPermissionId, ...acl };
    }

    return { current, observe };
  }

  async function inspect(input, options = {}) {
    if (!selectedTarget(input) || Object.keys(input).length !== targetFields.length || !targetFields.every(key => Object.hasOwn(input, key))) fail("drive_share_scope");
    const target = Object.freeze(project(input, targetFields));
    return Object.freeze({ ...target, ...await session(target, target).observe(options) });
  }

  async function observedReceipt(access, action, options, outcome) {
    const { fileId, parentId, recipientEmail, contentSha256, bytes, role } = action;
    const { recipientType, permissionId } = await access.observe(options, { expected: action, recipient: recipientEmail, code: "drive_share_unknown" });
    return Object.freeze({ outcome, fileId, parentId, recipientEmail, recipientType, permissionId, role, contentSha256, bytes });
  }

  async function start(input, options = {}) {
    const action = driveFileShareAction(input);
    if (!action || typeof options.begin !== "function") fail("drive_share_scope");
    const { fileId, parentId, recipientEmail, role } = action;
    const target = project(action, targetFields);
    const access = session(target, action);
    const args = Object.freeze({ fileId, emailAddress: recipientEmail, role });
    const evidence = Object.freeze({ fileId, parentId });

    async function dispatch(next, continuation) {
      access.current(next);
      requireApproval(next.begin, evidence);
      try {
        const { token } = access.current(next);
        const result = await callDriveMcp({ fetcher, token, signal: next.signal, params: { name: "share_file", arguments: args, ...continuation } });
        access.current(next);
        return result;
      } catch { fail("drive_share_unknown", evidence); }
    }

    async function complete(result, next, decision = "ALLOW_ONCE") {
      const denial = googleMcpDenial(result);
      if (denial) fail("drive_share_" + denial);
      try {
        if (decision !== "ALLOW_ONCE" || !shareResponse(result)) fail("drive_share_unknown");
        return await observedReceipt(access, action, next, "shared");
      } catch { fail("drive_share_unknown", evidence); }
    }

    // share_file has no ETag or ACL precondition. Read back a stable version and the exact access once Google responds.
    await access.observe(options, { expected: action });
    const initial = await dispatch(options);
    if (initial.resultType !== "input_required") return { receipt: await complete(initial, options) };
    const requestState = googleApprovalState(initial);
    if (!requestState) fail("drive_share_unknown", evidence);
    const expiresAt = now() + approvalLifetime;
    const prompt = Object.freeze({ question: "Allow sharing the approved Drive file as Viewer?",
      details: "The email address may belong to a person or a group. Google keeps the file editable during sharing. Viewer access continues until removed and includes later edits. Google may notify the recipient.",
      choices: googleOneTimeChoices, expiresAt });
    let used = false;

    async function confirm({ decision, ...next } = {}) {
      access.current(next);
      if (!googleOneTimeChoices.includes(decision) || typeof next.begin !== "function") fail("drive_share_scope");
      if (used || now() >= expiresAt) fail("drive_share_confirmation");
      used = true;
      await access.observe(next, { expected: action });
      if (now() >= expiresAt) fail("drive_share_confirmation");
      const result = await dispatch(next, { requestState, inputResponses: { approval_choice: {
        action: "accept", content: { approval_choice: decision },
      } } });
      return complete(result, next, decision);
    }

    return Object.freeze({ prompt, confirm });
  }

  async function reconcile(input, options = {}) {
    const action = driveFileShareAction(input);
    if (!action || typeof options.authorize !== "function") return { status: "unconfirmed" };
    try {
      const access = session(project(action, targetFields), action);
      return { status: "verified", receipt: await observedReceipt(access, action, options, "observed") };
    } catch {
      return { status: "unconfirmed" };
    }
  }

  return Object.freeze({ inspect, start, reconcile });
}
