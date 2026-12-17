import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createGitHubIssueComment, githubIssueCommentAction, githubIssueCommentOperation } from "../src/github-issue-comment.js";

const scope = { kind: "github-app-issue-comment", bindingId: "1".repeat(48), owner: "fixture-owner", repo: "fixture-repo",
  repositoryId: 790, visibility: "private", appId: 300, appSlug: "fixture-comment", installationId: 310 };
const actor = { type: "github-app", appId: scope.appId, appSlug: scope.appSlug, installationId: scope.installationId };
const bot = { __typename: "Bot", login: "fixture-comment[bot]", databaseId: 340 };
const repo = { fullDatabaseId: String(scope.repositoryId), nameWithOwner: "Fixture-Owner/Fixture-Repo", visibility: "PRIVATE",
  isArchived: false, hasIssuesEnabled: true };
const issue = { __typename: "Issue", id: "I_fixture_node", number: 41, title: "Fixture approval issue", closed: false, locked: false,
  url: "https://github.com/Fixture-Owner/Fixture-Repo/issues/41" };
const instance = { id: "IC_fixture_node", number: "3000000001" };
const permalink = `https://github.com/${scope.owner}/${scope.repo}/issues/41#issuecomment-${instance.number}`;
const body = "The fixture check passed.\n\nReviewed result: ready.";
const bodySha256 = createHash("sha256").update(body).digest("hex");
const comment = { __typename: "IssueComment", id: instance.id, fullDatabaseId: instance.number,
  url: `https://github.com/Fixture-Owner/Fixture-Repo/issues/41#issuecomment-${instance.number}`,
  author: bot, issue, pullRequest: null, repository: repo, body };
const input = { issueNumber: issue.number, body };
const token = "ghs_fixtureAppOnly01234567890";
const allow = () => true;

function fixture() {
  const requests = [];
  const minted = [];
  let current = { status: "connected", ...scope };
  let credentialExtras;
  let usable = true;
  let now = 1_000_000;
  let receive;
  let beginAccepted = false;
  const beginChecks = [];
  const appAccount = {
    status: () => current,
    async mint(bindingId, { authorize }) {
      minted.push(bindingId);
      assert.equal(bindingId, scope.bindingId);
      assert.equal(authorize(scope), true);
      assert.equal(authorize({ ...scope, kind: "github-app-branch-publish" }), false);
      assert.equal(authorize({ ...scope, repositoryId: scope.repositoryId + 1 }), false);
      const credential = { scope, actor, expiresAt: now + 600_000, permissions: { issues: "write", metadata: "read" },
        isCurrent: () => usable && authorize(scope), ...credentialExtras };
      Object.defineProperty(credential, "token", { value: token });
      return credential;
    },
  };
  const broker = createGitHubIssueComment({ appAccount, now: () => now, fetcher(url, request) {
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(request.redirect, "error");
    assert.equal(request.cache, "no-store");
    assert.equal(request.headers.Authorization, `Bearer ${token}`);
    assert.ok(request.signal instanceof AbortSignal);
    if (url.pathname !== "/graphql") {
      assert.equal(url.pathname, `/users/${encodeURIComponent(bot.login)}`);
      assert.equal(request.method, "GET");
      assert.equal(request.headers["X-GitHub-Api-Version"], "2026-03-10");
      requests.push({ name: "bot" });
      return receive?.("bot") ?? Response.json({ type: "Bot", login: bot.login, id: bot.databaseId });
    }

    assert.equal(request.method, "POST");
    assert.equal(request.headers["X-Github-Next-Global-ID"], "1");
    assert.equal(request.headers["X-GitHub-Api-Version"], undefined);
    const { query, variables } = JSON.parse(request.body);
    const name = /^(query|mutation) (\w+)/.exec(query)?.[2];
    requests.push({ name, query, variables });
    const replacement = receive?.(name, variables);
    if (replacement) return replacement;
    switch (name) {
      case "PersonalAgentIssueCommentPreview":
        assert.deepEqual(variables, { owner: scope.owner, repo: scope.repo, number: issue.number });
        return Response.json({ data: { repository: { ...repo, issue } } });
      case "PersonalAgentIssueCommentTarget":
        assert.deepEqual(variables, { id: issue.id });
        return Response.json({ data: { node: { ...issue, repository: repo } } });
      case "PersonalAgentAddIssueComment": {
        assert.equal(beginAccepted, true);
        assert.equal(variables.input.subjectId, issue.id);
        assert.equal(variables.input.body, body);
        assert.equal(variables.input.clientMutationId, beginChecks.at(-1).clientMutationId);
        return Response.json({ data: { addComment: { clientMutationId: variables.input.clientMutationId,
          subject: { __typename: "Issue", id: issue.id }, commentEdge: { node: comment } } } });
      }
      case "PersonalAgentIssueCommentReceipt":
        assert.deepEqual(variables, { id: instance.id });
        return Response.json({ data: { node: comment } });
      default: assert.fail(`Unexpected GraphQL operation ${name}`);
    }
  } });
  function begin(intent) { beginChecks.push(intent); beginAccepted = true; return true; }
  return { broker, requests, minted, begin, beginChecks, use(fn) { receive = fn; }, changeApp(fields) { current = { ...current, ...fields }; },
    changeCredential(fields) { credentialExtras = fields; }, revokeCredential() { usable = false; }, advance(ms) { now += ms; } };
}

test("prepares an exact issue comment and returns a verified readback after one authorized mutation", async () => {
  const f = fixture();
  const previews = [];
  const { action, issue: preview } = await f.broker.prepare(input, { authorize(value) { previews.push(value); return true; } });
  assert.deepEqual(preview, { url: `https://github.com/${scope.owner}/${scope.repo}/issues/41`, title: issue.title });
  const { kind, ...app } = scope;
  assert.deepEqual(action, { operation: githubIssueCommentOperation, ...app, issueNumber: issue.number, issueId: issue.id,
    botLogin: bot.login, botUserId: bot.databaseId, body, bodySha256 });
  assert.deepEqual(githubIssueCommentAction(action), action);
  assert.ok(previews.every(value => value.body === body && value.bodySha256 === bodySha256 && value.repositoryId === scope.repositoryId));
  assert.equal(JSON.stringify(action).includes(token), false);
  assert.deepEqual(f.requests.map(row => row.name), ["bot", "PersonalAgentIssueCommentPreview"]);

  const receipt = await f.broker.execute(action, { authorize(value) { assert.deepEqual(value, action); return true; }, begin: f.begin });
  assert.deepEqual(receipt, { repositoryId: scope.repositoryId, issueId: issue.id, issueNumber: issue.number, bodySha256,
    commentId: instance.number, commentNodeId: instance.id, url: permalink, actor: { ...actor, botLogin: bot.login, botUserId: bot.databaseId } });
  assert.deepEqual(f.requests.map(row => row.name).slice(2), ["bot", "PersonalAgentIssueCommentTarget", "PersonalAgentAddIssueComment",
    "PersonalAgentIssueCommentReceipt"]);
  assert.deepEqual(f.minted, [scope.bindingId, scope.bindingId]);
  assert.equal(f.beginChecks.length, 1);
  assert.match(f.beginChecks[0].clientMutationId, /^[a-f0-9]{48}$/);
  assert.equal(Object.hasOwn(f.beginChecks[0], "body"), false);
  const mutation = f.requests.find(row => row.name === "PersonalAgentAddIssueComment");
  assert.ok(!mutation.query.includes(body));
});

test("blocks bad use, broad App permissions and stale bindings before any comment request", async () => {
  const f = fixture();
  await assert.rejects(f.broker.prepare(input, { authorize: () => false }), { code: "github_comment_scope" });
  for (const change of [{ issueNumber: 0 }, { issueNumber: "41" }, { repositoryId: 9 }, { body: " " }, { body: "hi\rbye" },
    { body: "api: github_pat_fakefakefakefakefakefakefakefake" }, { body: "é".repeat(4_001) }]) {
    await assert.rejects(f.broker.prepare({ ...input, ...change }, { authorize: allow }), { code: "github_comment_scope" });
  }
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.minted, []);
  const { action } = await f.broker.prepare(input, { authorize: allow });
  f.requests.length = 0;
  for (const change of [{ body: "different body" }, { commentId: instance.id }, { issueId: "bad node id" }, { botLogin: "anonymous" }]) {
    await assert.rejects(f.broker.execute({ ...action, ...change }, { authorize: allow, begin: f.begin }), { code: "github_comment_scope" });
  }
  await assert.rejects(f.broker.execute(action, { authorize: () => false, begin: f.begin }), { code: "github_comment_scope" });
  f.changeApp({ bindingId: "2".repeat(48) });
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_comment_scope" });
  f.changeApp({ bindingId: scope.bindingId });
  f.changeCredential({ permissions: { issues: "write", metadata: "read", contents: "write" } });
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_comment_identity" });
  f.changeCredential({ scope: { ...scope, kind: "github-app-branch-publish" } });
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_comment_identity" });
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.beginChecks, []);
});

test("rechecks immutable issue ID, repository, visibility, state and bot before begin", async () => {
  const f = fixture();
  const { action } = await f.broker.prepare(input, { authorize: allow });
  f.requests.length = 0;
  for (const change of [{ id: "I_other" }, { __typename: "PullRequest" }, { closed: true }, { locked: true }, { number: 42 },
    { repository: { ...repo, fullDatabaseId: "12" } }, { repository: { ...repo, visibility: "PUBLIC" } }]) {
    f.use(name => name === "PersonalAgentIssueCommentTarget" ? Response.json({ data: { node: { ...issue, repository: repo, ...change } } }) : undefined);
    await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_comment_target" });
  }
  f.use(name => name === "bot" ? Response.json({ type: "Bot", login: bot.login, id: bot.databaseId + 1 }) : undefined);
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_comment_identity" });
  assert.ok(f.requests.every(row => ["bot", "PersonalAgentIssueCommentTarget"].includes(row.name)));
  assert.deepEqual(f.beginChecks, []);
});

test("issues one mutation across competing calls only when begin grants the durable dispatch", async () => {
  const f = fixture();
  const { action } = await f.broker.prepare(input, { authorize: allow });
  let used = false;
  function begin(intent) {
    if (used) return false;
    used = true;
    return f.begin(intent);
  }
  const results = await Promise.allSettled([f.broker.execute(action, { authorize: allow, begin }), f.broker.execute(action, { authorize: allow, begin })]);
  assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
  assert.equal(results.find(row => row.status === "rejected").reason.code, "github_comment_scope");
  assert.equal(f.requests.filter(row => row.name === "PersonalAgentAddIssueComment").length, 1);
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin() {} }), { code: "github_comment_scope" });
  assert.equal(f.requests.filter(row => row.name === "PersonalAgentAddIssueComment").length, 1);
});

test("unknown mutation outcome or tampered receipt never triggers a second mutation or speculative read", async () => {
  const ambiguous = [() => { throw new Error("fixture network interruption with private diagnostics"); },
    () => Response.redirect("https://api.github.com/other"),
    () => Response.json({ data: {}, errors: [{ message: token }] }),
    (_name, variables) => Response.json({ data: { addComment: { clientMutationId: variables.input.clientMutationId,
      subject: { __typename: "Issue", id: issue.id }, commentEdge: { node: { ...comment, url: `${comment.url}?different` } } } } })];
  for (const result of ambiguous) {
    const f = fixture();
    const { action } = await f.broker.prepare(input, { authorize: allow });
    f.use((name, variables) => name === "PersonalAgentAddIssueComment" ? result(name, variables) : undefined);
    await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), error =>
      error.code === "github_comment_unknown" && !error.message.includes(token));
    assert.deepEqual(f.requests.map(row => row.name).slice(2), ["bot", "PersonalAgentIssueCommentTarget", "PersonalAgentAddIssueComment"]);
  }

  const f = fixture();
  const { action } = await f.broker.prepare(input, { authorize: allow });
  f.use(name => name === "PersonalAgentIssueCommentReceipt" ? Response.json({ data: { node: { ...comment, body: "changed body" } } }) : undefined);
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_comment_unknown" });
  assert.deepEqual(f.requests.map(row => row.name).slice(2), ["bot", "PersonalAgentIssueCommentTarget", "PersonalAgentAddIssueComment",
    "PersonalAgentIssueCommentReceipt"]);
});

test("cancellation and credential changes stop preflight and deny activity after an accepted begin", async () => {
  const f = fixture();
  const { action } = await f.broker.prepare(input, { authorize: allow });
  const preflight = new AbortController();
  preflight.abort();
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin, signal: preflight.signal }), { code: "github_comment_cancelled" });
  f.use(name => { if (name === "PersonalAgentIssueCommentTarget") f.advance(600_001); });
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_comment_scope" });
  assert.deepEqual(f.beginChecks, []);
  f.use(undefined);
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin(intent) { f.revokeCredential(); return f.begin(intent); } }),
    { code: "github_comment_unknown" });
  assert.equal(f.beginChecks.length, 1);
  assert.equal(f.requests.some(row => row.name === "PersonalAgentAddIssueComment"), false);
});
