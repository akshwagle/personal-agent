import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { arch, homedir, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const commandEnv = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin", LANG: "C" };
const cliDefinitions = [
  ["Git", ["/usr/bin/git"], ["--version"]],
  ["Swift", ["/usr/bin/swift"], ["--version"]],
  ["Ollama", ["/usr/local/bin/ollama", "/opt/homebrew/bin/ollama"], ["--version"]],
  ["GitHub CLI", ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"], ["--version"]],
  ["Codex", ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex"], ["--version"]],
];

async function version(executables, args) {
  for (const file of executables) {
    try {
      if (!(await stat(file)).isFile()) continue;
    } catch {
      continue;
    }
    try {
      const { stdout } = await execute(file, args, { env: commandEnv, cwd: "/", timeout: 3500, maxBuffer: 32_768 });
      const match = stdout.match(/\b\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.]+)?\b/i);
      return { installed: true, version: match?.[0] ?? null };
    } catch {
      return { installed: true, version: null };
    }
  }
  return { installed: false, version: null };
}

async function namesAt(directory, pattern, stripSuffix = "") {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && pattern.test(entry.name))
      .map(entry => stripSuffix ? entry.name.slice(0, -stripSuffix.length) : entry.name);
  } catch {
    return [];
  }
}

const sortedUnique = items => [...new Set(items.flat())].sort((a, b) => a.localeCompare(b)).slice(0, 160);

export function createInventory({ model, native, codex } = {}) {
  let cached;
  let pending;
  return async ({ refresh = false } = {}) => {
    if (pending) return pending;
    if (!refresh && cached && Date.now() - Date.parse(cached.observedAt) < 15 * 60_000) return cached;
    pending = (async () => {
      const [versionResult, tools, apps, skills, nativeState, codexState] = await Promise.all([
        version(["/usr/bin/sw_vers"], ["-productVersion"]),
        Promise.all(cliDefinitions.map(async ([name, paths, args]) => ({ name, ...await version(paths, args) }))),
        Promise.all(["/Applications", "/System/Applications", join(homedir(), "Applications")]
          .map(directory => namesAt(directory, /^[\p{L}\p{N} ._()+&'-]{1,90}\.app$/u, ".app"))),
        namesAt(join(homedir(), ".agents", "skills"), /^[a-z0-9][a-z0-9-]{0,79}$/i),
        native?.status() ?? null,
        codex?.status() ?? null,
      ]);
      cached = {
        observedAt: new Date().toISOString(),
        system: { platform: platform(), version: versionResult.version ?? release(), arch: arch(), memoryGiB: Math.round(totalmem() / 2 ** 30) },
        tools: [{ name: "Node.js", installed: true, version: process.versions.node }, ...tools],
        apps: sortedUnique(apps), skills: sortedUnique(skills),
        models: model ? [{ name: model, provider: "Ollama", scope: "Local loopback" }] : [],
        native: nativeState ?? { available: false },
        connections: [
          { name: "Codex Business", state: codexState?.status ?? "account_setup" },
          { name: "ReelMind", state: "local-handoff-enabled" },
        ],
      };
      return cached;
    })().finally(() => { pending = null; });
    return pending;
  };
}

export const PROFILE_FIELDS = ["priorities", "preferences", "workspaces", "trustedSources", "context"];

export function validateProfile(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !PROFILE_FIELDS.includes(key))) return null;
  const entries = PROFILE_FIELDS.map(key => [key, value[key] ?? ""]);
  if (entries.some(([, input]) => typeof input !== "string" || input.length > 2000 || input.includes("\0"))) return null;
  return Object.fromEntries(entries.map(([key, input]) => [key, input.trim()]));
}
