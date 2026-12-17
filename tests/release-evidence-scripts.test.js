import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

test("the goal and release scripts agree on a fresh complete report in the selected evidence directory", t => {
  const scratch = mkdtempSync(join(tmpdir(), "personal-agent-release-test-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = join(scratch, "repo");
  const evidenceRoot = join(scratch, "evidence");
  mkdirSync(evidenceRoot);
  for (const file of ["src/release-gate.js", "scripts/verify-goal.mjs", "scripts/system-sleep.mjs", "scripts/verify-release.mjs"]) {
    const target = join(repo, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(projectRoot, file), target);
  }
  mkdirSync(join(repo, "docs"));
  writeFileSync(join(repo, "package.json"), '{"type":"module"}\n');
  const gates = [{ id: "first", dependsOn: [], checks: [
    { id: "check-one", kind: "command", run: [process.execPath, "-e", ""] },
    { id: "check-two", kind: "command", run: [process.execPath, "-e", ""] },
    { id: "observation", kind: "manual", proof: ["physical"] },
  ] }];
  writeFileSync(join(repo, "docs/DOD.json"), JSON.stringify({ gates }));
  const git = args => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  git(["init", "--quiet"]);
  git(["add", "."]);
  git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--no-verify", "-qm", "Release fixture"]);
  const proofFile = join(evidenceRoot, "observation.json");
  const proof = { id: "observation", kind: "manual", status: "passed", method: "fixture observation", observations: { physical: "fixture" } };
  writeFileSync(proofFile, JSON.stringify({ ...proof, observedAt: "2099-01-01T00:00:00.000Z" }));
  const run = (script, ...args) => spawnSync(process.execPath, [join(repo, "scripts", script), ...args], {
    cwd: scratch, env: { ...process.env, AGENT_GOAL_EVIDENCE: "evidence" }, encoding: "utf8",
  });
  const status = () => JSON.parse(readFileSync(join(evidenceRoot, "goal-status.json"), "utf8"));

  assert.equal(run("verify-goal.mjs", "--only=check-one").status, 1);
  assert.equal(status().partial, true);
  assert.equal(status().gates[0].checks[0].status, "passed");
  assert.equal(status().gates[0].checks[1].reason, "not-selected");
  assert.equal(status().gates[0].checks[2].status, "pending");
  assert.match(run("verify-release.mjs").stdout, /FAIL\s+owner-checks\s+A full candidate-bound goal run is required/);

  writeFileSync(proofFile, JSON.stringify({ ...proof, observedAt: new Date().toISOString(), sourceCommit: git(["rev-parse", "HEAD"]) }));
  assert.equal(run("verify-goal.mjs").status, 0);
  assert.equal(status().partial, false);
  assert.equal(status().clean, true);
  assert.match(run("verify-release.mjs").stdout, /PASS\s+owner-checks/);
  writeFileSync(proofFile, JSON.stringify({ ...proof, observedAt: new Date().toISOString() }));
  assert.match(run("verify-release.mjs").stdout, /FAIL\s+owner-checks\s+Missing current proof/);
  assert.equal(run("verify-goal.mjs").status, 0);
  assert.match(run("verify-release.mjs").stdout, /FAIL\s+owner-checks\s+Missing current proof/);
  writeFileSync(join(repo, "new-file.txt"), "uncommitted candidate change");
  assert.match(run("verify-release.mjs").stdout, /FAIL\s+owner-checks\s+Goal evidence is for a different or uncommitted candidate/);
});

test("a miniature isolated soak saves only fixture evidence and preserves the legacy and physical records", t => {
  const scratch = mkdtempSync(join(tmpdir(), "personal-agent-soak-test-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const release = join(scratch, "release");
  mkdirSync(release);
  const old = join(scratch, "manual.json");
  const current = join(release, "manual.json");
  const previousManual = { soak: { observation: "existing" }, dogfood: { days: 5 } };
  writeFileSync(old, "legacy source record\n");
  writeFileSync(current, JSON.stringify(previousManual));

  const run = () => spawnSync(process.execPath, [join(projectRoot, "scripts/soak.mjs"), "--hours", "0.00001", "--every", "0.005"], {
    cwd: scratch, env: { ...process.env, AGENT_GOAL_EVIDENCE: scratch }, encoding: "utf8",
  });
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const manual = JSON.parse(readFileSync(current, "utf8"));
  assert.deepEqual(manual.soak, previousManual.soak);
  assert.deepEqual(manual.dogfood, previousManual.dogfood);
  assert.equal(manual.soakFixture.kind, "isolated-worker");
  assert.ok(manual.soakFixture.tasksRun > 0);
  assert.equal(readFileSync(old, "utf8"), "legacy source record\n");

  writeFileSync(current, "unfinished evidence JSON");
  assert.equal(run().status, 1);
  assert.equal(readFileSync(current, "utf8"), "unfinished evidence JSON");
});
