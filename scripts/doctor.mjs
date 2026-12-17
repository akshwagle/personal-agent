import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultChecks, runDoctor } from "../src/doctor.js";
import { runAsync } from "../src/run-async.js";
import { collectLaunchFiles } from "./doctor-files.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const statusFile = join(root, ".goal-evidence/claude-handoff/runner/status");
const beatFile = join(root, ".goal-evidence/claude-handoff/runner/heartbeat");

const report = await runDoctor({ checks: defaultChecks({
  exec: async (command, args) => { const r = await runAsync(command, args, { timeoutMs: 5000 }); return { code: r.code, out: String(r.stdout) }; },
  launchFiles: () => collectLaunchFiles(root),
  runnerBeatAt: () => existsSync(beatFile) ? Date.parse(readFileSync(beatFile, "utf8").trim()) || 0 : 0,
  runnerStatus: () => existsSync(statusFile) ? { line: readFileSync(statusFile, "utf8").trim(), at: statSync(statusFile).mtimeMs } : null,
}) });

for (const result of report.results) console.log(`${result.ok ? "ok  " : "FIX "} ${result.id}: ${result.message}${result.fix ? "\n       -> " + result.fix : ""}`);
process.exit(report.ok ? 0 : 1);
