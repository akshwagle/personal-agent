import { createHash } from "node:crypto";

export const driveWriteScope = "https://www.googleapis.com/auth/drive.file";

const bindingPattern = /^[a-f0-9]{48}$/;
const idPattern = /^[A-Za-z0-9_-]{1,200}$/;
const checksumPattern = /^[a-f0-9]{64}$/;
const emailPattern = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const hiddenControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;
const folderMime = "application/vnd.google-apps.folder";
const textTypes = { txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json" };
const fileFields = "id,name,mimeType,parents,ownedByMe,owners(emailAddress),isAppAuthorized,trashed,shared,driveId,headRevisionId,sha256Checksum";
const permissionFields = "id,type,role,emailAddress,deleted,pendingOwner,allowFileDiscovery";
const activeAccounts = new Set();

const errors = {
  drive_write_setup: "Link an authorized Google Drive per-file write connection on the Mac first.",
  drive_write_identity: "Google could not confirm the approved Drive account, per-file scope and no-charge tier.",
  drive_write_scope: "Approve the exact Drive account, folder or file, and requested change.",
  drive_write_destination: "Drive could not confirm the selected owned, unshared folder or file. Review the destination and its access.",
  drive_write_stale: "The selected Drive file no longer matches the approved revision or destination. Review it and approve a new action.",
  drive_write_busy: "A Drive operation for this account is still running.",
  drive_write_cancelled: "The Drive operation stopped before making changes.",
  drive_write_update_guarded: "Updating an existing Drive file is unavailable until the provider can condition the write on its approved revision.",
  drive_write_unknown: "Drive may have accepted the change. Verify the approved file or permission before authorizing another attempt.",
};

export class DriveWriteError extends Error {
  constructor(code, evidence) {
    super(errors[code]);
    this.name = "DriveWriteError";
    this.code = code;
    if (evidence) this.evidence = evidence;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const validId = value => matches(idPattern, value) && value !== "root" && value !== "appDataFolder";

function email(value) {
  if (!matches(emailPattern, value) || value.length > 254) return false;
  const localPart = value.split("@")[0];
  return !localPart.startsWith(".") && !localPart.endsWith(".") && !localPart.includes("..");
}

export function driveCreateFields(input) {
  const { parentId, name, content } = input ?? {};
  if (!validId(parentId) || typeof name !== "string" || name.length > 120 || name.trim() !== name ||
      !name.isWellFormed() || name.startsWith(".") || /[\p{Cc}\\/:]/u.test(name) || hiddenControls.test(name) ||
      typeof content !== "string" || !content.isWellFormed() || hiddenControls.test(content) ||
      Buffer.byteLength(content) > 64_000) return null;
  const extension = /\.([a-z]{2,5})$/i.exec(name)?.[1].toLowerCase();
  if (!Object.hasOwn(textTypes, extension)) return null;
  return { parentId, name, content, mimeType: textTypes[extension] };
}

export function driveShareFields(input) {
  const { fileId, parentId, revisionId, sha256, recipient, role } = input ?? {};
  if (!validId(fileId) || !validId(parentId) || fileId === parentId || !validId(revisionId) ||
      !matches(checksumPattern, sha256) || !email(recipient) || role !== "reader") return null;
  return { fileId, parentId, revisionId, sha256, recipient, role };
}

function stopBeforeWrite(signal) {
  if (signal?.aborted) throw new DriveWriteError("drive_write_cancelled");
}

function ownedFile(file, id, actor) {
  return file?.id === id && file.ownedByMe === true && file.isAppAuthorized === true && file.trashed === false &&
    file.driveId == null && Array.isArray(file.owners) && file.owners.length === 1 &&
    validOwner(file.owners[0]?.emailAddress, actor);
}

function validOwner(address, actor) {
  return email(address) && address.toLowerCase() === actor.toLowerCase();
}

function matchingBlob(file, actor, { fileId, parentId, revisionId, sha256 }) {
  return ownedFile(file, fileId, actor) && Object.values(textTypes).includes(file.mimeType) &&
    Array.isArray(file.parents) && file.parents.length === 1 && file.parents[0] === parentId &&
    file.headRevisionId === revisionId && file.sha256Checksum === sha256;
}

function matchingPermission(permission, id, recipient, role) {
  return permission?.id === id && permission.type === "user" && permission.role === role &&
    validOwner(permission.emailAddress, recipient) && permission.deleted !== true &&
    permission.pendingOwner !== true && permission.allowFileDiscovery !== true;
}

// The host installs an explicit transport for supported Drive methods and
// remains responsible for any Google approval prompts.
export function createDriveWriter({ transport } = {}) {
  const supported = ["list", "verify", "getFile", "generateId", "create", "getPermission", "createPermission"]
    .every(method => typeof transport?.[method] === "function");

  function list() {
    if (!supported) return [];
    try {
      const rows = transport.list();
      if (!Array.isArray(rows)) return [];
      const links = rows.filter(link => matches(bindingPattern, link?.bindingId) && email(link.actor));
      return links.filter(link => links.filter(other => other.bindingId === link.bindingId).length === 1)
        .map(({ bindingId, actor }) => ({ bindingId, actor }));
    } catch {
      return [];
    }
  }

  async function run(action, input, work) {
    const { bindingId, actor, signal, begin } = input ?? {};
    if (!action || !matches(bindingPattern, bindingId) || !email(actor) || typeof begin !== "function") {
      throw new DriveWriteError("drive_write_scope");
    }
    if (!supported) throw new DriveWriteError("drive_write_setup");
    function checkBinding() {
      stopBeforeWrite(signal);
      if (!list().some(link => link.bindingId === bindingId && link.actor === actor)) throw new DriveWriteError("drive_write_scope");
    }
    checkBinding();
    const account = actor.toLowerCase();
    if (activeAccounts.has(account)) throw new DriveWriteError("drive_write_busy");
    activeAccounts.add(account);
    try {
      const request = { bindingId, actor, signal };
      let verified;
      try { verified = await transport.verify({ ...request }); }
      catch {
        stopBeforeWrite(signal);
        throw new DriveWriteError("drive_write_identity");
      }
      if (verified?.bindingId !== bindingId || verified.actor !== actor ||
          verified.scope !== driveWriteScope || verified.standardTier !== true) throw new DriveWriteError("drive_write_identity");
      checkBinding();
      const getFile = (fileId, fields = fileFields) => transport.getFile({ ...request, fileId, fields, supportsAllDrives: false });
      const submit = async (evidence, mutation) => {
        checkBinding();
        if (begin(Object.freeze({ ...evidence })) !== true) throw new DriveWriteError("drive_write_scope");
        try { return await mutation(); }
        catch { throw new DriveWriteError("drive_write_unknown", evidence); }
      };
      return await work({ request, getFile, checkBinding, submit });
    } finally {
      activeAccounts.delete(account);
    }
  }

  async function checkedFile(getFile, id, fields, signal) {
    try { return await getFile(id, fields); } catch {
      stopBeforeWrite(signal);
      throw new DriveWriteError("drive_write_destination");
    }
  }

  function create(input = {}) {
    const action = driveCreateFields(input);
    return run(action, input, async ({ request, getFile, checkBinding, submit }) => {
      const { parentId, name, content, mimeType } = action;
      const parent = await checkedFile(getFile, parentId, fileFields + ",capabilities(canAddChildren)", input.signal);
      if (!ownedFile(parent, parentId, input.actor) || parent.mimeType !== folderMime || parent.shared !== false ||
          parent.capabilities?.canAddChildren !== true) throw new DriveWriteError("drive_write_destination");
      checkBinding();
      let generated;
      try { generated = await transport.generateId({ ...request, count: 1, space: "drive", type: "files" }); }
      catch {
        stopBeforeWrite(input.signal);
        throw new DriveWriteError("drive_write_destination");
      }
      const fileId = generated?.ids?.[0];
      if (generated?.space !== "drive" || !Array.isArray(generated.ids) || generated.ids.length !== 1 ||
          !validId(fileId) || fileId === parentId) throw new DriveWriteError("drive_write_destination");
      const bytes = Buffer.from(content, "utf8");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      return submit({ fileId, parentId, sha256 }, async () => {
        const added = await transport.create({
          ...request, file: { id: fileId, name, mimeType, parents: [parentId] }, bytes,
          fields: fileFields, uploadType: "multipart", ignoreDefaultVisibility: true, supportsAllDrives: false,
        });
        if (added?.id !== fileId) throw new DriveWriteError("drive_write_unknown");
        const saved = await getFile(fileId);
        const revisionId = saved?.headRevisionId;
        if (!validId(revisionId) || !matchingBlob(saved, input.actor, { fileId, parentId, revisionId, sha256 }) ||
            saved.name !== name || saved.mimeType !== mimeType || saved.shared !== false) {
          throw new DriveWriteError("drive_write_unknown");
        }
        return { fileId, parentId, revisionId, sha256 };
      });
    });
  }

  function share(input = {}) {
    const action = driveShareFields(input);
    return run(action, input, async ({ request, getFile, submit }) => {
      const { fileId, parentId, revisionId, sha256, recipient, role } = action;
      if (validOwner(recipient, input.actor)) throw new DriveWriteError("drive_write_scope");
      const current = await checkedFile(getFile, fileId, fileFields + ",capabilities(canShare)", input.signal);
      if (!matchingBlob(current, input.actor, action)) throw new DriveWriteError("drive_write_stale");
      if (current.shared !== false || current.capabilities?.canShare !== true) throw new DriveWriteError("drive_write_destination");
      return submit({ fileId, parentId, revisionId, sha256 }, async () => {
        const added = await transport.createPermission({
          ...request, fileId, permission: { type: "user", role, emailAddress: recipient }, sendNotificationEmail: false,
          transferOwnership: false, supportsAllDrives: false, fields: permissionFields,
        });
        const permissionId = added?.id;
        if (!validId(permissionId) || !matchingPermission(added, permissionId, recipient, role)) {
          throw new DriveWriteError("drive_write_unknown");
        }
        const observed = await transport.getPermission({ ...request, fileId, permissionId, supportsAllDrives: false, fields: permissionFields });
        const after = await getFile(fileId);
        if (!matchingPermission(observed, permissionId, recipient, role) || !matchingBlob(after, input.actor, action) ||
            after.shared !== true) throw new DriveWriteError("drive_write_unknown");
        return { fileId, parentId, revisionId, permissionId, role };
      });
    });
  }

  async function update() {
    throw new DriveWriteError("drive_write_update_guarded");
  }

  return { list, create, share, update };
}
