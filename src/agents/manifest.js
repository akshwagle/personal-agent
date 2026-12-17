// The local package format, personal-agent-agent.json, and the reading of its folder. Strict: anything unknown is refused.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize, sep } from "node:path";
import { AgentError, cleanText, isPlainObject, limits } from "./limits.js";

export const manifestName = "personal-agent-agent.json";
const keys = ["schema", "name", "description", "icon", "kind", "command", "permissions"];
const permissionKeys = ["network", "folders", "sendsOutside"];
const hostname = /^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)*$/i;
const printable = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max && cleanText(value, max, { lines: false }) === value;

const refuse = reason => ({ ok: false, reason });

export function parseManifest(json, { home = homedir() } = {}) {
  let value = json;
  if (typeof json === "string") {
    try { value = JSON.parse(json); } catch { return refuse("The manifest is not valid JSON."); }
  }
  if (!isPlainObject(value)) return refuse("The manifest must be a JSON object.");
  const unknown = Object.keys(value).find(key => !keys.includes(key));
  if (unknown !== undefined) return refuse(`The manifest has an unknown key: ${cleanText(unknown, 40, { lines: false })}.`);
  if (value.schema !== 1) return refuse("The manifest must use schema 1.");
  if (!printable(value.name, limits.name) || value.name.startsWith("@")) return refuse("Give the agent a one-line name of up to 60 characters.");
  if (!printable(value.description, limits.description)) return refuse("Describe the agent in one line of up to 500 characters.");
  if (value.icon !== undefined && !(typeof value.icon === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}\.png$/.test(value.icon))) {
    return refuse("The icon must be a PNG file name in the agent's folder.");
  }
  if (value.kind !== "mcp") {
    return refuse(value.kind === "a2a" ? "A local folder can hold an MCP agent only. Add an A2A agent by its link." : "The kind must be mcp.");
  }
  const { command, permissions } = value;
  if (!Array.isArray(command) || !command.length || command.length > 32 ||
      !command.every(part => typeof part === "string" && part.length > 0 && part.length <= 500 && !/[\u0000-\u001f]/.test(part))) {
    return refuse("The command must be a list of 1 to 32 words.");
  }
  if (!isPlainObject(permissions) || Object.keys(permissions).length !== permissionKeys.length ||
      !permissionKeys.every(key => Object.hasOwn(permissions, key))) {
    return refuse("List permissions as network, folders and sendsOutside.");
  }
  const { network, folders, sendsOutside } = permissions;
  if (typeof sendsOutside !== "boolean") return refuse("sendsOutside must be true or false.");
  if (!Array.isArray(network) || network.length > 20 || !network.every(host => typeof host === "string" && hostname.test(host))) {
    return refuse("Network entries must be up to 20 host names.");
  }
  const inHome = folder => {
    if (typeof folder !== "string" || !printable(folder, 300) || folder.split("/").includes("..")) return false;
    const full = normalize(folder.startsWith("~/") ? join(home, folder.slice(2)) : folder);
    return full.startsWith(normalize(home) + sep) && full.length > normalize(home).length + 1;
  };
  if (!Array.isArray(folders) || folders.length > 20 || !folders.every(inHome)) return refuse("Folders must be inside your home folder.");
  return { ok: true, manifest: { schema: 1, name: value.name, description: value.description, ...(value.icon ? { icon: value.icon } : {}),
    kind: "mcp", command: [...command], permissions: { network: [...network], folders: [...folders], sendsOutside } } };
}

export function checkIcon(bytes) {
  if (bytes.length > limits.iconBytes || bytes.length < 33 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.readUInt32BE(4) !== 0x0d0a1a0a ||
      bytes.toString("latin1", 12, 16) !== "IHDR") throw new AgentError("The icon must be a PNG of up to 64 KB.", "agent_manifest");
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width > limits.iconPixels || height > limits.iconPixels) {
    throw new AgentError("The icon must be at most 512 pixels on each side.", "agent_manifest");
  }
  return bytes.toString("base64");
}

// Every file is read and hashed, so adding is bound to the program that was previewed. Links are refused:
// they could point anywhere, and change after the preview.
export function loadFolder(folder, { home = homedir(), maxFiles = 2000, maxBytes = 50 * 1024 * 1024 } = {}) {
  const fail = message => { throw new AgentError(message, "agent_manifest"); };
  let root;
  try { root = realpathSync(folder); } catch { fail("That folder could not be read."); }
  const files = [];
  let total = 0;
  let entries = 0;
  const walk = relative => {
    let names;
    try { names = readdirSync(join(root, relative)).sort(); } catch { fail("That folder could not be read."); }
    for (const name of names) {
      if (name === ".git" || name === ".DS_Store") continue;
      if (++entries > maxFiles) fail("The agent folder has too many files.");
      const path = relative ? `${relative}/${name}` : name;
      const stat = lstatSync(join(root, path));
      if (stat.isDirectory()) walk(path);
      else if (!stat.isFile()) fail("The agent folder may contain files and folders only, not links.");
      else {
        total += stat.size;
        if (total > maxBytes) fail("The agent folder is too large.");
        const bytes = readFileSync(join(root, path));
        files.push({ path, bytes, mode: stat.mode & 0o111 ? 0o700 : 0o600, sha256: createHash("sha256").update(bytes).digest("hex") });
      }
    }
  };
  walk("");
  const file = files.find(item => item.path === manifestName);
  if (!file || file.bytes.length > 16_384) fail(`The folder needs a ${manifestName} file.`);
  const parsed = parseManifest(file.bytes.toString("utf8"), { home });
  if (!parsed.ok) fail(parsed.reason);
  let icon = null;
  if (parsed.manifest.icon) {
    const image = files.find(item => item.path === parsed.manifest.icon);
    if (!image) fail("The icon file is missing.");
    icon = checkIcon(image.bytes);
  }
  return { root, manifest: parsed.manifest, icon, files };
}
