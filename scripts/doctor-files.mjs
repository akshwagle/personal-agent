// The files the doctor reads to check that nothing of ours opens another app by itself: our sources, our scripts, the runner
// scripts, and the phone app's main Kotlin sources. Tests, docs and build output are not code that runs on its own.
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

const folders = [["src", /\.(js|mjs)$/], ["scripts", /\.(js|mjs|sh|py)$/], [".goal-evidence/claude-handoff", /\.(sh|py|mjs)$/], [".goal-evidence/claude-handoff/runner", /\.(sh|py|mjs)$/], ["mobile/android/app/src/main", /\.kt$/]];
const skip = new Set(["src/doctor.js", "scripts/doctor-files.mjs"]);

async function walk(dir, pattern, out) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (!["node_modules", "build", ".gradle", "fixtures"].includes(entry.name) && !(entry.name === "runner" && dir.endsWith("claude-handoff"))) await walk(path, pattern, out); }
    else if (pattern.test(entry.name)) out.push(path);
  }
}

export async function collectLaunchFiles(root) {
  const paths = [];
  for (const [folder, pattern] of folders) await walk(join(root, folder), pattern, paths);
  const files = [];
  for (const path of [...new Set(paths)]) {
    const name = relative(root, path);
    if (skip.has(name)) continue;
    try { files.push({ path: name, text: await readFile(path, "utf8") }); } catch { /* an unreadable file is not a launch */ }
  }
  return files;
}
