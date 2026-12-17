import { createHash } from "node:crypto";
import { validateGoogleEmail } from "./calendar.js";
import { driveBlobFileName } from "./drive-blob-revision.js";
import { driveFileId, ownedDriveParent, readDriveMcpResult } from "./drive-limited-folder.js";
import { callDriveMcp } from "./drive-mcp-transport.js";
import { driveWriteScope } from "./drive-writer.js";
import { googleApprovalState, googleMcpDenial, googleOneTimeChoices } from "./google-mcp-approval.js";
import { safeText } from "./workspace.js";

export const driveTextUploadOperation = "drive.blob.createText";
const mimeType = "text/plain";
const approvedAudience = "owner-only";
const maxBytes = 16_384;
const approvalLifetime = 90_000;
const bindingPattern = /^[a-f0-9]{48}$/;
const idPattern = /^[A-Za-z0-9_-]{1,255}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const etagPattern = /^[\x21-\x7e]{1,512}$/;
const credentialPattern = /^[A-Za-z0-9_-]{16,128}$/;
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,4096}$/;
const contentControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;
const targetFields = ["bindingId", "actor", "subject", "parentId"];
const parentFields = ["parentName", "parentEtag", "ownerPermissionId"];
const actionFields = ["operation", ...targetFields, ...parentFields, "credentialVersion", "approvedAudience", "name", "content",
  "contentSha256", "acceptConcurrentSharingRisk"];
const grantFields = ["ownerPermissionId", "credentialVersion", "token"];
const messages = {
  drive_upload_setup: "Connect an explicitly selected private Drive folder on this Mac first.",
  drive_upload_scope: "Review the exact folder, file name, text, and sharing acknowledgment before approving.",
  drive_upload_identity: "Google Drive could not verify the approved account and selected-folder grant.",
  drive_upload_stale: "The approved folder, version, or observed access changed. Review the current folder before uploading.",
  drive_upload_cancelled: "The Drive upload stopped before dispatch.",
  drive_upload_confirmation: "Google’s confirmation is unavailable or expired. Check the task before approving again.",
  drive_upload_denied: "Google Drive declined the upload.",
  drive_upload_policy: "Google policy blocked the upload.",
  drive_upload_unknown: "Drive may have created the file. Check the approved folder before authorizing another upload.",
};

export class DriveTextUploadError extends Error {
  constructor(code, evidence) {
    super(messages[code]);
    this.name = "DriveTextUploadError";
    this.code = code;
    if (evidence) this.evidence = Object.freeze({ ...evidence });
  }
}

const fail = (code, evidence) => { throw new DriveTextUploadError(code, evidence); };
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const same = (left, right, fields) => fields.every(key => left[key] === right[key]);
const project = (value, fields) => Object.fromEntries(fields.map(key => [key, value[key]]));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function email(value) {
  try { return validateGoogleEmail(value); } catch { return null; }
}

function validTarget(value) {
  return object(value) && matches(bindingPattern, value.bindingId) && typeof value.actor === "string" && email(value.actor) === value.actor &&
    matches(idPattern, value.subject) && driveFileId(value.parentId);
}

export function driveTextUploadContent(value) {
  return !!value && safeText(value, maxBytes) && value.isWellFormed() && !contentControls.test(value);
}

export function driveTextUploadAction(value) {
  if (!validTarget(value) || Object.keys(value).length !== actionFields.length || !actionFields.every(key => Object.hasOwn(value, key)) ||
      value.operation !== driveTextUploadOperation ||
      !driveBlobFileName(value.parentName) || !matches(etagPattern, value.parentEtag) || !matches(idPattern, value.ownerPermissionId) ||
      !matches(credentialPattern, value.credentialVersion) || value.approvedAudience !== approvedAudience || !driveBlobFileName(value.name) ||
      !driveTextUploadContent(value.content) ||
      !matches(hashPattern, value.contentSha256) || sha256(Buffer.from(value.content, "utf8")) !== value.contentSha256 ||
      value.acceptConcurrentSharingRisk !== true) return null;
  return Object.freeze(project(value, actionFields));
}

function requireApproval(callback, value) {
  try {
    const allowed = callback(value);
    if (allowed === true) return;
    if (allowed instanceof Promise) void allowed.catch(() => {});
  } catch { /* An unavailable approval cannot authorize dispatch. */ }
  fail("drive_upload_scope");
}

function ownerMatches(value, actor, id) {
  const permissions = value?.permissions;
  if (!Array.isArray(permissions) || permissions.length !== 1 || value.nextPageToken) return false;
  const [owner] = permissions;
  return owner?.id === id && owner.role === "owner" && owner.type === "user" && email(owner.emailAddress) === actor &&
    !owner.view && !owner.chatSpaceId && !owner.expirationTime && (owner.pendingOwner === undefined || owner.pendingOwner === false) &&
    (owner.deleted === undefined || owner.deleted === false);
}

export function createDriveTextUploadWriter({ fetcher = fetch, readGrant, now = Date.now } = {}) {
  function session(target, authority) {
    if (typeof readGrant !== "function" || typeof fetcher !== "function") fail("drive_upload_setup");
    let proof;

    function current({ authorize, signal }) {
      if (signal?.aborted) fail("drive_upload_cancelled");
      requireApproval(authorize, authority);
      if (signal?.aborted) fail("drive_upload_cancelled");
      let grant;
      try { grant = readGrant(target.bindingId); } catch { fail("drive_upload_identity"); }
      if (!validTarget(grant) || !same(grant, target, targetFields) || grant.standardTier !== true || grant.consumerAccount !== true ||
          grant.parentAccess !== "user-selected" || grant.scope !== driveWriteScope || !matches(tokenPattern, grant.token) ||
          !matches(idPattern, grant.ownerPermissionId) || !matches(credentialPattern, grant.credentialVersion) ||
          (proof && !same(grant, proof, grantFields)) ||
          (authority.operation && !same(grant, authority, ["credentialVersion", "ownerPermissionId"]))) fail("drive_upload_identity");
      proof ??= project(grant, grantFields);
      return proof;
    }

    async function call(access, params, code) {
      const { token } = current(access);
      let result;
      try { result = await callDriveMcp({ fetcher, token, signal: access.signal, params }); }
      catch { current(access); fail(code); }
      current(access);
      return result;
    }

    async function read(access, name, args, code) {
      const result = await call(access, { name, arguments: args }, code);
      try { return readDriveMcpResult(result); } catch { fail(code); }
    }

    function metadata(access, fileId, code) {
      return read(access, "get_file_metadata", { fileId, excludeContentSnippets: true, includeRichMetadata: true }, code);
    }

    async function checkOwner(access, fileId, code) {
      const value = await read(access, "get_file_permissions", { fileId }, code);
      if (!ownerMatches(value, target.actor, proof.ownerPermissionId)) fail(code);
    }

    async function parent(access, code, expected, { afterUpload = false } = {}) {
      const snapshot = async () => {
        const file = await metadata(access, target.parentId, code);
        if (!ownedDriveParent(file, target.parentId, target.actor) || !driveBlobFileName(file.title) || file.visibility !== "PRIVATE" ||
            file.inheritedPermissionsDisabled !== true || file.readOnly === true || file.publishMetadata != null) fail(code);
        return { parentName: file.title, parentEtag: file.etag, ownerPermissionId: proof.ownerPermissionId };
      };
      const before = await snapshot();
      if (expected && (before.parentName !== expected.parentName || before.ownerPermissionId !== expected.ownerPermissionId ||
          (!afterUpload && before.parentEtag !== expected.parentEtag))) fail(code);
      await checkOwner(access, target.parentId, code);
      if (!same(before, await snapshot(), parentFields)) fail(code);
      return { ...before, credentialVersion: current(access).credentialVersion };
    }

    return { current, call, read, metadata, checkOwner, parent };
  }

  async function inspect(input, options = {}) {
    if (!validTarget(input) || Object.keys(input).length !== targetFields.length || !targetFields.every(key => Object.hasOwn(input, key))) {
      fail("drive_upload_scope");
    }
    const target = Object.freeze(project(input, targetFields));
    const parent = await session(target, target).parent(options, "drive_upload_stale");
    return Object.freeze({ ...target, ...parent, approvedAudience });
  }

  async function start(input, options = {}) {
    const action = driveTextUploadAction(input);
    if (!action || typeof options.begin !== "function") fail("drive_upload_scope");
    const { parentId, actor, name, contentSha256 } = action;
    const access = session(project(action, targetFields), action);
    const bytes = Buffer.from(action.content, "utf8");
    const base64Content = bytes.toString("base64");
    const args = Object.freeze({ title: name, contentMimeType: mimeType, base64Content, parentId, disableConversionToGoogleType: true });
    const evidence = Object.freeze({ parentId });

    async function dispatch(options, continuation) {
      access.current(options);
      requireApproval(options.begin, evidence);
      try { return await access.call(options, { name: "create_file", arguments: args, ...continuation }, "drive_upload_unknown"); }
      catch { fail("drive_upload_unknown", evidence); }
    }

    async function complete(result, options, decision = "ALLOW_ONCE") {
      const denial = googleMcpDenial(result);
      if (denial) fail("drive_upload_" + denial);
      const code = "drive_upload_unknown";
      let fileId;
      try {
        if (decision !== "ALLOW_ONCE") fail(code);
        const created = readDriveMcpResult(result);
        const exactChild = file => file.parentId === parentId && file.title === name && file.mimeType === mimeType;
        if (!driveFileId(created.id) || created.id === parentId || !exactChild(created) || !matches(etagPattern, created.etag)) fail(code);
        fileId = created.id;
        async function checkChild() {
          const file = await access.metadata(options, fileId, code);
          if (file.id !== fileId || !exactChild(file) || file.etag !== created.etag || file.fileSize !== String(bytes.length) ||
              email(file.owner) !== actor || file.trashed !== false || file.visibility !== "PRIVATE" || file.sharedDriveId != null ||
              file.shortcutDetails != null || file.publishMetadata != null) fail(code);
        }
        await checkChild();
        await access.checkOwner(options, fileId, code);
        const saved = await access.read(options, "download_file_content", { fileId }, code);
        if (saved.id !== fileId || saved.title !== name || saved.mimeType !== mimeType || saved.content !== base64Content) fail(code);
        await access.checkOwner(options, fileId, code);
        await checkChild();
        // Creating a child can change the folder version. Require a stable owner-only folder again.
        await access.parent(options, code, action, { afterUpload: true });
        access.current(options);
        return Object.freeze({ outcome: "created", fileId, parentId, sha256: contentSha256, bytes: bytes.length, observedAudience: approvedAudience });
      } catch { fail(code, { ...evidence, ...(fileId ? { fileId } : {}) }); }
    }

    // create_file has no parent ETag or ACL precondition. Compare the reviewed snapshot before sending either call.
    await access.parent(options, "drive_upload_stale", action);
    const initial = await dispatch(options);
    if (initial?.resultType !== "input_required") return { receipt: await complete(initial, options) };
    const requestState = googleApprovalState(initial);
    if (!requestState) fail("drive_upload_unknown", evidence);
    const expiresAt = now() + approvalLifetime;
    const prompt = Object.freeze({ question: "Allow creating the approved Drive text file?",
      details: "Review the exact file name, approved text, and private parent folder. Concurrent changes to Drive sharing can affect access.",
      choices: googleOneTimeChoices, expiresAt });
    let consumed = false;

    async function confirm({ decision, ...next } = {}) {
      access.current(next);
      if (!googleOneTimeChoices.includes(decision) || typeof next.begin !== "function") fail("drive_upload_scope");
      if (consumed || now() >= expiresAt) fail("drive_upload_confirmation");
      consumed = true;
      await access.parent(next, "drive_upload_stale", action);
      if (now() >= expiresAt) fail("drive_upload_confirmation");
      const response = await dispatch(next, { requestState, inputResponses: {
        approval_choice: { action: "accept", content: { approval_choice: decision } },
      } });
      return complete(response, next, decision);
    }

    return Object.freeze({ prompt, confirm });
  }

  return Object.freeze({ inspect, start });
}
