import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubPrAppWriter, createGitHubPrWriter, githubDraftPrOperation } from "../src/github-pr-writer.js";

const action = {
  bindingId: "a".repeat(48), owner: "fixture-owner", repo: "fixture-repo", repositoryId: 1234, login: "fixture-author", userId: 999,
  visibility: "private", head: "feature/approved", headSha: "1".repeat(40), base: "main", baseSha: "2".repeat(40),
  title: "Verified fixture change", body: "This exact **test** body.\n",
};
const token = "github_pat_" + "x".repeat(40);
const repository = { id: action.repositoryId, full_name: "Fixture-Owner/Fixture-Repo" };
const authUser = { id: action.userId, login: "Fixture-Author" };
const repoState = { ...repository, visibility: action.visibility, archived: false, disabled: false };
const path = `/repos/${action.owner}/${action.repo}`;
const baseRef = `${path}/git/ref/heads/${action.base}`;
const headRef = `${path}/git/ref/heads/${action.head}`;
const createPath = `${path}/pulls`;
const receiptPath = `${createPath}/15`;
const details = {
  id: 456, number: 15, state: "open", draft: false, user: authUser, html_url: `https://github.com/${repository.full_name}/pull/15`,
  title: action.title, body: action.body, head: { ref: action.head, sha: action.headSha, repo: repository },
  base: { ref: action.base, sha: action.baseSha, repo: repository },
};
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fixture(behavior) {
  const calls = [];
  let grant = { ...action, kind: "github-pr-write", token };
  const writer = createGitHubPrWriter({
    readGrant: bindingId => bindingId === grant?.bindingId ? grant : null,
    fetcher: async (url, options) => {
      const { pathname } = url;
      calls.push(`${options.method} ${pathname}`);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert.equal(options.headers["X-GitHub-Api-Version"], "2026-03-10");
      const override = await behavior?.({ pathname, options, updateGrant: value => { grant = value; } });
      if (override) return override;
      if (pathname === "/user") return response(authUser);
      if (pathname === path) return response(repoState);
      if (pathname === baseRef) return response({ ref: `refs/heads/${action.base}`, object: { type: "commit", sha: action.baseSha } });
      if (pathname === headRef) return response({ ref: `refs/heads/${action.head}`, object: { type: "commit", sha: action.headSha } });
      if (pathname === receiptPath) return response(details);
      assert.equal(pathname, createPath);
      assert.equal(options.method, "POST");
      assert.deepEqual(JSON.parse(options.body), { head: action.head, base: action.base, title: action.title, body: action.body, draft: false });
      return response(details, 201);
    },
  });
  const begin = () => { calls.push("begin"); return true; };
  return { writer, calls, begin, updateGrant: value => { grant = value; } };
}

test("opens a same-repo PR after verifying the actor, repo, exact refs and durable dispatch", async () => {
  const { writer, calls, begin } = fixture();
  const receipt = await writer.open({ ...action, begin });
  assert.deepEqual(receipt, { repositoryId: action.repositoryId, id: details.id, number: details.number, url: details.html_url,
    head: action.head, headSha: action.headSha, base: action.base, baseSha: action.baseSha });
  assert.deepEqual(calls, ["GET /user", `GET ${path}`, `GET ${baseRef}`, `GET ${headRef}`, "begin", `POST ${createPath}`,
    `GET ${receiptPath}`, `GET ${path}`]);
});

test("requires an explicit scoped write grant and valid same-repo approval before any request", async () => {
  await assert.rejects(createGitHubPrWriter().open({ ...action, begin() {} }), { code: "github_pr_scope" });
  const { writer, calls, begin, updateGrant } = fixture();
  for (const invalid of [{ owner: "other" }, { repositoryId: 5 }, { head: "other:feature" }, { base: "feature/../main" },
    { headSha: "1" }, { head: action.base }, { title: "invalid\ntitle" }, { body: "\x00" }]) {
    await assert.rejects(writer.open({ ...action, ...invalid, begin }), { code: "github_pr_scope" });
  }
  updateGrant({ ...action, token, kind: "github-read" });
  await assert.rejects(writer.open({ ...action, begin }), { code: "github_pr_scope" });
  assert.deepEqual(calls, []);
});

test("account, repository, commit or HTTP redirect disagreement blocks before dispatch", async () => {
  for (const scenario of [
    { endpoint: "/user", result: () => response({ ...authUser, id: 25 }), code: "github_pr_identity" },
    { endpoint: path, result: () => response({ ...repoState, visibility: "public" }), code: "github_pr_identity" },
    { endpoint: path, result: () => response({ ...repoState, id: 12 }), code: "github_pr_identity" },
    { endpoint: baseRef, result: () => response({ ref: `refs/heads/${action.base}`, object: { type: "commit", sha: action.headSha } }), code: "github_pr_drift" },
    { endpoint: headRef, result: () => response({ ref: `refs/heads/${action.head}`, object: { type: "commit", sha: "3".repeat(40) } }), code: "github_pr_drift" },
    { endpoint: headRef, result: () => Response.redirect("https://other.example.test/"), code: "github_pr_unavailable" },
  ]) {
    const { writer, calls, begin } = fixture(({ pathname }) => pathname === scenario.endpoint ? scenario.result() : null);
    await assert.rejects(writer.open({ ...action, begin }), { code: scenario.code });
    assert.equal(calls.includes("begin"), false);
    assert.equal(calls.includes(`POST ${createPath}`), false);
  }
});

test("revocation or a rejected durable dispatch prevents POST", async () => {
  const revoked = fixture(({ pathname, updateGrant }) => { if (pathname === headRef) updateGrant(null); });
  await assert.rejects(revoked.writer.open({ ...action, begin: revoked.begin }), { code: "github_pr_scope" });
  assert.equal(revoked.calls.includes("begin"), false);
  const refused = fixture();
  for (const begin of [() => false, async () => true, async () => { throw new Error("async callback failed"); }]) {
    await assert.rejects(refused.writer.open({ ...action, begin }), { code: "github_pr_scope" });
  }
  assert.equal(refused.calls.includes(`POST ${createPath}`), false);
});

test("uncertain POST, authoritative receipt mismatch and late drift stop without retry", async () => {
  for (const override of [
    ({ pathname }) => { if (pathname === createPath) throw new Error("untrusted provider response"); },
    ({ pathname }) => pathname === createPath ? response({ ...details, head: { ...details.head, sha: "9".repeat(40) } }, 201) : null,
    ({ pathname }) => pathname === receiptPath ? response({ ...details, head: { ...details.head, repo: { ...repository, id: 99 } } }) : null,
    ({ pathname }) => pathname === receiptPath ? response({ ...details, base: { ...details.base, ref: "wrong" } }) : null,
    ({ pathname }) => pathname === receiptPath ? response({ ...details, title: "changed title" }) : null,
    ({ pathname }) => pathname === receiptPath ? response({ ...details, body: "changed body" }) : null,
    ({ pathname }) => pathname === receiptPath ? response({ ...details, html_url: "https://other.example.test/" }) : null,
    (() => {
      let checks = 0;
      return ({ pathname }) => pathname === path && ++checks === 2 ? response({ ...repoState, visibility: "public" }) : null;
    })(),
  ]) {
    const { writer, begin, calls } = fixture(override);
    await assert.rejects(writer.open({ ...action, begin }), error => error.code === "github_pr_unknown" && !error.message.includes("untrusted"));
    assert.equal(calls.filter(call => call === `POST ${createPath}`).length, 1);
  }
});

const { login: _login, userId: _userId, ...prFields } = action;
const draft = { ...prFields, operation: githubDraftPrOperation, acceptMutableRefs: true };
const appScope = { kind: "github-app-pull-request-create", appId: 13, appSlug: "personal-agent-pr", installationId: 21,
  accountId: 45, accountType: "User", bindingId: draft.bindingId, owner: draft.owner, repo: draft.repo, repositoryId: draft.repositoryId,
  visibility: draft.visibility };
const bot = { id: 98, login: `${appScope.appSlug}[bot]`, type: "Bot" };
const botPath = `/users/${encodeURIComponent(bot.login)}`;
const selectedRepo = { ...repoState, owner: { id: appScope.accountId, login: appScope.owner } };
const draftDetails = { ...details, draft: true, user: bot, maintainer_can_modify: false };

function appFixture({ override, permissionChange } = {}) {
  const calls = [];
  let current = true;
  const account = {
    status: () => current ? { status: "connected", ...appScope } : { status: "setup" },
    async mint(bindingId, { authorize }) {
      assert.equal(bindingId, appScope.bindingId);
      assert.equal(authorize(appScope), true);
      assert.equal(authorize({ ...appScope, installationId: appScope.installationId + 1 }), false);
      return { scope: appScope, permissions: { pull_requests: "write", contents: "read", metadata: "read", ...permissionChange },
        actor: { type: "github-app", appId: appScope.appId, appSlug: appScope.appSlug, installationId: appScope.installationId },
        token: "ghs_" + "fixturetoken".repeat(3), expiresAt: Date.now() + 60_000, isCurrent: () => current && authorize(appScope) };
    },
  };
  const writer = createGitHubPrAppWriter({ account, async fetcher(url, options) {
    const { pathname } = url;
    calls.push(`${options.method} ${pathname}`);
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, `Bearer ghs_${"fixturetoken".repeat(3)}`);
    const custom = await override?.(pathname, options, () => { current = false; });
    if (custom) return custom;
    if (pathname === botPath) return response(bot);
    if (pathname === path) return response(selectedRepo);
    if (pathname === baseRef) return response({ ref: `refs/heads/${draft.base}`, object: { type: "commit", sha: draft.baseSha } });
    if (pathname === headRef) return response({ ref: `refs/heads/${draft.head}`, object: { type: "commit", sha: draft.headSha } });
    if (pathname === receiptPath) return response(draftDetails);
    assert.equal(pathname, createPath);
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { head: draft.head, base: draft.base, title: draft.title, body: draft.body, draft: true,
      maintainer_can_modify: false });
    return response(draftDetails, 201);
  } });
  const inspect = () => writer.inspect(draft, { authorize: input => input.title === draft.title && input.headSha === draft.headSha });
  const begin = () => { calls.push("begin"); return true; };
  return { writer, inspect, calls, begin };
}

test("the selected-repository App reviews both branches and opens one checked draft PR as its verified bot", async () => {
  const { writer, inspect, calls, begin } = appFixture();
  const reviewed = await inspect();
  assert.deepEqual(calls, [`GET ${path}`, `GET ${botPath}`, `GET ${baseRef}`, `GET ${headRef}`]);
  calls.length = 0;
  const result = await writer.open(reviewed, { authorize: value => value.botUserId === bot.id && value.body === draft.body, begin });
  assert.deepEqual(calls, [`GET ${path}`, `GET ${botPath}`, `GET ${baseRef}`, `GET ${headRef}`, "begin", `POST ${createPath}`,
    `GET ${receiptPath}`, `GET ${baseRef}`, `GET ${headRef}`, `GET ${path}`]);
  assert.deepEqual(result, { repositoryId: draft.repositoryId, id: details.id, number: details.number, url: details.html_url,
    head: draft.head, headSha: draft.headSha, base: draft.base, baseSha: draft.baseSha, botLogin: bot.login, botUserId: bot.id, draft: true });
});

test("draft PR review and dispatch reject a different App grant, target, or branch version", async () => {
  const { writer, inspect, calls } = appFixture();
  for (const invalid of [{ owner: "another-owner" }, { repo: "different-repository" }, { acceptMutableRefs: false }, { appId: 99 }]) {
    await assert.rejects(writer.inspect({ ...draft, ...invalid }, { authorize: () => true }), { code: "github_pr_scope" });
  }
  assert.deepEqual(calls, []);
  await assert.rejects(appFixture({ permissionChange: { contents: "write" } }).inspect(), { code: "github_pr_identity" });
  const reviewed = await inspect();
  for (const begin of [() => false, () => undefined, async () => true]) {
    await assert.rejects(writer.open(reviewed, { authorize: () => true, begin }), { code: "github_pr_scope" });
  }
  assert.ok(!calls.includes(`POST ${createPath}`));
  const stale = appFixture({ override: pathname => pathname === headRef && response({ ref: `refs/heads/${draft.head}`,
    object: { type: "commit", sha: "9".repeat(40) } }) });
  await assert.rejects(stale.writer.open(reviewed, { authorize: () => true, begin: stale.begin }), { code: "github_pr_drift" });
  assert.ok(!stale.calls.includes("begin"));
});

test("draft PR stops after an uncertain write, an unexpected author, or branch drift after creation", async () => {
  const reviewed = await appFixture().inspect();
  for (const override of [
    (pathname, { method }) => { if (method === "POST") throw new Error("simulated lost provider reply"); },
    pathname => pathname === receiptPath && response({ ...draftDetails, user: { ...bot, id: bot.id + 1 } }),
    (() => { let reads = 0; return pathname => pathname === baseRef && ++reads === 2 && response({ ref: `refs/heads/${draft.base}`,
      object: { type: "commit", sha: "9".repeat(40) } }); })(),
  ]) {
    const { writer, begin, calls } = appFixture({ override });
    await assert.rejects(writer.open(reviewed, { authorize: () => true, begin }), { code: "github_pr_unknown" });
    assert.equal(calls.filter(call => call === `POST ${createPath}`).length, 1);
  }
});

test("a known draft PR gets one read-only retry after a lost receipt lookup", async () => {
  let reads = 0;
  const { inspect, writer, begin, calls } = appFixture({ override: pathname => {
    if (pathname === receiptPath && ++reads === 1) throw new Error("Fixture read response lost");
  } });
  const reviewed = await inspect();
  const saved = await writer.open(reviewed, { authorize: () => true, begin });
  assert.equal(saved.number, details.number);
  assert.equal(calls.filter(value => value === `GET ${receiptPath}`).length, 2);
  assert.equal(calls.filter(value => value === `POST ${createPath}`).length, 1);
});
