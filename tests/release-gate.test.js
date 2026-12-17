import test from "node:test";
import assert from "node:assert/strict";
import { evaluateRelease, launchPlatforms, launchTasks, streak } from "../src/release-gate.js";

const allRuns = (n, extra = []) => [...launchTasks.flatMap(task => launchPlatforms.flatMap(platform => Array.from({ length: n }, (_, i) => ({ task, platform, ok: true, source: "live", at: i })))), ...extra];
const sourceCommit = "a".repeat(40);
const checklistSha256 = "b".repeat(64);
const evidenceSha256 = "c".repeat(64);
const startedAt = "2026-06-01T00:00:00.000Z";
const observedAt = "2026-06-02T00:00:00.000Z";
const candidate = { sourceCommit, checklistSha256, clean: true, workspaces: {}, gates: [{ id: "baseline", checks: [
  { id: "a", kind: "command", run: ["node"] }, { id: "b", kind: "manual", proof: ["check"] },
] }] };
const soak = { kind: "live-paired", startedAt, observedAt, sourceCommit, evidence: "physical observation", tasksRun: 2, hours: 24, memoryGrowthMb: 10, stuckTasks: 0 };
const manual = { securitySuite: { passed: 40, total: 40 }, crossDevice: { duplicateRuns: 0, queuedSurvivedSleep: true }, freshInstall: { ramGb: 8, seconds: 150, accounts: 0 },
  soak, dogfood: { days: 14, wrongActions: 0, dataLoss: 0 } };
const goalStatus = { evidenceVersion: 1, startedAt, observedAt, sourceCommit, checklistSha256, clean: true, partial: false, workspaces: {},
  gates: [{ id: "baseline", status: "verified", openPrerequisites: [], checks: [
    { id: "a", kind: "command", status: "passed", startedAt, observedAt },
    { id: "b", kind: "manual", status: "passed", evidenceObservedAt: observedAt, evidenceSourceCommit: sourceCommit, evidenceSha256 },
  ] }] };
const evidenceHashes = new Map([["b", evidenceSha256]]);
const input = { candidate, goalStatus, manual, evidenceHashes, now: Date.parse(observedAt), runs: allRuns(30) };
const check = (id, change) => evaluateRelease({ ...input, ...change }).items.find(item => item.id === id);

test("the gate passes only when every item has its evidence", () => {
  assert.equal(evaluateRelease(input).ready, true);
  assert.equal(evaluateRelease({}).ready, false);
  assert.equal(check("owner-checks", { goalStatus: { gates: [{ checks: [{ id: "wake", status: "pending" }] }] } }).ok, false);
});

test("release refuses partial, carried-over, incomplete, stale, or changed goal evidence", () => {
  for (const mutate of [
    report => { report.partial = true; },
    report => { report.clean = false; },
    report => { report.sourceCommit = "d".repeat(40); },
    report => { report.checklistSha256 = "d".repeat(64); },
    report => { report.observedAt = "2027-01-01T00:00:00.000Z"; },
    report => { report.gates[0].status = "open"; },
    report => { report.gates[0].openPrerequisites = ["upstream"]; },
    report => { report.gates[0].checks.pop(); },
    report => { report.gates[0].checks[1] = report.gates[0].checks[0]; },
    report => { report.gates[0].checks[0].carriedOver = startedAt; },
    report => { delete report.gates[0].checks[1].evidenceSourceCommit; },
    report => { report.gates[0].checks[1].kind = "fixture"; },
  ]) {
    const report = structuredClone(goalStatus);
    mutate(report);
    assert.equal(check("owner-checks", { goalStatus: report }).ok, false);
  }
  assert.equal(check("owner-checks", { candidate: { ...candidate, clean: false } }).ok, false);
  assert.equal(check("owner-checks", { evidenceHashes: new Map() }).ok, false);
  assert.equal(check("owner-checks", { evidenceHashes: new Map([["b", "x".repeat(64)]]) }).ok, false);
});

test("release tracks the checked external workspace revision", () => {
  const current = structuredClone(candidate);
  const report = structuredClone(goalStatus);
  current.gates[0].checks[0].cwdEnv = "EXTERNAL_DIR";
  current.workspaces.EXTERNAL_DIR = { sourceCommit: "d".repeat(40), clean: true };
  report.workspaces = structuredClone(current.workspaces);
  assert.equal(check("owner-checks", { goalStatus: report, candidate: current }).ok, true);
  current.workspaces.EXTERNAL_DIR.sourceCommit = "e".repeat(40);
  assert.equal(check("owner-checks", { goalStatus: report, candidate: current }).ok, false);
});

test("the isolated or legacy soak never stands in for current 24-hour paired-link evidence", () => {
  assert.equal(check("soak-24h", { manual: { soakFixture: { ...soak, kind: "isolated-worker" } } }).ok, false);
  assert.equal(check("soak-24h", { manual: { soak: { hours: 24, memoryGrowthMb: 10, stuckTasks: 0 } } }).ok, false);
  for (const change of [
    { observedAt: "2026-06-01T23:59:59.999Z" }, { observedAt: "2026-06-03T00:00:00.000Z" }, { sourceCommit: "b".repeat(40) },
    { tasksRun: 0 }, { evidence: "" }, { memoryGrowthMb: "10" },
  ]) assert.equal(check("soak-24h", { manual: { soak: { ...soak, ...change } } }).ok, false);
});

test("a failed, wrong-send or missed-approval run resets the streak and 29 clean runs are not enough", () => {
  const runs = (flag) => [...Array.from({ length: 40 }, (_, i) => ({ task: "answer", platform: "mac", ok: true, source: "live", at: i })), { task: "answer", platform: "mac", ok: true, source: "live", at: 41, ...flag }, ...Array.from({ length: 29 }, (_, i) => ({ task: "answer", platform: "mac", ok: true, source: "live", at: 50 + i }))];
  assert.equal(streak(runs({}), "answer", "mac"), 70);
  for (const flag of [{ ok: false }, { wrongSend: true }, { missedApproval: true }]) assert.equal(streak(runs(flag), "answer", "mac"), 29, JSON.stringify(flag));
  assert.equal(check("launch-tasks", { runs: allRuns(29) }).ok, false);
});

test("each manual item blocks on its own threshold", () => {
  const cases = [["fresh-install-8gb", { freshInstall: { ramGb: 16, seconds: 150, accounts: 0 } }], ["fresh-install-8gb", { freshInstall: { ramGb: 8, seconds: 181, accounts: 0 } }],
    ["soak-24h", { soak: { ...soak, hours: 23 } }], ["soak-24h", { soak: { ...soak, memoryGrowthMb: 51 } }],
    ["dogfood-14d", { dogfood: { days: 13, wrongActions: 0, dataLoss: 0 } }], ["dogfood-14d", { dogfood: { days: 14, wrongActions: 1, dataLoss: 0 } }],
    ["cross-device", { crossDevice: { duplicateRuns: 1, queuedSurvivedSleep: true } }], ["security-suite", { securitySuite: { passed: 39, total: 40 } }]];
  for (const [id, change] of cases) assert.equal(check(id, { manual: { ...manual, ...change } }).ok, false, id + JSON.stringify(change));
});
