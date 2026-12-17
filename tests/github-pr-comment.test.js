import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createGitHubPrComment, githubPrCommentAction, githubPrCommentOperation } from "../src/github-pr-comment.js";

const app = { kind: "github-app-issue-comment", bindingId: "e".repeat(48), owner: "fixture-owner", repo: "fixture-repo",
  repositoryId: 991, visibility: "private", appId: 96, appSlug: "fixture-issue-bot", installationId: 138 };
const actor = { type: "github-app", appId: app.appId, appSlug: app.appSlug, installationId: app.installationId };
const bot = { __typename: "Bot", login: `${app.appSlug}[bot]`, databaseId: 236 };
const repository = { fullDatabaseId: "991", nameWithOwner: "Fixture-Owner/Fixture-Repo", visibility: "PRIVATE", isArchived: false };
const url = "https://github.com/fixture-owner/fixture-repo/pull/24";
const pull = { __typename: "PullRequest", id: "PR_fixture", number: 24, state: "OPEN", locked: false,
  title: "Fixture pull request", url: "https://github.com/Fixture-Owner/Fixture-Repo/pull/24", repository };
const body = "Reviewed the fixture summary.\n\nThe **expected** behavior is documented.";
const input = { pullNumber: pull.number, body };
const bodySha256 = createHash("sha256").update(body, "utf8").digest("hex");
const comment = { __typename: "IssueComment", id: "IC_fixture_pr_comment", fullDatabaseId: "3000005006", body,
  url: `${pull.url}#issuecomment-3000005006`, author: bot, pullRequest: pull, repository };
const allow = () => true;
const token = "ghs_fixtureIssuesOnly00000000000";

function mutationReply(variables, response = comment, changes = {}) {
  return Response.json({ data: { addComment: { clientMutationId: variables.input.clientMutationId,
    subject: { __typename: "PullRequest", id: pull.id }, commentEdge: { node: response }, ...changes } } });
}

function fixture() {
  const calls = [];
  const intents = [];
  let status = { status: "connected", ...app };
  let permission = { issues: "write", metadata: "read" };
  let mintCount = 0;
  let override;
  const broker = createGitHubPrComment({ now: () => 20_000,
    appAccount: { status: () => status,
      async mint(bindingId, { authorize }) {
        mintCount++;
        assert.equal(bindingId, app.bindingId);
        assert.equal(authorize(app), true);
        assert.equal(authorize({ ...app, kind: "github-app-branch-publish" }), false);
        const credential = { scope: app, actor, permissions: permission, expiresAt: 120_000, isCurrent: () => authorize(app) };
        Object.defineProperty(credential, "token", { value: token });
        return credential;
      } },
    fetcher(endpoint, request) {
      assert.equal(endpoint.origin, "https://api.github.com");
      assert.equal(request.redirect, "error");
      assert.equal(request.headers.Authorization, `Bearer ${token}`);
      if (endpoint.pathname !== "/graphql") {
        assert.equal(endpoint.pathname, `/users/${encodeURIComponent(bot.login)}`);
        assert.equal(request.method, "GET");
        calls.push({ name: "bot" });
        return override?.("bot") ?? Response.json({ login: bot.login, id: bot.databaseId, type: "Bot" });
      }
      assert.equal(request.method, "POST");
      assert.equal(request.headers["X-Github-Next-Global-ID"], "1");
      const { query, variables } = JSON.parse(request.body);
      const name = /^(?:query|mutation) (\w+)/.exec(query)?.[1];
      calls.push({ name, query, variables });
      const replacement = override?.(name, variables);
      if (replacement) return replacement;
      if (name === "PersonalAgentPrCommentPreview") {
        assert.deepEqual(variables, { owner: app.owner, repo: app.repo, number: pull.number });
        assert.match(query, /pullRequest\(number: \$number\)/);
        return Response.json({ data: { repository: { ...repository, pullRequest: pull } } });
      }
      if (name === "PersonalAgentPrCommentTarget") {
        assert.deepEqual(variables, { id: pull.id });
        return Response.json({ data: { node: pull } });
      }
      assert.doesNotMatch(query, /\b(?:issue\s*\{|addPullRequestReview\w*\b|submitPullRequestReview\b|reviewThreads\b)/);
      if (name === "PersonalAgentPrCommentReceipt") {
        assert.deepEqual(variables, { id: comment.id });
        return Response.json({ data: { node: comment } });
      }
      assert.equal(name, "PersonalAgentAddPrComment");
      assert.match(query, /\baddComment\(input: \$input\)/);
      assert.ok(intents.length);
      assert.deepEqual(variables.input, { subjectId: pull.id, body, clientMutationId: intents.at(-1).clientMutationId });
      return mutationReply(variables);
    },
  });
  const begin = intent => { intents.push(intent); return true; };
  return { broker, calls, intents, begin, prepare: () => broker.prepare(input, { authorize: allow }), get mints() { return mintCount; },
    setStatus(overrides) { status = { ...status, ...overrides }; }, setPermissions(value) { permission = value; }, use(respond) { override = respond; } };
}

test("PR conversation comments use the existing Issues App, one exact PR node and one checked provider receipt", async () => {
  const f = fixture();
  const previews = [];
  const { action, pullRequest } = await f.broker.prepare(input, { authorize(proposal) { previews.push(proposal); return true; } });
  const { kind, ...scope } = app;
  assert.deepEqual(action, { operation: githubPrCommentOperation, ...scope, ...input, pullRequestId: pull.id,
    botLogin: bot.login, botUserId: bot.databaseId, bodySha256 });
  assert.deepEqual(githubPrCommentAction(action), action);
  assert.deepEqual(pullRequest, { url, title: pull.title });
  assert.ok(previews.length && previews.every(proposal => proposal.body === body && proposal.pullNumber === pull.number));
  assert.deepEqual(f.calls.map(row => row.name), ["bot", "PersonalAgentPrCommentPreview"]);

  const receipt = await f.broker.execute(action, { authorize(value) { assert.deepEqual(value, action); return true; }, begin: f.begin });
  assert.deepEqual(receipt, { repositoryId: app.repositoryId, pullNumber: pull.number, pullRequestId: pull.id, bodySha256,
    commentId: comment.fullDatabaseId, commentNodeId: comment.id, url: `${url}#issuecomment-${comment.fullDatabaseId}`,
    actor: { ...actor, botLogin: bot.login, botUserId: bot.databaseId } });
  assert.deepEqual(f.calls.map(row => row.name).slice(2), ["bot", "PersonalAgentPrCommentTarget", "PersonalAgentAddPrComment",
    "PersonalAgentPrCommentReceipt"]);
  assert.equal(f.intents.length, 1);
  assert.equal(Object.hasOwn(f.intents[0], "body"), false);
  assert.equal(JSON.stringify(receipt).includes(token), false);
});

test("PR comment approval excludes reviews, diff annotations, issue comments and broader App permissions", async () => {
  const f = fixture();
  for (const variant of [{ path: "some-file.js", line: 12, side: "RIGHT" }, { event: "APPROVE" }, { commitId: "a".repeat(40) },
    { pullNumber: 0 }, { pullNumber: "24" }, { body: "empty\r" }, { body: " " }, { body: "é".repeat(4_001) }]) {
    await assert.rejects(f.broker.prepare({ ...input, ...variant }, { authorize: allow }), { code: "github_pr_comment_scope" });
  }
  await assert.rejects(f.broker.prepare(input, { authorize: () => false }), { code: "github_pr_comment_scope" });
  assert.equal(f.mints, 0);
  const { action } = await f.prepare();
  f.calls.length = 0;
  for (const variant of [{ operation: "github.createIssueComment" }, { issueId: pull.id }, { body: "changed" }, { review: "APPROVE" },
    { reviewThreadId: "RT_other" }, { line: 7 }, { pullRequestId: "invalid node id" }, { botLogin: "other-bot[bot]" }]) {
    await assert.rejects(f.broker.execute({ ...action, ...variant }, { authorize: allow, begin: f.begin }), { code: "github_pr_comment_scope" });
  }
  f.setStatus({ bindingId: "f".repeat(48) });
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_pr_comment_scope" });
  f.setStatus({ bindingId: app.bindingId });
  f.setPermissions({ pull_requests: "write", issues: "write", metadata: "read" });
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_pr_comment_identity" });
  assert.deepEqual(f.intents, []);
  assert.deepEqual(f.calls, []);
});

test("PR preflight denies a different type, repo, visibility, number, lock, closed state or bot before dispatch", async () => {
  const f = fixture();
  const { action } = await f.prepare();
  for (const change of [{ __typename: "Issue" }, { number: 25 }, { id: "PR_other" }, { state: "MERGED" }, { state: "CLOSED" }, { locked: true },
    { repository: { ...repository, fullDatabaseId: "992" } }, { repository: { ...repository, visibility: "PUBLIC" } },
    { repository: { ...repository, isArchived: true } }, { url: "https://github.com/fixture-owner/fixture-repo/issues/24" }]) {
    f.use(name => name === "PersonalAgentPrCommentTarget" ? Response.json({ data: { node: { ...pull, ...change } } }) : undefined);
    await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_pr_comment_target" });
  }
  f.use(name => name === "bot" ? Response.json({ login: bot.login, id: bot.databaseId + 1, type: "Bot" }) : undefined);
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_pr_comment_identity" });
  assert.equal(f.intents.length, 0);
  assert.equal(f.calls.some(row => row.name === "PersonalAgentAddPrComment"), false);
});

test("unsupported Issues-only GraphQL preflight or mutation has no alternate provider write", async () => {
  const f = fixture();
  const { action } = await f.prepare();
  f.use(name => name === "PersonalAgentPrCommentTarget" ? Response.json({ errors: [{ message: "fixture permission denial" }] }, { status: 401 }) : undefined);
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_pr_comment_unavailable" });
  assert.equal(f.intents.length, 0);
  f.calls.length = 0;
  f.use(name => name === "PersonalAgentAddPrComment" ? Response.json({ errors: [{ message: token }] }, { status: 401 }) : undefined);
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), error =>
    error.code === "github_pr_comment_unknown" && !error.message.includes(token));
  assert.deepEqual(f.calls.map(row => row.name), ["bot", "PersonalAgentPrCommentTarget", "PersonalAgentAddPrComment"]);
});

test("a wrong linked PR, comment type, exact body, bot, or canonical PR link blocks the receipt", async () => {
  const wrongSubject = fixture();
  const scoped = await wrongSubject.prepare();
  wrongSubject.use((name, variables) => name === "PersonalAgentAddPrComment"
    ? mutationReply(variables, comment, { subject: { __typename: "Issue", id: pull.id } }) : undefined);
  await assert.rejects(wrongSubject.broker.execute(scoped.action, { authorize: allow, begin: wrongSubject.begin }), { code: "github_pr_comment_unknown" });
  assert.equal(wrongSubject.calls.some(row => row.name === "PersonalAgentPrCommentReceipt"), false);

  for (const change of [{ pullRequest: null }, { pullRequest: { ...pull, id: "PR_wrong" } }, { pullRequest: { ...pull, number: 25 } },
    { url: "https://github.com/fixture-owner/fixture-repo/issues/24#issuecomment-3000005006" }, { url: `${comment.url}?different` },
    { url: "https://fixture.invalid/fixture-owner/fixture-repo/pull/24#issuecomment-3000005006" }, { __typename: "PullRequestReviewComment" },
    { author: { ...bot, databaseId: bot.databaseId + 1 } }, { body: body + "\n" }, { id: "IC_wrong" }, { fullDatabaseId: "3000005007" },
    { repository: { ...repository, visibility: "PUBLIC" } }]) {
    const f = fixture();
    const { action } = await f.prepare();
    f.use(name => name === "PersonalAgentPrCommentReceipt" ? Response.json({ data: { node: { ...comment, ...change } } }) : undefined);
    await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_pr_comment_unknown" });
    assert.equal(f.intents.length, 1);
    assert.equal(f.calls.filter(row => row.name === "PersonalAgentAddPrComment").length, 1);
  }
});

test("a lost mutation reply stops, and concurrent execution requires a single durable begin", async () => {
  const f = fixture();
  const { action } = await f.prepare();
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin() {} }), { code: "github_pr_comment_scope" });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin, signal: controller.signal }), { code: "github_pr_comment_cancelled" });
  assert.equal(f.intents.length, 0);
  f.use(name => { if (name === "PersonalAgentAddPrComment") throw new Error(token); });
  let dispatched = false;
  const begin = intent => {
    if (dispatched) return false;
    dispatched = true;
    return f.begin(intent);
  };
  const results = await Promise.allSettled([f.broker.execute(action, { authorize: allow, begin }), f.broker.execute(action, { authorize: allow, begin })]);
  assert.deepEqual(results.map(row => row.reason.code).sort(), ["github_pr_comment_scope", "github_pr_comment_unknown"]);
  assert.equal(f.intents.length, 1);
  assert.equal(f.calls.filter(row => row.name === "PersonalAgentAddPrComment").length, 1);
  assert.equal(f.calls.some(row => row.name === "PersonalAgentPrCommentReceipt"), false);
});
