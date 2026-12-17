import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubRepositoryDescription, githubRepositoryDescriptionOperation, githubRepositoryDescriptionView,
  GitHubRepositoryDescriptionError } from "../src/github-repository-description.js";

const scope = { kind: "github-app-repository-description", owner: "fixture-owner", repo: "fixture-repo", repositoryId: 731,
  visibility: "internal", bindingId: "a".repeat(48), appId: 15, appSlug: "fixture-description-app", installationId: 22,
  accountId: 123, accountType: "Organization" };
const { owner, repo, repositoryId, visibility, appId, appSlug, installationId } = scope;
const actor = { type: "github-app", appId, appSlug, installationId };
const url = `https://github.com/${owner}/${repo}`;
const rest = `https://api.github.com/repos/${owner}/${repo}`;
const previousDescription = "Original <literal> description";
const operation = githubRepositoryDescriptionOperation;
const proposed = { operation, description: "A new  description 🌱 and <literal>", acceptConcurrentEdit: true };
const readToken = "ghs_fixture-only-read-access";
const writeToken = "ghs_fixture-only-admin-access";
const repository = { id: repositoryId, full_name: "Fixture-Owner/Fixture-Repo", owner: { id: scope.accountId, login: "Fixture-Owner" },
  visibility, archived: false, disabled: false, html_url: "https://untrusted.invalid/" };

function fixture({ previous = previousDescription } = {}) {
  const state = { link: { ...scope, status: "connected" }, calls: [], begins: [], events: [], description: previous, time: 10_000, active: true };
  const account = { status: () => state.link };
  for (const [name, token] of [["mintRead", readToken], ["mint", writeToken]]) {
    account[name] = async (id, { authorize }) => {
      state.events.push(name);
      assert.equal(id, scope.bindingId);
      assert.equal(authorize(scope), true);
      const permissions = name === "mint" ? { administration: "write", metadata: "read" } : { metadata: "read" };
      return { scope, actor, permissions, token, expiresAt: state.time + 60_000,
        isCurrent: () => state.active && authorize(scope), ...state.credentialPatch?.[name] };
    };
  }
  const writer = createGitHubRepositoryDescription({ account, now: () => state.time, async fetcher(target, options) {
    const { method, headers, body } = options;
    assert.equal(target.href, rest);
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(headers["X-GitHub-Api-Version"], "2026-03-10");
    assert.equal(headers.Authorization, `Bearer ${method === "GET" ? readToken : writeToken}`);
    state.events.push(method);
    state.calls.push({ method, ...(body === undefined ? {} : { body: JSON.parse(body) }) });
    const override = state.respond?.(method);
    if (override !== undefined) return override;
    if (method === "PATCH") {
      assert.equal(headers["Content-Type"], "application/json");
      assert.ok(state.begins.length === 1);
      state.description = JSON.parse(body).description;
    }
    return Response.json({ ...repository, description: state.description, ...state.repositoryPatch?.[method] });
  } });
  const options = { authorize: () => true, begin(action) { state.events.push("begin"); state.begins.push(action); return true; } };
  const writes = () => state.calls.filter(item => item.method === "PATCH");
  return { writer, state, options, writes };
}

const fails = code => error => {
  assert.ok(error instanceof GitHubRepositoryDescriptionError);
  assert.equal(error.code, `github_description_${code}`);
  assert.doesNotMatch(JSON.stringify(error), /ghs_fixture|untrusted\.invalid|Original|new  description/);
  return true;
};

test("reviews exact prior and proposed text with Metadata read, PATCHes only description, and verifies using Metadata read again", async () => {
  const { writer, state, options, writes } = fixture();
  assert.deepEqual(writer.status(), { status: "connected", owner, repo, repositoryId, visibility, actor });
  const action = await writer.review(proposed, { authorize(selection) { assert.deepEqual(selection, proposed); return true; } });
  const view = { operation, owner, repo, repositoryId, visibility, actor, previousDescription, description: proposed.description, acceptConcurrentEdit: true };
  assert.deepEqual(githubRepositoryDescriptionView(action), view);
  assert.deepEqual(Object.keys(githubRepositoryDescriptionView(action)), Object.keys(view));
  assert.equal(writer.isCurrent(action), true);
  assert.deepEqual(state.events, ["mintRead", "GET"]);
  const receipt = await writer.update(action, { ...options, authorize(selection) { assert.deepEqual(selection, action); return true; } });
  assert.deepEqual(receipt, { owner, repo, repositoryId, visibility, actor, url, description: proposed.description });
  assert.deepEqual(state.events, ["mintRead", "GET", "mintRead", "mint", "GET", "begin", "PATCH", "GET"]);
  assert.deepEqual(state.begins, [action]);
  assert.deepEqual(writes(), [{ method: "PATCH", body: { description: proposed.description } }]);
});

test("an explicit empty string clears the description and permits a nullable provider representation", async () => {
  const { writer, state, options, writes } = fixture();
  const action = await writer.review({ ...proposed, description: "" });
  state.repositoryPatch = { PATCH: { description: null }, GET: { description: previousDescription } };
  state.respond = method => {
    if (method === "GET" && writes().length) return Response.json({ ...repository, description: null });
    return undefined;
  };
  assert.equal((await writer.update(action, options)).description, "");
  assert.deepEqual(writes(), [{ method: "PATCH", body: { description: "" } }]);
  const empty = fixture({ previous: null });
  await assert.rejects(empty.writer.review({ ...proposed, description: "" }), fails("scope"));
  assert.equal((await empty.writer.review(proposed)).previousDescription, null);
});

test("rejects unexpected fields and unsafe text before fetching, and rejects an unchanged description after review", async () => {
  const { writer, state } = fixture();
  for (const changes of [{ acceptConcurrentEdit: false }, { private: true }, { description: null }, { description: " Leading" },
    { description: "Trailing " }, { description: "one\ntwo" }, { description: "one\u2028two" }, { description: "bi\u202edi" },
    { description: "bad\ud800" }, { description: "🌱".repeat(351) }, { description: "ghp_FixtureOnly0000000000000000000000000000" }]) {
    await assert.rejects(writer.review({ ...proposed, ...changes }), fails("scope"));
  }
  assert.deepEqual(state.events, []);
  await assert.rejects(writer.review({ ...proposed, description: previousDescription }), fails("scope"));
  assert.deepEqual(state.events, ["mintRead", "GET"]);
  assert.equal((await writer.review({ ...proposed, description: "🌱".repeat(350) })).description, "🌱".repeat(350));
});

test("refuses rebound links and provider identities, stale prior values, broadened tokens and redirects before dispatch", async () => {
  for (const [code, mutate] of [
    ["scope", state => { state.link.bindingId = "b".repeat(48); }],
    ["scope", state => { state.active = false; }],
    ["unavailable", state => { state.credentialPatch = { mintRead: { permissions: { administration: "read", metadata: "read" } } }; }],
    ["unavailable", state => { state.credentialPatch = { mint: { permissions: { administration: "write", metadata: "read", contents: "write" } } }; }],
    ["unavailable", state => { state.credentialPatch = { mint: { actor: { ...actor, installationId: installationId + 1 } } }; }],
    ["unavailable", state => { state.credentialPatch = { mint: { scope: { ...scope, repositoryId: repositoryId + 1 } } }; }],
    ["unavailable", state => { state.respond = () => Response.redirect("https://untrusted.invalid/", 307); }],
    ["drift", state => { state.description = "Other current text"; }],
    ["drift", state => { state.repositoryPatch = { GET: { id: repositoryId + 1 } }; }],
    ["drift", state => { state.repositoryPatch = { GET: { owner: { ...repository.owner, id: scope.accountId + 1 } } }; }],
    ["drift", state => { state.repositoryPatch = { GET: { visibility: "private" } }; }],
    ["drift", state => { state.repositoryPatch = { GET: { archived: true } }; }],
    ["drift", state => { state.repositoryPatch = { GET: { description: undefined } }; }],
  ]) {
    const { writer, state, options, writes } = fixture();
    const action = await writer.review(proposed);
    mutate(state);
    await assert.rejects(writer.update(action, options), fails(code));
    assert.deepEqual(writes(), []);
    assert.deepEqual(state.begins, []);
  }
});

test("requires synchronous durable begin and emits at most one PATCH under competing begins", async () => {
  const { writer, state, options, writes } = fixture();
  const action = await writer.review(proposed);
  await assert.rejects(writer.update(action, { ...options, authorize: () => false }), fails("scope"));
  await assert.rejects(writer.update(action, { ...options, signal: AbortSignal.abort() }), fails("scope"));
  await assert.rejects(writer.update(action, { ...options, begin: async () => true }), fails("scope"));
  assert.deepEqual(writes(), []);
  assert.deepEqual(state.begins, []);
  let dispatched = false;
  const results = await Promise.allSettled([1, 2].map(() => writer.update(action, { ...options, begin(value) {
    if (dispatched) return false;
    dispatched = true;
    return options.begin(value);
  } })));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(writes().length, 1);
});

test("retains ambiguous updates without a retry and distinguishes a current documented refusal", async () => {
  for (const [code, afterReview] of [
    ["denied", state => { state.respond = method => method === "PATCH" ? Response.json({ message: "private provider message" }, { status: 422 }) : undefined; }],
    ["unknown", state => { state.respond = method => { if (method === "PATCH") throw new Error(writeToken); }; }],
    ["unknown", state => { state.respond = method => method === "PATCH" ? Response.redirect("https://untrusted.invalid/", 307) : undefined; }],
    ["unknown", state => { state.respond = method => method === "PATCH" ? new Response(null, { status: 429 }) : undefined; }],
    ["unknown", state => { state.repositoryPatch = { PATCH: { description: previousDescription } }; }],
    ["unknown", state => { state.repositoryPatch = { PATCH: { id: repositoryId + 1 } }; }],
    ["unknown", state => { state.respond = method => { if (method === "GET" && state.begins.length) throw new Error(readToken); }; }],
    ["unknown", state => { state.respond = method => method === "GET" && state.begins.length ? Response.json({ ...repository, description: null }) : undefined; }],
    ["unknown", state => { state.respond = method => method === "GET" && state.begins.length ? Response.json({ ...repository, description: state.description, visibility: "public" }) : undefined; }],
    ["unknown", state => { state.respond = method => { if (method === "PATCH") state.active = false; }; }],
  ]) {
    const { writer, state, options, writes } = fixture();
    const action = await writer.review(proposed);
    afterReview(state);
    await assert.rejects(writer.update(action, options), fails(code));
    assert.equal(writes().length, 1);
  }
});

test("reconciliation observes exact current state without attributing another writer's edit or minting Administration write", async () => {
  const { writer, state, options, writes } = fixture();
  const action = await writer.review(proposed);
  assert.deepEqual(await writer.reconcile(action, options), { status: "unknown" });
  state.description = "Someone changed it to different text";
  assert.deepEqual(await writer.reconcile(action, options), { status: "conflict" });
  state.description = proposed.description;
  assert.deepEqual(await writer.reconcile(action, options), { status: "observed",
    receipt: { owner, repo, repositoryId, visibility, url, description: proposed.description, observed: true } });
  state.repositoryPatch = { GET: { id: repositoryId + 1 } };
  assert.deepEqual(await writer.reconcile(action, options), { status: "unknown" });
  state.repositoryPatch = null;
  assert.deepEqual(await writer.reconcile(action, { authorize: () => false }), { status: "unknown" });
  assert.deepEqual(await writer.reconcile(action, { ...options, signal: AbortSignal.abort() }), { status: "unknown" });
  assert.equal(state.events.includes("mint"), false);
  assert.deepEqual(writes(), []);
  assert.deepEqual(state.begins, []);
});
