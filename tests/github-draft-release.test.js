import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubDraftRelease, GitHubDraftReleaseError, githubDraftReleaseOperation, githubDraftReleaseView } from "../src/github-draft-release.js";

const origin = "https://api.github.com";
const scope = { kind: "github-app-draft-release", owner: "fixture-owner", repo: "fixture-repo", repositoryId: 721,
  visibility: "public", bindingId: "a".repeat(48), appId: 13, appSlug: "fixture-release-app", installationId: 22, accountId: 123, accountType: "Organization" };
const { owner, repo, repositoryId, visibility, appId, appSlug, installationId } = scope;
const actor = { type: "github-app", appId, appSlug, installationId };
const prefix = `/repos/${owner}/${repo}`;
const releasesPath = prefix + "/releases";
const releaseId = 8392;
const releasePath = `${releasesPath}/${releaseId}`;
const repoData = { id: repositoryId, full_name: "Fixture-Owner/Fixture-Repo", owner: { id: scope.accountId, login: "Fixture-Owner" },
  visibility, archived: false, disabled: false };
const bot = { id: 1092, type: "Bot", login: `${appSlug}[bot]` };
const commitSha = "1".repeat(40);
const tagObjectSha = "2".repeat(40);
const token = "ghs_fixture-release-never-exposed";
const proposal = { operation: githubDraftReleaseOperation, tag: "train/v1.0.0+build", title: "Release résumé 🌱", body: "  Exact notes\r\n`example`\n",
  prerelease: true, acceptTagRace: true };
const tagPath = prefix + "/git/ref/tags/train/v1.0.0%2Bbuild";
const receiptUrl = `https://github.com/${owner}/${repo}/releases`;

function fixture({ annotated = false } = {}) {
  const state = { link: { ...scope, status: "connected" }, calls: [], mints: [], begins: [], tagSha: annotated ? tagObjectSha : commitSha,
    type: annotated ? "tag" : "commit", credentialAllowed: true, time: 180_000 };
  const account = { status: () => state.link };
  for (const [method, contents] of [["mintRead", "read"], ["mint", "write"]]) {
    account[method] = async (id, { authorize, signal }) => {
      state.mints.push(method);
      assert.equal(id, scope.bindingId);
      assert.ok(!signal?.aborted);
      assert.equal(authorize(scope), true);
      const permissions = { contents, metadata: "read", ...state.permissionPatch };
      return { scope, actor, permissions, token, expiresAt: state.time + 60_000, isCurrent: () => state.credentialAllowed && authorize(scope) };
    };
  }
  const saved = { id: releaseId, url: origin + releasePath, html_url: "https://untrusted.invalid/release-preview",
    tag_name: proposal.tag, name: proposal.title, body: proposal.body, draft: true, prerelease: true, published_at: null,
    target_commitish: "main", assets: [], author: bot };
  const adapter = createGitHubDraftRelease({ account, now: () => state.time, async fetcher(url, options) {
    assert.equal(url.origin, origin);
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.headers["X-GitHub-Api-Version"], "2026-03-10");
    assert.equal(url.search, "");
    const { pathname } = url;
    state.calls.push({ method: options.method, path: pathname, ...(options.body ? { body: JSON.parse(options.body) } : {}) });
    const overridden = state.reply?.(pathname, options);
    if (overridden) return overridden;
    if (pathname === prefix) return Response.json({ ...repoData, ...state.repositoryPatch });
    if (pathname === `/users/${appSlug}%5Bbot%5D`) return Response.json({ ...bot, ...state.botPatch });
    if (pathname === tagPath) return Response.json({ ref: `refs/tags/${proposal.tag}`, object: { type: state.type, sha: state.tagSha } });
    if (pathname === `${prefix}/git/tags/${tagObjectSha}`) return Response.json({ sha: tagObjectSha, tag: proposal.tag,
      object: { type: "commit", sha: commitSha } });
    if (pathname === `${prefix}/git/commits/${commitSha}`) return Response.json({ sha: commitSha });
    if (pathname === releasesPath && options.method === "POST") {
      assert.equal(state.begins.length, 1);
      return Response.json({ ...saved, ...state.createdPatch }, { status: 201 });
    }
    assert.equal(pathname, releasePath);
    return Response.json({ ...saved, ...state.savedPatch });
  } });
  const options = { authorize: () => true, begin(value) { state.begins.push(value); return true; } };
  const posts = () => state.calls.filter(call => call.method === "POST");
  return { adapter, state, options, posts, saved };
}

function fails(code) {
  return error => {
    assert.ok(error instanceof GitHubDraftReleaseError);
    assert.equal(error.code, `github_release_${code}`);
    assert.doesNotMatch(JSON.stringify(error), /ghs_fixture|untrusted\.invalid|Exact notes/);
    return true;
  };
}

test("reviews an annotated tag with read access and creates one exact unpublished draft with checked readback", async () => {
  const { adapter, state, options, posts } = fixture({ annotated: true });
  assert.deepEqual(adapter.status(), { status: "connected", owner, repo, repositoryId, visibility, actor });
  const action = await adapter.review(proposal, { authorize(input) { assert.deepEqual(input, proposal); return true; } });
  const expectedView = { operation: proposal.operation, owner, repo, repositoryId, visibility, actor, tag: proposal.tag, tagObjectSha,
    commitSha, title: proposal.title, body: proposal.body, prerelease: true, draft: true, acceptTagRace: true };
  assert.deepEqual(githubDraftReleaseView(action), expectedView);
  assert.deepEqual(Object.keys(githubDraftReleaseView(action)), Object.keys(expectedView));
  assert.equal(adapter.isCurrent(action), true);
  assert.deepEqual(state.mints, ["mintRead"]);
  assert.deepEqual(posts(), []);
  assert.equal(state.calls.filter(call => call.path === tagPath).length, 2);
  const receipt = await adapter.create(action, { ...options, authorize(value) { assert.deepEqual(value, action); return true; } });
  assert.deepEqual(state.mints, ["mintRead", "mint"]);
  assert.deepEqual(state.begins, [action]);
  assert.deepEqual(posts(), [{ method: "POST", path: releasesPath, body: { tag_name: proposal.tag, target_commitish: commitSha,
    name: proposal.title, body: proposal.body, draft: true, prerelease: true, generate_release_notes: false, make_latest: "false" } }]);
  assert.deepEqual(receipt, { owner, repo, repositoryId, releaseId, url: receiptUrl, tag: proposal.tag, tagObjectSha, commitSha,
    title: proposal.title, prerelease: true, draft: true, actor });
  assert.ok(state.calls.some(call => call.method === "GET" && call.path === releasePath));
});

test("lightweight tags pin the commit and accept approved empty notes only when readback is empty", async () => {
  const { adapter, state, options } = fixture();
  const action = await adapter.review({ ...proposal, body: "", prerelease: false });
  assert.equal(action.tagObjectSha, commitSha);
  assert.equal(action.commitSha, commitSha);
  state.createdPatch = { body: null, prerelease: false };
  state.savedPatch = { body: null, prerelease: false };
  assert.equal((await adapter.create(action, options)).prerelease, false);
  assert.ok(!state.calls.some(call => call.path.includes("/git/tags/")));
});

test("denies wider scopes, changed repository, missing or moved tags and invalid approved content before dispatch", async () => {
  const { adapter, state, options, posts } = fixture();
  for (const extra of [{ tag: "../view" }, { tag: "trailing." }, { tag: "train/.secret" }, { prerelease: "true" }, { draft: false },
    { acceptTagRace: false }, { body: "ghp_FixtureOnly0000000000000000000000000000" }, { body: "bad\u202eread" }, { body: "🌱".repeat(4001) }]) {
    await assert.rejects(adapter.review({ ...proposal, ...extra }), fails("scope"));
  }
  assert.deepEqual(state.mints, []);
  state.permissionPatch = { workflows: "write" };
  await assert.rejects(adapter.review(proposal), fails("unavailable"));
  state.permissionPatch = null;
  const action = await adapter.review(proposal);
  state.repositoryPatch = { id: repositoryId + 1 };
  await assert.rejects(adapter.create(action, options), fails("drift"));
  state.repositoryPatch = { visibility: "private" };
  await assert.rejects(adapter.create(action, options), fails("drift"));
  state.repositoryPatch = null;
  state.reply = path => path === tagPath ? Response.json({ message: "private reason" }, { status: 404 }) : undefined;
  await assert.rejects(adapter.create(action, options), fails("unavailable"));
  delete state.reply;
  state.type = "tree";
  await assert.rejects(adapter.create(action, options), fails("drift"));
  state.type = "commit";
  state.link = { ...state.link, bindingId: "b".repeat(48) };
  await assert.rejects(adapter.create(action, options), fails("scope"));
  assert.deepEqual(posts(), []);
});

test("an annotated tag must peel to the same bounded ref and fit the captured approval", async () => {
  const { adapter, state, options, posts } = fixture({ annotated: true });
  const action = await adapter.review(proposal);
  const target = `${prefix}/git/tags/${tagObjectSha}`;
  state.reply = path => path === target ? Response.json({ sha: tagObjectSha, tag: proposal.tag, object: { type: "tag", sha: tagObjectSha } }) : undefined;
  await assert.rejects(adapter.create(action, options), fails("drift"));
  state.reply = path => path === target ? Response.json({ sha: "3".repeat(40), tag: proposal.tag, object: { type: "commit", sha: commitSha } }) : undefined;
  await assert.rejects(adapter.create(action, options), fails("drift"));
  let reads = 0;
  state.reply = path => path === tagPath && ++reads === 2 ? Response.json({ ref: `refs/tags/${proposal.tag}`,
    object: { type: "commit", sha: commitSha } }) : undefined;
  await assert.rejects(adapter.create(action, options), fails("drift"));
  assert.deepEqual(posts(), []);
});

test("requires an active exact grant and one synchronous durable begin before any write", async () => {
  const { adapter, state, options, posts } = fixture();
  const action = await adapter.review(proposal);
  await assert.rejects(adapter.create(action, { ...options, authorize: () => false }), fails("scope"));
  await assert.rejects(adapter.create(action, { ...options, begin: async () => true }), fails("scope"));
  await assert.rejects(adapter.create(action, { ...options, signal: AbortSignal.abort() }), fails("scope"));
  state.reply = path => { if (path === tagPath) state.credentialAllowed = false; };
  await assert.rejects(adapter.create(action, options), fails("scope"));
  assert.deepEqual(posts(), []);
  assert.deepEqual(state.begins, []);
  state.credentialAllowed = true;
  delete state.reply;
  let attempts = 0;
  const results = await Promise.allSettled([1, 2].map(() => adapter.create(action, { ...options, begin(value) {
    if (++attempts !== 1) return false;
    return options.begin(value);
  } })));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.find(result => result.status === "rejected").reason.code, "github_release_scope");
  assert.equal(posts().length, 1);
});

test("denials, uncertain dispatch and incorrect draft evidence do not replay or attempt another mutation", async () => {
  for (const [code, change] of [
    ["denied", state => { state.reply = (path, options) => options.method === "POST" && Response.json({ message: "private GitHub denial" }, { status: 422 }); }],
    ["unknown", state => { state.reply = (path, options) => options.method === "POST" && new Response(null, { status: 409 }); }],
    ["unknown", state => { state.reply = (path, options) => { if (options.method === "POST") throw new Error(token); }; }],
    ["unknown", state => { state.reply = (path, options) => options.method === "POST" && Response.redirect("https://untrusted.invalid", 307); }],
    ["unknown", state => { state.createdPatch = { draft: false }; }],
    ["unknown", state => { state.createdPatch = { author: { ...bot, id: bot.id + 1 } }; }],
    ["unknown", state => { state.createdPatch = { url: "https://untrusted.invalid" }; }],
    ["unknown", state => { state.savedPatch = { body: "different body" }; }],
    ["unknown", state => { state.savedPatch = { id: releaseId + 1 }; }],
    ["unknown", state => { state.savedPatch = { published_at: "2026-12-05T13:00:00Z", assets: [{}] }; }],
    ["unknown", state => { state.reply = path => { if (path === releasePath) state.tagSha = "3".repeat(40); }; }],
  ]) {
    const { adapter, state, options, posts } = fixture();
    const action = await adapter.review(proposal);
    change(state);
    await assert.rejects(adapter.create(action, options), fails(code));
    assert.equal(posts().length, 1);
    assert.equal(state.begins.length, 1);
    assert.ok(state.calls.every(call => !call.path.includes("/releases/tags/")));
  }
});
