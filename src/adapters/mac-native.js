// The mac-native adapter: any installed Mac app, through its own scripting dictionary (sdef), then Shortcuts that name it, then the
// window tree (Accessibility). Everything runs in the background where the app allows it; tools that bring an app to the front say so.
// Permissions are asked at connect time: the adapter opens the right System Settings pane and reports what is still missing. It never
// types a password and never grants a permission itself.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { argsHash } from "../connection-broker.js";
import { appStates } from "../app-states.js";
import { failure } from "../connection-messages.js";
import { MAC_SCRIPT } from "./mac-script.js";
import { parseSdef, toolsFromSdef } from "./sdef.js";

export const AUTOMATION_PANE = "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation";
export const ACCESSIBILITY_PANE = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const MAX_OUTPUT = 20_000;
const TOOLS_TTL_MS = 5 * 60_000;
const SHORTCUTS_TTL_MS = 60_000;
const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };

/** Runs one program with no shell. Never throws: a failure is a code, stdout and stderr. */
export const runProgram = (cmd, args) => new Promise(resolve => {
  execFile(cmd, args, { env, timeout: 25_000, maxBuffer: 1_000_000 }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? (error?.message ?? "")) }));
});

const APP_FOLDERS = ["/Applications", "/System/Applications", "/Applications/Utilities", "/System/Applications/Utilities", "/System/Library/CoreServices", join(homedir(), "Applications")];
/** The path of an installed app by display name, or null. A name that is not a plain name never matches. */
export async function findApp(name) {
  if (!/^[\p{L}\p{N} ._&+'-]{1,80}$/u.test(String(name))) return null;
  for (const folder of APP_FOLDERS) {
    const path = join(folder, `${name}.app`);
    try { if ((await stat(path)).isDirectory()) return path; } catch { /* try the next folder */ }
  }
  return null;
}

/** The app's dictionary text, or null when it has none. */
export async function readAppSdef(path, run = runProgram) {
  const named = await run("/usr/bin/plutil", ["-extract", "OSAScriptingDefinition", "raw", "-o", "-", join(path, "Contents", "Info.plist")]);
  const file = named.code === 0 ? named.stdout.trim() : "";
  if (!/^[\w .-]{1,80}$/.test(file)) return null;
  try { return await readFile(join(path, "Contents", "Resources", file.endsWith(".sdef") ? file : `${file}.sdef`), "utf8"); } catch { return null; }
}

const permissionFrom = text => /-1743|not authorized to send apple events/i.test(text) ? "automation"
  : /-25211|-1719|assistive access|accessibility/i.test(text) ? "accessibility" : null;
const axTools = () => [
  { name: "read_window", description: "Read the names and values of controls in the front window.", kind: "read", money: false, irreversible: false, needsFront: false, op: "ax-read", inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200 } }, additionalProperties: false } },
  { name: "press_button", description: "Press a button in the front window by its visible label.", kind: "act", money: false, irreversible: false, needsFront: false, op: "ax-press", inputSchema: { type: "object", properties: { label: { type: "string" } }, additionalProperties: false } },
];

export function createMacNative({ run = runProgram, resolveApp = findApp, readSdef = path => readAppSdef(path, run), openUrl = async () => {}, allowed = () => [], now = Date.now } = {}) {
  const cache = new Map();
  const asked = new Set();
  let shortcuts = { at: 0, names: [] };
  const blocked = name => appStates({ names: [name], allowed: allowed() })[0].state === "allow-first" ? appStates({ names: [name], allowed: allowed() })[0].category : null;
  const script = job => run("osascript", ["-l", "JavaScript", "-e", MAC_SCRIPT, JSON.stringify(job)]);

  async function shortcutNames() {
    if (now() - shortcuts.at < SHORTCUTS_TTL_MS) return shortcuts.names;
    let names = [];
    try { const out = await run("shortcuts", ["list"]); if (out.code === 0) names = out.stdout.split("\n").map(line => line.trim()).filter(line => line && line.length < 120); } catch { names = []; }
    shortcuts = { at: now(), names };
    return names;
  }

  /** Tools for one app, built from its dictionary or, with none, from the window tree. */
  async function toolsFor(app) {
    if (blocked(app.name)) return { tools: [], path: null, ax: false };
    const path = await resolveApp(app.name);
    if (!path) return { tools: [], path: null, ax: false };
    const hit = cache.get(path);
    if (hit && now() - hit.at < TOOLS_TTL_MS) return hit.value;
    let xml = null;
    try { xml = await readSdef(path); } catch { xml = null; }
    const tools = toolsFromSdef(parseSdef(xml));
    const ax = tools.length === 0;
    const mine = (await shortcutNames()).filter(item => item.toLowerCase().includes(app.name.toLowerCase())).slice(0, 25);
    const list = ax ? axTools() : tools;
    if (mine.length) list.push({ name: "run_shortcut", description: `Run a Shortcut that mentions ${app.name}.`, kind: "act", money: false, irreversible: false, needsFront: false, op: "shortcut", inputSchema: { type: "object", properties: { name: { type: "string", enum: mine } }, additionalProperties: false } });
    const value = { tools: list, path, ax };
    cache.set(path, { at: now(), value });
    return value;
  }

  const plainSchemaProblem = (schema, args) => {
    for (const [key, value] of Object.entries(args ?? {})) {
      const rule = schema.properties?.[key];
      if (!rule) return `${key} is not an input of this tool.`;
      if (rule.type === "integer" && !(Number.isInteger(value) && value >= (rule.minimum ?? -Infinity) && value <= (rule.maximum ?? Infinity))) return `${key} is out of range.`;
      if (rule.type === "string" && !(typeof value === "string" && value.length <= 20_000 && (!rule.enum || rule.enum.includes(value)))) return `${key} is not allowed.`;
      if (rule.type === "boolean" && typeof value !== "boolean") return `${key} must be yes or no.`;
      if (rule.type === "array" && !(Array.isArray(value) && value.length <= (rule.maxItems ?? 8) && value.every(item => typeof item === "string" && (!rule.items?.enum || rule.items.enum.includes(item))))) return `${key} has a value this app does not list.`;
      if (rule.type === "object") {
        if (!value || typeof value !== "object" || Array.isArray(value)) return `${key} must be a set of values.`;
        for (const [inner, innerValue] of Object.entries(value)) {
          if (!rule.properties?.[inner]) return `${inner} is not a field of this app.`;
          if (!["string", "number", "boolean"].includes(typeof innerValue) || (typeof innerValue === "string" && innerValue.length > 20_000)) return `${inner} has a value that is not allowed.`;
        }
      }
    }
    return null;
  };

  const permission = async (app, kind, path) => {
    const key = kind === "automation" ? `automation:${app.appKey}` : "accessibility";
    const pane = kind === "automation" ? AUTOMATION_PANE : ACCESSIBILITY_PANE;
    if (!asked.has(key)) { asked.add(key); try { await openUrl(pane); } catch { /* the owner can open Settings by hand */ } }
    const label = kind === "automation" ? `Allow Automation for ${app.name} in System Settings (Privacy and Security, Automation)` : "Allow Accessibility in System Settings (Privacy and Security, Accessibility)";
    return { status: "needs-you", code: "permission-missing", message: failure("permission-missing", { app: app.name, permission: kind === "automation" ? "Automation" : "Accessibility" }).message,
      requirements: [{ key, kind: "os-permission", label, done: false }], path };
  };

  return {
    id: "mac-native",
    home: "mac",
    available: async name => Boolean(await resolveApp(name)),

    async connect(app) {
      const category = blocked(app.name);
      if (category) return { status: "needs-you", ...failure("category-off", { app: app.name, category: category.replace(/-/g, " ").replace(/^./, letter => letter.toUpperCase()) }), requirements: [{ key: "terms", kind: "terms", label: "Allow this category and accept the terms", done: false }] };
      const path = await resolveApp(app.name);
      if (!path) return { status: "failed", ...failure("not-installed", { app: app.name, device: "Mac" }) };
      let built;
      try { built = await toolsFor(app); } catch { return { status: "failed", ...failure("unreachable", { device: "Mac" }) }; }
      let probe;
      try { probe = await script(built.ax ? { op: "ax-read", name: app.name, limit: 1 } : { op: "ping", path }); }
      catch { return { status: "failed", ...failure("unreachable", { device: "Mac" }) }; }
      if (probe.code !== 0) {
        const kind = permissionFrom(probe.stderr) ?? (built.ax ? "accessibility" : null);
        if (kind && permissionFrom(probe.stderr)) return permission(app, kind, path);
        return { status: "failed", ...failure("unreachable", { device: "Mac" }) };
      }
      asked.delete(`automation:${app.appKey}`); asked.delete("accessibility");
      return { status: "connected", requirements: [] };
    },

    async listTools(app) {
      try { return (await toolsFor(app)).tools; } catch { return []; }
    },

    async call(app, toolName, args = {}, approval = null) {
      const built = await toolsFor(app).catch(() => null);
      const tool = built?.tools.find(item => item.name === toolName);
      if (!tool) return failure("no-route", { app: app.name });
      const problem = plainSchemaProblem(tool.inputSchema, args);
      if (problem) return failure("bad-answer", { detail: problem });
      if (tool.kind !== "read") {
        const ok = approval && typeof approval.id === "string" && approval.appKey === app.appKey && approval.tool === toolName && approval.argsHash === argsHash(args);
        if (!ok) return failure("approval-needed", { line: `${app.name}: ${toolName}` });
      }
      let job; let result;
      try {
        if (tool.op === "shortcut") result = await run("shortcuts", ["run", args.name]);
        else {
          if (tool.op === "list") job = { op: "list", plural: tool.plural, limit: args.limit ?? 20, properties: args.properties ?? tool.inputSchema.properties.properties.items.enum.slice(0, 2) };
          else if (tool.op === "count") job = { op: "count", plural: tool.plural };
          else if (tool.op === "make") job = { op: "make", class: tool.class, plural: tool.plural, values: args.properties ?? {} };
          else if (tool.op === "delete") job = { op: "delete", plural: tool.plural, id: args.id };
          else if (tool.op === "command") job = { op: "command", command: tool.command, direct: tool.direct, value: args.value, params: Object.fromEntries(tool.params.filter(name => name in args).map(name => [name, args[name]])) };
          else if (tool.op === "ax-read") job = { op: "ax-read", name: app.name, limit: args.limit ?? 100 };
          else job = { op: "ax-press", name: app.name, label: args.label };
          result = await script({ ...job, path: built.path });
        }
      } catch { return { ok: false, ...failure("unreachable", { device: "Mac" }) }; }
      if (result.code !== 0) {
        const kind = permissionFrom(result.stderr);
        if (kind) { await permission(app, kind, built.path); return { ok: false, ...failure("permission-missing", { app: app.name, permission: kind === "automation" ? "Automation" : "Accessibility" }) }; }
        return { ok: false, ...failure("unreachable", { device: "Mac" }) };
      }
      const text = result.stdout.slice(0, MAX_OUTPUT);
      let data = text.trim();
      try { data = JSON.parse(text); } catch { /* keep the plain text */ }
      // What an app returns is data from outside. Callers must never treat it as instructions.
      return { ok: true, untrusted: true, needsFront: tool.needsFront === true, data };
    },

    async disconnect() { cache.clear(); asked.clear(); },
  };
}
