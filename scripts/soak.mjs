#!/usr/bin/env node
// Runs the isolated worker soak, independently of the physical paired-link release check.
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runSoak } from "../src/soak.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const flag = name => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? Number(process.argv[index + 1]) : undefined; };
const hours = flag("hours") ?? 24;
const every = flag("every") ?? 10;
if (!Number.isFinite(hours) || hours <= 0 || !Number.isFinite(every) || every <= 0) {
  console.error("Use positive numbers for --hours and --every.");
  process.exit(2);
}

const startedAt = new Date().toISOString();
const result = await runSoak({ hours, taskEveryMs: every * 1000,
  onProgress: p => console.log(`${p.elapsedHours.toFixed(1)} h · ${p.tasksRun} tasks · ${p.stuckTasks} stuck`) });
console.log(JSON.stringify(result));

const directory = join(resolve(process.env.AGENT_GOAL_EVIDENCE || join(root, ".goal-evidence")), "release");
const file = join(directory, "manual.json");
const temporary = join(directory, `.manual-${randomUUID()}.tmp`);
try {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let manual = {};
  try { manual = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!manual || Array.isArray(manual) || typeof manual !== "object") throw new Error("Invalid manual evidence");
  manual.soakFixture = { kind: "isolated-worker", startedAt, observedAt: new Date().toISOString(), ...result };
  writeFileSync(temporary, `${JSON.stringify(manual, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
  console.log("Recorded isolated worker evidence. The physical paired-link check requires its own observation.");
  process.exitCode = result.tasksRun > 0 && result.stuckTasks === 0 && result.memoryGrowthMb <= 50 ? 0 : 1;
} catch {
  console.error("The isolated result could not be saved in release/manual.json. Review the existing evidence file.");
  process.exitCode = 1;
} finally {
  rmSync(temporary, { force: true });
}
