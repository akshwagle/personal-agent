// Evidence for the 1.0 launch-task streaks: one JSON line per run in task-runs.jsonl.
// `source` says where the run happened. Only "live" runs (real account, real device) count toward the release gate.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { launchPlatforms, launchTasks } from "./release-gate.js";

export const runSources = Object.freeze(["live", "fixture"]);

export function appendRun(file, run, now = Date.now) {
  if (!launchTasks.includes(run?.task)) throw new RangeError(`task must be one of ${launchTasks.join(", ")}`);
  if (!launchPlatforms.includes(run.platform)) throw new RangeError(`platform must be one of ${launchPlatforms.join(", ")}`);
  if (!runSources.includes(run.source)) throw new RangeError(`source must be one of ${runSources.join(", ")}`);
  if (typeof run.ok !== "boolean") throw new TypeError("ok must be true or false");
  const saved = { task: run.task, platform: run.platform, ok: run.ok, source: run.source, at: now(),
    ...(run.wrongSend === true ? { wrongSend: true } : {}), ...(run.missedApproval === true ? { missedApproval: true } : {}) };
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(saved) + "\n");
  return saved;
}

export function readRuns(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
}
