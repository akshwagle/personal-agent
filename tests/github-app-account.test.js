import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGitHubAppAccount, createGitHubChecksAppAccount, createGitHubIssueAppAccount, createGitHubPullRequestAppAccount } from "../src/github-app-account.js";

const now = Date.parse("2026-12-05T12:00:00Z");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privatePem = privateKey.export({ format: "pem", type: "pkcs1" });
const identity = { appId: 1_234_567, appSlug: "fixture-publication", installationId: 7_654_321, accountId: 5_678,
  accountType: "Organization", owner: "fixture-owner", repo: "fixture-repository", repositoryId: 9_876_543, visibility: "private" };
const kind = "github-app-branch-publish";
const actor = { type: "github-app", appId: identity.appId, appSlug: identity.appSlug, installationId: identity.installationId };
const syntheticToken = `ghs_${"y".repeat(39)}`;
const installation = `/app/installations/${identity.installationId}`;
const tokens = installation + "/access_tokens";
const repositories = "/installation/repositories?per_page=2";
const requests = ["/app", installation, tokens, repositories];
const pullRequestKind = "github-app-pull-request-create";
const pullRequestPermissions = { pull_requests: "write", contents: "read", metadata: "read" };
const checksKind = "github-app-pr-checks-read";
const checksPermissions = { checks: "read", statuses: "read", pull_requests: "read", metadata: "read" };
const profiles = {
  branch: { create: createGitHubAppAccount, stem: "publication", key: "owner-key.pem", token: syntheticToken,
    app: identity, requested: { contents: "write" } },
  issue: { create: createGitHubIssueAppAccount, stem: "issue-comment", key: "owner-issue-key.pem", token: `ghs_${"x".repeat(39)}`,
    app: { ...identity, appId: identity.appId + 1, appSlug: "fixture-issue-comment", installationId: identity.installationId + 1 },
    requested: { issues: "write" } },
  pullRequests: { create: createGitHubPullRequestAppAccount, stem: "pull-request", key: "owner-pull-request-key.pem", token: `ghs_${"w".repeat(39)}`,
    app: { ...identity, appId: identity.appId + 2, appSlug: "fixture-pull-request", installationId: identity.installationId + 2 },
    requested: pullRequestPermissions },
  checks: { create: createGitHubChecksAppAccount, stem: "pr-checks", key: "owner-pr-checks-key.pem", token: `ghs_${"v".repeat(39)}`,
    app: { ...identity, appId: identity.appId + 3, appSlug: "fixture-pr-checks", installationId: identity.installationId + 3 },
    requested: checksPermissions },
};

function fixture(t, { issue = false, pullRequests = false, checks = false, sharedDir } = {}) {
  const dataDir = sharedDir ?? realpathSync(mkdtempSync(join(tmpdir(), "agent-github-app-account-")));
  if (!sharedDir) t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const profile = checks ? "checks" : pullRequests ? "pullRequests" : issue ? "issue" : "branch";
  const { create, stem, key, token, app, requested } = profiles[profile];
  const installationPath = `/app/installations/${app.installationId}`;
  const tokenPath = installationPath + "/access_tokens";
  const permissions = { ...requested, metadata: "read" };
  const path = join(dataDir, `.github-app-${stem}-credentials.json`);
  const pemPath = join(dataDir, key);
  writeFileSync(pemPath, privatePem, { mode: 0o600 });
  const repository = { id: identity.repositoryId, name: "Fixture-Repository", full_name: "Fixture-Owner/Fixture-Repository",
    owner: { id: identity.accountId, login: "Fixture-Owner" }, visibility: identity.visibility, archived: false, disabled: false };
  const replies = {
    "/app": { id: app.appId, slug: app.appSlug, permissions: { ...permissions } },
    [installationPath]: { id: app.installationId, app_id: app.appId, app_slug: app.appSlug, target_id: app.accountId,
      target_type: app.accountType, account: { id: app.accountId, login: "Fixture-Owner" }, repository_selection: "selected",
      suspended_at: null, suspended_by: null, permissions: { ...permissions } },
    [tokenPath]: { token, expires_at: new Date(now + 3_600_000).toISOString(), permissions: { ...permissions },
      repository_selection: "selected", repositories: [structuredClone(repository)] },
    [repositories]: { total_count: 1, repositories: [structuredClone(repository)] },
  };
  const calls = [];
  const state = {};
  async function fetcher(url, request) {
    const destination = url.pathname + url.search;
    calls.push(destination);
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(request.redirect, "error");
    assert.equal(state.checkUnpersisted ? existsSync(path) : true, !state.checkUnpersisted);
    if (destination !== repositories) {
      const signed = request.headers.Authorization.slice("Bearer ".length);
      const [header, payload, signature, ...extra] = signed.split(".");
      assert.deepEqual(extra, []);
      assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "RS256", typ: "JWT" });
      assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url")), { iss: String(app.appId), iat: now / 1000 - 60, exp: now / 1000 + 480 });
      assert.equal(verify("RSA-SHA256", Buffer.from(header + "." + payload), publicKey, Buffer.from(signature, "base64url")), true);
    } else assert.equal(request.headers.Authorization, `Bearer ${token}`);
    if (destination === tokenPath) {
      assert.equal(request.method, "POST");
      assert.deepEqual(JSON.parse(request.body), { repository_ids: [app.repositoryId], permissions: requested });
    } else assert.equal(request.method, "GET");
    await state.onCall?.(destination);
    return Response.json(replies[destination], { status: destination === tokenPath ? 201 : 200 });
  }
  const open = () => create({ dataDir, fetcher, now: () => now });
  const account = open();
  return { account, dataDir, open, path, pemPath, calls, state, replies, app, installationPath, tokenPath, token,
    connect(overrides = {}) { return account.connect({ ...app, pemPath, approved: true, ...overrides }); } };
}

test("connect verifies an unpersisted exact App with RS256 before saving one owner-only binding", async t => {
  const f = fixture(t);
  assert.deepEqual(f.account.status(), { status: "github_app_account_setup" });
  f.state.checkUnpersisted = true;
  const connected = await f.connect();
  f.state.checkUnpersisted = false;
  assert.deepEqual(f.calls, requests);
  const { bindingId } = connected;
  assert.match(bindingId, /^[a-f0-9]{48}$/);
  assert.deepEqual(connected, { status: "connected", kind, bindingId, ...identity, actor });
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  const raw = readFileSync(f.path, "utf8");
  const record = JSON.parse(raw);
  assert.equal(raw.includes(syntheticToken) || raw.includes(f.pemPath) || raw.includes("PRIVATE KEY"), false);
  assert.ok(record.key);
  assert.equal(JSON.stringify(connected).includes(record.key), false);
  assert.equal(JSON.stringify(connected).includes(record.fingerprint), false);
  assert.deepEqual(readFileSync(f.pemPath, "utf8"), privatePem);
  rmSync(f.pemPath);
  const reopened = f.open();
  assert.deepEqual(reopened.status(), connected);
  assert.deepEqual(f.calls, requests);
  const receipt = await reopened.mint(bindingId, { authorize(scope) {
    assert.ok(Object.isFrozen(scope));
    assert.deepEqual(scope, { kind, bindingId, ...identity });
    return true;
  } });
  assert.equal(receipt.token, syntheticToken);
  assert.equal(JSON.stringify(receipt).includes(syntheticToken), false);
  assert.equal(Object.keys(receipt).includes("isCurrent"), false);
  assert.equal(receipt.isCurrent(), true);
  assert.deepEqual(f.calls, requests.concat(requests));
  assert.equal(reopened.revoke(bindingId), true);
  assert.equal(receipt.isCurrent(), false);
  assert.deepEqual(f.calls, requests.concat(requests));
});

test("connect requires explicit local approval and an exact ordinary RSA key file", async t => {
  const f = fixture(t);
  await assert.rejects(f.connect({ approved: false }), { code: "github_app_account_scope" });
  await assert.rejects(f.connect({ owner: "wrong-owner", allRepositories: true }), { code: "github_app_account_scope" });
  await assert.rejects(f.connect({ signal: AbortSignal.abort() }), { code: "github_app_account_cancelled" });
  for (const mode of [0o644, 0o400, 0o700]) {
    chmodSync(f.pemPath, mode);
    await assert.rejects(f.connect(), { code: "github_app_account_key" });
  }
  chmodSync(f.pemPath, 0o600);
  const alternate = join(f.dataDir, "alternate.pem");
  symlinkSync(f.pemPath, alternate);
  await assert.rejects(f.connect({ pemPath: alternate }), { code: "github_app_account_key" });
  rmSync(alternate);
  linkSync(f.pemPath, alternate);
  await assert.rejects(f.connect({ pemPath: alternate }), { code: "github_app_account_key" });
  rmSync(alternate);
  for (const material of [privatePem + privatePem, publicKey.export({ format: "pem", type: "spki" }),
    generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ format: "pem", type: "pkcs8" })]) {
    writeFileSync(f.pemPath, material);
    await assert.rejects(f.connect(), { code: "github_app_account_key" });
  }
  assert.deepEqual(f.calls, []);
  assert.equal(existsSync(f.path), false);
});

test("a mismatched GitHub App or installation cannot persist and a later import cannot overwrite a binding", async t => {
  const f = fixture(t);
  f.replies["/app"].slug = "different-app";
  await assert.rejects(f.connect(), { code: "github_app_identity" });
  assert.deepEqual(f.calls, ["/app"]);
  assert.equal(existsSync(f.path), false);
  f.replies["/app"].slug = identity.appSlug;
  f.replies[installation].repository_selection = "all";
  await assert.rejects(f.connect(), { code: "github_app_identity" });
  assert.deepEqual(f.calls.slice(-2), ["/app", installation]);
  assert.equal(existsSync(f.path), false);
  f.replies[installation].repository_selection = "selected";
  f.replies[tokens].permissions.pull_requests = "write";
  await assert.rejects(f.connect(), { code: "github_app_permissions" });
  assert.deepEqual(f.calls.slice(-3), ["/app", installation, tokens]);
  assert.equal(existsSync(f.path), false);
  delete f.replies[tokens].permissions.pull_requests;
  const connected = await f.connect();
  const before = f.calls.length;
  await assert.rejects(f.connect(), { code: "github_app_account_connected" });
  assert.equal(f.calls.length, before);
  assert.deepEqual(f.account.status(), connected);
});

test("removal and credential drift fence later signing and cannot revoke another binding", async t => {
  const f = fixture(t);
  const { bindingId } = await f.connect();
  const approved = { authorize: () => true };
  assert.equal(f.account.revoke("0".repeat(48)), false);
  const before = f.calls.length;
  await assert.rejects(f.account.mint(bindingId, { authorize: () => false }), { code: "github_app_scope" });
  assert.equal(f.calls.length, before);
  f.state.onCall = key => {
    if (key === "/app") assert.equal(f.account.revoke(bindingId), true);
  };
  await assert.rejects(f.account.mint(bindingId, approved), { code: "github_app_scope" });
  assert.deepEqual(f.calls.slice(before), ["/app"]);
  assert.equal(f.account.revoke(bindingId), false);
  assert.equal(existsSync(f.path), false);
  f.state.onCall = undefined;
  const replacement = await f.connect();
  assert.notEqual(replacement.bindingId, bindingId);
  await assert.rejects(f.account.mint(bindingId, approved), { code: "github_app_account_scope" });
  assert.equal(f.account.revoke(bindingId), false);
  const record = JSON.parse(readFileSync(f.path, "utf8"));
  record.fingerprint = "1".repeat(64);
  writeFileSync(f.path, JSON.stringify(record));
  assert.deepEqual(f.account.status(), { status: "github_app_account_storage" });
  await assert.rejects(f.account.mint(replacement.bindingId, approved), { code: "github_app_account_storage" });
  await assert.rejects(f.connect(), { code: "github_app_account_storage" });
});

test("concurrent imports commit one verified record and a contending change cannot unlink it", async t => {
  const f = fixture(t);
  let finish;
  let reached = 0;
  const fence = new Promise(resolve => { finish = resolve; });
  f.state.onCall = async key => {
    if (key !== repositories) return;
    if (++reached === 2) finish();
    await fence;
  };
  const settled = await Promise.allSettled([f.connect(), f.open().connect({ ...identity, pemPath: f.pemPath, approved: true })]);
  assert.equal(settled.filter(result => result.status === "fulfilled").length, 1);
  const accepted = settled.find(result => result.status === "fulfilled").value;
  assert.equal(settled.find(result => result.status === "rejected").reason.code, "github_app_account_connected");
  assert.deepEqual(f.account.status(), accepted);
  const lock = f.path + ".lock";
  mkdirSync(lock, { mode: 0o700 });
  assert.throws(() => f.open().revoke(accepted.bindingId), { code: "github_app_account_busy" });
  assert.deepEqual(f.account.status(), accepted);
  rmSync(lock, { recursive: true });
  assert.equal(f.account.revoke(accepted.bindingId), true);
});

test("issue and branch App accounts persist separately and reject cross-use or permission overrides", async t => {
  const branch = fixture(t);
  const issue = fixture(t, { issue: true, sharedDir: branch.dataDir });
  const publisher = await branch.connect();
  assert.deepEqual(issue.account.status(), { status: "github_app_account_setup" });
  await assert.rejects(issue.connect({ kind: "github-app-branch-publish" }), { code: "github_app_account_scope" });
  await assert.rejects(issue.connect({ permissions: { contents: "write" } }), { code: "github_app_account_scope" });
  assert.deepEqual(issue.calls, []);

  const linked = await issue.connect();
  const kind = "github-app-issue-comment";
  const actor = { type: "github-app", appId: issue.app.appId, appSlug: issue.app.appSlug, installationId: issue.app.installationId };
  const { bindingId } = linked;
  assert.deepEqual(issue.open().status(), { status: "connected", kind, bindingId, ...issue.app, actor });
  assert.deepEqual(branch.open().status(), publisher);
  assert.equal(statSync(issue.path).mode & 0o777, 0o600);
  assert.equal(readFileSync(issue.path, "utf8").includes(issue.token), false);
  assert.deepEqual(issue.calls, ["/app", issue.installationPath, issue.tokenPath, repositories]);
  const allowed = { authorize: () => true };
  await assert.rejects(issue.account.mint(publisher.bindingId, allowed), { code: "github_app_account_scope" });
  await assert.rejects(branch.account.mint(bindingId, allowed), { code: "github_app_account_scope" });
  assert.equal(branch.account.revoke(bindingId), false);
  assert.equal(issue.account.revoke(publisher.bindingId), false);
  assert.equal(branch.calls.length, 4);
  assert.equal(issue.calls.length, 4);

  const minted = await issue.open().mint(bindingId, { authorize(scope) {
    assert.deepEqual(scope, { kind, bindingId, ...issue.app });
    return true;
  } });
  assert.equal(minted.token, issue.token);
  assert.deepEqual(minted.actor, actor);
  assert.deepEqual(minted.permissions, { issues: "write", metadata: "read" });
  assert.equal(minted.isCurrent(), true);
  assert.equal(issue.account.revoke(bindingId), true);
  assert.equal(minted.isCurrent(), false);
  assert.deepEqual(branch.account.status(), publisher);
});

test("the issue account rejects contents access and an on-disk record from the branch account", async t => {
  const branch = fixture(t);
  const issue = fixture(t, { issue: true, sharedDir: branch.dataDir });
  const { bindingId } = await branch.connect();
  for (const [path, expected] of [["/app", ["/app"]], [issue.installationPath, ["/app", issue.installationPath]],
    [issue.tokenPath, ["/app", issue.installationPath, issue.tokenPath]]]) {
    issue.replies[path].permissions.contents = "write";
    await assert.rejects(issue.connect(), { code: "github_app_permissions" });
    assert.deepEqual(issue.calls.splice(0), expected);
    assert.equal(existsSync(issue.path), false);
    delete issue.replies[path].permissions.contents;
  }
  writeFileSync(issue.path, readFileSync(branch.path), { mode: 0o600 });
  assert.deepEqual(issue.account.status(), { status: "github_app_account_storage" });
  await assert.rejects(issue.account.mint(bindingId, { authorize: () => true }), { code: "github_app_account_storage" });
  assert.deepEqual(issue.calls, []);
});

test("the pull request App uses an independent private link, exact permissions and revocable credential", async t => {
  const branch = fixture(t);
  const issue = fixture(t, { issue: true, sharedDir: branch.dataDir });
  const pullRequests = fixture(t, { pullRequests: true, sharedDir: branch.dataDir });
  const publisher = await branch.connect();
  const comments = await issue.connect();
  assert.deepEqual(pullRequests.account.status(), { status: "github_app_account_setup" });
  await assert.rejects(pullRequests.connect({ permissions: { contents: "write" } }), { code: "github_app_account_scope" });
  assert.deepEqual(pullRequests.calls, []);

  delete pullRequests.replies[pullRequests.tokenPath].permissions.metadata;
  await assert.rejects(pullRequests.connect(), { code: "github_app_permissions" });
  assert.equal(existsSync(pullRequests.path), false);
  pullRequests.replies[pullRequests.tokenPath].permissions.metadata = "read";
  pullRequests.calls.length = 0;
  const linked = await pullRequests.connect();
  const { bindingId } = linked;
  const prActor = { type: "github-app", appId: pullRequests.app.appId, appSlug: pullRequests.app.appSlug, installationId: pullRequests.app.installationId };
  assert.deepEqual(linked, { status: "connected", kind: pullRequestKind, bindingId, ...pullRequests.app, actor: prActor });
  assert.deepEqual(pullRequests.open().status(), linked);
  assert.equal(statSync(pullRequests.path).mode & 0o777, 0o600);
  assert.ok(!readFileSync(pullRequests.path, "utf8").includes(pullRequests.token));

  const allowed = { authorize: () => true };
  for (const [existing, account] of [[publisher, branch.account], [comments, issue.account]]) {
    await assert.rejects(pullRequests.account.mint(existing.bindingId, allowed), { code: "github_app_account_scope" });
    await assert.rejects(account.mint(bindingId, allowed), { code: "github_app_account_scope" });
    assert.equal(account.revoke(bindingId), false);
    assert.equal(pullRequests.account.revoke(existing.bindingId), false);
  }
  assert.deepEqual(pullRequests.calls, ["/app", pullRequests.installationPath, pullRequests.tokenPath, repositories]);
  const credential = await pullRequests.open().mint(bindingId, { authorize(scope) {
    assert.deepEqual(scope, { kind: pullRequestKind, bindingId, ...pullRequests.app });
    return true;
  } });
  assert.deepEqual(credential.permissions, pullRequestPermissions);
  assert.deepEqual(credential.actor, prActor);
  assert.equal(credential.token, pullRequests.token);
  assert.equal(credential.isCurrent(), true);
  assert.equal(pullRequests.account.revoke(bindingId), true);
  assert.equal(credential.isCurrent(), false);
  assert.deepEqual(branch.account.status(), publisher);
  assert.deepEqual(issue.account.status(), comments);
  writeFileSync(pullRequests.path, readFileSync(issue.path), { mode: 0o600 });
  assert.deepEqual(pullRequests.account.status(), { status: "github_app_account_storage" });
});

test("the read-only checks App has an isolated private binding and stops using it when revoked", async t => {
  const pullRequests = fixture(t, { pullRequests: true });
  const sharedDir = pullRequests.dataDir;
  const checks = fixture(t, { checks: true, sharedDir });
  const unrelated = await pullRequests.connect();
  assert.deepEqual(checks.account.status(), { status: "github_app_account_setup" });
  await assert.rejects(checks.connect({ permissions: { contents: "write" } }), { code: "github_app_account_scope" });
  assert.deepEqual(checks.calls, []);
  checks.replies[checks.tokenPath].permissions.contents = "read";
  await assert.rejects(checks.connect(), { code: "github_app_permissions" });
  assert.equal(existsSync(checks.path), false);
  delete checks.replies[checks.tokenPath].permissions.contents;
  const linked = await checks.connect();
  assert.equal(linked.kind, checksKind);
  assert.deepEqual(checks.open().status(), linked);
  assert.equal(statSync(checks.path).mode & 0o777, 0o600);
  assert.ok(!readFileSync(checks.path, "utf8").includes(checks.token));

  const { bindingId } = linked;
  const authorize = () => true;
  await assert.rejects(checks.open().mint(unrelated.bindingId, { authorize }), { code: "github_app_account_scope" });
  await assert.rejects(pullRequests.open().mint(bindingId, { authorize }), { code: "github_app_account_scope" });
  const credential = await checks.open().mint(bindingId, { authorize(scope) {
    assert.deepEqual(scope, { kind: checksKind, bindingId, ...checks.app });
    return true;
  } });
  assert.deepEqual(credential.permissions, checksPermissions);
  assert.equal(credential.token, checks.token);
  assert.equal(credential.isCurrent(), true);
  assert.equal(checks.account.revoke(bindingId), true);
  assert.equal(credential.isCurrent(), false);
  assert.deepEqual(pullRequests.open().status(), unrelated);
  writeFileSync(checks.path, readFileSync(pullRequests.path), { mode: 0o600 });
  assert.deepEqual(checks.account.status(), { status: "github_app_account_storage" });
});

test("the Mac CLI reports each App's own scope and requires a terminal for account changes", async t => {
  const branch = fixture(t);
  const issue = fixture(t, { issue: true, sharedDir: branch.dataDir });
  const pullRequests = fixture(t, { pullRequests: true, sharedDir: branch.dataDir });
  const checks = fixture(t, { checks: true, sharedDir: branch.dataDir });
  const run = (...args) => spawnSync(process.execPath, ["scripts/github-app-account.mjs", ...args], {
    cwd: new URL("../", import.meta.url), env: { AGENT_DATA_DIR: branch.dataDir }, encoding: "utf8", timeout: 5000,
  });
  await branch.connect();
  assert.equal(run("--issues", "status").status, 1);
  assert.equal(run("--pull-requests", "status").status, 1);
  assert.equal(run("--pr-checks", "status").status, 1);
  await issue.connect();
  await pullRequests.connect();
  await checks.connect();
  const first = run("status");
  const second = run("--issues", "status");
  const third = run("--pull-requests", "status");
  const fourth = run("--pr-checks", "status");
  assert.equal(first.status, 0);
  assert.equal(second.status, 0);
  assert.equal(third.status, 0);
  assert.equal(fourth.status, 0);
  assert.match(first.stdout, /Scope: Contents write and Metadata read/);
  assert.match(second.stdout, /Scope: Issues write and Metadata read/);
  assert.match(third.stdout, /Scope: Pull requests write, Contents read, and Metadata read/);
  assert.match(fourth.stdout, /Scope: Checks, Commit statuses, Pull requests, and Metadata read/);
  assert.ok(first.stdout.includes(branch.app.appSlug));
  assert.ok(second.stdout.includes(issue.app.appSlug));
  assert.ok(third.stdout.includes(pullRequests.app.appSlug));
  assert.ok(fourth.stdout.includes(checks.app.appSlug));
  assert.ok(!first.stdout.includes(issue.app.appSlug));
  assert.ok(!second.stdout.includes(branch.app.appSlug));
  assert.ok(!third.stdout.includes(branch.app.appSlug) && !third.stdout.includes(issue.app.appSlug));
  assert.ok(!fourth.stdout.includes(pullRequests.app.appSlug));
  for (const output of [first.stdout, second.stdout, third.stdout, fourth.stdout]) assert.doesNotMatch(output, /PRIVATE KEY|ghs_|\.pem|credentials\.json/);
  for (const command of ["connect", "revoke"]) {
    assert.equal(run(command).status, 2);
    assert.equal(run("--issues", command).status, 2);
  }
  for (const command of ["connect", "disconnect"]) assert.equal(run("--pull-requests", command).status, 2);
  for (const command of ["connect", "disconnect"]) assert.equal(run("--pr-checks", command).status, 2);
  assert.equal(run("status", "--issues").status, 2);
  assert.equal(run("status", "--pull-requests").status, 2);
  assert.equal(run("status", "--pr-checks").status, 2);
  assert.equal(branch.account.status().status, "connected");
  assert.equal(issue.account.status().status, "connected");
  assert.equal(pullRequests.account.status().status, "connected");
  assert.equal(checks.account.status().status, "connected");
});
