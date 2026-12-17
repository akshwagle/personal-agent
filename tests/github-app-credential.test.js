import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import { createGitHubAppCredentialBroker, createGitHubChecksAppCredentialBroker, createGitHubIssueAppCredentialBroker,
  createGitHubMergeAppCredentialBroker, createGitHubPullRequestAppCredentialBroker, createGitHubReleaseAppCredentialBroker } from "../src/github-app-credential.js";

const now = Date.parse("2026-12-05T09:00:00Z");
const expiresAt = now + 3_600_000;
const scope = { kind: "github-app-branch-publish", bindingId: "a".repeat(48), appId: 4_000_000_023, appSlug: "fixture-publisher",
  installationId: 4_000_000_043, accountId: 4_000_000_057, accountType: "Organization", owner: "fixture-owner", repo: "fixture-repo",
  repositoryId: 4_000_000_079, visibility: "private" };
const jwt = "fixtureJwtHeader.fixtureJwtBody.fixtureJwtSignature";
const token = `ghs_${scope.appId}_fixtureHeader.fixtureClaims.${"a-bC_".repeat(32)}`;
const apiUrl = "https://api.github.com";
const appPath = "/app";
const installationPath = `/app/installations/${scope.installationId}`;
const tokenPath = `${installationPath}/access_tokens`;
const repoPath = "/installation/repositories?per_page=2";
const permissions = { contents: "write", metadata: "read" };
const pullRequestKind = "github-app-pull-request-create";
const pullRequestPermissions = { pull_requests: "write", contents: "read", metadata: "read" };
const checksKind = "github-app-pr-checks-read";
const checksPermissions = { checks: "read", statuses: "read", pull_requests: "read", metadata: "read" };
const profiles = {
  branch: { create: createGitHubAppCredentialBroker, kind: scope.kind, permissions },
  issue: { create: createGitHubIssueAppCredentialBroker, kind: "github-app-issue-comment", permissions: { issues: "write", metadata: "read" } },
  pullRequests: { create: createGitHubPullRequestAppCredentialBroker, kind: pullRequestKind, permissions: pullRequestPermissions },
  checks: { create: createGitHubChecksAppCredentialBroker, kind: checksKind, permissions: checksPermissions },
  mergeReview: { create: createGitHubMergeAppCredentialBroker, kind: "github-app-pr-merge-read", permissions: { contents: "read", pull_requests: "read", metadata: "read" } },
  releaseReview: { create: args => createGitHubReleaseAppCredentialBroker(args, true), kind: "github-app-draft-release",
    permissions: { contents: "read", metadata: "read" }, installation: permissions },
};
const repository = { id: scope.repositoryId, name: "Fixture-Repo", full_name: "Fixture-Owner/Fixture-Repo", owner: { id: scope.accountId, login: "Fixture-Owner" },
  visibility: scope.visibility, archived: false, disabled: false };

function fixture({ issue = false, pullRequests = false, checks = false, profile = checks ? "checks" : pullRequests ? "pullRequests" : issue ? "issue" : "branch" } = {}) {
  const { create, kind, permissions: allowedPermissions, installation = allowedPermissions } = profiles[profile];
  const grant = { ...scope, kind };
  const responses = {
    [appPath]: { id: scope.appId, slug: scope.appSlug, permissions: { ...installation } },
    [installationPath]: { id: scope.installationId, app_id: scope.appId, app_slug: scope.appSlug, target_id: scope.accountId,
      target_type: scope.accountType, account: { id: scope.accountId, login: "Fixture-Owner" }, repository_selection: "selected",
      suspended_at: null, suspended_by: null, permissions: { ...installation } },
    [tokenPath]: { token, expires_at: new Date(expiresAt).toISOString(), permissions: { ...allowedPermissions }, repository_selection: "selected",
      repositories: [structuredClone(repository)] },
    [repoPath]: { total_count: 1, repositories: [structuredClone(repository)] },
  };
  const state = { grant: { ...grant }, now, allow: true, responses };
  const signRequests = [];
  const requests = [];
  const broker = create({
    now: () => state.now,
    readGrant(id) {
      assert.equal(id, scope.bindingId);
      return state.grant;
    },
    async signJwt(request) {
      signRequests.push(request);
      if (state.signJwt) return state.signJwt(request);
      return jwt;
    },
    async fetcher(url, request) {
      const key = url.pathname + url.search;
      requests.push({ key, request });
      assert.equal(url.origin, apiUrl);
      assert.ok(Object.hasOwn(responses, key));
      assert.equal(request.redirect, "error");
      assert.equal(request.cache, "no-store");
      assert.equal(request.headers["X-GitHub-Api-Version"], "2026-03-10");
      assert.equal(request.headers.Authorization, `Bearer ${key === repoPath ? responses[tokenPath].token : jwt}`);
      assert.equal(request.method, key === tokenPath ? "POST" : "GET");
      if (key !== tokenPath) assert.equal(request.body, undefined);
      if (state.intercept) {
        const response = await state.intercept(key, request);
        if (response) return response;
      }
      return Response.json(responses[key], { status: key === tokenPath ? 201 : 200 });
    },
  });
  const mint = (overrides = {}, options = {}) => broker.mint({ ...grant, ...overrides }, { authorize(value) {
    assert.deepEqual(value, grant);
    assert.ok(Object.isFrozen(value));
    return state.allow;
  }, ...options });
  return { state, signRequests, requests, mint };
}

test("GitHub App broker verifies App and installation, mints one numeric repository and verifies with that token", async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  const credential = await f.mint({}, { signal });
  assert.deepEqual(f.signRequests, [{ appId: scope.appId, signal }]);
  assert.deepEqual(f.requests.map(item => item.key), [appPath, installationPath, tokenPath, repoPath]);
  assert.deepEqual(JSON.parse(f.requests[2].request.body), { repository_ids: [scope.repositoryId], permissions: { contents: "write" } });
  assert.deepEqual(credential, { scope, actor: { type: "github-app", appId: scope.appId, appSlug: scope.appSlug, installationId: scope.installationId },
    expiresAt, permissions });
  assert.equal(credential.token, token);
  assert.equal(Object.getOwnPropertyDescriptor(credential, "token").enumerable, false);
  assert.ok(Object.isFrozen(credential));
  for (const output of [JSON.stringify(credential), inspect(credential)]) {
    assert.equal(output.includes(token), false);
    assert.equal(output.includes(jwt), false);
  }
});

test("issue broker asks only for Issues write on the exact repository, and cross-kind grants never reach signing", async () => {
  const issue = fixture({ issue: true });
  const branch = fixture();
  await assert.rejects(issue.mint({ kind: scope.kind }), { code: "github_app_scope" });
  await assert.rejects(branch.mint({ kind: "github-app-issue-comment" }), { code: "github_app_scope" });
  assert.equal(issue.signRequests.length + branch.signRequests.length, 0);
  issue.state.grant.kind = scope.kind;
  await assert.rejects(issue.mint(), { code: "github_app_scope" });
  assert.equal(issue.signRequests.length, 0);

  issue.state.grant.kind = "github-app-issue-comment";
  delete issue.state.responses[tokenPath].permissions.metadata;
  const minted = await issue.mint();
  assert.deepEqual(issue.requests.map(item => item.key), [appPath, installationPath, tokenPath, repoPath]);
  assert.deepEqual(JSON.parse(issue.requests[2].request.body), { repository_ids: [scope.repositoryId], permissions: { issues: "write" } });
  assert.deepEqual(minted.permissions, { issues: "write", metadata: "read" });
  assert.equal(minted.scope.kind, "github-app-issue-comment");
  assert.equal(minted.token, token);
  assert.equal(JSON.stringify(minted).includes(token), false);
});

test("merge verification and draft release preview only mint read permissions for the selected repository", async () => {
  for (const profile of ["mergeReview", "releaseReview"]) {
    const f = fixture({ profile });
    const granted = profiles[profile].permissions;
    const credential = await f.mint();
    assert.deepEqual(credential.permissions, granted);
    assert.deepEqual(JSON.parse(f.requests[2].request.body), { repository_ids: [scope.repositoryId], permissions: granted });
    const failClosed = fixture({ profile });
    failClosed.state.responses[tokenPath].permissions.contents = "write";
    await assert.rejects(failClosed.mint(), { code: "github_app_permissions" });
  }
});

test("issue broker rejects broader App, installation or token permissions and rebound repository identity", async () => {
  for (const [path, expected] of [[appPath, [appPath]], [installationPath, [appPath, installationPath]],
    [tokenPath, [appPath, installationPath, tokenPath]]]) {
    for (const patch of [{ contents: "read" }, { contents: "write" }, { pull_requests: "write" }, { metadata: "write" }, { issues: "read" }]) {
      const f = fixture({ issue: true });
      Object.assign(f.state.responses[path].permissions, patch);
      await assert.rejects(f.mint(), { code: "github_app_permissions", message: /Issues write/ });
      assert.deepEqual(f.requests.map(item => item.key), expected);
    }
  }
  const changed = fixture({ issue: true });
  changed.state.responses[repoPath].repositories[0].id++;
  await assert.rejects(changed.mint(), { code: "github_app_permissions" });
  assert.deepEqual(changed.requests.map(item => item.key), [appPath, installationPath, tokenPath, repoPath]);
});

test("pull request broker requests exactly three permissions for one repository and rejects other kinds", async () => {
  const pullRequests = fixture({ pullRequests: true });
  await assert.rejects(pullRequests.mint({ kind: scope.kind }), { code: "github_app_scope" });
  await assert.rejects(pullRequests.mint({ kind: "github-app-issue-comment" }), { code: "github_app_scope" });
  assert.deepEqual(pullRequests.signRequests, []);
  for (const other of [fixture(), fixture({ issue: true })]) {
    await assert.rejects(other.mint({ kind: pullRequestKind }), { code: "github_app_scope" });
    assert.deepEqual(other.signRequests, []);
  }
  const minted = await pullRequests.mint();
  assert.deepEqual(pullRequests.requests.map(item => item.key), [appPath, installationPath, tokenPath, repoPath]);
  assert.deepEqual(JSON.parse(pullRequests.requests[2].request.body), { repository_ids: [scope.repositoryId], permissions: pullRequestPermissions });
  assert.equal(minted.scope.kind, pullRequestKind);
  assert.deepEqual(minted.permissions, pullRequestPermissions);
  assert.equal(minted.actor.type, "github-app");
  assert.equal(minted.token, token);
  assert.ok(!JSON.stringify(minted).includes(token));
});

test("pull request broker requires explicit Metadata read and rejects missing, wider or rebound grants", async () => {
  for (const [path, expected] of [[appPath, [appPath]], [installationPath, [appPath, installationPath]],
    [tokenPath, [appPath, installationPath, tokenPath]]]) {
    for (const reported of [{ pull_requests: "write", contents: "read" }, { pull_requests: "write", metadata: "read" },
      { ...pullRequestPermissions, pull_requests: "read" }, { ...pullRequestPermissions, contents: "write" },
      { ...pullRequestPermissions, metadata: "write" }, { ...pullRequestPermissions, issues: "write" },
      { ...pullRequestPermissions, administration: "read" }]) {
      const f = fixture({ pullRequests: true });
      f.state.responses[path].permissions = reported;
      await assert.rejects(f.mint(), { code: "github_app_permissions", message: /Pull requests write, Contents read, and Metadata read/ });
      assert.deepEqual(f.requests.map(item => item.key), expected);
    }
  }
  const rebound = fixture({ pullRequests: true });
  rebound.state.responses[repoPath].repositories[0].id++;
  await assert.rejects(rebound.mint(), { code: "github_app_permissions" });
  assert.deepEqual(rebound.requests.map(item => item.key), [appPath, installationPath, tokenPath, repoPath]);
  const revoked = fixture({ pullRequests: true });
  revoked.state.intercept = path => { if (path === tokenPath) revoked.state.allow = false; };
  await assert.rejects(revoked.mint(), { code: "github_app_scope" });
  assert.deepEqual(revoked.requests.map(item => item.key), [appPath, installationPath, tokenPath]);
});

test("PR checks broker verifies and requests only the four read permissions for one selected repository", async () => {
  const f = fixture({ checks: true });
  for (const other of [profiles.branch, profiles.issue, profiles.pullRequests]) {
    await assert.rejects(f.mint({ kind: other.kind }), { code: "github_app_scope" });
  }
  assert.deepEqual(f.signRequests, []);
  const minted = await f.mint();
  assert.deepEqual(f.requests.map(item => item.key), [appPath, installationPath, tokenPath, repoPath]);
  assert.deepEqual(JSON.parse(f.requests[2].request.body), { repository_ids: [scope.repositoryId], permissions: checksPermissions });
  assert.equal(minted.scope.kind, checksKind);
  assert.deepEqual(minted.permissions, checksPermissions);
  assert.equal(minted.token, token);
  assert.ok(!JSON.stringify(minted).includes(token));
});

test("PR checks broker rejects missing or broadened permissions and an invalidated binding or repository", async () => {
  const stages = [appPath, installationPath, tokenPath];
  for (const [index, path] of stages.entries()) {
    const changes = [{ checks: "write" }, { statuses: "write" }, { pull_requests: "write" }, { metadata: "write" },
      { contents: "read" }, { administration: "read" }, { issues: "read" }];
    const missing = Object.keys(checksPermissions).map(key => ({ ...checksPermissions, [key]: undefined }));
    for (const patch of [...changes, ...missing]) {
      const f = fixture({ checks: true });
      Object.assign(f.state.responses[path].permissions, patch);
      await assert.rejects(f.mint(), { code: "github_app_permissions" });
      assert.deepEqual(f.requests.map(item => item.key), stages.slice(0, index + 1));
    }
  }
  const revoked = fixture({ checks: true });
  revoked.state.intercept = endpoint => { if (endpoint === tokenPath) revoked.state.grant = null; };
  await assert.rejects(revoked.mint(), { code: "github_app_scope" });
  assert.deepEqual(revoked.requests.map(item => item.key), stages);
  const broadened = fixture({ checks: true });
  broadened.state.responses[repoPath].total_count = 2;
  await assert.rejects(broadened.mint(), { code: "github_app_permissions" });
  assert.deepEqual(broadened.requests.map(item => item.key), [...stages, repoPath]);
});

test("opaque installation tokens and omitted implicit metadata succeed with an exact singleton", async () => {
  const f = fixture();
  f.state.responses[tokenPath].token = `ghs_${"z".repeat(36)}`;
  delete f.state.responses[tokenPath].permissions.metadata;
  assert.equal((await f.mint()).token, f.state.responses[tokenPath].token);
});

test("rejects unbound, revoked and invalid local scope before using the signer", async () => {
  for (const overrides of [{ owner: "other" }, { repositoryId: scope.repositoryId + 1 }, { kind: "github-pr" }, { repo: "fixture-repo.git" },
    { appId: 0 }, { installationId: "12" }, { accountType: "Enterprise" }, { allRepositories: true }]) {
    const f = fixture();
    await assert.rejects(f.mint(overrides), { code: "github_app_scope" });
    assert.equal(f.signRequests.length, 0);
    assert.equal(f.requests.length, 0);
  }
  const f = fixture();
  await assert.rejects(f.mint({}, { authorize: async () => true }), { code: "github_app_scope" });
  f.state.grant = null;
  await assert.rejects(f.mint(), { code: "github_app_scope" });
  assert.equal(f.signRequests.length, 0);
});

test("provider App and selected installation identity must agree before it can mint", async () => {
  for (const [endpoint, field, value, code] of [
    [appPath, "id", scope.appId + 1, "github_app_identity"],
    [appPath, "slug", "different-app", "github_app_identity"],
    [appPath, "permissions", { ...permissions, workflows: "write" }, "github_app_permissions"],
    [installationPath, "id", scope.installationId + 1, "github_app_identity"],
    [installationPath, "app_id", scope.appId + 1, "github_app_identity"],
    [installationPath, "app_slug", "different-app", "github_app_identity"],
    [installationPath, "target_id", scope.accountId + 1, "github_app_identity"],
    [installationPath, "target_type", "User", "github_app_identity"],
    [installationPath, "account", { id: scope.accountId, login: "different-owner" }, "github_app_identity"],
    [installationPath, "repository_selection", "all", "github_app_identity"],
    [installationPath, "suspended_at", "2026-12-05T00:00:00Z", "github_app_identity"],
    [installationPath, "permissions", { contents: "read", metadata: "read" }, "github_app_permissions"],
    [installationPath, "permissions", { ...permissions, pull_requests: "write" }, "github_app_permissions"],
  ]) {
    const f = fixture();
    f.state.responses[endpoint][field] = value;
    await assert.rejects(f.mint(), { code });
    assert.deepEqual(f.requests.map(item => item.key), endpoint === appPath ? [appPath] : [appPath, installationPath]);
  }
});

test("mint must confirm exact Contents permissions, active single repository and bounded expiry before token use", async () => {
  for (const patch of [
    { token: `github_pat_${"a".repeat(36)}` }, { token: "ghs_thing\r\nadded" }, { repository_selection: "all" }, { expires_at: "never" },
    { expires_at: new Date(now).toISOString() }, { expires_at: new Date(now + 7_200_000).toISOString() },
    { permissions: { contents: "read" } }, { permissions: { ...permissions, metadata: "write" } }, { permissions: { ...permissions, issues: "read" } },
    { repositories: undefined }, { repositories: [] }, { repositories: [repository, { ...repository, id: repository.id + 1 }] },
    { repositories: [{ ...repository, id: repository.id + 1 }] }, { repositories: [{ ...repository, visibility: "public" }] },
    { repositories: [{ ...repository, archived: true }] }, { repositories: [{ ...repository, disabled: true }] },
  ]) {
    const f = fixture();
    Object.assign(f.state.responses[tokenPath], patch);
    await assert.rejects(f.mint(), { code: "github_app_permissions" });
    assert.deepEqual(f.requests.map(item => item.key), [appPath, installationPath, tokenPath]);
  }
});

test("same token's repository readback must contain one exact repository with no next page", async () => {
  for (const readback of [{ total_count: 2, repositories: [repository] }, { total_count: 1, repositories: [repository, repository] },
    { total_count: 1, repositories: [{ ...repository, id: repository.id + 1 }] },
    { total_count: 1, repositories: [{ ...repository, owner: { ...repository.owner, id: scope.accountId + 1 } }] },
    { total_count: 1, repositories: [{ ...repository, full_name: "fixture-owner/replacement" }] }]) {
    const f = fixture();
    f.state.responses[repoPath] = readback;
    await assert.rejects(f.mint(), { code: "github_app_permissions" });
    assert.equal(f.requests.length, 4);
  }
  const f = fixture();
  f.state.intercept = endpoint => endpoint === repoPath && Response.json(f.state.responses[repoPath], {
    headers: { link: `<${apiUrl}/installation/repositories?page=2>; rel="next"` },
  });
  await assert.rejects(f.mint(), { code: "github_app_unavailable" });

  const late = fixture();
  late.state.intercept = endpoint => { if (endpoint === repoPath) late.state.now = expiresAt; };
  await assert.rejects(late.mint(), { code: "github_app_permissions" });
});

test("cancellation or revocation after signing, before mint or after mint stops further calls and release", async () => {
  const early = fixture();
  await assert.rejects(early.mint({}, { signal: AbortSignal.abort() }), { code: "github_app_cancelled" });
  assert.equal(early.signRequests.length, 0);
  const afterSigner = fixture();
  const signing = new AbortController();
  afterSigner.state.signJwt = () => { signing.abort(); return jwt; };
  await assert.rejects(afterSigner.mint({}, { signal: signing.signal }), { code: "github_app_cancelled" });
  assert.equal(afterSigner.requests.length, 0);
  for (const [path, expected] of [[installationPath, [appPath, installationPath]], [tokenPath, [appPath, installationPath, tokenPath]],
    [repoPath, [appPath, installationPath, tokenPath, repoPath]]]) {
    const f = fixture();
    f.state.intercept = endpoint => { if (endpoint === path) f.state.grant = null; };
    await assert.rejects(f.mint(), { code: "github_app_scope" });
    assert.deepEqual(f.requests.map(item => item.key), expected);
  }
  const lateConsent = fixture();
  lateConsent.state.intercept = endpoint => { if (endpoint === installationPath) lateConsent.state.allow = false; };
  await assert.rejects(lateConsent.mint(), { code: "github_app_scope" });
  assert.equal(lateConsent.requests.length, 2);
  const lateSignal = new AbortController();
  const lateFetch = fixture();
  lateFetch.state.intercept = endpoint => { if (endpoint === repoPath) lateSignal.abort(); };
  await assert.rejects(lateFetch.mint({}, { signal: lateSignal.signal }), { code: "github_app_cancelled" });
});

test("redirects, malformed replies and signer or HTTP failures expose no credentials and do not retry", async () => {
  for (const responder of [
    () => Response.redirect("https://example.invalid/wrong"),
    () => Object.defineProperty(Response.json({}), "url", { value: "https://example.invalid/wrong" }),
    () => Object.defineProperty(Response.json({}), "redirected", { value: true }),
    () => new Response("Bad JSON", { headers: { "content-type": "application/json" } }),
    () => Response.json({ payload: "a".repeat(65_537) }),
    () => { throw new Error(`Unexpected ${jwt} ${token}`); },
  ]) {
    const f = fixture();
    f.state.intercept = responder;
    await assert.rejects(f.mint(), error => error.code === "github_app_unavailable" && !error.message.includes(jwt) && !error.message.includes(token) && !error.cause);
    assert.equal(f.requests.length, 1);
  }
  const f = fixture();
  f.state.signJwt = () => { throw new Error(`Signer error ${jwt}`); };
  await assert.rejects(f.mint(), error => error.code === "github_app_unavailable" && !error.message.includes(jwt) && !error.cause);
  assert.equal(f.requests.length, 0);
});
