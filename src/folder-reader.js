import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { runAsync } from "./run-async.js";
import { redactSecrets } from "./secrets.js";

const helper = fileURLToPath(new URL("folder-reader.py", import.meta.url));
const defaultLimit = 200;
const defaultBytes = 64 * 1024;
const findLimit = 25;
const messages = {
  not_directory: "That is a file, not a folder.",
  protected: "That location holds credentials, so it is never read.",
  boundary: "That location is not one you allowed or its folder changed.",
  invalid_file: "Choose an ordinary file inside an allowed folder.",
  unavailable: "The allowed file or folder could not be read.",
  no_python: "Reading folders needs Apple's command line tools. Run xcode-select --install in Terminal once, then try again.",
  revoked: "The standing read changed. Review the allowed source again.",
};

export class FolderError extends Error {
  constructor(message, reason = "unavailable") {
    super(message);
    this.code = "folder_" + reason;
  }
}

const problem = reason => new FolderError(messages[reason], reason);

function bounded(value, maximum) {
  if (!Number.isSafeInteger(value) || value <= 0) throw problem("unavailable");
  return Math.min(value, maximum);
}

export function createFolderReader({ access, python = "/usr/bin/python3" }) {
  function checked(path) {
    if (typeof path !== "string" || !isAbsolute(path) || path !== resolve(path) || path.includes("\0")) {
      throw new FolderError("Give the full, canonical path of the file or folder.");
    }
    const roots = access.rootGrants().filter(({ path: root }) => {
      const child = relative(root, path);
      return !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep);
    }).sort((a, b) => b.path.length - a.path.length);
    const root = roots[0];
    if (!root) throw problem("boundary");
    const parts = relative(root.path, path);
    return { root, parts: parts ? parts.split(sep) : [] };
  }

  async function request(input, authorize) {
    if (authorize && authorize() !== true) throw problem("revoked");
    const response = await runAsync(python, ["-I", "-S", helper], {
      input: JSON.stringify(input), env: {}, cwd: "/", maxBuffer: 400_000, timeoutMs: 5000,
    });
    if (authorize && authorize() !== true) throw problem("revoked");
    if (response.error?.code === "ENOENT" || /xcode-select|command line tools/i.test(String(response.stderr))) throw problem("no_python");
    let result;
    if (response.code === 0) {
      try { result = JSON.parse(response.stdout); } catch { /* The helper did not return a checked result. */ }
    }
    if (!result?.result) throw problem(Object.hasOwn(messages, result?.error) ? result.error : "unavailable");
    return result.result;
  }

  return {
    async list(path, { limit = defaultLimit, authorize } = {}) {
      const selected = checked(path);
      return { path, ...await request({ ...selected, operation: "list", limit: bounded(limit, defaultLimit) }, authorize) };
    },

    async read(path, { maxBytes = defaultBytes, authorize } = {}) {
      const selected = checked(path);
      const { raw, size, truncated } = await request({ ...selected, operation: "read", limit: bounded(maxBytes, defaultBytes) }, authorize);
      const buffer = Buffer.from(raw, "base64");
      if (buffer.includes(0)) return { path, size, binary: true };
      return { path, size, text: redactSecrets(buffer.toString("utf8")), truncated };
    },

    async find(query, { limit = findLimit, authorize } = {}) {
      const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
      if (!needle || needle.length > 120 || /[\x00-\x1f\x7f]/.test(needle)) throw new FolderError("Say what to look for.");
      const roots = access.rootGrants();
      if (!roots.length) throw problem("boundary");
      return request({ roots, query: needle, operation: "find", limit: bounded(limit, findLimit) }, authorize);
    },
  };
}
