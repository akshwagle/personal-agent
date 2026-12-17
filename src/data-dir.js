import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function privateDataDir(value = process.env.AGENT_DATA_DIR) {
  const directory = resolve(value || join(homedir(), ".personal-agent"));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid()) throw new Error("Use a private agent data directory.");
  return realpathSync(directory);
}
