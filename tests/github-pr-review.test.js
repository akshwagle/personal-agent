import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pinGitReviewRepository, prepareGitHubPrReview } from "../src/github-pr-review.js";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-pr-review-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "project");
  mkdirSync(path, { mode: 0o700 });
  const git = (...args) => execFileSync("/usr/bin/git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c",
    "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--initial-branch=main");
  git("remote", "add", "origin", "git@github.com:Fixture-Owner/Fixture-Repo.git");
  git("config", "diff.external", "/usr/bin/false");
  const filename = join(path, "state.json");
  writeFileSync(filename, '{"verified":false}\n');
  git("add", "state.json");
  git("commit", "-m", "Base fixture");
  const baseSha = git("rev-parse", "HEAD");
  git("switch", "-c", "feature/verified");
  writeFileSync(filename, '{"verified":true}\n');
  writeFileSync(join(path, "test.mjs"), "export const check = true;\n");
  git("add", "state.json", "test.mjs");
  git("commit", "-m", "Verified fixture");
  const headSha = git("rev-parse", "HEAD");
  writeFileSync(filename, '{"uncommitted":true}\n');
  const dataDir = join(root, "data");
  const request = { repository: pinGitReviewRepository({ path, dataDir }), dataDir, owner: "fixture-owner", repo: "fixture-repo", issueNumber: 15,
    base: "main", baseSha, head: "feature/verified", headSha, title: "Issue 15 fixture", body: "Targeted fixture change.",
    checks: [{ path: "state.json", kind: "json-value", key: "verified", expected: true }, { path: "test.mjs", kind: "javascript" }] };
  return { root, path, filename, request, git };
}

test("review pins refs and runs targeted checks on committed blobs without changing the checkout", async t => {
  const { request, git, filename, path } = fixture(t);
  const initial = { head: git("rev-parse", "HEAD"), index: readFileSync(join(path, ".git", "index")), worktree: readFileSync(filename) };
  let checks = 0;
  const review = await prepareGitHubPrReview({ ...request, authorize(scope) {
    checks++;
    assert.equal(scope.repository.path, path);
    assert.equal(scope.baseSha, request.baseSha);
    assert.equal(scope.headSha, request.headSha);
    assert.deepEqual(scope.checks, request.checks);
    return true;
  } });
  assert.ok(checks > 5);
  assert.equal(review.issueUrl, "https://github.com/fixture-owner/fixture-repo/issues/15");
  assert.deepEqual(review.files, ["state.json", "test.mjs"]);
  assert.match(review.patch, /\+\{"verified":true\}/);
  assert.doesNotMatch(review.patch, /uncommitted/);
  assert.match(review.patchSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(review.tests.map(row => [row.kind, row.passed, row.commit]), [["json-value", true, request.headSha], ["javascript", true, request.headSha]]);
  assert.equal(review.publication, "pending separate push and GitHub approval");
  assert.equal(git("rev-parse", "HEAD"), initial.head);
  assert.deepEqual(readFileSync(join(path, ".git", "index")), initial.index);
  assert.deepEqual(readFileSync(filename), initial.worktree);
});

test("an incorrect repository, mutated ref, revoked approval or failed test cannot yield a plan", async t => {
  const { request, git } = fixture(t);
  for (const input of [{ ...request, owner: "other" }, { ...request, headSha: "b".repeat(40) },
    { ...request, repository: { ...request.repository, ino: "invalid" } }]) {
    await assert.rejects(async () => prepareGitHubPrReview({ ...input, authorize: () => true }), { code: "github_review_drift" });
  }
  await assert.rejects(async () => prepareGitHubPrReview({ ...request, authorize: () => false }), { code: "github_review_scope" });
  let allowed = 0;
  await assert.rejects(async () => prepareGitHubPrReview({ ...request, authorize: () => ++allowed < 4 }), { code: "github_review_scope" });
  await assert.rejects(async () => prepareGitHubPrReview({ ...request, authorize: () => true,
    checks: [{ path: "state.json", kind: "json-value", key: "verified", expected: false }] }), { code: "github_review_check" });
  git("update-ref", "refs/heads/feature/verified", request.baseSha);
  await assert.rejects(async () => prepareGitHubPrReview({ ...request, authorize: () => true }), { code: "github_review_drift" });
});

test("Git review CLI creates a private plan once and refuses a checkout output path", t => {
  const { root, path, request } = fixture(t);
  const input = join(root, "approval.json");
  writeFileSync(input, JSON.stringify({ ...request, approved: true }), { mode: 0o600 });
  const output = join(root, "review.json");
  const cli = out => execFileSync(process.execPath, ["scripts/github-pr-review.mjs", "prepare", input, out], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  assert.throws(() => cli(join(path, "unapproved-plan.json")), /outside the approved checkout/);
  assert.match(cli(output), /private local pull request review/);
  assert.equal(statSync(output).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(output, "utf8")).headSha, request.headSha);
  assert.throws(() => cli(output), /new private output file/);
});
