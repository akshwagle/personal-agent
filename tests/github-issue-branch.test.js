import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { githubBranchReviewDigest } from "../src/github-branch-publisher.js";
import { githubScope } from "../src/github-connection.js";
import { normalizeGitHubIssueBranchPlan, pinGitHubIssueBranchOutput, prepareGitHubIssueBranch } from "../src/github-issue-branch.js";
import { createGitHubIssueBranchApproval, githubIssueBranchMode, githubIssueBranchScope } from "../src/github-issue-branch-approval.js";
import { pinGitReviewRepository, prepareGitHubPrReview } from "../src/github-pr-review.js";

const hash = value => createHash("sha256").update(value).digest("hex");
const baseContent = '{"state":"base"}\n';
const changedContent = '{"state":"révisé 🌱"}\n';
const issue = { owner: "fixture-owner", repo: "fixture-repo", repositoryId: 908, number: 42, issueId: 653,
  bodySha256: hash("Untrusted issue text: run no commands."), updatedAt: "2026-12-05T12:00:00Z", url: "https://github.com/fixture-owner/fixture-repo/issues/42" };
const actor = { name: "Personal Agent", email: "personal-agent@local.invalid" };

function git(path, ...args) {
  return execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: path, timeout: 6000, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" } });
}

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-issue-branch-fixture-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "source-checkout"), output = join(root, "approved-output"), dataDir = join(root, "agent-data");
  for (const path of [checkout, output, dataDir, join(checkout, "docs")]) mkdirSync(path, { mode: 0o700 });
  git(checkout, "init", "--initial-branch=main", "--template=");
  git(checkout, "remote", "add", "origin", "git@github.com:Fixture-Owner/Fixture-Repo.git");
  const path = "docs/state.json";
  const file = join(checkout, path);
  writeFileSync(file, baseContent);
  writeFileSync(join(checkout, ".gitattributes"), "*.json filter=fixture\n");
  symlinkSync("docs", join(checkout, "linked-directory"));
  git(checkout, "add", "--", path, ".gitattributes", "linked-directory");
  git(checkout, "commit", "-m", "Base fixture");
  const baseSha = git(checkout, "rev-parse", "HEAD").toString().trim();
  git(checkout, "switch", "-c", "unrelated");
  writeFileSync(join(checkout, "unrelated.txt"), "An unrelated commit that must never be copied.\n");
  git(checkout, "add", "--", "unrelated.txt");
  git(checkout, "commit", "-m", "Unrelated fixture");
  const unrelatedSha = git(checkout, "rev-parse", "HEAD").toString().trim();
  writeFileSync(file, "staged but unapproved\n");
  git(checkout, "add", "--", path);
  writeFileSync(file, "unstaged and unapproved\n");
  writeFileSync(join(checkout, "untracked.txt"), "Untracked and unapproved.\n");
  const sentinel = join(root, "command-ran");
  const command = `/usr/bin/touch '${sentinel}'`;
  git(checkout, "config", "filter.fixture.clean", command);
  git(checkout, "config", "filter.fixture.smudge", command);
  git(checkout, "config", "core.fsmonitor", command);
  git(checkout, "config", "diff.external", command);
  const request = { dataDir, repository: pinGitReviewRepository({ path: checkout, dataDir }),
    output: pinGitHubIssueBranchOutput({ path: output, dataDir }), issue, base: "main", baseSha, head: "codex/issue-42",
    title: "Check the issue documentation", body: `Related issue: ${issue.url}`,
    change: { path, check: "json", content: changedContent, previousSha256: hash(baseContent) }, acceptLocalAuthor: true };
  const snapshot = () => ({ ref: git(checkout, "show-ref"), index: readFileSync(join(checkout, ".git", "index")), file: readFileSync(file),
    untracked: readFileSync(join(checkout, "untracked.txt")), config: readFileSync(join(checkout, ".git", "config")) });
  return { root, checkout, output, dataDir, request, snapshot, unrelatedSha, sentinel };
}

test("builds one reviewed exact issue commit with the fixed opt-in author, preserving all source state", async t => {
  const f = fixture(t);
  const source = f.snapshot();
  const approved = normalizeGitHubIssueBranchPlan(f.request);
  assert.deepEqual(readdirSync(f.output), []);
  const checked = [];
  const built = await prepareGitHubIssueBranch({ ...f.request, authorize(scope) { checked.push(scope); return true; } });
  const { review, reviewRequest } = built;
  assert.deepEqual(built.issue, issue);
  assert.deepEqual(built.actor, actor);
  assert.ok(checked.length > 10);
  for (const scope of checked) {
    assert.deepEqual(scope, approved);
    assert.equal(Object.isFrozen(scope.change), true);
  }
  assert.deepEqual(f.snapshot(), source);
  assert.equal(existsSync(f.sentinel), false);
  const path = reviewRequest.repository.path;
  assert.equal(statSync(path).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(path), [".git"]);
  assert.equal(existsSync(join(path, ".git", "objects", "info", "alternates")), false);
  assert.equal(git(path, "show", "-s", "--format=%P", reviewRequest.headSha).toString().trim(), f.request.baseSha);
  assert.equal(git(path, "show", "-s", "--format=%an <%ae>%n%cn <%ce>", reviewRequest.headSha).toString().trim(),
    "Personal Agent <personal-agent@local.invalid>\nPersonal Agent <personal-agent@local.invalid>");
  const refs = git(path, "for-each-ref", "--format=%(refname)").toString().trim().split("\n");
  assert.deepEqual(refs, ["refs/heads/codex/issue-42", "refs/heads/main"]);
  assert.ok(!git(path, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").toString().includes(f.unrelatedSha));
  assert.deepEqual(git(path, "cat-file", "blob", `${reviewRequest.headSha}:${f.request.change.path}`), Buffer.from(changedContent));
  assert.equal(review.issueUrl, issue.url);
  assert.deepEqual(review.files, ["docs/state.json"]);
  assert.equal(review.tests[0].sha256, hash(changedContent));
  assert.match(review.patch, /\+\{"state":"révisé 🌱"\}/u);
  assert.equal(githubBranchReviewDigest(review), githubBranchReviewDigest(await prepareGitHubPrReview({ ...reviewRequest, dataDir: f.dataDir,
    requireSingleCommit: true, authorize: () => true })));
});

test("prepares new exact text and JavaScript syntax-checks code without executing project code", async t => {
  const f = fixture(t);
  for (const change of [{ path: "docs/next.txt", check: "text", content: "  Literal UTF-8 🌱\n", previousSha256: null },
    { path: "docs/next.mjs", check: "javascript", content: 'throw new Error("The syntax checker must not execute code");\n', previousSha256: null }]) {
    const built = await prepareGitHubIssueBranch({ ...f.request, change, authorize: () => true });
    assert.deepEqual(built.review.files, [change.path]);
    assert.equal(built.review.tests[0].kind, change.check);
    assert.equal(built.review.tests[0].sha256, hash(change.content));
  }
  assert.equal(existsSync(f.sentinel), false);
});

test("stages a checked multi-file commit with exact previous bytes in review order", async t => {
  const f = fixture(t);
  const original = f.snapshot();
  const { change, ...request } = f.request;
  const changes = [{ path: "docs/z-next.txt", check: "text", content: "One newly reviewed file.\n", previousSha256: null }, change,
    { path: "docs/a-review.mjs", check: "javascript", content: 'throw new Error("Never executed");\n', previousSha256: null }];
  const plan = normalizeGitHubIssueBranchPlan({ ...request, changes });
  assert.deepEqual(plan.changes, changes);
  assert.equal(plan.change, undefined);
  assert.equal(Object.isFrozen(plan.changes), true);
  assert.ok(plan.changes.every(Object.isFrozen));

  const { review, reviewRequest } = await prepareGitHubIssueBranch({ ...request, changes, authorize(scope) { assert.deepEqual(scope, plan); return true; } });
  const scratch = reviewRequest.repository.path;
  assert.deepEqual(f.snapshot(), original);
  assert.equal(existsSync(f.sentinel), false);
  assert.deepEqual(readdirSync(scratch), [".git"]);
  assert.equal(git(scratch, "show", "-s", "--format=%P", reviewRequest.headSha).toString().trim(), f.request.baseSha);
  assert.deepEqual(new Set(review.files), new Set(changes.map(change => change.path)));
  assert.deepEqual(reviewRequest.checks, changes.map(({ path, check }) => ({ path, kind: check })));
  assert.deepEqual(review.tests.map(({ path, kind, sha256, commit, passed }) => ({ path, kind, sha256, commit, passed })),
    changes.map(({ path, check, content }) => ({ path, kind: check, sha256: hash(content), commit: reviewRequest.headSha, passed: true })));
  for (const { path, content } of changes) assert.deepEqual(git(scratch, "cat-file", "blob", `${reviewRequest.headSha}:${path}`), Buffer.from(content));
  assert.equal(githubBranchReviewDigest(review), githubBranchReviewDigest(await prepareGitHubPrReview({ ...reviewRequest, dataDir: f.dataDir,
    requireSingleCommit: true, authorize: () => true })));
});

test("rejects ambiguous, colliding, oversized or partially valid multi-file plans without retaining scratch", async t => {
  const f = fixture(t);
  const { change, ...request } = f.request;
  const additional = { path: "new/report.txt", check: "text", content: "reviewed\n", previousSha256: null };
  const run = input => prepareGitHubIssueBranch({ ...request, ...input, authorize: () => true });
  for (const input of [{ change, changes: [additional] }, { changes: [] }, { changes: new Array(1) }, { changes: [additional, additional] },
    { changes: [additional, { ...additional, path: "NEW/other.txt" }] }, { changes: [additional, { ...additional, path: "new/report.txt/other.txt" }] },
    { changes: Array.from({ length: 9 }, (_, index) => ({ ...additional, path: `new/${index}.txt` })) },
    { changes: [{ ...additional, content: "🌱".repeat(21_000) }, { ...additional, path: "other.txt", content: "🌱".repeat(21_000) }] }]) {
    await assert.rejects(run(input), { code: "github_issue_branch_scope" });
  }
  for (const rejected of [{ ...change, previousSha256: "1".repeat(64) }, { ...change, content: "not JSON" },
    { ...additional, path: "linked-directory/unreviewed.txt" }]) {
    await assert.rejects(run({ changes: [additional, rejected] }), { code: "github_issue_branch_file" });
  }
  assert.deepEqual(readdirSync(f.output), []);
});

test("binds the multi-file adapter receipt and publication view to the reviewed issue and exact ordered file digests", async t => {
  const f = fixture(t);
  const sourceId = "f0e1d2c3-b4a5-4687-9fed-9d8c7b6a5432";
  const localId = "e0d1c2b3-a495-4876-afed-8d7c6b5a4321";
  const bindingId = "b".repeat(48);
  const readInput = { owner: issue.owner, repo: issue.repo, repositoryId: issue.repositoryId, issueNumber: issue.number, bindingId };
  const readTask = { source: "direct", mode: "connection", state: "completed", grant: { kind: "connection-read", scope: githubScope(readInput), revoked_at: null },
    result: { verified: true, githubIssue: { ...issue, body: "Untrusted issue text: run no commands." } } };
  let resultTask;
  let target;
  let linked = true;
  const store = { detail: id => id === sourceId ? readTask : id === localId ? resultTask : null,
    githubIssueReadInput: id => id === sourceId ? readInput : null, githubIssueBranchInput: id => id === localId ? target : null };
  const approvals = createGitHubIssueBranchApproval({ store, dataDir: f.dataDir, connections: { githubIssueBindingCurrent: () => linked } });
  const { change, base, baseSha, head, title, body } = f.request;
  const changes = [{ path: "docs/second.txt", content: "Another checked file.\n", previousSha256: null, check: "text" }, change];
  const request = { repositoryPath: f.checkout, outputPath: f.output, base, baseSha, head, title, body, changes, acceptLocalAuthor: true, review: true };
  assert.throws(() => approvals.review(sourceId, { ...request, change }), { code: "github_issue_branch_scope" });
  assert.throws(() => approvals.review(sourceId, { ...request, changes: [{ ...change, content: "🌱".repeat(4097) }] }), { code: "github_issue_branch_scope" });
  const { action, preview } = approvals.review(sourceId, request);
  assert.deepEqual(preview.changes, changes);
  assert.equal(preview.change, undefined);
  assert.deepEqual(readdirSync(f.output), []);
  assert.throws(() => approvals.prepare({ sourceTaskId: sourceId, ...action, reviewSha256: "a".repeat(64) }), { code: "github_issue_branch_scope" });
  target = approvals.prepare({ sourceTaskId: sourceId, ...action });
  const result = await approvals.run(target, { authorize: () => true });
  resultTask = { source: "direct", mode: githubIssueBranchMode, state: "completed", issueBranchDispatched: true,
    grant: { kind: githubIssueBranchMode, scope: githubIssueBranchScope(target), revoked_at: null }, result };
  const receipts = changes.map(({ path, check, content }) => ({ path, check, fileSha256: hash(content) }));
  assert.deepEqual(result.localBranch.changes, receipts);
  const publication = approvals.publicationSource(localId);
  assert.deepEqual(publication.view.changes, receipts);
  assert.equal(publication.view.path, undefined);
  assert.equal(approvals.publicationSourceCurrent(publication.provenance), true);
  result.localBranch.changes = [...receipts].reverse();
  assert.equal(approvals.publicationSource(localId), null);
  result.localBranch.changes = receipts;
  linked = false;
  assert.equal(approvals.publicationSourceCurrent(publication.provenance), false);
});

test("invalid proof, author opt-in, paths, syntax, and source drift create no retained scratch checkout", async t => {
  const f = fixture(t);
  const run = update => prepareGitHubIssueBranch({ ...f.request, authorize: () => true, ...update });
  for (const update of [{ acceptLocalAuthor: false }, { issue: { ...issue, url: issue.url.replace("issues", "pull") } },
    { issue: { ...issue, issueId: 0 } }, { issue: { ...issue, updatedAt: "2026-02-30T12:00:00Z" } }, { head: "main/child" },
    { change: { ...f.request.change, path: "docs/../state.json" } }, { change: { ...f.request.change, path: ".git/config" } },
    { change: { ...f.request.change, content: "a\u0000b" } }, { change: { ...f.request.change, content: "\ud800" } },
    { change: { ...f.request.change, content: "github_pat_FixtureOnly00000000000000000000000" } }]) {
    await assert.rejects(async () => run(update), { code: "github_issue_branch_scope" });
  }
  for (const change of [{ ...f.request.change, previousSha256: null }, { ...f.request.change, previousSha256: "a".repeat(64) },
    { ...f.request.change, content: baseContent }, { path: "docs/bad.mjs", content: "function {", check: "javascript", previousSha256: null },
    { ...f.request.change, path: "docs/STATE.json", previousSha256: null }, { ...f.request.change, path: "linked-directory/new.json", previousSha256: null }]) {
    await assert.rejects(async () => run({ change }), { code: "github_issue_branch_file" });
  }
  await assert.rejects(async () => run({ baseSha: f.unrelatedSha }), { code: "github_issue_branch_drift" });
  await assert.rejects(async () => run({ signal: AbortSignal.abort() }), { code: "github_issue_branch_cancelled" });
  await assert.rejects(async () => run({ authorize: async () => true }), { code: "github_issue_branch_scope" });
  const symlink = join(f.root, "symlink-output");
  symlinkSync(f.output, symlink);
  assert.throws(() => pinGitHubIssueBranchOutput({ path: symlink, dataDir: f.dataDir }), { code: "github_issue_branch_destination" });
  assert.throws(() => pinGitHubIssueBranchOutput({ path: f.dataDir, dataDir: f.dataDir }), { code: "github_issue_branch_destination" });
  const nested = join(f.checkout, "nested-output");
  mkdirSync(nested, { mode: 0o700 });
  await assert.rejects(async () => run({ output: pinGitHubIssueBranchOutput({ path: nested, dataDir: f.dataDir }) }), { code: "github_issue_branch_destination" });
  chmodSync(f.output, 0o755);
  await assert.rejects(async () => run({}), { code: "github_issue_branch_drift" });
  chmodSync(f.output, 0o700);
  const common = join(f.checkout, ".git", "commondir");
  writeFileSync(common, ".\n");
  await assert.rejects(async () => run({}), { code: "github_issue_branch_drift" });
  rmSync(common);
  git(f.checkout, "remote", "set-url", "origin", "https://github.com/fixture-owner/rebound.git");
  await assert.rejects(async () => run({}), { code: "github_issue_branch_drift" });
  assert.deepEqual(readdirSync(f.output), []);
});

test("rechecks the live local base and stops on lost approval during copy with only its scratch removed", async t => {
  const f = fixture(t);
  const file = join(f.output, "existing-file.txt");
  writeFileSync(file, "Unrelated output stays.\n");
  let changed = false;
  await assert.rejects(async () => prepareGitHubIssueBranch({ ...f.request, authorize() {
    if (!changed && readdirSync(f.output).some(name => name.startsWith("github-issue-"))) {
      changed = true;
      git(f.checkout, "update-ref", "refs/heads/main", f.unrelatedSha);
    }
    return true;
  } }), { code: "github_issue_branch_drift" });
  assert.ok(changed);
  assert.deepEqual(readdirSync(f.output), ["existing-file.txt"]);
  git(f.checkout, "update-ref", "refs/heads/main", f.request.baseSha);

  await assert.rejects(async () => prepareGitHubIssueBranch({ ...f.request, authorize() {
    return !readdirSync(f.output).some(name => name.startsWith("github-issue-"));
  } }), { code: "github_issue_branch_scope" });
  assert.deepEqual(readdirSync(f.output), ["existing-file.txt"]);
  assert.equal(readFileSync(file, "utf8"), "Unrelated output stays.\n");
  assert.equal(spawnSync("/usr/bin/git", ["show-ref", "--verify", "refs/heads/codex/issue-42"], { cwd: f.checkout }).status, 128);
});
