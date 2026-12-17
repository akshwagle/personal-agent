import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubIssueLabel, githubIssueLabelAction, githubIssueLabelOperation } from "../src/github-issue-label.js";

const app = { kind: "github-app-issue-comment", bindingId: "c".repeat(48), owner: "fixture-owner", repo: "fixture-repo",
  repositoryId: 350, visibility: "private", appId: 28, appSlug: "fixture-issue-app", installationId: 29 };
const botLogin = `${app.appSlug}[bot]`;
const botUserId = 30;
const identity = { type: "github-app", appId: app.appId, appSlug: app.appSlug, installationId: app.installationId };
const repository = { fullDatabaseId: "350", nameWithOwner: "Fixture-Owner/Fixture-Repo", visibility: "PRIVATE", isArchived: false, hasIssuesEnabled: true };
const issue = { __typename: "Issue", id: "I_fixture_issue", number: 42, title: "A fixture issue", closed: false, viewerCanLabel: true,
  url: "https://github.com/Fixture-Owner/Fixture-Repo/issues/42", repository };
const label = { __typename: "Label", id: "LA_fixture_label", name: "ready for review", repository };
const selection = { issueNumber: issue.number, labelName: label.name };
const prior = { id: "LA_fixture_other_label", name: "documentation" };
const url = "https://github.com/fixture-owner/fixture-repo/issues/42";
const token = "ghs_fixtureIssueApp000000000";
const allow = () => true;

function membership(nodes, totalCount = nodes.length) {
  return { nodes, totalCount, pageInfo: { hasNextPage: totalCount > nodes.length } };
}

function fixture({ existing = false } = {}) {
  const calls = [];
  const intents = [];
  let mintCount = 0;
  let live = { ...app, status: "connected" };
  let hasLabel = existing;
  let override;
  let permissions = { issues: "write", metadata: "read" };

  const broker = createGitHubIssueLabel({ now: () => 1_000, appAccount: {
    status: () => live,
    async mint(bindingId, { authorize }) {
      mintCount++;
      assert.equal(bindingId, app.bindingId);
      assert.equal(authorize(app), true);
      assert.equal(authorize({ ...app, kind: "github-app-branch-publish" }), false);
      const credential = { scope: app, actor: identity, permissions, expiresAt: 600_000, isCurrent: () => authorize(app) };
      Object.defineProperty(credential, "token", { value: token });
      return credential;
    },
  }, fetcher(endpoint, request) {
    assert.equal(endpoint.origin, "https://api.github.com");
    assert.equal(request.headers.Authorization, `Bearer ${token}`);
    assert.equal(request.redirect, "error");
    assert.equal(request.cache, "no-store");
    if (endpoint.pathname !== "/graphql") {
      assert.equal(endpoint.pathname, `/users/${encodeURIComponent(botLogin)}`);
      assert.equal(request.method, "GET");
      calls.push({ name: "bot" });
      return override?.("bot") ?? Response.json({ type: "Bot", login: botLogin, id: botUserId });
    }
    assert.equal(request.method, "POST");
    assert.equal(request.headers["X-Github-Next-Global-ID"], "1");
    const { query, variables } = JSON.parse(request.body);
    const name = /^(query|mutation) (\w+)/.exec(query)?.[2];
    calls.push({ name, query, variables });
    const saved = { ...issue, labels: membership(hasLabel ? [prior, { id: label.id, name: label.name }] : [prior]) };
    const replacement = override?.(name, variables, saved);
    if (replacement) return replacement;
    if (name === "PersonalAgentIssueLabelPreview") {
      assert.match(query, /label\(name: \$name\)/);
      assert.match(query, /labels\(first: 50\)/);
      assert.deepEqual(variables, { owner: app.owner, repo: app.repo, number: issue.number, name: label.name });
      return Response.json({ data: { repository: { ...repository, issue: saved, label } } });
    }
    if (name === "PersonalAgentIssueLabelTarget") {
      assert.match(query, /labels\(first: 50\)/);
      assert.deepEqual(variables, { issue: issue.id, label: label.id });
      return Response.json({ data: { issue: saved, label } });
    }
    assert.equal(name, "PersonalAgentAddIssueLabel");
    assert.match(query, /addLabelsToLabelable\(input: \$input\)/);
    const intent = intents.at(-1);
    assert.ok(intent);
    assert.deepEqual(variables.input, { labelableId: issue.id, labelIds: [label.id], clientMutationId: intent.clientMutationId });
    hasLabel = true;
    return Response.json({ data: { addLabelsToLabelable: { clientMutationId: intent.clientMutationId,
      labelable: { __typename: "Issue", id: issue.id } } } });
  } });

  const prepare = () => broker.prepare(selection, { authorize: allow });
  const begin = intent => { intents.push(intent); return true; };
  return { broker, prepare, begin, intents, calls, get mints() { return mintCount; },
    use(fn) { override = fn; }, rebind(bindingId) { live = { ...live, bindingId }; }, setPermissions(value) { permissions = value; },
    setMembership(value) { hasLabel = value; } };
}

test("GitHub label writer binds one repository-owned Label node to one exact Issue node", async () => {
  const f = fixture();
  const previews = [];
  const { action, issue: summary, alreadyPresent } = await f.broker.prepare(selection, { authorize(value) { previews.push(value); return true; } });
  const { kind, ...scope } = app;
  assert.deepEqual(action, { operation: githubIssueLabelOperation, ...scope, ...selection, issueId: issue.id, labelId: label.id, botLogin, botUserId });
  assert.deepEqual(githubIssueLabelAction(action), action);
  assert.deepEqual(summary, { url, title: issue.title });
  assert.equal(alreadyPresent, false);
  assert.ok(previews.length && previews.every(value => value.labelName === label.name && value.issueNumber === issue.number));
  const receipt = await f.broker.execute(action, { authorize(value) { assert.deepEqual(value, action); return true; }, begin: f.begin });
  assert.deepEqual(receipt, { outcome: "added", repositoryId: app.repositoryId, issueId: issue.id, ...selection, labelId: label.id, url,
    actor: { ...identity, botLogin, botUserId } });
  assert.equal(f.intents.length, 1);
  assert.equal(JSON.stringify(receipt).includes(token), false);
  assert.deepEqual(f.calls.map(row => row.name), ["bot", "PersonalAgentIssueLabelPreview", "bot", "PersonalAgentIssueLabelTarget",
    "PersonalAgentAddIssueLabel", "PersonalAgentIssueLabelTarget"]);
});

test("GitHub returns an idempotent receipt when the exact label is present without recording a write", async () => {
  const f = fixture({ existing: true });
  const { action, alreadyPresent } = await f.prepare();
  assert.equal(alreadyPresent, true);
  f.use((name, _variables, currentIssue) => name === "PersonalAgentIssueLabelTarget" ? Response.json({ data: {
    issue: { ...currentIssue, viewerCanLabel: false, labels: membership(currentIssue.labels.nodes, 75) }, label,
  } }) : undefined);
  const receipt = await f.broker.execute(action, { authorize: allow, begin: f.begin });
  assert.equal(receipt.outcome, "already_present");
  assert.equal(f.intents.length, 0);
  assert.equal(f.calls.filter(row => row.name === "PersonalAgentAddIssueLabel").length, 0);

  const concurrent = fixture();
  const preview = await concurrent.prepare();
  assert.equal(preview.alreadyPresent, false);
  concurrent.setMembership(true);
  assert.equal((await concurrent.broker.execute(preview.action, { authorize: allow, begin: concurrent.begin })).outcome, "already_present");
  assert.equal(concurrent.intents.length, 0);
});

test("GitHub denies preflight on repository, Issue or Label identity drift, and unverified absence", async () => {
  const f = fixture();
  const { action } = await f.prepare();
  const cases = [
    { issue: { closed: true } }, { issue: { __typename: "PullRequest" } }, { issue: { id: "I_wrong" } },
    { issue: { number: 43 } }, { issue: { repository: { ...repository, fullDatabaseId: "351" } } },
    { issue: { repository: { ...repository, visibility: "PUBLIC" } } }, { issue: { viewerCanLabel: false } },
    { label: { id: "LA_recreated" } }, { label: { name: "renamed" } }, { label: { name: "Ready for review" } },
    { label: { repository: { ...repository, fullDatabaseId: "351" } } },
    { issue: { labels: membership([{ id: "LA_recreated", name: label.name }]) } },
    { issue: { labels: membership([{ id: label.id, name: "renamed" }]) } },
  ];
  for (const change of cases) {
    f.use((name, _variables, currentIssue) => name === "PersonalAgentIssueLabelTarget" ? Response.json({ data: {
      issue: { ...currentIssue, ...change.issue }, label: { ...label, ...change.label },
    } }) : undefined);
    await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_label_target" });
  }
  for (const labels of [membership([prior], 75), { ...membership([prior]), pageInfo: {} }, membership([prior, prior])]) {
    f.use((name, _variables, currentIssue) => name === "PersonalAgentIssueLabelTarget" ? Response.json({ data: {
      issue: { ...currentIssue, labels }, label,
    } }) : undefined);
    await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_label_membership" });
  }
  assert.equal(f.intents.length, 0);
  assert.equal(f.calls.filter(row => row.name === "PersonalAgentAddIssueLabel").length, 0);
});

test("GitHub label writes require exact approval, a current Issues-only grant and a durable begin", async () => {
  const f = fixture();
  for (const variant of [{ labelName: "\n" }, { labelName: "  x" }, { labelName: "é".repeat(129) }, { issueNumber: 0 }, { labelId: label.id }]) {
    await assert.rejects(f.broker.prepare({ ...selection, ...variant }, { authorize: allow }), { code: "github_label_scope" });
  }
  assert.equal(f.mints, 0);
  const { action } = await f.prepare();
  f.calls.length = 0;
  await assert.rejects(f.broker.execute(action, { authorize: () => false, begin: f.begin }), { code: "github_label_scope" });
  f.rebind("d".repeat(48));
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_label_scope" });
  f.rebind(app.bindingId);
  f.setPermissions({ issues: "write", metadata: "read", pull_requests: "write" });
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_label_identity" });
  assert.equal(f.calls.length, 0);
  f.setPermissions({ issues: "write", metadata: "read" });
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin() {} }), { code: "github_label_scope" });
  assert.equal(f.intents.length, 0);
  assert.equal(f.calls.filter(row => row.name === "PersonalAgentAddIssueLabel").length, 0);
});

test("an ambiguous mutation has no replay and inconsistent readback reports an unknown outcome", async () => {
  const failures = [() => { throw new Error(token); }, () => Response.json({ errors: [{ message: token }] }),
    (_name, variables) => Response.json({ data: { addLabelsToLabelable: { clientMutationId: variables.input.clientMutationId,
      labelable: { __typename: "Issue", id: "I_wrong" } } } })];
  for (const reply of failures) {
    const f = fixture();
    const { action } = await f.prepare();
    f.use((name, variables) => name === "PersonalAgentAddIssueLabel" ? reply(name, variables) : undefined);
    await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), error =>
      error.code === "github_label_unknown" && !error.message.includes(token));
    assert.deepEqual(f.calls.map(row => row.name).slice(2), ["bot", "PersonalAgentIssueLabelTarget", "PersonalAgentAddIssueLabel"]);
  }

  const f = fixture();
  const { action } = await f.prepare();
  f.use((name, _variables, currentIssue) => name === "PersonalAgentIssueLabelTarget" && f.intents.length
    ? Response.json({ data: { issue: { ...currentIssue, labels: membership([prior]) }, label } }) : undefined);
  await assert.rejects(f.broker.execute(action, { authorize: allow, begin: f.begin }), { code: "github_label_unknown" });
  assert.deepEqual(f.calls.map(row => row.name).slice(2), ["bot", "PersonalAgentIssueLabelTarget", "PersonalAgentAddIssueLabel",
    "PersonalAgentIssueLabelTarget"]);
});
