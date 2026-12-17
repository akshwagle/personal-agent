import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lastWakeTime } from "./system-sleep.mjs";
import { readReleaseCandidate } from "../src/release-gate.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const candidate = readReleaseCandidate(root);
const { gates } = candidate;
const startedAt = new Date().toISOString();
const statuses = new Map();
const evidenceRoot = resolve(process.env.AGENT_GOAL_EVIDENCE || join(root, ".goal-evidence"));
const results = [];
// A filtered run is diagnostic. Carried results retain their original observation date.
const onlyArg = process.argv.find(arg => arg.startsWith("--only="));
const onlyIds = onlyArg ? new Set(onlyArg.slice(7).split(",").filter(Boolean)) : null;
const failedOnly = process.argv.includes("--failed");
const alsoArg = process.argv.find(arg => arg.startsWith("--also="));
const alsoIds = new Set(alsoArg ? alsoArg.slice(7).split(",").filter(Boolean) : []);
const partial = Boolean(failedOnly || onlyIds);
let previous = null;
if (partial) {
  try {
    const record = JSON.parse(readFileSync(join(evidenceRoot, "goal-status.json"), "utf8"));
    if (record?.checklistSha256 === candidate.checklistSha256 && record.sourceCommit === candidate.sourceCommit &&
      JSON.stringify(record.workspaces) === JSON.stringify(candidate.workspaces) && Array.isArray(record.gates)) previous = record;
  } catch { /* No usable prior report. */ }
}
const previousOutcomes = new Map((previous?.gates ?? []).flatMap(gate => Array.isArray(gate?.checks) ?
  gate.checks.filter(check => check && typeof check.id === "string").map(check => [check.id, check]) : []));
const shouldRun = check => {
  if (onlyIds) return onlyIds.has(check.id);
  const prior = previousOutcomes.get(check.id);
  return alsoIds.has(check.id) || !prior || prior.status !== "passed";
};

function verifyRecord(check, beganAt, now) {
  try {
    const bytes = readFileSync(join(evidenceRoot, check.id + ".json"));
    const proof = JSON.parse(bytes);
    const observed = typeof proof.observedAt === "string" ? Date.parse(proof.observedAt) : NaN;
    const valid = proof.id === check.id && proof.kind === check.kind && proof.status === "passed" &&
      beganAt <= observed && observed <= now &&
      typeof proof.method === "string" && !!proof.method.trim() &&
      check.proof.every(id => typeof proof.observations?.[id] === "string" && !!proof.observations[id].trim());
    return valid ? { evidenceObservedAt: proof.observedAt, evidenceSha256: createHash("sha256").update(bytes).digest("hex"),
      ...(typeof proof.sourceCommit === "string" ? { evidenceSourceCommit: proof.sourceCommit } : {}) } : null;
  } catch (error) {
    if (error.code !== "ENOENT") console.error("  Invalid evidence record for", check.id);
    return null;
  }
}

for (const gate of gates) {
  let passed = true;
  const outcomes = [];
  console.log(gate.id);
  for (const check of gate.checks) {
    const outcome = { id: check.id, kind: check.kind };
    outcomes.push(outcome);
    const prior = previousOutcomes.get(check.id);
    if (check.run && partial && !shouldRun(check)) {
      if (prior?.kind === check.kind && prior.status === "passed") {
        Object.assign(outcome, prior, { carriedOver: prior.carriedOver ?? prior.observedAt ?? previous.observedAt });
        console.log(`  PASS ${check.id} [${check.kind}] (carried over)`);
      } else {
        Object.assign(outcome, { status: "pending", reason: "not-selected" });
        passed = false;
        console.log(`  PENDING ${check.id} [${check.kind}] (not selected)`);
      }
      continue;
    }
    let beganAt = 0;
    if (check.run) {
      const cwd = check.cwdEnv ? process.env[check.cwdEnv] : root;
      if (!cwd) {
        Object.assign(outcome, { status: "pending", reason: "missing-workspace" });
        console.log(`  PENDING ${check.id} [${check.kind}] set ${check.cwdEnv}`);
        passed = false;
        continue;
      }
      const [program, ...args] = check.run;
      beganAt = Date.now();
      outcome.startedAt = new Date(beganAt).toISOString();
      const wakeBefore = lastWakeTime();
      const result = spawnSync(program, args, { cwd, stdio: "inherit", env: { ...process.env, AGENT_GOAL_EVIDENCE: evidenceRoot } });
      outcome.observedAt = new Date().toISOString();
      if (result.status !== 0) {
        // The check still fails. When the Mac slept meanwhile its waits measured the sleep, so say so instead of leaving a bare timeout.
        const slept = wakeBefore !== null && lastWakeTime() !== wakeBefore;
        Object.assign(outcome, { status: "failed", exitCode: result.status, signal: result.signal, ...(slept ? { sleptDuringCheck: true } : {}) });
        console.log(`  FAILED ${check.id} [${check.kind}]${slept ? " (the Mac slept during this check; rerun it with the Mac awake)" : ""}`);
        passed = false;
        continue;
      }
    }
    const record = check.proof ? verifyRecord(check, beganAt, Date.now()) : null;
    const verified = !check.proof || Boolean(record);
    Object.assign(outcome, { status: verified ? "passed" : "pending",
      ...(check.proof ? { evidence: check.id + ".json" } : {}), ...record });
    passed &&= verified;
    console.log(`  ${verified ? "PASS" : "PENDING"} ${check.id} [${check.kind}]${verified ? "" : " " + (check.check ?? "observations missing")}`);
  }
  const dependencies = gate.dependsOn.filter(id => !statuses.get(id));
  statuses.set(gate.id, passed && dependencies.length === 0);
  results.push({ id: gate.id, status: statuses.get(gate.id) ? "verified" : "open", openPrerequisites: dependencies, checks: outcomes });
  if (dependencies.length) console.log("  Open prerequisites", dependencies.join(", "));
}

const ended = readReleaseCandidate(root);
const unchanged = ended.sourceCommit === candidate.sourceCommit && ended.checklistSha256 === candidate.checklistSha256;
const clean = Boolean(unchanged && candidate.sourceCommit && candidate.clean && ended.clean);
const workspaces = Object.fromEntries(Object.entries(candidate.workspaces).map(([key, workspace]) => [key, workspace && {
  sourceCommit: workspace.sourceCommit,
  clean: Boolean(workspace.sourceCommit && workspace.clean && ended.workspaces[key]?.sourceCommit === workspace.sourceCommit && ended.workspaces[key].clean),
}]));
mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
const temporary = join(evidenceRoot, `.goal-status-${randomUUID()}.tmp`);
try {
  const status = { evidenceVersion: 1, startedAt, observedAt: new Date().toISOString(), sourceCommit: candidate.sourceCommit,
    checklistSha256: candidate.checklistSha256, clean, workspaces, partial, gates: results };
  writeFileSync(temporary, JSON.stringify(status, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temporary, join(evidenceRoot, "goal-status.json"));
} finally {
  rmSync(temporary, { force: true });
}
if (!unchanged) console.error("The source revision or checklist changed during this goal run.");
if (!unchanged || [...statuses.values()].some(value => !value)) process.exitCode = 1;
