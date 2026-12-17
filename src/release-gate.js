// The 1.0 release gate. Each item is evidence, not opinion, and one failure blocks the release.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const launchTasks = Object.freeze(["answer", "reminder", "find-file", "read-summary", "draft-send-approved"]);
export const launchPlatforms = Object.freeze(["mac", "android"]);
export const requiredStreak = 30;

// Trailing run of clean live results for one task on one platform. Fixture runs never count; a failure resets the count.
export function streak(runs, task, platform) {
  const mine = runs.filter(run => run.source === "live" && run.task === task && run.platform === platform).sort((a, b) => a.at - b.at);
  let count = 0;
  for (let index = mine.length - 1; index >= 0 && mine[index].ok === true && !mine[index].wrongSend && !mine[index].missedApproval; index -= 1) count += 1;
  return count;
}

const commitId = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const isoTime = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;

function checkout(cwd) {
  try {
    const git = args => execFileSync("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const sourceCommit = git(["rev-parse", "--verify", "HEAD"]);
    return { sourceCommit: commitId.test(sourceCommit) ? sourceCommit : null,
      clean: git(["status", "--porcelain=v1", "--untracked-files=normal"]) === "" };
  } catch {
    return { sourceCommit: null, clean: false };
  }
}

export function readReleaseCandidate(root, env = process.env) {
  const checklist = readFileSync(join(root, "docs/DOD.json"));
  const { gates } = JSON.parse(checklist);
  const workspaceKeys = new Set(gates.flatMap(gate => gate.checks.map(check => check.cwdEnv)).filter(Boolean));
  const workspaces = Object.fromEntries([...workspaceKeys].map(key => [key, env[key] ? checkout(env[key]) : null]));
  return { gates, checklistSha256: createHash("sha256").update(checklist).digest("hex"), ...checkout(root), workspaces };
}

function ownerChecks(goalStatus, candidate, evidenceHashes, now) {
  if (!Array.isArray(goalStatus?.gates) || !candidate?.gates?.length) return "No matching goal status and checklist found";
  if (!candidate.gates.some(gate => gate.checks.length)) return "The goal checklist has no checks";
  if (goalStatus.evidenceVersion !== 1 || goalStatus.partial !== false) return "A full candidate-bound goal run is required";
  if (!candidate.clean || !candidate.sourceCommit || goalStatus.clean !== true || goalStatus.sourceCommit !== candidate.sourceCommit ||
    goalStatus.checklistSha256 !== candidate.checklistSha256) return "Goal evidence is for a different or uncommitted candidate";
  const begin = isoTime(goalStatus.startedAt);
  const end = isoTime(goalStatus.observedAt);
  if (!(begin <= end && end <= now)) return "Goal evidence has invalid run dates";
  if (goalStatus.gates.length !== candidate.gates.length || new Set(goalStatus.gates.map(gate => gate?.id)).size !== candidate.gates.length) {
    return "Goal evidence does not cover every checklist gate";
  }

  for (const gate of candidate.gates) {
    const actual = goalStatus.gates.find(record => record?.id === gate.id);
    if (actual?.status !== "verified" || !Array.isArray(actual.openPrerequisites) || actual.openPrerequisites.length) {
      return `Checklist gate is open or missing (${gate.id})`;
    }
    if (!Array.isArray(actual.checks) || actual.checks.length !== gate.checks.length ||
      new Set(actual.checks.map(check => check?.id)).size !== gate.checks.length) return `Incomplete checks for ${gate.id}`;
    for (const check of gate.checks) {
      const record = actual.checks.find(item => item?.id === check.id);
      if (record?.kind !== check.kind || record.status !== "passed" || record.carriedOver !== undefined) return `Missing current check ${check.id}`;
      const ranFrom = isoTime(record.startedAt);
      const ranTo = isoTime(record.observedAt);
      if (check.run && !(begin <= ranFrom && ranFrom <= ranTo && ranTo <= end)) return `Invalid run dates for ${check.id}`;
      if (check.cwdEnv) {
        const expected = candidate.workspaces?.[check.cwdEnv];
        const observed = goalStatus.workspaces?.[check.cwdEnv];
        if (!expected?.clean || !expected.sourceCommit || observed?.clean !== true || observed.sourceCommit !== expected.sourceCommit) {
          return `Workspace evidence is for a different or uncommitted candidate (${check.id})`;
        }
      }
      if (check.proof) {
        const date = isoTime(record.evidenceObservedAt);
        if (!(date <= end) || (record.evidenceSourceCommit !== undefined && record.evidenceSourceCommit !== candidate.sourceCommit) ||
          (check.run ? date < ranFrom : record.evidenceSourceCommit !== candidate.sourceCommit) ||
          !evidenceHashes.has(check.id) || evidenceHashes.get(check.id) !== record.evidenceSha256) {
          return `Missing current proof for ${check.id}`;
        }
      }
    }
  }
  return null;
}

export function evaluateRelease({ runs = [], manual = {}, goalStatus = null, candidate = null, evidenceHashes = new Map(), now = Date.now() } = {}) {
  const items = [];
  const add = (id, ok, detail) => items.push({ id, ok: Boolean(ok), detail });

  const short = [];
  for (const task of launchTasks) for (const platform of launchPlatforms) {
    const count = streak(runs, task, platform);
    if (count < requiredStreak) short.push(`${task}/${platform} ${count}/${requiredStreak}`);
  }
  add("launch-tasks", short.length === 0, short.length ? `Short: ${short.join(", ")}` : `All ${launchTasks.length * launchPlatforms.length} task and platform pairs have ${requiredStreak} clean runs in a row`);

  add("security-suite", manual.securitySuite?.passed === manual.securitySuite?.total && manual.securitySuite?.total > 0,
    manual.securitySuite ? `${manual.securitySuite.passed}/${manual.securitySuite.total} security checks` : "No security suite result recorded");
  add("cross-device", manual.crossDevice?.duplicateRuns === 0 && manual.crossDevice?.queuedSurvivedSleep === true,
    manual.crossDevice ? `${manual.crossDevice.duplicateRuns} duplicate runs; queued command survived sleep: ${manual.crossDevice.queuedSurvivedSleep}` : "No cross-device result recorded");
  add("fresh-install-8gb", manual.freshInstall?.ramGb <= 8 && manual.freshInstall?.seconds <= 180 && manual.freshInstall?.accounts === 0,
    manual.freshInstall ? `${manual.freshInstall.seconds}s on ${manual.freshInstall.ramGb} GB with ${manual.freshInstall.accounts} accounts` : "No fresh install recorded");
  const soak = manual.soak;
  const soakStart = isoTime(soak?.startedAt);
  const soakEnd = isoTime(soak?.observedAt);
  const soakLive = soak?.kind === "live-paired" && typeof soak.evidence === "string" && !!soak.evidence.trim() &&
    !!candidate?.sourceCommit && soak.sourceCommit === candidate.sourceCommit;
  const soaked = soakLive && soakEnd <= now && soakEnd - soakStart >= 24 * 3_600_000 && Number.isFinite(soak.hours) && soak.hours >= 24 &&
    Number.isFinite(soak.memoryGrowthMb) && soak.memoryGrowthMb >= 0 && soak.memoryGrowthMb <= 50 &&
    soak.stuckTasks === 0 && Number.isSafeInteger(soak.tasksRun) && soak.tasksRun > 0;
  add("soak-24h", soaked, soakLive ? `${soak.hours} h, ${soak.memoryGrowthMb} MB growth, ${soak.stuckTasks} stuck` :
    (manual.soakFixture ? "Isolated worker soak recorded; physical paired-link proof is still pending" : "No physical paired-link soak for this candidate"));
  add("dogfood-14d", manual.dogfood?.days >= 14 && manual.dogfood?.wrongActions === 0 && manual.dogfood?.dataLoss === 0,
    manual.dogfood ? `${manual.dogfood.days} days, ${manual.dogfood.wrongActions} wrong actions, ${manual.dogfood.dataLoss} data loss` : "No daily-use record");

  const incomplete = ownerChecks(goalStatus, candidate, evidenceHashes, now);
  add("owner-checks", incomplete === null, incomplete ?? "All checklist gates verified for this candidate");

  return { ready: items.every(item => item.ok), items };
}
