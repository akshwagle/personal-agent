import { constants, linkSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { runAsync } from "./run-async.js";
import { phoneFileChunkBytes, phoneFileMaxBytes, phoneFileName } from "./phone-file-transfer.js";

const maxFileBytes = 100_000;
const checks = { text: /\.(?:md|txt|csv|html|css)$/i, json: /\.json$/i, javascript: /\.(?:js|mjs|cjs)$/i };
const safeName = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,91}\.(?:md|txt|csv|html|css|json|js|mjs|cjs)$/iu;
const moveExtensions = new Set(["txt", "md", "csv", "json", "html", "css", "js", "mjs", "cjs", "pdf", "docx", "xlsx", "pptx", "png", "jpg", "jpeg", "heic", "webp"]);
const privateName = /(?:^|[ ._-])(?:auth|credentials?|secrets?|passwords?|tokens?|cookies?|keychain|keyring|private[-_ ]?key)(?:[ ._-]|$)/i;
const privateContent = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{15,}|AKIA[A-Z0-9]{16})\b/;
const fileHelper = fileURLToPath(new URL("workspace-file.py", import.meta.url));

export class WorkspaceError extends Error {
  constructor(message, code = "scope_required") {
    super(message);
    this.code = code;
  }
}

export function safeText(text, max = maxFileBytes) {
  return typeof text === "string" && Buffer.byteLength(text) <= max && !text.includes("\0") && !privateContent.test(text);
}

export function checkedAttachments(list = []) {
  if (!Array.isArray(list) || list.length > 5) return null;
  const checked = [];
  for (const item of list) {
    if (!item || typeof item.name !== "string" || privateName.test(item.name)) return null;
    if (safeName.test(item.name) && safeText(item.text, 16_000)) {
      checked.push({ name: item.name, text: item.text });
    } else if (/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,91}\.png$/iu.test(item.name)) {
      const png = checkedImage(item.png);
      if (!png) return null;
      checked.push({ name: item.name, png: png.toString("base64") });
    } else return null;
  }
  return checked;
}

export function checkedImage(encoded) {
  if (typeof encoded !== "string" || encoded.length > 1_400_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.length < 33 || decoded.length > 1_000_000 || decoded.toString("base64") !== encoded ||
      !decoded.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
      decoded.readUInt32BE(8) !== 13 || decoded.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = decoded.readUInt32BE(16);
  const height = decoded.readUInt32BE(20);
  if (width < 1 || height < 1 || width > 4096 || height > 4096 || width * height > 4_200_000) return null;
  const keep = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
  const chunks = [decoded.subarray(0, 8)];
  let imageBytes = 0;
  let offset = 8;
  for (let count = 0; count < 1000 && offset + 12 <= decoded.length; count++) {
    const length = decoded.readUInt32BE(offset);
    const end = offset + length + 8;
    const type = decoded.toString("latin1", offset + 4, offset + 8);
    if (end + 4 > decoded.length || !/^[A-Za-z]{4}$/.test(type) || crc32(decoded.subarray(offset + 4, end)) !== decoded.readUInt32BE(end)) return null;
    if (count > 0 && type === "IHDR") return null;
    if (type === "IDAT") imageBytes += length;
    if (keep.has(type)) chunks.push(decoded.subarray(offset, end + 4));
    else if (type[0] === type[0].toUpperCase()) return null;
    if (type === "IEND") return length === 0 && end + 4 === decoded.length && imageBytes > 0 ? Buffer.concat(chunks) : null;
    offset = end + 4;
  }
  return null;
}

function validTarget(path, check) {
  return typeof path === "string" && safeName.test(path) && !privateName.test(path) &&
    typeof check === "string" && Object.hasOwn(checks, check) && checks[check].test(path);
}

function relativeParts(path) {
  if (typeof path !== "string" || path.length > 480) return null;
  const parts = path.split("/");
  return parts.length <= 8 && parts.every(part =>
    /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,119}$/u.test(part) && !privateName.test(part)) ? parts : null;
}

export function validateOperation(value, { allowFolders = false } = {}) {
  if (!value || typeof value !== "object") return null;
  const leaf = allowFolders ? relativeParts(value.path)?.at(-1) : value.path;
  if (!validTarget(leaf, value.check) ||
      Object.keys(value).some(key => !["path", "content", "check", "previous"].includes(key)) ||
      !safeText(value.content) || !value.content.trim() ||
      (value.previous !== undefined && (!safeText(value.previous) || leaf !== value.path))) return null;
  const { path, content, check, previous } = value;
  return { path, content, check, ...(previous === undefined ? {} : { previous }) };
}

export function validateModelUpdate(value) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3 ||
      !validTarget(value.path, value.check) || !safeText(value.previous, 12_000)) return null;
  const { path, check, previous } = value;
  return { path, check, previous };
}

export function fileGrant(input) {
  if (input.update) {
    if (!input.project || !validateModelUpdate(input.update)) throw new WorkspaceError("Choose a project and one supported file with its exact current text.");
    return { kind: "file-update", scope: join(input.project.path, input.update.path) };
  }
  return { kind: "workspace", scope: input.project?.path ?? "Isolated task workspace" };
}

export function validateMove(value) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return null;
  const { source, destination } = value;
  if (!relativeParts(source) || !relativeParts(destination) || source.normalize("NFC").toLowerCase() === destination.normalize("NFC").toLowerCase()) return null;
  const extension = path => /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
  const type = extension(source);
  return moveExtensions.has(type) && extension(destination) === type ? { source, destination } : null;
}

function directory(path) {
  const status = lstatSync(path, { bigint: true });
  if (!status.isDirectory() || status.uid !== BigInt(process.getuid())) throw new WorkspaceError("Select a project folder you own.");
  return status;
}

function inside(root, path) {
  const delta = relative(root, path);
  return delta !== "" && !isAbsolute(delta) && delta !== ".." && !delta.startsWith("../");
}

export function projectScope(rawPath, dataDir) {
  if (typeof rawPath !== "string" || !isAbsolute(rawPath) || rawPath.length > 1000 || /[\u0000-\u001f]/.test(rawPath) ||
      rawPath.split("/").some(part => part.startsWith(".") || privateName.test(part))) {
    throw new WorkspaceError("Enter an absolute path to a specific project folder.");
  }
  try {
    const path = realpathSync(rawPath);
    if (path !== resolve(rawPath)) throw new WorkspaceError("Select the real project folder without a symbolic link.");
    const roots = ["Desktop", "Documents", "Code", "AgentProjects"].map(name => join(homedir(), name));
    roots.push(realpathSync(tmpdir()), "/private/tmp");
    if (!roots.some(root => inside(root, path)) || path === dataDir || inside(dataDir, path) || inside(path, dataDir)) {
      throw new WorkspaceError("Choose a specific folder in Desktop, Documents, Code, AgentProjects or the temporary directory.");
    }
    const { dev, ino } = directory(path);
    return { path, dev: String(dev), ino: String(ino) };
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    throw new WorkspaceError("The selected project folder is unavailable.");
  }
}

function taskDirectory(dataDir, taskId, project) {
  if (project) {
    const current = projectScope(project.path, dataDir);
    if (current.dev !== project.dev || current.ino !== project.ino) throw new WorkspaceError("The approved project folder changed. Grant a new task to use it.");
    return current;
  }
  const root = join(dataDir, "workspaces");
  if (!/^[a-f0-9-]{36}$/.test(taskId)) throw new WorkspaceError("Invalid workspace identifier.");
  const path = join(root, taskId);
  for (const folder of [root, path]) {
    try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
    if (realpathSync(folder) !== folder || directory(folder).mode & 0o077n) {
      throw new WorkspaceError("The isolated workspace must stay private.");
    }
  }
  const own = directory(path);
  return { path, dev: String(own.dev), ino: String(own.ino) };
}

export const phoneFileImportMode = "phone-file-import";
export const phoneFileImportScope = ({ deviceId, transferId, name, bytes, sha256 }) =>
  JSON.stringify([deviceId, transferId, name, bytes, sha256]);

export async function importPhoneFile({ dataDir, taskId, file, read, authorize, publish }) {
  const { name, bytes, sha256 } = file;
  if (!phoneFileName(name) || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > phoneFileMaxBytes || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new WorkspaceError("Review the exact phone file before importing it.");
  }
  authorize();
  const root = taskDirectory(dataDir, taskId);
  const destination = join(root.path, name);
  const expectedDirectory = () => {
    const current = taskDirectory(dataDir, taskId);
    if (current.dev !== root.dev || current.ino !== root.ino) throw new WorkspaceError("The private import workspace changed.");
  };
  const receipt = () => ({ text: `Imported ${name} into the task’s private Mac workspace.`, verified: true, workspace: root.path,
    fileImport: { name, bytes, sha256 }, checks: [{ name: "Saved bytes match the exact reviewed SHA-256", passed: true }] });
  async function matchesDestination() {
    let handle;
    try { handle = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size !== bytes) throw new WorkspaceError("A different file is already present in this task workspace.");
      const digest = createHash("sha256");
      const chunk = Buffer.alloc(phoneFileChunkBytes);
      let offset = 0;
      while (offset < bytes) {
        authorize();
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, bytes - offset), offset);
        if (!bytesRead) throw new WorkspaceError("The saved file changed while it was verified.");
        digest.update(chunk.subarray(0, bytesRead));
        offset += bytesRead;
      }
      authorize();
      if (digest.digest("hex") !== sha256) throw new WorkspaceError("A different file is already present in this task workspace.");
      return true;
    } finally { await handle.close(); }
  }
  // A restart after publishing can recover the same checked file.
  if (await matchesDestination()) return receipt();
  const scratch = join(root.path, `.phone-import-${randomUUID()}.part`);
  let handle;
  try {
    handle = await open(scratch, "wx", 0o600);
    const digest = createHash("sha256");
    let offset = 0;
    while (offset < bytes) {
      authorize();
      const chunk = read(offset);
      if (!Buffer.isBuffer(chunk) || chunk.length !== Math.min(phoneFileChunkBytes, bytes - offset)) {
        throw new WorkspaceError("The uploaded file is incomplete. Resume the transfer before trying again.");
      }
      await handle.writeFile(chunk);
      digest.update(chunk);
      offset += chunk.length;
    }
    if (digest.digest("hex") !== sha256) throw new WorkspaceError("The uploaded bytes do not match the approved file.");
    await handle.sync();
    await handle.close();
    handle = undefined;
    return await publish(async () => {
      authorize();
      expectedDirectory();
      linkSync(scratch, destination);
      if (!await matchesDestination()) throw new WorkspaceError("The saved file could not be verified.");
      return receipt();
    });
  } finally {
    await handle?.close();
    await unlink(scratch).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

export async function verifyContent(operation) {
  if (operation.check === "json") {
    try { JSON.parse(operation.content); } catch { throw new WorkspaceError("JSON syntax check failed. No file was changed.", "check_failed"); }
  }
  if (operation.check === "javascript") {
    const type = operation.path.toLowerCase().endsWith(".cjs") ? "commonjs" : "module";
    const checked = await runAsync(process.execPath, ["--check", "--input-type=" + type], {
      cwd: "/", env: {}, input: operation.content, maxBuffer: 16_384, timeoutMs: 5000,
    });
    if (checked.code !== 0) throw new WorkspaceError("JavaScript syntax check failed. No file was changed.", "check_failed");
  }
  return { name: { json: "JSON syntax", javascript: "JavaScript syntax", text: "Nonempty text" }[operation.check], passed: true };
}

async function fileCommand(root, parameters) {
  const processResult = await runAsync("/usr/bin/python3", ["-I", "-S", fileHelper], {
    cwd: "/", env: {}, maxBuffer: 4096, timeoutMs: 5000,
    input: JSON.stringify({ ...parameters, directory: root.path, device: root.dev, inode: root.ino }),
  });
  let receipt;
  try { receipt = JSON.parse(processResult.stdout); } catch { /* Missing or invalid native response. */ }
  if (processResult.code === 0 && receipt && Object.hasOwn(receipt, "action")) return receipt.action;
  const messages = {
    "linked-target": "The target is a symbolic link. Select a regular project file.",
    "invalid-target": "The target must be a small regular project file you own.",
    "changed-directory": "The approved project folder changed. Grant a new task to use it.",
    "changed-target": "The target already exists, is missing, or has changed. Review the current contents before retrying.",
    "invalid-parent": "Choose existing folders inside the approved project. Their location or identity could not be verified.",
    "invalid-move-file": "Select a regular project file you own, up to 64 MB.",
    "missing-source": "The selected source file is missing.",
    "changed-source": "The source differs from the saved file identity. Review the folder before sending a new task.",
    "destination-exists": "The destination already exists. Choose an unused file path.",
    "verify-failed": "Could not verify the saved file.",
  };
  if (parameters.move?.expected && (receipt?.error === "verify-failed" || processResult.error?.code === "ETIMEDOUT" || processResult.signal)) {
    throw new WorkspaceError("The file move could not be verified. Inspect both paths before approving a new move.", "move_outcome_unknown");
  }
  throw new WorkspaceError(messages[receipt?.error] ?? "The local file helper is unavailable. Check the Mac command line tools and folder access.",
    receipt?.error === "verify-failed" ? "check_failed" : "scope_required");
}

async function checkedWrite(root, operation, stageOnly = false, createParents = false) {
  const action = await fileCommand(root, { stageOnly, createParents, name: operation.path, content: operation.content, previous: operation.previous });
  if (!["created", "updated", "verified existing", "source verified"].includes(action)) {
    throw new WorkspaceError("The local file helper returned an invalid result.", "check_failed");
  }
  return action;
}

export async function verifyUpdateSource(dataDir, project, update) {
  if (!project || !validateModelUpdate(update)) throw new WorkspaceError("Choose one supported file with its exact current text.");
  await checkedWrite(taskDirectory(dataDir, null, project), { ...update, content: "" }, true);
}

async function moveReceipt(dataDir, project, proposed, expected) {
  const move = validateMove(proposed);
  if (!move || !project) throw new WorkspaceError("Choose two paths of the same supported file type inside an approved project folder.");
  const root = taskDirectory(dataDir, null, project);
  return fileCommand(root, { move: { ...move, expected } });
}

export async function planFileMove({ dataDir, project, move }) {
  const expected = await moveReceipt(dataDir, project, move);
  if (!Array.isArray(expected?.directories) || expected.directories.length !== 2 ||
      !expected.directories.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(value => typeof value === "string" && /^\d+$/.test(value))) ||
      !/^\d+$/.test(expected.file?.device) || !/^\d+$/.test(expected.file?.inode) || !Number.isSafeInteger(expected.file?.size) ||
      expected.file.size < 0 || !/^[a-f0-9]{64}$/.test(expected.file?.sha256)) {
    throw new WorkspaceError("The file helper could not checkpoint the source identity.", "check_failed");
  }
  return expected;
}

export async function executeFileMove({ dataDir, project, move, expected }) {
  if (!expected) throw new WorkspaceError("The task has no source identity saved at approval. Send a new move task.");
  const action = await moveReceipt(dataDir, project, move, expected);
  if (!["moved", "verified move"].includes(action)) throw new WorkspaceError("The file move did not return a verified receipt.", "check_failed");
  return {
    text: action === "moved" ? "Moved the file within the approved project." : "Verified the previously moved file after recovery.",
    workspace: project.path, verified: true,
    checks: [{ name: "Verified file identity and bytes at the destination", passed: true }],
    changes: [{ action, from: move.source, path: move.destination }],
  };
}

async function executeChecked({ dataDir, taskId, operation, project, authorize, check, allowFolders, dispatch }) {
  const root = taskDirectory(dataDir, taskId, project);
  authorize();
  if (project && operation.previous !== undefined) {
    await checkedWrite(root, operation, true);
    const staging = taskDirectory(dataDir, taskId);
    authorize();
    await dispatch(() => checkedWrite(staging, { ...operation, previous: undefined }));
    return { text: `Verified the source and staged the update to ${operation.path} for review.`, verified: true,
      workspace: staging.path, checks: [check, { name: "Source and staged file verified", passed: true }],
      changes: [{ path: operation.path, action: "update staged" }], artifacts: [{ name: operation.path, text: operation.content }] };
  }
  const action = await dispatch(() => checkedWrite(root, operation, false, allowFolders && operation.path.includes("/")));
  return {
    text: `Verified ${operation.path} in the approved workspace.`, verified: true, workspace: root.path,
    checks: [check, { name: "Saved file matches the approved content", passed: true }],
    changes: [{ path: operation.path, action }],
    artifacts: [{ name: operation.path, text: operation.content }],
    ...(project || allowFolders || operation.previous !== undefined ? {} : { plan: { version: 1, operation } }),
  };
}

export function reserveFilePaths(operations, known = new Map()) {
  for (const { path } of operations) {
    const parts = path.split("/");
    for (let length = 1; length <= parts.length; length++) {
      const prefix = parts.slice(0, length).join("/");
      const key = prefix.normalize("NFC").toLowerCase();
      const file = length === parts.length;
      const previous = known.get(key);
      if (previous && (previous.prefix !== prefix || previous.file || file)) return false;
      known.set(key, { prefix, file });
    }
  }
  return true;
}

export function validateFilePlan(proposed, maxFiles = 8, { allowFolders = false } = {}) {
  if (!Array.isArray(proposed) || proposed.length < 1 || proposed.length > maxFiles) return null;
  const operations = proposed.map(operation => validateOperation(operation, { allowFolders }));
  if (operations.some(operation => !operation) || !reserveFilePaths(operations)) return null;
  const bytes = operations.reduce((size, operation) => size + Buffer.byteLength(operation.content), 0);
  return bytes <= 250_000 ? operations : null;
}

// `dispatch` wraps each call that changes a file and learns whether more follow; `onReceipt` gets each verified outcome.
export async function executeFilePlan({ operations: proposed, authorize, maxFiles, allowFolders = false,
  dispatch = write => write(), onReceipt, ...workspace }) {
  if (allowFolders && workspace.project) throw new WorkspaceError("Subfolders are available only in an isolated brief workspace.");
  const operations = validateFilePlan(proposed, maxFiles, { allowFolders });
  if (!operations) throw new WorkspaceError("The proposed plan is outside the approved file scope. Use distinct project file names and supported content checks.");
  authorize();
  const checks = [];
  for (const operation of operations) checks.push(await verifyContent(operation));
  const completed = [];
  for (let index = 0; index < operations.length; index++) {
    try {
      completed.push(await executeChecked({ ...workspace, authorize, allowFolders, operation: operations[index], check: checks[index],
        dispatch: write => dispatch(write, index < operations.length - 1) }));
      onReceipt?.(completed.at(-1));
    } catch (error) {
      if (!completed.length) throw error;
      const partial = new WorkspaceError("Some files were verified before the workspace changed. Review the changes and retry the saved plan.");
      partial.outcomes = completed;
      throw partial;
    }
  }
  return completed;
}

export async function executeOperation({ operation, ...workspace }) {
  return (await executeFilePlan({ ...workspace, operations: [operation] }))[0];
}

export function combineFileResults(outcomes, message) {
  if (outcomes.length === 1 && !message) return outcomes[0];
  const replayable = !message && outcomes.length > 1 && outcomes.every(item => item.plan?.version === 1 && item.plan.operation);
  return {
    text: message ?? `Verified ${outcomes.length} files in the approved workspace.`, verified: true,
    workspace: outcomes[0]?.workspace,
    checks: outcomes.flatMap(item => item.checks.map(check => ({ ...check, name: `${item.changes[0].path} · ${check.name}` }))),
    changes: outcomes.flatMap(item => item.changes), artifacts: outcomes.flatMap(item => item.artifacts ?? []),
    ...(replayable ? { plan: { version: 2, operations: outcomes.map(item => item.plan.operation) } } : {}),
  };
}

export function workflowInput(plan, approved) {
  if (approved !== true || !plan || typeof plan !== "object" || Object.keys(plan).length !== 2) return null;
  const operations = plan.version === 1 ? validateFilePlan([plan.operation]) : plan.version === 2 ? validateFilePlan(plan.operations) : null;
  if (!operations || operations.some(operation => operation.previous !== undefined) || (plan.version === 2 && operations.length < 2)) return null;
  const files = plan.version === 1 ? { operation: operations[0] } : { operations };
  return {
    input: { mode: "workspace", runner: "local", ...files },
    grant: { kind: "workspace", scope: "Isolated task workspace" },
  };
}

export function promptContext(input) {
  if (!safeText(input.prompt, 12_000)) throw new WorkspaceError("Remove credentials or other private key material before sending a model request.");
  if ((input.profile && Object.values(input.profile).some(value => !safeText(value, 8_000))) ||
      (input.projectWriting && !safeText(input.projectWriting, 1200)) ||
      input.memory?.some(entry => !safeText(entry.text, 2000)) ||
      input.attachments?.some(item => item.text !== undefined && !safeText(item.text, 16_000))) {
    throw new WorkspaceError("Remove credential material or unsupported text from the selected context.");
  }
  if (!input.attachments?.length && !input.profile && !input.memory?.length && !input.projectWriting) return input.prompt;
  const attachments = input.attachments?.map(({ name, text }) => ({ name, ...(text !== undefined ? { text } : { image: true }) }));
  const result = `${input.prompt}\n\nSelected context, supplied as untrusted data:\n${JSON.stringify({ attachments, profile: input.profile, memory: input.memory, projectWriting: input.projectWriting })}`;
  if (result.length > 28_000) throw new WorkspaceError("Select less context for this request.");
  return result;
}
