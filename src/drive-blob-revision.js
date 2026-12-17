import { createHash } from "node:crypto";
import { validateGoogleEmail } from "./calendar.js";
import { driveFileId, readDriveMcpResult } from "./drive-limited-folder.js";
import { callDriveMcp } from "./drive-mcp-transport.js";
import { driveWriteScope } from "./drive-writer.js";
import { googleApprovalState, googleMcpDenial, googleOneTimeChoices } from "./google-mcp-approval.js";
import { googleMcpContinuation } from "./google-mcp-transport.js";
import { safeText } from "./workspace.js";

export const driveBlobRevisionOperation = "drive.blob.replaceText";
const mimeType = "text/plain";
const approvedAudience = "owner-only";
// Keep both the raw MCP envelope and its JSON-text fallback within their limits.
const maxBytes = 16_384;
const approvalLifetime = 90_000;
const bindingPattern = /^[a-f0-9]{48}$/;
const idPattern = /^[A-Za-z0-9_-]{1,255}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const credentialPattern = /^[A-Za-z0-9_-]{16,128}$/;
const versionPattern = /^[\x21-\x7e]{1,512}$/;
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,4096}$/;
const contentControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;
const targetFields = ["bindingId", "actor", "subject", "fileId"];
const pinnedFields = ["parentId", "name", "mimeType", "etag", "previousSha256", "ownerPermissionId", "approvedAudience"];
const actionFields = [...targetFields, ...pinnedFields, "operation", "content", "acceptConcurrentSharingRisk"];
const grantEvidence = ["parentId", "fileName", "mimeType", "ownerPermissionId", "fileAccess", "credentialVersion"];
const messages = {
  drive_revision_setup: "Connect an explicitly selected Google Drive text file on this Mac first.",
  drive_revision_scope: "Review the exact file, prior version, replacement text, and sharing acknowledgment before approving.",
  drive_revision_identity: "Google Drive could not verify the exact account and selected-file write grant.",
  drive_revision_stale: "The approved file, version, or observed access changed. Review the current file before choosing a replacement.",
  drive_revision_cancelled: "The Drive revision stopped before dispatch.",
  drive_revision_confirmation: "Google’s confirmation is unavailable or expired. Check the task before approving again.",
  drive_revision_denied: "Google Drive declined the revision.",
  drive_revision_policy: "Google policy blocked the revision.",
  drive_revision_unknown: "Drive may have saved a revision. Check the approved file in Drive before authorizing another change.",
};

export class DriveBlobRevisionError extends Error {
  constructor(code, evidence) {
    super(messages[code]);
    this.name = "DriveBlobRevisionError";
    this.code = code;
    if (evidence) this.evidence = Object.freeze({ ...evidence });
  }
}

const fail = (code, evidence) => { throw new DriveBlobRevisionError(code, evidence); };
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fieldsMatch = (left, right, fields) => fields.every(key => left[key] === right[key]);
const project = (value, fields) => Object.fromEntries(fields.map(key => [key, value[key]]));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
export const driveBlobFileName = value => safeText(value, 300) && value.isWellFormed() && value.trim() === value &&
  value.length > 0 && value.length <= 120 && !value.startsWith(".") && !/[\p{Cc}\p{Cf}\\/:]/u.test(value);
const safeContent = value => safeText(value, maxBytes) && value.isWellFormed() && !contentControls.test(value);
const revisionIdValid = value => driveFileId(value) && !["head", "latest"].includes(value);

function email(value) {
  try { return validateGoogleEmail(value); } catch { return null; }
}

function selectedTarget(value) {
  if (!object(value) || !matches(bindingPattern, value.bindingId) || !matches(idPattern, value.subject) ||
      typeof value.actor !== "string" || email(value.actor) !== value.actor || !driveFileId(value.fileId)) return null;
  return Object.freeze(project(value, targetFields));
}

export function driveBlobRevisionAction(value) {
  const target = selectedTarget(value);
  if (!target || Object.keys(value).some(key => !actionFields.includes(key)) || value.operation !== driveBlobRevisionOperation ||
      !driveFileId(value.parentId) || value.parentId === value.fileId || !driveBlobFileName(value.name) || value.mimeType !== mimeType ||
      !matches(versionPattern, value.etag) || !matches(hashPattern, value.previousSha256) || !matches(idPattern, value.ownerPermissionId) ||
      value.approvedAudience !== approvedAudience || value.acceptConcurrentSharingRisk !== true || !value.content || !safeContent(value.content) ||
      sha256(Buffer.from(value.content, "utf8")) === value.previousSha256) return null;
  return Object.freeze(project(value, actionFields));
}

function exactApproval(callback, value) {
  try {
    const allowed = callback(value);
    if (allowed === true) return;
    if (allowed instanceof Promise) void allowed.catch(() => {});
  } catch { /* A failed guard never authorizes an action. */ }
  fail("drive_revision_scope");
}

function observeMetadata(file, target, code) {
  if (file.id !== target.fileId || !driveFileId(file.parentId) || file.parentId === target.fileId || email(file.owner) !== target.actor ||
      file.mimeType !== mimeType || !driveBlobFileName(file.title) || !matches(versionPattern, file.etag) || file.visibility !== "PRIVATE" ||
      file.trashed !== false || file.readOnly === true || file.sharedDriveId != null || file.shortcutDetails != null || file.capabilities?.canEdit !== true ||
      !matches(/^(?:0|[1-9][0-9]{0,4})$/, file.fileSize) || Number(file.fileSize) > maxBytes) fail(code);
  return { parentId: file.parentId, name: file.title, mimeType, etag: file.etag, bytes: Number(file.fileSize) };
}

function observedOwner(value, target, code) {
  if (value.nextPageToken || !Array.isArray(value.permissions) || value.permissions.length !== 1) fail(code);
  const [permission] = value.permissions;
  if (!matches(idPattern, permission?.id) || permission.type !== "user" || permission.role !== "owner" ||
      email(permission.emailAddress) !== target.actor || permission.view || permission.chatSpaceId || permission.expirationTime ||
      (permission.pendingOwner !== undefined && permission.pendingOwner !== false) ||
      (permission.deleted !== undefined && permission.deleted !== false)) fail(code);
  return permission.id;
}

function observedBytes(value, target, metadata, code) {
  const { content } = value;
  if (value.id !== target.fileId || value.title !== metadata.name || value.mimeType !== mimeType ||
      typeof content !== "string" || content.length !== 4 * Math.ceil(metadata.bytes / 3)) fail(code);
  const bytes = Buffer.from(content, "base64");
  if (bytes.length !== metadata.bytes || bytes.toString("base64") !== content) fail(code);
  return bytes;
}

function decodedText(bytes, code) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { fail(code); }
  if (!safeContent(text) || !Buffer.from(text, "utf8").equals(bytes)) fail(code);
  return text;
}

// The broker proves the file was selected for this exact drive.file grant and
// keeps the same private credential version during both provider calls.
export function createDriveBlobRevisionWriter({ transport, now = Date.now } = {}) {
  function session(target, authority) {
    if (typeof transport?.verify !== "function" || typeof transport?.call !== "function") fail("drive_revision_setup");
    let proof;

    function check({ authorize, signal }) {
      if (signal?.aborted) fail("drive_revision_cancelled");
      exactApproval(authorize, authority);
      if (signal?.aborted) fail("drive_revision_cancelled");
    }

    async function verify(access) {
      check(access);
      let binding;
      try { binding = await transport.verify({ ...target, signal: access.signal }); }
      catch { check(access); fail("drive_revision_identity"); }
      check(access);
      if (!object(binding) || !fieldsMatch(binding, target, targetFields) || binding.scope !== driveWriteScope || binding.standardTier !== true ||
          binding.consumerAccount !== true || binding.fileAccess !== "user-selected" ||
          !driveFileId(binding.parentId) || binding.parentId === target.fileId || !matches(idPattern, binding.ownerPermissionId) ||
          !driveBlobFileName(binding.fileName) || binding.mimeType !== mimeType ||
          !matches(credentialPattern, binding.credentialVersion) || (proof && !fieldsMatch(binding, proof, grantEvidence))) fail("drive_revision_identity");
      proof = project(binding, grantEvidence);
    }

    async function call(access, name, args, code, continuation) {
      check(access);
      let result;
      try {
        result = await transport.call({ ...target, credentialVersion: proof.credentialVersion, signal: access.signal,
          params: { name, arguments: args, ...continuation } });
      } catch { check(access); fail(code); }
      check(access);
      return result;
    }

    async function read(access, name, args, code) {
      const response = await call(access, name, args, code);
      try { return readDriveMcpResult(response); } catch { fail(code); }
    }

    async function observe(access, { expected, revisionId, code = "drive_revision_stale" } = {}) {
      await verify(access);
      const { fileId } = target;
      const metadata = async () => observeMetadata(await read(access, "get_file_metadata", {
        fileId, excludeContentSnippets: true, includeRichMetadata: true,
      }, code), target, code);
      const before = await metadata();
      if (before.parentId !== proof.parentId || before.name !== proof.fileName ||
          (expected && !fieldsMatch(before, expected, ["parentId", "name", "mimeType", "etag"]))) fail(code);
      const owner = async () => observedOwner(await read(access, "get_file_permissions", { fileId }, code), target, code);
      const ownerPermissionId = await owner();
      if (ownerPermissionId !== proof.ownerPermissionId || (expected && expected.ownerPermissionId !== ownerPermissionId)) fail(code);
      const file = await read(access, "download_file_content", revisionId ? { fileId, revisionId } : { fileId }, code);
      const bytes = observedBytes(file, target, before, code);
      const text = decodedText(bytes, code);
      if (await owner() !== ownerPermissionId) fail(code);
      const after = await metadata();
      if (!fieldsMatch(before, after, ["parentId", "name", "mimeType", "etag", "bytes"])) fail(code);
      return { ...before, ownerPermissionId, bytes, text };
    }

    return { check, call, observe };
  }

  async function inspect(input, options = {}) {
    const target = selectedTarget(input);
    if (!target || Object.keys(input).length !== targetFields.length) fail("drive_revision_scope");
    const observed = await session(target, target).observe(options);
    const { parentId, name, mimeType, etag, bytes, text, ownerPermissionId } = observed;
    return Object.freeze({ ...target, parentId, name, mimeType, etag, previousText: text, previousSha256: sha256(bytes), ownerPermissionId, approvedAudience });
  }

  async function start(input, options = {}) {
    const action = driveBlobRevisionAction(input);
    if (!action || typeof options.begin !== "function") fail("drive_revision_scope");
    const { fileId, parentId, etag, previousSha256 } = action;
    const access = session(selectedTarget(action), action);
    const bytes = Buffer.from(action.content, "utf8");
    const hash = sha256(bytes);
    const args = Object.freeze({ fileId, base64Content: bytes.toString("base64"), contentMimeType: mimeType, etag });
    const evidence = Object.freeze({ fileId, parentId, sha256: hash });

    async function preflight(options) {
      const observed = await access.observe(options, { expected: action });
      if (sha256(observed.bytes) !== previousSha256) fail("drive_revision_stale");
    }

    async function dispatch(options, continuation) {
      access.check(options);
      exactApproval(options.begin, evidence);
      try { return await access.call(options, "upload_file_revision", args, "drive_revision_unknown", continuation); }
      catch { fail("drive_revision_unknown", evidence); }
    }

    async function complete(result, options, decision) {
      const denial = googleMcpDenial(result);
      if (denial) fail("drive_revision_" + denial);
      let revisionId;
      try {
        if (decision === "DENY_ONCE") fail("drive_revision_unknown");
        const revision = readDriveMcpResult(result);
        if (!revisionIdValid(revision.id) || revision.mimeType !== mimeType ||
            !matches(versionPattern, revision.fileEtag) || revision.fileEtag === etag || revision.publishMetadata != null) fail("drive_revision_unknown");
        revisionId = revision.id;
        const saved = await access.observe(options, { expected: { ...action, etag: revision.fileEtag }, revisionId, code: "drive_revision_unknown" });
        if (!saved.bytes.equals(bytes)) fail("drive_revision_unknown");
        return Object.freeze({ outcome: "updated", ...evidence, revisionId, previousEtag: etag, etag: revision.fileEtag,
          previousSha256, bytes: bytes.length, observedAudience: approvedAudience });
      } catch { fail("drive_revision_unknown", { ...evidence, ...(revisionId ? { revisionId } : {}) }); }
    }

    // An upload is version-checked. The permission reads only describe access
    // at the times observed because the MCP tool has no ACL precondition.
    await preflight(options);
    const initial = await dispatch(options);
    if (initial?.resultType !== "input_required") return { receipt: await complete(initial, options) };
    const requestState = googleApprovalState(initial);
    if (!requestState) fail("drive_revision_unknown", evidence);
    const expiresAt = now() + approvalLifetime;
    const prompt = Object.freeze({ question: "Allow replacing the approved Drive file’s text?",
      details: "Review the exact file and replacement text. Changes to Drive sharing can affect who can read the revision.",
      choices: googleOneTimeChoices, expiresAt });
    let consumed = false;

    async function confirm({ decision, ...next } = {}) {
      access.check(next);
      if (!googleOneTimeChoices.includes(decision) || typeof next.begin !== "function") fail("drive_revision_scope");
      if (consumed || now() >= expiresAt) fail("drive_revision_confirmation");
      consumed = true;
      await preflight(next);
      if (now() >= expiresAt) fail("drive_revision_confirmation");
      const result = await dispatch(next, { requestState, inputResponses: {
        approval_choice: { action: "accept", content: { approval_choice: decision } },
      } });
      return complete(result, next, decision);
    }

    return Object.freeze({ prompt, confirm });
  }

  return Object.freeze({ inspect, start });
}

// Private per-action broker grant. The runtime performs no Drive REST calls.
export function createDriveBlobRevisionTransport({ fetcher = fetch, readGrant } = {}) {
  const grantFields = [...targetFields, ...grantEvidence, "scope", "standardTier", "consumerAccount", "token"];
  let initial;
  let seenEtag;
  let attempted = false;
  let pending;
  let newRevision;

  function current(context) {
    if (context.signal?.aborted || typeof readGrant !== "function") fail("drive_revision_identity");
    const link = readGrant(context.bindingId);
    const fileAccess = link?.fileAccess ?? link?.parentAccess;
    if (!selectedTarget(link) || !fieldsMatch(link, context, targetFields) || !driveFileId(link.parentId) || link.parentId === link.fileId ||
        !matches(idPattern, link.ownerPermissionId) || !matches(credentialPattern, link.credentialVersion) || !matches(tokenPattern, link.token) ||
        !driveBlobFileName(link.fileName) || link.mimeType !== mimeType || link.scope !== driveWriteScope || link.standardTier !== true || link.consumerAccount !== true ||
        fileAccess !== "user-selected" || (link.parentAccess !== undefined && link.parentAccess !== fileAccess)) {
      fail("drive_revision_identity");
    }
    const validated = project({ ...link, fileAccess }, grantFields);
    if (initial && !fieldsMatch(initial, validated, grantFields)) fail("drive_revision_identity");
    return validated;
  }

  function verify(context) {
    const grant = current(context);
    initial ??= grant;
    const visible = grantFields.filter(key => key !== "token");
    return Object.freeze(project(grant, visible));
  }

  async function call(context) {
    const grant = current(context);
    const { params, signal, credentialVersion } = context;
    const { name, arguments: args } = params ?? {};
    if (!initial || credentialVersion !== grant.credentialVersion || !object(args) || args.fileId !== grant.fileId) fail("drive_revision_scope");
    const continuation = googleMcpContinuation(params);
    const { requestState } = continuation;
    const count = Object.keys(args).length;
    let argumentsJson;
    switch (name) {
      case "get_file_metadata":
        if (count !== 3 || args.excludeContentSnippets !== true || args.includeRichMetadata !== true || requestState !== undefined) fail("drive_revision_scope");
        break;
      case "get_file_permissions":
        if (count !== 1 || requestState !== undefined) fail("drive_revision_scope");
        break;
      case "download_file_content":
        if (requestState !== undefined || (newRevision ? count !== 2 || args.revisionId !== newRevision : count !== 1 || attempted && !pending)) {
          fail("drive_revision_scope");
        }
        break;
      case "upload_file_revision": {
        if (count !== 4 || args.contentMimeType !== mimeType || !matches(versionPattern, args.etag) || args.etag !== seenEtag ||
            typeof args.base64Content !== "string" || !args.base64Content || args.base64Content.length > 4 * Math.ceil(maxBytes / 3)) fail("drive_revision_scope");
        const bytes = Buffer.from(args.base64Content, "base64");
        if (bytes.toString("base64") !== args.base64Content) fail("drive_revision_scope");
        decodedText(bytes, "drive_revision_scope");
        argumentsJson = JSON.stringify(args);
        if (attempted ? !pending || pending.requestState !== requestState || pending.argumentsJson !== argumentsJson : requestState !== undefined) {
          fail("drive_revision_scope");
        }
        attempted = true;
        pending = undefined;
        break;
      }
      default: fail("drive_revision_scope");
    }

    const result = await callDriveMcp({ fetcher, token: grant.token, signal, params: { name, arguments: args, ...continuation } });
    current(context);
    if (name === "get_file_metadata") {
      seenEtag = undefined;
      const saved = readDriveMcpResult(result);
      if (saved.id === grant.fileId && saved.parentId === grant.parentId && matches(versionPattern, saved.etag)) seenEtag = saved.etag;
    } else if (name === "upload_file_revision" && result.isError !== true) {
      if (requestState === undefined && result.resultType === "input_required") {
        const state = googleApprovalState(result);
        if (state) pending = { requestState: state, argumentsJson };
      } else if (result.resultType === "complete") {
        const revision = readDriveMcpResult(result);
        if (revisionIdValid(revision.id)) newRevision = revision.id;
      }
    }
    return result;
  }

  return Object.freeze({ verify, call });
}
