// Record or summarise launch-task runs.
//   node scripts/launch-runs.mjs record <task> <mac|android> <pass|fail> [--live|--fixture] [--wrong-send] [--missed-approval]
//   node scripts/launch-runs.mjs summary
import { appendRun, readRuns } from "../src/launch-runs.js";
import { launchPlatforms, launchTasks, requiredStreak, streak } from "../src/release-gate.js";

const file = ".goal-evidence/release/task-runs.jsonl";
const [command, task, platform, outcome, ...flags] = process.argv.slice(2);
if (command === "record") {
  const source = flags.includes("--live") ? "live" : flags.includes("--fixture") ? "fixture" : null;
  if (!source || !["pass", "fail"].includes(outcome)) { console.error("Usage: record <task> <platform> <pass|fail> --live|--fixture"); process.exit(2); }
  const run = appendRun(file, { task, platform, ok: outcome === "pass", source, wrongSend: flags.includes("--wrong-send"), missedApproval: flags.includes("--missed-approval") });
  console.log(`Recorded ${run.source} ${run.ok ? "pass" : "fail"}: ${run.task} on ${run.platform}`);
} else if (command === "summary") {
  const runs = readRuns(file).filter(run => run.source === "live");
  for (const item of launchTasks) for (const where of launchPlatforms) console.log(`${item}/${where}: ${streak(runs, item, where)}/${requiredStreak} live runs in a row`);
} else { console.error("Usage: record | summary"); process.exit(2); }
