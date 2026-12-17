import { isAbsolute, join, resolve } from "node:path";
import { FolderError } from "./folder-reader.js";
import { sourceReadResult } from "./read-request.js";

const knownFolders = new Map([["desktop", "Desktop"], ["downloads", "Downloads"], ["documents", "Documents"], ["pictures", "Pictures"], ["movies", "Movies"], ["music", "Music"]]);
const control = /[\x00-\x1f\x7f]/;
const fileBytes = 11_000;

export const folderAlias = word => knownFolders.get(String(word ?? "").toLowerCase()) ?? null;

export function normalizeFolderRead(read) {
  if (!read || read.source !== "files" || Object.keys(read).length !== 2) return null;
  const { path, query } = read;
  if (typeof path === "string" && path.length <= 400 && isAbsolute(path) && path === resolve(path) && !control.test(path)) {
    return { source: "files", path };
  }
  if (typeof query === "string" && query === query.trim() && query.length && query.length <= 120 && !control.test(query)) {
    return { source: "files", query };
  }
  return null;
}

export function buildFolderBody({ fields, prompt, home }) {
  const { path, query } = fields ?? {};
  if ((path === undefined) === (query === undefined)) return null;
  const text = typeof prompt === "string" ? prompt.trim().slice(0, 1500) : "";
  const scope = typeof path === "string" && path && !path.split("/").includes("..") && (isAbsolute(path) || isAbsolute(home ?? ""))
    ? { path: isAbsolute(path) ? path : join(home, path) } : { query: typeof query === "string" ? query.trim() : undefined };
  const read = normalizeFolderRead({ source: "files", ...scope });
  return text && read ? { prompt: text, mode: "source-read", runner: "local", read } : null;
}

const describe = entries => entries.map(entry => `${entry.type === "folder" ? "[folder]" : "[file]"} ${entry.name}${entry.size === undefined ? "" : ` (${entry.size} bytes)`}`).join("\n");

export async function runFolderRead({ reader, read, authorize }) {
  const scope = normalizeFolderRead(read);
  if (!scope || !reader || authorize?.() !== true) throw new FolderError("The standing file read is unavailable.", "revoked");
  let text;
  if (scope.query) {
    const { matches } = await reader.find(scope.query, { authorize });
    const names = matches.map(match => `${match.type === "folder" ? "[folder]" : "[file]"} ${match.path}`);
    text = `Files matching “${scope.query}”\n\n${names.length ? names.join("\n") : "No file or folder name matched."}`;
  } else {
    try {
      const listing = await reader.list(scope.path, { authorize });
      text = `Contents of ${listing.path}\n\n${describe(listing.entries)}${listing.truncated ? "\n(more items not shown)" : ""}`;
    } catch (error) {
      if (error.code !== "folder_not_directory") throw error;
      if (authorize() !== true) throw new FolderError("The standing file read changed.", "revoked");
      const file = await reader.read(scope.path, { maxBytes: fileBytes, authorize });
      text = `Text of ${file.path}\n\n` + (file.binary ? "This is a binary file, so its text is not shown." :
        file.text + (file.truncated ? "\n(the rest of the file is not shown)" : ""));
    }
  }
  if (authorize() !== true) throw new FolderError("The standing file read changed.", "revoked");
  return sourceReadResult("files", scope, text);
}
