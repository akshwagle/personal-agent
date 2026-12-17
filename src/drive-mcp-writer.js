import { createHash } from "node:crypto";
import { validateGoogleEmail } from "./calendar.js";
import { driveCreateFields, driveWriteScope } from "./drive-writer.js";
import { safeText } from "./workspace.js";

const exposure = "owner-only";
const folderMime = "application/vnd.google-apps.folder";
const bindingPattern = /^[a-f0-9]{48}$/;
const fileIdPattern = /^[A-Za-z0-9_-]{1,200}$/;
const etagPattern = /^[\x21-\x7e]{1,512}$/;

const messages = {
  drive_mcp_private_guard: "Drive creation requires a transport that can enforce owner-only access when the file is created.",
  drive_mcp_scope: "Approve the exact Google account, Drive folder, file name, content, and owner-only access.",
  drive_mcp_identity: "Drive could not verify the selected account and per-file write permission.",
  drive_mcp_destination: "Drive could not verify that the exact selected folder is owned and private.",
  drive_mcp_destination_changed: "Drive confirmed that it created no file because the approved privacy conditions changed.",
  drive_mcp_cancelled: "The Drive action stopped before creation.",
  drive_mcp_unknown: "Drive may have created the file. Check the approved folder and file before authorizing another attempt.",
};

export class DriveMcpError extends Error {
  constructor(code, evidence) {
    super(messages[code]);
    this.name = "DriveMcpError";
    this.code = code;
    if (evidence) this.evidence = evidence;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

function googleEmail(value) {
  try { return validateGoogleEmail(value); } catch { return null; }
}

export function driveMcpCreateAction(value = {}) {
  const allowed = ["bindingId", "actor", "operation", "parentId", "name", "content", "exposure", "mimeType"];
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) return null;
  const { bindingId, actor, operation, exposure: approvedExposure, mimeType } = value;
  if (!matches(bindingPattern, bindingId) || !actor || googleEmail(actor) !== actor || approvedExposure !== exposure ||
      (operation !== undefined && operation !== "drive.create")) return null;
  const file = driveCreateFields(value);
  if (!file || (mimeType !== undefined && mimeType !== file.mimeType) || !safeText(file.content, 64_000)) return null;
  return { operation: "drive.create", bindingId, actor, ...file, exposure };
}

function checkCancelled(signal) {
  if (signal?.aborted) throw new DriveMcpError("drive_mcp_cancelled");
}

function exactApproval(allowed) {
  if (allowed === true) return;
  if (allowed instanceof Promise) void allowed.catch(() => {});
  throw new DriveMcpError("drive_mcp_scope");
}

function ownedPrivateFile(file, id, actor) {
  return file?.id === id && googleEmail(file.owner) === actor && file.trashed === false && file.sharedDriveId == null &&
    file.shortcutDetails == null && file.visibility === "PRIVATE" && matches(etagPattern, file.etag);
}

function onlyOwner(response, actor) {
  const { permissions, nextPageToken } = response ?? {};
  if (nextPageToken || !Array.isArray(permissions) || permissions.length !== 1) return false;
  const [row] = permissions;
  return row?.type === "user" && row.role === "owner" && googleEmail(row.emailAddress) === actor && row.pendingOwner !== true &&
    !row.deleted && !row.expirationTime && !row.view && !row.chatSpaceId;
}

// Only a trusted host transport can supply createIfPrivate. It must enforce
// the exact current parent version, effective owner-only ACL, and owner-only
// access on an unused file ID as part of the same commit. A read followed by
// the documented Drive MCP create_file call cannot implement this contract.
export function createDriveMcpWriter({ transport } = {}) {
  const supported = ["verify", "getFileMetadata", "getFilePermissions", "generateId", "createIfPrivate", "downloadFileContent"]
    .every(method => typeof transport?.[method] === "function");

  async function create(input = {}) {
    const { signal, authorize, begin, ...fields } = input ?? {};
    const action = driveMcpCreateAction(fields);
    if (!action || typeof authorize !== "function" || typeof begin !== "function") throw new DriveMcpError("drive_mcp_scope");
    if (!supported) throw new DriveMcpError("drive_mcp_private_guard");

    Object.freeze(action);
    const { bindingId, actor, parentId, name, mimeType, content } = action;
    const context = { bindingId, actor, signal };
    function check() {
      checkCancelled(signal);
      exactApproval(authorize(action));
      checkCancelled(signal);
    }

    async function query(method, params, failure = "drive_mcp_destination") {
      check();
      try { return await transport[method]({ ...context, ...params }); }
      catch {
        checkCancelled(signal);
        throw new DriveMcpError(failure);
      }
    }

    const verified = await query("verify", {}, "drive_mcp_identity");
    if (verified?.bindingId !== bindingId || verified.actor !== actor || verified.scope !== driveWriteScope || verified.standardTier !== true) {
      throw new DriveMcpError("drive_mcp_identity");
    }
    if (verified.enforcesOwnerOnlyAtCommit !== true) throw new DriveMcpError("drive_mcp_private_guard");

    const metadata = fileId => query("getFileMetadata", { fileId, excludeContentSnippets: true, includeRichMetadata: true });
    const permissions = fileId => query("getFilePermissions", { fileId });
    const parent = await metadata(parentId);
    if (!ownedPrivateFile(parent, parentId, actor) || parent.mimeType !== folderMime || parent.capabilities?.canAddChildren !== true) {
      throw new DriveMcpError("drive_mcp_destination");
    }
    const parentEtag = parent.etag;
    if (!onlyOwner(await permissions(parentId), actor)) throw new DriveMcpError("drive_mcp_destination");

    const reserved = await query("generateId", { count: 1, space: "drive", type: "files" });
    const fileId = reserved?.ids?.[0];
    if (reserved?.space !== "drive" || !Array.isArray(reserved.ids) || reserved.ids.length !== 1 ||
        !matches(fileIdPattern, fileId) || [parentId, "root", "appDataFolder"].includes(fileId)) throw new DriveMcpError("drive_mcp_destination");

    const bytes = Buffer.from(content, "utf8");
    const evidence = Object.freeze({ fileId, parentId, sha256: createHash("sha256").update(bytes).digest("hex"), exposure });
    const argumentsForCreate = Object.freeze({ title: name, parentId, contentMimeType: mimeType, textContent: content,
      disableConversionToGoogleType: true, pregeneratedId: fileId });
    const condition = Object.freeze({ parentId, parentEtag, owner: actor, exposure, mustBeNew: true });

    check();
    exactApproval(begin(evidence));
    let added;
    try {
      check();
      added = await transport.createIfPrivate({ ...context, arguments: argumentsForCreate, condition });
    } catch { throw new DriveMcpError("drive_mcp_unknown", evidence); }
    // This outcome attests that no file was created. Any malformed receipt,
    // transport failure, or uncertain provider response stays ambiguous.
    if (added?.outcome === "precondition_failed" && added.id === undefined) throw new DriveMcpError("drive_mcp_destination_changed");
    if (added?.outcome !== "created" || added.id !== fileId) throw new DriveMcpError("drive_mcp_unknown", evidence);

    try {
      const matchesFile = file => ownedPrivateFile(file, fileId, actor) && file.title === name && file.parentId === parentId &&
        file.mimeType === mimeType && file.fileSize === String(bytes.length);
      const saved = await metadata(fileId);
      if (!matchesFile(saved)) throw new DriveMcpError("drive_mcp_unknown");
      const fileEtag = saved.etag;
      if (!onlyOwner(await permissions(fileId), actor)) throw new DriveMcpError("drive_mcp_unknown");
      const downloaded = await query("downloadFileContent", { fileId });
      if (downloaded?.id !== fileId || downloaded.title !== name || downloaded.mimeType !== mimeType || downloaded.content !== bytes.toString("base64")) {
        throw new DriveMcpError("drive_mcp_unknown");
      }
      const final = await metadata(fileId);
      if (!matchesFile(final) || final.etag !== fileEtag) throw new DriveMcpError("drive_mcp_unknown");
      check();
      return evidence;
    } catch { throw new DriveMcpError("drive_mcp_unknown", evidence); }
  }

  return { create };
}
