import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { checkGoogleRefresh, getToken, oauthCode, readGoogleDesignation, readPrivateJson, refreshGoogleToken,
  saveCredentials, validClient, validateGoogleEmail } from "./calendar.js";
import { privateDataDir } from "./data-dir.js";
import { driveFileId, ownedDriveParent, readDriveMcpResult } from "./drive-limited-folder.js";
import { driveBlobFileName } from "./drive-blob-revision.js";
import { callDriveMcp, createDriveMcpTransport } from "./drive-mcp-transport.js";
import { driveWriteScope } from "./drive-writer.js";
import { createGoogleConnections, verifyDrivePermissionIdentity } from "./google-connections.js";
import { safeText } from "./workspace.js";

const blobKind = "drive-text-blob";
const textMimeType = "text/plain";
const bindingPattern = /^[a-f0-9]{48}$/;
const identityPattern = /^[A-Za-z0-9_-]{1,255}$/;
const refreshPattern = /^[\x21-\x7e]{1,4096}$/;
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,4096}$/;
const messages = {
  drive_mcp_setup: "Link a selected Drive parent with node scripts/drive-write-account.mjs login.",
  drive_mcp_designation: "Designate the Google account before linking a Drive parent.",
  drive_mcp_connected: "A Drive parent is already linked. Disconnect its local authorization before choosing a replacement.",
  drive_mcp_reconnect: "Google rejected the saved Drive folder authorization. Disconnect it, link again, and approve a new task.",
  drive_mcp_read_binding: "Link or reconnect the designated Google Drive read account on this Mac before selecting a parent.",
  drive_mcp_picker: "Google Picker did not return one selected folder. Open the owner-run setup again and select one folder.",
  drive_mcp_scope: "Approve the exact folder creation for the currently linked account and parent.",
  drive_mcp_identity: "Google Drive did not confirm the designated personal account and selected parent authorization.",
  drive_mcp_destination: "Choose one existing My Drive folder that you own and can add children to.",
  drive_mcp_policy: "Check the private Google Desktop client, AI agent setting, Drive and Picker services, and Standard Tier.",
  drive_mcp_cancelled: "The Drive folder authorization stopped.",
  drive_mcp_unavailable: "Google did not complete the Drive folder authorization request. Check the saved setup and try again.",
};
const blobMessages = {
  drive_mcp_setup: "Link a selected Drive text file with node scripts/drive-write-account.mjs --text login.",
  drive_mcp_designation: "Designate the Google account before linking a Drive text file.",
  drive_mcp_connected: "A Drive text file is already linked. Disconnect its local authorization before choosing a replacement.",
  drive_mcp_reconnect: "Google rejected the saved Drive text authorization. Disconnect it, link again, and approve a new task.",
  drive_mcp_read_binding: "Link or reconnect the designated Google Drive read account on this Mac before selecting a text file.",
  drive_mcp_picker: "Google Picker did not return one selected text file. Open the owner-run setup again and select one file.",
  drive_mcp_scope: "Approve access to the exact linked account and selected text file.",
  drive_mcp_identity: "Google Drive did not confirm the designated personal account and selected text file authorization.",
  drive_mcp_destination: "Choose one existing plain-text file that you own in My Drive.",
  drive_mcp_cancelled: "The Drive text file authorization stopped.",
  drive_mcp_unavailable: "Google did not complete the Drive text file authorization request. Check the saved setup and try again.",
};

export class DriveMcpAccountError extends Error {
  constructor(code, textFile = false) {
    super((textFile && blobMessages[code]) || messages[code]);
    this.name = "DriveMcpAccountError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const nameValid = value => safeText(value, 400) && value.trim().length > 0 && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);

function ownedTextFile(file, id, actor) {
  if (file?.id !== id || !driveFileId(file.parentId) || file.parentId === id || file.mimeType !== textMimeType ||
      file.trashed !== false || file.sharedDriveId != null || file.shortcutDetails != null || !driveBlobFileName(file.title)) return false;
  try { return validateGoogleEmail(file.owner) === actor; } catch { return false; }
}

function translate(error, textFile) {
  if (error instanceof DriveMcpAccountError) return error;
  const code = {
    ENOENT: "drive_mcp_setup", calendar_connected: "drive_mcp_connected", calendar_reconnect: "drive_mcp_reconnect",
    calendar_policy: "drive_mcp_policy", calendar_cancelled: "drive_mcp_cancelled", calendar_identity: "drive_mcp_identity",
    google_cancelled: "drive_mcp_cancelled",
    google_identity: "drive_mcp_identity", drive_folder_destination: "drive_mcp_destination",
  }[error?.code];
  return new DriveMcpAccountError(code ?? "drive_mcp_unavailable", textFile);
}

export function createDriveMcpAccount(options) {
  return createAccount(options);
}

export function createDriveBlobAccount(options) {
  return createAccount(options, true);
}

function createAccount({ dataDir, fetcher = fetch, callbackServer, now = Date.now } = {}, textFile = false) {
  const credentialPath = () => join(privateDataDir(dataDir), textFile ? ".drive-mcp-blob-credentials.json" : ".drive-mcp-folder-credentials.json");
  const reader = createGoogleConnections({ dataDir, fetcher });
  const failure = code => new DriveMcpAccountError(code, textFile);

  function stop(signal) {
    if (signal?.aborted) throw failure("drive_mcp_cancelled");
  }

  function designation() {
    const actor = readGoogleDesignation(dataDir);
    if (!actor) throw failure("drive_mcp_designation");
    // Limit this initial path to verified Gmail accounts. Other consumer account types need a separate identity proof.
    if (!actor.endsWith("@gmail.com")) throw failure("drive_mcp_identity");
    return actor;
  }

  function credentials(path) {
    const actor = designation();
    const saved = readPrivateJson(path, 12_000);
    if (saved?.actor !== actor) throw failure("drive_mcp_identity");
    const exactTarget = textFile ? saved.kind === blobKind && driveFileId(saved.fileId) && saved.fileId !== saved.parentId &&
      saved.mimeType === textMimeType && driveBlobFileName(saved.fileName) : saved.kind === undefined && nameValid(saved.parentName);
    if (saved.version !== 1 || !matches(bindingPattern, saved.bindingId) || !matches(identityPattern, saved.subject) ||
        !matches(identityPattern, saved.permissionId) || !driveFileId(saved.parentId) || !exactTarget ||
        !validClient(saved.clientId, saved.clientSecret) || !matches(refreshPattern, saved.refreshToken) ||
        saved.scope !== driveWriteScope || saved.standardTier !== true || saved.agentEnabled !== true || saved.parentAccess !== "user-selected") {
      throw failure("drive_mcp_policy");
    }
    checkGoogleRefresh(path, saved.bindingId);
    return saved;
  }

  function status() {
    try {
      const { bindingId, actor, subject, parentId, parentName, fileId, fileName, mimeType } = credentials(credentialPath());
      return { status: "connected", bindingId, actor, subject, parentId, ...(textFile ? { fileId, fileName, mimeType } : { parentName }) };
    } catch (error) { return { status: translate(error, textFile).code }; }
  }

  async function login({ clientId, clientSecret, agentEnabled, standardTier, openBrowser, signal } = {}) {
    try {
      stop(signal);
      const path = credentialPath();
      const actor = designation();
      const current = status().status;
      if (current !== "drive_mcp_setup") throw failure(current === "connected" ? "drive_mcp_connected" : current);
      if (!validClient(clientId, clientSecret) || agentEnabled !== true || standardTier !== true || typeof openBrowser !== "function") {
        throw failure("drive_mcp_policy");
      }
      if (reader.status("drive").status !== "connected") throw failure("drive_mcp_read_binding");
      const client = { clientId, clientSecret };
      const { pickedFileId, ...oauth } = await oauthCode({ clientId, openBrowser, signal, callbackServer,
        scopes: driveWriteScope, email: actor, folderPicker: !textFile, textFilePicker: textFile }).catch(error => {
        if (error?.code === "calendar_setup") throw failure("drive_mcp_picker");
        throw error;
      });
      stop(signal);
      if (!driveFileId(pickedFileId)) throw failure("drive_mcp_picker");

      // The Picker cannot request OIDC scopes. Match its Drive ID to the existing OIDC-verified Drive read account.
      const identity = await reader.driveIdentity({ signal }).catch(error => {
        if (["google_setup", "google_reconnect"].includes(error?.code)) throw failure("drive_mcp_read_binding");
        throw error;
      });
      if (identity?.actor !== actor || !matches(identityPattern, identity.subject) || !matches(identityPattern, identity.permissionId)) {
        throw failure("drive_mcp_identity");
      }
      stop(signal);
      const { access_token: token, refresh_token: refreshToken } = await getToken(fetcher, client,
        { grant_type: "authorization_code", ...oauth }, signal, driveWriteScope);
      stop(signal);
      if (!matches(tokenPattern, token) || await verifyDrivePermissionIdentity(fetcher, token, actor, signal) !== identity.permissionId) {
        throw failure("drive_mcp_identity");
      }

      stop(signal);
      const result = await callDriveMcp({ fetcher, token, signal, params: {
        name: "get_file_metadata", arguments: { fileId: pickedFileId, excludeContentSnippets: true },
      } });
      const selected = readDriveMcpResult(result);
      const eligible = textFile ? ownedTextFile(selected, pickedFileId, actor) :
        ownedDriveParent(selected, pickedFileId, actor) && nameValid(selected.title);
      if (!eligible) throw failure("drive_mcp_destination");
      const target = textFile ? { kind: blobKind, fileId: pickedFileId, parentId: selected.parentId, fileName: selected.title, mimeType: textMimeType } :
        { parentId: pickedFileId, parentName: selected.title };
      stop(signal);
      if (designation() !== actor) throw failure("drive_mcp_identity");
      saveCredentials(path, { version: 1, bindingId: randomBytes(24).toString("hex"), actor, subject: identity.subject,
        permissionId: identity.permissionId, ...target, ...client, refreshToken, scope: driveWriteScope,
        standardTier, agentEnabled, parentAccess: "user-selected" });
      return status();
    } catch (error) { throw translate(error, textFile); }
  }

  function disconnect() {
    try {
      unlinkSync(credentialPath());
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw translate(error, textFile);
    }
  }

  async function prepareGrant(bindingId, { signal, authorize } = {}) {
    try {
      function checkApproval() {
        try {
          const approved = authorize?.();
          if (approved === true) return;
          if (approved instanceof Promise) void approved.catch(() => {});
        } catch { /* An unavailable durable approval denies this action. */ }
        throw failure("drive_mcp_scope");
      }
      stop(signal);
      checkApproval();
      if (!matches(bindingPattern, bindingId)) throw failure("drive_mcp_scope");
      const path = credentialPath();
      const link = credentials(path);
      if (link.bindingId !== bindingId) throw failure("drive_mcp_scope");

      function checkLink() {
        checkApproval();
        const active = credentials(path);
        if (Object.keys(link).some(key => active[key] !== link[key])) throw failure("drive_mcp_scope");
      }

      const started = now();
      const { access_token: token, expires_in: lifetime, scope } = await refreshGoogleToken(fetcher, link, path, signal, driveWriteScope);
      stop(signal);
      checkLink();
      if (!matches(tokenPattern, token) || scope !== driveWriteScope || !Number.isSafeInteger(lifetime) || lifetime < 60 || lifetime > 86_400) {
        throw failure("drive_mcp_policy");
      }
      const expiry = started + lifetime * 1000 - 5000;
      const credentialVersion = textFile ? randomBytes(24).toString("hex") : bindingId;
      function readGrant(expected) {
        if (expected !== bindingId) throw failure("drive_mcp_scope");
        checkLink();
        if (now() >= expiry) throw failure("drive_mcp_unavailable");
        const { actor, subject, parentId, parentAccess } = link;
        const selected = textFile ? { fileId: link.fileId, fileName: link.fileName, mimeType: link.mimeType } : {};
        return Object.freeze({ bindingId, actor, subject, parentId, token, credentialVersion,
          scope: driveWriteScope, standardTier: true, consumerAccount: true, parentAccess, ownerPermissionId: link.permissionId, ...selected });
      }

      readGrant(bindingId);
      // Continuation has a fresh worker signal and must still pass the durable approval and local binding checks.
      return { readGrant };
    } catch (error) { throw translate(error, textFile); }
  }

  if (textFile) return { status, login, disconnect, prepareGrant };

  async function prepareTransport(bindingId, options) {
    const { readGrant } = await prepareGrant(bindingId, options);
    return { transport: createDriveMcpTransport({ fetcher, readGrant }) };
  }

  return { status, login, disconnect, prepareTransport, prepareGrant };
}
