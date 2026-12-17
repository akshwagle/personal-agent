import { validateGoogleEmail } from "./calendar.js";
import { driveWriteScope } from "./drive-writer.js";
import { completeGoogleMcpWriteResult, googleApprovalEnvelope, googleApprovalState, googleMcpDenial, googleOneTimeChoices } from "./google-mcp-approval.js";
import { safeText } from "./workspace.js";

export const driveLimitedFolderOperation = "drive.folder.createLimited";
export const driveFolderMime = "application/vnd.google-apps.folder";
const actionKeys = ["operation", "bindingId", "actor", "subject", "parentId", "name", "acceptParentMetadataVisibility"];
const permissionsTypes = ["user", "group", "domain", "anyone"];
const messages = {
  drive_folder_setup: "Link the designated Google Drive account and select a My Drive folder on the Mac.",
  drive_folder_scope: "Approve the exact empty folder name and acknowledge that people with access to its parent may see its name and existence.",
  drive_folder_identity: "Drive could not verify the exact Google account, Drive file grant, Standard Tier or selected parent access.",
  drive_folder_destination: "Drive could not verify the exact owned My Drive parent and permission to add a folder.",
  drive_folder_cancelled: "The Drive folder action stopped before creation.",
  drive_folder_confirmation_required: "Google requires a separate decision before creating this folder.",
  drive_folder_denied: "Google Drive did not create the folder because approval was denied.",
  drive_folder_policy: "Google policy blocked this Drive folder action.",
  drive_folder_unknown: "Drive may have created the folder. Check the approved parent before authorizing another creation.",
};

export class DriveLimitedFolderError extends Error {
  constructor(code, evidence) {
    super(messages[code]);
    this.name = "DriveLimitedFolderError";
    this.code = code;
    if (evidence) this.evidence = Object.freeze(evidence);
  }
}

const failure = (code, evidence) => new DriveLimitedFolderError(code, evidence);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const object = value => value && typeof value === "object" && !Array.isArray(value);
export const driveFileId = value => matches(/^[A-Za-z0-9_-]{1,200}$/, value) && !["root", "appDataFolder"].includes(value);
const etag = value => matches(/^[\x21-\x7e]{1,512}$/, value);
const assignment = /\b(?:password|secret|api[_ -]?key|(?:access|refresh)[_ -]?token)\s*[:=]\s*\S+/i;

function email(value) {
  try { return validateGoogleEmail(value); } catch { return null; }
}

export function driveLimitedFolderAction(value) {
  if (!object(value) || Object.keys(value).some(key => !actionKeys.includes(key))) return null;
  const { bindingId, actor, subject, parentId, name, acceptParentMetadataVisibility } = value;
  if (value.operation !== driveLimitedFolderOperation || !matches(/^[a-f0-9]{48}$/, bindingId) || typeof actor !== "string" || email(actor) !== actor ||
      !matches(/^[A-Za-z0-9_-]{1,255}$/, subject) || !driveFileId(parentId) || acceptParentMetadataVisibility !== true ||
      !safeText(name, 300) || !name || name.length > 120 || name !== name.trim() || name !== name.normalize("NFC") ||
      !name.isWellFormed() || name.startsWith(".") || /[\p{Cc}\p{Cf}\\/:]/u.test(name) || assignment.test(name)) return null;
  return Object.freeze({ operation: driveLimitedFolderOperation, bindingId, actor, subject, parentId, name, acceptParentMetadataVisibility });
}

function requireApproval(callback, value) {
  try {
    const approved = callback(value);
    if (approved === true) return;
    if (approved instanceof Promise) void approved.catch(() => {});
  } catch { /* Approval errors deny this action. */ }
  throw failure("drive_folder_scope");
}

export function readDriveMcpResult(result, code = "drive_folder_destination") {
  if (!completeGoogleMcpWriteResult(result) || result.isError === true) throw failure(code);
  if (object(result.structuredContent)) return result.structuredContent;
  const content = result.structuredContent === undefined && result.content?.length === 1 && result.content[0]?.type === "text" ? result.content[0].text : null;
  if (typeof content === "string" && Buffer.byteLength(content) <= 32_768) {
    try {
      const parsed = JSON.parse(content);
      if (object(parsed)) return parsed;
    } catch { /* An incomplete reply cannot verify the change. */ }
  }
  throw failure(code);
}

function ownedFolder(folder, id, actor) {
  return driveFileId(id) && folder?.id === id && folder.mimeType === driveFolderMime && email(folder.owner) === actor && folder.trashed === false &&
    !folder.sharedDriveId && !folder.shortcutDetails && etag(folder.etag);
}

export function ownedDriveParent(folder, id, actor) {
  return ownedFolder(folder, id, actor) && folder.canAddChildren !== false && folder.capabilities?.canAddChildren !== false &&
    (folder.canAddChildren === true || folder.capabilities?.canAddChildren === true);
}

function restrictedContents(value, actor) {
  if (value?.nextPageToken || !Array.isArray(value?.permissions) || value.permissions.length < 1 || value.permissions.length > 50) return false;
  let owner = false;
  const ids = new Set();
  for (const row of value.permissions) {
    if (!object(row) || !matches(/^[A-Za-z0-9_-]{1,200}$/, row.id) || ids.has(row.id) || !permissionsTypes.includes(row.type) ||
        row.pendingOwner === true || row.deleted === true || row.chatSpaceId) return false;
    ids.add(row.id);
    if (row.role === "owner") {
      if (owner || row.type !== "user" || email(row.emailAddress) !== actor || row.view || row.expirationTime) return false;
      owner = true;
    } else if (row.role !== "reader" || row.view !== "metadata") return false;
  }
  return owner;
}

// The transport keeps one credential version and only allows this parent and
// the ID returned by its single create attempt.
export function createDriveLimitedFolderWriter({ transport, now = Date.now } = {}) {
  async function start(actionInput, options = {}) {
    const action = driveLimitedFolderAction(actionInput);
    if (!action || typeof options.begin !== "function" || typeof options.authorize !== "function") throw failure("drive_folder_scope");
    if (typeof transport?.verify !== "function" || typeof transport?.call !== "function") throw failure("drive_folder_setup");
    const { bindingId, actor, subject, parentId, name } = action;
    const context = Object.freeze({ bindingId, actor, subject, parentId });
    const args = Object.freeze({ title: name, parentId, contentMimeType: driveFolderMime, inheritedPermissionsDisabled: true });
    const evidence = { parentId };

    function check({ signal, authorize }) {
      if (signal?.aborted) throw failure("drive_folder_cancelled");
      requireApproval(authorize, action);
      if (signal?.aborted) throw failure("drive_folder_cancelled");
    }

    async function verify(access) {
      check(access);
      let result;
      try { result = await transport.verify({ ...context, signal: access.signal }); }
      catch { check(access); throw failure("drive_folder_identity"); }
      check(access);
      if (result?.bindingId !== bindingId || result.actor !== actor || result.subject !== subject || result.parentId !== parentId ||
          result.scope !== driveWriteScope || result.standardTier !== true || result.consumerAccount !== true ||
          !["app-created", "user-selected"].includes(result.parentAccess) || !etag(result.credentialVersion)) throw failure("drive_folder_identity");
      return { credentialVersion: result.credentialVersion, parentAccess: result.parentAccess };
    }

    const { credentialVersion, parentAccess } = await verify(options);

    async function checkBinding(access) {
      const binding = await verify(access);
      if (binding.credentialVersion !== credentialVersion || binding.parentAccess !== parentAccess) throw failure("drive_folder_identity");
    }

    async function call(access, tool, arguments_, code, continuation) {
      check(access);
      let result;
      try {
        result = await transport.call({ ...context, signal: access.signal, credentialVersion,
          params: { name: tool, arguments: arguments_, ...continuation } });
      } catch { check(access); throw failure(code); }
      check(access);
      return result;
    }

    const metadata = async (access, id, code) => readDriveMcpResult(await call(access, "get_file_metadata", {
      fileId: id, excludeContentSnippets: true,
    }, code), code);

    async function verifyParent(access) {
      const parent = await metadata(access, parentId, "drive_folder_destination");
      if (!ownedDriveParent(parent, parentId, actor)) throw failure("drive_folder_destination");
      await checkBinding(access);
    }

    async function dispatch(access, continuation) {
      check(access);
      requireApproval(access.begin, Object.freeze({ parentId }));
      try { return await call(access, "create_file", args, "drive_folder_unknown", continuation); }
      catch { throw failure("drive_folder_unknown", evidence); }
    }

    async function complete(result, access, decision = "ALLOW_ONCE") {
      const denial = googleMcpDenial(result);
      if (denial) throw failure("drive_folder_" + denial);
      try {
        if (decision !== "ALLOW_ONCE") throw failure("drive_folder_unknown");
        const created = readDriveMcpResult(result, "drive_folder_unknown");
        const id = created.id;
        const matchesFolder = file => ownedFolder(file, id, actor) && file.parentId === parentId && file.title === name &&
          file.inheritedPermissionsDisabled === true && (file.fileSize === undefined || file.fileSize === "0");
        if (id === parentId || !matchesFolder(created)) throw failure("drive_folder_unknown");
        evidence.folderId = id;
        const createdVersion = created.etag;
        await checkBinding(access);
        const saved = await metadata(access, id, "drive_folder_unknown");
        if (!matchesFolder(saved) || saved.etag !== createdVersion) throw failure("drive_folder_unknown");
        const permissions = readDriveMcpResult(await call(access, "get_file_permissions", { fileId: id }, "drive_folder_unknown"), "drive_folder_unknown");
        if (!restrictedContents(permissions, actor)) throw failure("drive_folder_unknown");
        const final = await metadata(access, id, "drive_folder_unknown");
        if (!matchesFolder(final) || final.etag !== createdVersion) throw failure("drive_folder_unknown");
        return { receipt: Object.freeze({ outcome: "created", folderId: id, parentId }) };
      } catch { throw failure("drive_folder_unknown", evidence); }
    }

    await verifyParent(options);
    const initial = await dispatch(options);
    if (!googleApprovalEnvelope(initial)) return complete(initial, options);
    const requestState = googleApprovalState(initial);
    if (!requestState) throw failure("drive_folder_confirmation_required");
    const expiresAt = now() + 90_000;
    const prompt = Object.freeze({
      question: "Allow creating this Google Drive folder?",
      details: "Check the exact account, parent folder, and new folder name. People with access to the parent may see the new folder’s name and existence.",
      choices: googleOneTimeChoices,
      expiresAt,
    });
    let consumed = false;

    async function confirm({ decision, ...access } = {}) {
      check(access);
      if (!googleOneTimeChoices.includes(decision)) throw failure("drive_folder_scope");
      if (consumed || now() >= expiresAt) throw failure("drive_folder_confirmation_required");
      consumed = true;
      await checkBinding(access);
      await verifyParent(access);
      if (now() >= expiresAt) throw failure("drive_folder_confirmation_required");
      const result = await dispatch(access, { requestState, inputResponses: {
        approval_choice: { action: "accept", content: { approval_choice: decision } },
      } });
      return (await complete(result, access, decision)).receipt;
    }

    return { prompt, confirm };
  }

  return { start };
}
