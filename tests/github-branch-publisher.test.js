import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGitHubBranchPublisher, githubBranchReviewDigest } from "../src/github-branch-publisher.js";
import { pinGitReviewRepository, prepareGitHubPrReview } from "../src/github-pr-review.js";

const approvalId = "a".repeat(48);
const identity = { bindingId: "b".repeat(48), owner: "fixture-owner", repo: "fixture-repo", repositoryId: 23,
  login: "reviewer", userId: 42, visibility: "private" };
const branch = "approved/issue-9";
const ref = `refs/heads/${branch}`;

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-branch-publish-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "checkout");
  const remote = join(root, "remote.git");
  const dataDir = join(root, "data");
  mkdirSync(path, { mode: 0o700 });

  function run(cwd, args) {
    return spawnSync("/usr/bin/git", ["--no-pager", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", timeout: 6000, maxBuffer: 40_000, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
        GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0" } });
  }
  function git(cwd, ...args) {
    const result = run(cwd, args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  git(path, "init", "--initial-branch=main");
  git(root, "init", "--bare", "--initial-branch=main", remote);
  git(path, "remote", "add", "origin", `git@github.com:${identity.owner}/${identity.repo}.git`);
  const file = join(path, "config.json");
  writeFileSync(file, '{"approved":false}\n');
  git(path, "add", "config.json");
  git(path, "commit", "-m", "Fixture base");
  const baseSha = git(path, "rev-parse", "HEAD");
  git(path, "push", "--no-verify", "--", remote, `${baseSha}:refs/heads/main`);
  const head = "local/issue-9";
  git(path, "switch", "-c", head);
  writeFileSync(file, '{"approved":true}\n');
  git(path, "add", "config.json");
  git(path, "commit", "-m", "Reviewed change");
  const headSha = git(path, "rev-parse", "HEAD");
  writeFileSync(file, '{"staged":true}\n');
  git(path, "add", "config.json");
  writeFileSync(file, '{"unstaged":true}\n');
  const localOnly = join(path, "local.txt");
  writeFileSync(localOnly, "Private untracked data.\n");
  const snapshot = () => ({ head: git(path, "symbolic-ref", "HEAD"), refs: git(path, "show-ref"),
    index: readFileSync(join(path, ".git", "index")), config: readFileSync(join(path, ".git", "config")),
    file: readFileSync(file), localOnly: readFileSync(localOnly) });

  const repository = pinGitReviewRepository({ dataDir, path });
  const reviewRequest = { repository, owner: identity.owner, repo: identity.repo, issueNumber: 9, base: "main", baseSha, head, headSha,
    title: "Issue 9 fixture", body: "Changes the reviewed project flag.",
    checks: [{ path: "config.json", kind: "json-value", key: "approved", expected: true }] };
  const review = await prepareGitHubPrReview({ ...reviewRequest, dataDir, authorize: () => true });
  const grant = { kind: "github-branch-publish", approvalId, ...identity, branch, reviewRequest, reviewSha256: githubBranchReviewDigest(review) };
  const dispatches = [];
  const calls = [];
  function checkIdentity(input) {
    for (const key of Object.keys(identity)) assert.equal(input[key], identity[key]);
  }
  const transport = {
    async lookup(input) {
      checkIdentity(input);
      assert.ok([ref, "refs/heads/main"].includes(input.ref));
      calls.push(input.ref === ref ? "lookup" : "lookup-base");
      const result = run(path, ["ls-remote", "--refs", "--exit-code", "--", remote, input.ref]);
      const item = /^([a-f0-9]{40})\t([^\n]+)\n$/.exec(result.stdout);
      if (result.status === 2 && !result.stdout) return { ...identity, ref: input.ref, sha: null };
      assert.equal(result.status, 0, result.stderr);
      assert.equal(item?.[2], input.ref);
      return { ...identity, ref: input.ref, sha: item[1] };
    },
    async create(input) {
      checkIdentity(input);
      assert.equal(input.ref, ref);
      if (!input.begin()) throw Object.assign(new Error("Dispatch denied"), { code: "github_git_scope" });
      calls.push("create");
      assert.equal(dispatches.length, 1);
      assert.equal(input.sha, headSha);
      assert.deepEqual(input.repository, repository);
      assert.equal(input.expectedSha, null);
      const output = git(path, "push", "--porcelain", "--no-verify", "--no-follow-tags", "--no-signed", "--recurse-submodules=no",
        "--atomic", `--force-with-lease=${ref}:`, "--", remote, `${headSha}:${ref}`);
      assert.ok(output.split("\n").some(line => line.startsWith(`*\t${headSha}:${ref}\t`)), output);
      return { ...identity, ref, sha: headSha, created: true };
    },
  };
  function begin(plan) {
    calls.push("begin");
    if (dispatches.length) return false;
    dispatches.push(plan);
    return true;
  }
  const publisher = (properties = {}) => createGitHubBranchPublisher({ dataDir, transport, readGrant: id => id === approvalId && grant, ...properties });
  return { dataDir, path, remote, git, snapshot, grant, review, publisher, begin, calls, transport, baseSha, headSha };
}

test("exclusive publication transfers the reviewed commit to one new ref and preserves a dirty checkout", async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  const result = await f.publisher().publish({ approvalId, begin: f.begin });
  assert.deepEqual(result, { status: "published", owner: identity.owner, repo: identity.repo, repositoryId: identity.repositoryId,
    ref, sha: f.headSha, url: `https://github.com/${identity.owner}/${identity.repo}/tree/${branch}`,
    commitUrl: `https://github.com/${identity.owner}/${identity.repo}/commit/${f.headSha}`,
    reviewedCompareUrl: `https://github.com/${identity.owner}/${identity.repo}/compare/${f.baseSha}...${f.headSha}` });
  assert.equal(f.git(f.remote, "show", `${ref}:config.json`), '{"approved":true}');
  assert.equal(f.git(f.remote, "show-ref"), `${f.headSha} ${ref}\n${f.baseSha} refs/heads/main`);
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.calls, ["lookup", "lookup-base", "lookup-base", "begin", "create", "lookup"]);
});

test("the read-only transport never enters branch publication and can still reconcile", async t => {
  const f = await fixture(t);
  const publisher = f.publisher({ transport: { ...f.transport, writeAvailable: false, async create() {
    assert.fail("A read-only transport cannot create a branch");
  } } });
  await assert.rejects(publisher.publish({ approvalId, begin() { assert.fail("A read-only transport cannot begin a write"); } }), {
    code: "github_publish_write_unavailable",
  });
  assert.deepEqual(f.calls, []);
  assert.equal((await publisher.reconcile({ approvalId })).status, "unknown");
  assert.deepEqual(f.calls, ["lookup"]);
});

test("an existing branch is denied before dispatch even if it already points at the reviewed SHA", async t => {
  const f = await fixture(t);
  const publisher = f.publisher();
  await publisher.publish({ approvalId, begin: f.begin });
  f.calls.length = 0;
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_conflict" });
  assert.deepEqual(f.calls, ["lookup"]);
  assert.equal(f.git(f.remote, "rev-parse", ref), f.headSha);
});

test("Git refuses to overwrite a branch created between lookup and dispatch", async t => {
  const f = await fixture(t);
  const publisher = f.publisher({ transport: { ...f.transport, async create(input) {
    f.git(f.remote, "update-ref", ref, f.baseSha);
    return f.transport.create(input);
  } } });
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_unknown" });
  const reconciled = await publisher.reconcile({ approvalId });
  assert.equal(reconciled.status, "conflict");
  assert.equal(reconciled.observedSha, f.baseSha);
  assert.equal(f.git(f.remote, "rev-parse", ref), f.baseSha);
  assert.deepEqual(f.calls, ["lookup", "lookup-base", "lookup-base", "begin", "create", "lookup"]);
});

test("a lost result is reconciled by an exact read and never triggers another mutation", async t => {
  const f = await fixture(t);
  const publisher = f.publisher({ transport: { ...f.transport, async create(input) {
    await f.transport.create(input);
    throw new Error("Connection dropped after Git received the ref.");
  } } });
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_unknown" });
  const reconciled = await publisher.reconcile({ approvalId });
  assert.equal(reconciled.status, "observed");
  assert.equal(reconciled.observedSha, f.headSha);
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_conflict" });
  assert.deepEqual(f.calls, ["lookup", "lookup-base", "lookup-base", "begin", "create", "lookup", "lookup"]);
});

test("uncertain absence stays unknown and a recorded dispatch cannot replay", async t => {
  const f = await fixture(t);
  const publisher = f.publisher({ transport: { ...f.transport, async create(input) {
    if (!input.begin()) throw Object.assign(new Error("Dispatch denied"), { code: "github_git_scope" });
    f.calls.push("create");
    throw new Error("Uncertain failure.");
  } } });
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_unknown" });
  assert.equal((await publisher.reconcile({ approvalId })).status, "unknown");
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_scope" });
  assert.deepEqual(f.calls, ["lookup", "lookup-base", "lookup-base", "begin", "create", "lookup", "lookup", "lookup-base", "lookup-base", "begin"]);
  assert.equal(f.git(f.remote, "show-ref"), `${f.baseSha} refs/heads/main`);
});

test("invalid evidence, checkout drift and revoked grants stop before mutation", async t => {
  const f = await fixture(t);
  const publisher = f.publisher();
  assert.throws(() => githubBranchReviewDigest({ ...f.review, patch: f.review.patch + "changed" }), { code: "github_publish_scope" });
  assert.throws(() => githubBranchReviewDigest({ ...f.review, title: "Different visible title" }), { code: "github_publish_scope" });
  const digest = f.grant.reviewSha256;
  f.grant.reviewSha256 = "e".repeat(64);
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_drift" });
  f.grant.reviewSha256 = digest;
  const revoked = f.publisher({ transport: { ...f.transport, async lookup(input) {
    const found = await f.transport.lookup(input);
    f.grant.userId++;
    return found;
  } } });
  await assert.rejects(revoked.publish({ approvalId, begin: f.begin }), { code: "github_publish_scope" });
  f.grant.userId = identity.userId;
  f.git(f.path, "update-ref", `refs/heads/${f.grant.reviewRequest.head}`, f.baseSha);
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_drift" });
  assert.deepEqual(f.calls, ["lookup", "lookup-base", "lookup", "lookup", "lookup-base"]);
});

test("a local-only base or extra history outside the displayed patch cannot be published", async t => {
  const f = await fixture(t);
  const publisher = f.publisher();
  f.git(f.remote, "update-ref", "-d", "refs/heads/main");
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_base" });
  f.git(f.remote, "update-ref", "refs/heads/main", f.baseSha);
  f.git(f.path, "commit", "-m", "Undisplayed intermediate change");
  writeFileSync(join(f.path, "config.json"), '{"approved":true}\n');
  f.git(f.path, "add", "config.json");
  f.git(f.path, "commit", "-m", "Reviewed final state");
  f.grant.reviewRequest.headSha = f.git(f.path, "rev-parse", "HEAD");
  const review = await prepareGitHubPrReview({ ...f.grant.reviewRequest, dataDir: f.dataDir, authorize: () => true });
  assert.equal(review.patch, f.review.patch);
  f.grant.reviewSha256 = githubBranchReviewDigest(review);
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_base" });
  assert.deepEqual(f.calls, ["lookup", "lookup-base", "lookup", "lookup-base"]);
});

test("a remote base change after its first observation stops before durable dispatch", async t => {
  const f = await fixture(t);
  let firstBaseLookup = true;
  const publisher = f.publisher({ transport: { ...f.transport, async lookup(input) {
    const observed = await f.transport.lookup(input);
    if (input.ref === "refs/heads/main" && firstBaseLookup) {
      firstBaseLookup = false;
      f.git(f.path, "push", "--no-verify", "--", f.remote, `${f.headSha}:${input.ref}`);
    }
    return observed;
  } } });
  await assert.rejects(publisher.publish({ approvalId, begin: f.begin }), { code: "github_publish_base" });
  assert.deepEqual(f.calls, ["lookup", "lookup-base", "lookup-base"]);
  assert.equal(f.git(f.remote, "show-ref"), `${f.headSha} refs/heads/main`);
});

test("wrong repository observations and unverifiable acknowledgements fail closed", async t => {
  const f = await fixture(t);
  const invalid = f.publisher({ transport: { ...f.transport, async lookup(input) {
    return { ...await f.transport.lookup(input), repositoryId: identity.repositoryId + 1 };
  } } });
  await assert.rejects(invalid.publish({ approvalId, begin: f.begin }), { code: "github_publish_unavailable" });
  const unverifiable = f.publisher({ transport: { ...f.transport, async create(input) {
    return { ...await f.transport.create(input), created: false };
  } } });
  await assert.rejects(unverifiable.publish({ approvalId, begin: f.begin }), { code: "github_publish_unknown" });
  assert.deepEqual(f.calls, ["lookup", "lookup", "lookup-base", "lookup-base", "begin", "create"]);
});
