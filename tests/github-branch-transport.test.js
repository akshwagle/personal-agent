import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubBranchTransport } from "../src/github-branch-transport.js";

const binding = { bindingId: "a".repeat(48), owner: "fixture-owner", repo: "fixture-repo", repositoryId: 4_000_000_023,
  login: "fixture-user", userId: 4_000_000_042, visibility: "private" };
const ref = "refs/heads/review/issue-7";
const sha = "f".repeat(40);
const token = `github_pat_${"a".repeat(36)}`;
const response = value => Response.json(value);
const branch = { prefix: "refs/heads/", name: "review/issue-7", target: { __typename: "Commit", oid: sha } };

function fixture(options = {}) {
  const requests = [];
  const scopes = [];
  const state = { credential: { ...binding, token }, account: { login: "Fixture-User", id: binding.userId },
    snapshot: { data: { viewer: { login: "Fixture-User" }, repository: {
      fullDatabaseId: String(binding.repositoryId), nameWithOwner: "Fixture-Owner/Fixture-Repo", visibility: "PRIVATE", ref: structuredClone(branch),
    } } } };
  const transport = createGitHubBranchTransport({
    readCredential(scope) {
      assert.ok(Object.isFrozen(scope));
      scopes.push(scope);
      return state.credential;
    },
    async fetcher(url, request) {
      requests.push({ url, request });
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(request.redirect, "error");
      assert.equal(request.cache, "no-store");
      assert.ok(request.signal instanceof AbortSignal);
      assert.equal(request.headers.Authorization, `Bearer ${token}`);
      if (state.fetch) return state.fetch(url, request);
      switch (url.pathname) {
        case "/user": return response(state.account);
        case "/graphql": return response(state.snapshot);
        default: throw new Error("Unexpected route");
      }
    },
    ...options,
  });
  const lookup = overrides => transport.lookup({ ...binding, ref, ...overrides });
  return { state, scopes, requests, transport, lookup };
}

test("write transport rechecks the bound App and exact remote base before starting the isolated push", async () => {
  const app = { bindingId: "b".repeat(48), appId: 1_123, installationId: 5_667, appSlug: "fixture-app" };
  const { owner, repo, repositoryId, visibility } = binding;
  const scope = { ...app, kind: "github-app-branch-publish", owner, repo, repositoryId, visibility };
  const credential = { scope, actor: { type: "github-app" } };
  const baseRef = "refs/heads/main";
  const baseSha = "e".repeat(40);
  const calls = [];
  let current = scope;
  let actualBase = baseSha;
  const appAccount = {
    status: () => current,
    async mint(id, { authorize }) {
      calls.push("mint");
      assert.equal(id, app.bindingId);
      assert.equal(authorize({ ...scope, repositoryId: repositoryId + 1 }), false);
      assert.equal(authorize(scope), true);
      return credential;
    },
  };
  const f = fixture({ appAccount, async transfer(input) {
    calls.push("stage");
    assert.equal(input.credential, credential);
    assert.equal(input.ref, ref);
    assert.equal(input.sha, sha);
    assert.equal(input.authorize(), true);
    assert.equal(await input.verifyBeforePush(), true);
    if (!input.begin()) throw new Error("Fixture rejected dispatch");
    calls.push("push");
    return { created: true, ref, sha };
  } });
  f.state.fetch = (url, request) => {
    if (url.pathname === "/user") return response(f.state.account);
    assert.equal(JSON.parse(request.body).variables.ref, baseRef);
    calls.push("base");
    const snapshot = structuredClone(f.state.snapshot);
    snapshot.data.repository.ref = { prefix: "refs/heads/", name: "main", target: { __typename: "Commit", oid: actualBase } };
    return response(snapshot);
  };
  const request = { ...binding, ref, sha, baseRef, baseSha, app, expectedSha: null, authorize: () => true,
    begin() { calls.push("begin"); return true; } };
  assert.equal(f.transport.writeAvailable, true);
  assert.deepEqual(await f.transport.create(request), { ...binding, ref, sha, created: true });
  assert.deepEqual(calls, ["mint", "stage", "base", "begin", "push"]);
  calls.length = 0;
  actualBase = "d".repeat(40);
  await assert.rejects(f.transport.create(request), { code: "github_git_base" });
  assert.deepEqual(calls, ["mint", "stage", "base"]);
  calls.length = 0;
  current = { ...scope, bindingId: "c".repeat(48) };
  await assert.rejects(f.transport.create(request), { code: "github_git_scope" });
  assert.deepEqual(calls, []);
});

test("readback verifies the numeric authenticated account and repository ID in fixed HTTPS reads", async () => {
  const f = fixture();
  assert.deepEqual(await f.lookup(), { ...binding, ref, sha });
  assert.equal(f.requests.length, 2);
  const [account, branchRead] = f.requests;
  assert.equal(account.url.href, "https://api.github.com/user");
  assert.equal(account.request.method, "GET");
  assert.equal(account.request.body, undefined);
  assert.equal(branchRead.url.href, "https://api.github.com/graphql");
  assert.equal(branchRead.request.method, "POST");
  assert.doesNotMatch(branchRead.request.body, new RegExp(token));
  const body = JSON.parse(branchRead.request.body);
  assert.match(body.query, /^query PersonalAgentBranch/);
  assert.match(body.query, /fullDatabaseId nameWithOwner visibility/);
  assert.match(body.query, /ref\(qualifiedName: \$ref\)/);
  assert.deepEqual(body.variables, { owner: binding.owner, repo: binding.repo, ref });
  assert.deepEqual(f.scopes, [binding, binding, binding]);
});

test("only a null ref on the verified repository means absent", async () => {
  const f = fixture();
  const repository = f.state.snapshot.data.repository;
  repository.ref = null;
  assert.deepEqual(await f.lookup(), { ...binding, ref, sha: null });
  delete repository.ref;
  await assert.rejects(f.lookup(), { code: "github_git_ref" });
  repository.ref = null;
  f.state.snapshot.errors = [{ message: "Partial GraphQL response" }];
  await assert.rejects(f.lookup(), { code: "github_git_unavailable" });
});

test("a slug rebound to another numeric repository or altered account metadata is denied", async () => {
  for (const patch of [{ fullDatabaseId: String(binding.repositoryId + 1), ref: null },
    { nameWithOwner: "different-owner/fixture-repo" }, { visibility: "PUBLIC" }]) {
    const f = fixture();
    Object.assign(f.state.snapshot.data.repository, patch);
    await assert.rejects(f.lookup(), { code: "github_git_identity" });
  }
  const actor = fixture();
  actor.state.account.id++;
  await assert.rejects(actor.lookup(), { code: "github_git_identity" });
  assert.equal(actor.requests.length, 1);
  const viewer = fixture();
  viewer.state.snapshot.data.viewer.login = "different-user";
  await assert.rejects(viewer.lookup(), { code: "github_git_identity" });
});

test("ref fallback, unrelated names, unexpected object types and malformed SHAs fail closed", async () => {
  const f = fixture();
  for (const altered of [{ ...branch, name: "review/issue-70" }, { ...branch, prefix: "refs/tags/" },
    { ...branch, target: { __typename: "Tag", oid: sha } }, { ...branch, target: { __typename: "Commit", oid: "HEAD" } }]) {
    f.state.snapshot.data.repository.ref = altered;
    await assert.rejects(f.lookup(), { code: "github_git_ref" });
  }
});

test("unbound or stale credentials cannot read, including a rebind while a request is outstanding", async () => {
  const f = fixture();
  for (const override of [{ bindingId: "b".repeat(48) }, { allRepositories: true }, { ref: "refs/tags/test" },
    { ref: "refs/heads/--bad" }, { ref: "refs/heads/bad~" }, { owner: "outside" }, { repo: "fixture-repo.git" }]) {
    await assert.rejects(f.lookup(override), { code: "github_git_scope" });
  }
  f.state.credential = null;
  await assert.rejects(f.lookup(), { code: "github_git_scope" });
  assert.equal(f.requests.length, 0);

  f.state.credential = { ...binding, token };
  f.state.fetch = url => {
    assert.equal(url.pathname, "/user");
    f.state.credential.repositoryId++;
    return response(f.state.account);
  };
  await assert.rejects(f.lookup(), { code: "github_git_scope" });
  assert.equal(f.requests.length, 1);

  const rotated = fixture();
  rotated.state.fetch = url => {
    if (url.pathname === "/user") return response(rotated.state.account);
    rotated.state.credential.token = `github_pat_${"z".repeat(36)}`;
    return response(rotated.state.snapshot);
  };
  await assert.rejects(rotated.lookup(), { code: "github_git_scope" });
  assert.equal(rotated.requests.length, 2);
});

test("cancellation stops before credentials or rejects in-flight readback without another request", async () => {
  const f = fixture();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.lookup({ signal: controller.signal }), { code: "github_git_cancelled" });
  assert.equal(f.scopes.length, 0);
  assert.equal(f.requests.length, 0);

  const during = new AbortController();
  f.state.fetch = (url, request) => {
    assert.equal(url.pathname, "/user");
    return new Promise((resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      during.abort();
    });
  };
  await assert.rejects(f.lookup({ signal: during.signal }), { code: "github_git_cancelled" });
  assert.equal(f.requests.length, 1);
});

test("redirects, changed response destination and overlong bodies expose no credential or provider response", async () => {
  for (const result of [
    () => new Response(null, { status: 302, headers: { Location: "https://example.test/" } }),
    () => Object.defineProperty(response({}), "url", { value: "https://example.test/user" }),
    () => Object.defineProperty(response({}), "redirected", { value: true }),
    () => response({ padding: "a".repeat(48_001) }),
    () => { throw Error(`Provider echoed ${token}`); },
  ]) {
    const f = fixture();
    f.state.fetch = result;
    await assert.rejects(f.lookup(), error => error.code === "github_git_unavailable" && !error.message.includes(token) && !error.cause);
    assert.equal(f.requests.length, 1);
  }
});

test("mutation stays blocked without reading a credential or making a request", async () => {
  const f = fixture();
  assert.equal(f.transport.writeAvailable, false);
  assert.ok(Object.isFrozen(f.transport));
  await assert.rejects(f.transport.create({ ...binding, ref, sha, expectedSha: null }), { code: "github_git_write_unavailable" });
  assert.equal(f.scopes.length, 0);
  assert.equal(f.requests.length, 0);
});
