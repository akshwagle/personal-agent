import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { githubBranchReviewDigest } from "../src/github-branch-publisher.js";
import { pinGitHubIssueBranchOutput, prepareGitHubIssueBranch } from "../src/github-issue-branch.js";
import { createGitHubPublication, githubPublicationOperation, githubPublicationView } from "../src/github-publication.js";
import { pinGitReviewRepository } from "../src/github-pr-review.js";

const identity = { bindingId: "b".repeat(48), owner: "fixture-owner", repo: "fixture-repo", repositoryId: 567,
  login: "fixture-reader", userId: 123, visibility: "private" };
const { owner, repo, repositoryId, visibility } = identity;
const app = { owner, repo, repositoryId, visibility, status: "connected", bindingId: "f".repeat(48), appId: 24,
  appSlug: "fixture-branch-app", installationId: 29 };
const number = 24;
const issue = { owner, repo, repositoryId, issueId: 790, number, url: `https://github.com/${owner}/${repo}/issues/${number}`,
  bodySha256: createHash("sha256").update("Synthetic issue body").digest("hex"), updatedAt: "2026-12-05T13:00:00Z" };
const provenance = { localTaskId: "6f7346e1-2d72-4fb1-8c99-abd9fdd04137", issueTaskId: "60e71b0d-6b2b-4661-a995-c277a83b3b85",
  issueId: issue.issueId, issueNumber: number, issueUrl: issue.url, issueBodySha256: issue.bodySha256, repositoryId, readBindingId: identity.bindingId };
const { readBindingId, ...publicSource } = provenance;
const branch = "codex/issue-24";
const ref = `refs/heads/${branch}`;

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-publication-provenance-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "agent-data"), path = join(root, "checkout"), output = join(root, "builds");
  for (const directory of [dataDir, path, output]) mkdirSync(directory, { mode: 0o700 });
  const git = (...args) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", ...args], { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" } }).trim();
  git("init", "--initial-branch=main", "--template=");
  git("remote", "add", "origin", `https://github.com/${owner}/${repo}.git`);
  writeFileSync(join(path, "original.txt"), "Original fixture.\n");
  git("add", "original.txt");
  git("commit", "-m", "Base fixture");
  const baseSha = git("rev-parse", "HEAD");
  const { reviewRequest, review } = await prepareGitHubIssueBranch({ dataDir, repository: pinGitReviewRepository({ path, dataDir }),
    output: pinGitHubIssueBranchOutput({ path: output, dataDir }), issue, base: "main", baseSha, head: branch, title: `Issue ${number} fixture`,
    body: "Reviewed local change.", change: { path: "revision.txt", content: "A reviewed fixture change.\n", check: "text", previousSha256: null },
    acceptLocalAuthor: true, authorize: () => true });
  const state = { currentApp: app, currentRead: identity, sourceAllowed: true, sourceCalls: [], calls: [], refs: new Map([["refs/heads/main", baseSha]]) };
  const publisher = createGitHubPublication({ dataDir, reader: { publicationBinding: () => state.currentRead }, appAccount: { status: () => state.currentApp },
    sourceCurrent(source) {
      state.sourceCalls.push(source);
      return state.sourceAllowed;
    }, transport: { writeAvailable: true, async lookup({ ref }) {
      state.calls.push(["lookup", ref]);
      state.onLookup?.(ref);
      return { ...identity, ref, sha: state.refs.get(ref) ?? null };
    }, async create({ ref, sha, authorize, begin }) {
      state.calls.push(["create", ref]);
      state.onCreate?.();
      assert.equal(authorize(), true);
      assert.equal(begin(), true);
      state.refs.set(ref, sha);
      state.afterDispatch?.();
      return { ...identity, created: true, ref, sha };
    } } });
  return { publisher, state, reviewRequest, digest: githubBranchReviewDigest(review) };
}

test("an issue-linked publication binds the original local review and projects only safe issue source fields", async t => {
  const { publisher, state, reviewRequest, digest } = await fixture(t);
  const { action, review } = await publisher.review({ reviewRequest, branch }, { provenance, localReviewSha256: digest });
  assert.deepEqual(Object.keys(action), ["operation", "approvalId", "reviewSha256"]);
  assert.deepEqual(review.source, publicSource);
  assert.equal(review.headSha, reviewRequest.headSha);
  assert.ok(state.sourceCalls.length > 2);
  assert.deepEqual(state.calls, []);
  const approved = publisher.prepare(action);
  assert.deepEqual(approved.scope.provenance, provenance);
  assert.equal(Object.isFrozen(approved.scope.provenance), true);
  assert.deepEqual(githubPublicationView(approved).source, publicSource);
  assert.equal(JSON.stringify(review).includes(identity.bindingId), false);
  let dispatch = 0;
  const recorded = [];
  const result = await publisher.execute(approved, { authorize: () => true, begin() { dispatch++; return true; }, recordReceipt: value => recorded.push(value) });
  assert.equal(dispatch, 1);
  assert.deepEqual(recorded, [result]);
  assert.equal(result.receipt.sha, reviewRequest.headSha);
  assert.equal(state.calls.filter(([kind]) => kind === "create").length, 1);
  for (const actual of state.sourceCalls) assert.deepEqual(actual, provenance);
});

test("origin evidence is not accepted from the manual request, and malformed provenance cannot downgrade to manual approval", async t => {
  const { publisher, state, reviewRequest, digest } = await fixture(t);
  const review = (source, localReviewSha256, selectedBranch = branch) => publisher.review({ reviewRequest, branch: selectedBranch },
    { provenance: source, localReviewSha256 });
  for (const changed of [null, { ...provenance, issueId: 0 }, { ...provenance, issueNumber: number + 1 },
    { ...provenance, issueUrl: issue.url.replace("issues", "pull") }, { ...provenance, readBindingId: "a".repeat(48) },
    { ...provenance, repositoryId: repositoryId + 1 }, { ...provenance, issueTaskId: provenance.localTaskId },
    { ...provenance, issueBodySha256: "different" }, { ...provenance, extra: true }]) {
    await assert.rejects(async () => review(changed, digest), { code: "github_publication_source" });
  }
  await assert.rejects(async () => review(undefined, digest), { code: "github_publication_source" });
  await assert.rejects(async () => review(provenance, undefined), { code: "github_publication_source" });
  await assert.rejects(async () => review(provenance, "0".repeat(64)), { code: "github_publication_source" });
  await assert.rejects(async () => review(provenance, digest, "codex/unreviewed-branch"), { code: "github_publication_source" });
  state.sourceAllowed = false;
  await assert.rejects(async () => review(provenance, digest), { code: "github_publication_source" });
  const checks = state.sourceCalls.length;
  const manual = await publisher.review({ reviewRequest, branch: "manual/other-branch", provenance, localReviewSha256: digest });
  assert.equal(manual.action.operation, githubPublicationOperation);
  assert.equal(manual.review.source, undefined);
  assert.equal(githubPublicationView(publisher.prepare(manual.action)).source, undefined);
  assert.equal(state.sourceCalls.length, checks);
  assert.deepEqual(state.calls, []);
});

test("losing the exact source defeats submit, queued execution, and a final guard before durable dispatch", async t => {
  const { publisher, state, reviewRequest, digest } = await fixture(t);
  const { action } = await publisher.review({ reviewRequest, branch }, { provenance, localReviewSha256: digest });
  const approved = publisher.prepare(action);
  const options = { authorize: () => true, begin() { assert.fail("Revoked source must not dispatch"); } };
  state.sourceAllowed = false;
  assert.throws(() => publisher.prepare(action), { code: "github_publication_source" });
  await assert.rejects(publisher.execute(approved, options), { code: "github_publish_scope" });
  assert.deepEqual(state.calls, []);
  state.sourceAllowed = true;
  state.onLookup = () => { state.sourceAllowed = false; };
  await assert.rejects(publisher.execute(approved, options), { code: "github_publish_scope" });
  assert.deepEqual(state.calls, [["lookup", ref]]);
  delete state.onLookup;
  state.sourceAllowed = true;
  state.onCreate = () => { state.sourceAllowed = false; };
  await assert.rejects(publisher.execute(approved, options), { code: "github_publish_scope" });
  assert.equal(state.calls.at(-1)[0], "create");
  assert.equal(state.refs.has(ref), false);
});

test("read-only recovery of a recorded dispatch skips old issue approval and keeps current provider gates", async t => {
  const { publisher, state, reviewRequest, digest } = await fixture(t);
  const { action } = await publisher.review({ reviewRequest, branch }, { provenance, localReviewSha256: digest });
  const approved = publisher.prepare(action);
  state.afterDispatch = () => { state.sourceAllowed = false; };
  let dispatch = 0;
  const options = { authorize: () => true, begin() { dispatch++; return true; } };
  await assert.rejects(publisher.execute(approved, options), { code: "github_publish_unknown" });
  assert.equal(dispatch, 1);
  const checks = state.sourceCalls.length;
  const before = state.calls.length;
  await assert.rejects(publisher.reconcile(approved, { authorize: () => false }), { code: "github_publish_scope" });
  state.currentApp = { status: "setup" };
  await assert.rejects(publisher.reconcile(approved, { authorize: () => true }), { code: "github_publish_scope" });
  state.currentApp = app;
  state.currentRead = { ...identity, bindingId: "a".repeat(48) };
  await assert.rejects(publisher.reconcile(approved, { authorize: () => true }), { code: "github_publish_scope" });
  assert.equal(state.calls.length, before);
  state.currentRead = identity;
  const observed = await publisher.reconcile(approved, { authorize: () => true });
  assert.equal(observed.status, "observed");
  assert.equal(observed.result.receipt.observed, true);
  assert.equal(observed.result.receipt.sha, reviewRequest.headSha);
  assert.equal(state.sourceCalls.length, checks);
  assert.deepEqual(state.calls.slice(before), [["lookup", ref]]);
  assert.equal(dispatch, 1);
});
