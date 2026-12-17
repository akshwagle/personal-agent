// Reports whether the 1.0 gate is met. Evidence lives in .goal-evidence/release/:
//   task-runs.jsonl  one line per run: {"task","platform","ok","at", "wrongSend"?, "missedApproval"?}
//   manual.json      securitySuite, crossDevice, freshInstall, physical soak, dogfood and isolated soakFixture
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateRelease, readReleaseCandidate } from "../src/release-gate.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const evidenceRoot = resolve(process.env.AGENT_GOAL_EVIDENCE || join(root, ".goal-evidence"));
const read = (path, fallback = null) => {
  try { return readFileSync(join(evidenceRoot, path)); }
  catch (error) { if (error.code !== "ENOENT") throw error; return fallback; }
};

try {
  const candidate = readReleaseCandidate(root);
  const runs = read("release/task-runs.jsonl", "").toString().split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
  const manual = JSON.parse(read("release/manual.json", "{}"));
  const goalStatus = JSON.parse(read("goal-status.json", "null"));
  const evidenceHashes = new Map();
  for (const gate of candidate.gates) for (const check of gate.checks) {
    if (!check.proof) continue;
    const bytes = read(`${check.id}.json`);
    if (bytes !== null) evidenceHashes.set(check.id, createHash("sha256").update(bytes).digest("hex"));
  }
  const result = evaluateRelease({ runs, manual, goalStatus, candidate, evidenceHashes });
  for (const item of result.items) console.log(`${item.ok ? "PASS" : "FAIL"}  ${item.id}  ${item.detail}`);
  console.log(result.ready ? "\nReady for 1.0." : "\nRelease requirements are still open.");
  process.exitCode = result.ready ? 0 : 1;
} catch {
  console.error("Release evidence or the goal checklist could not be read. Review the files before rerunning.");
  process.exitCode = 1;
}
