import assert from "node:assert/strict";
import { createConnections, standingReadTarget } from "../src/connections.js";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGitHubReader, githubRepositoryRequest, githubScope } from "../src/github-connection.js";

const login = "fixture-user";
const owner = "fixture-owner";
const repo = "fixture-repo";
const base = `/repos/${owner}/${repo}`;
const token = "github_pat_FixtureOnly000000000000000000000000000_NotARealToken";
const user = { login: "Fixture-User", id: 120, email: "private-fixture@example.invalid" };
const resourceOwner = { login: "Fixture-Owner", id: 121 };
const repository = { owner: resourceOwner, name: "Fixture-Repo", full_name: "Fixture-Owner/Fixture-Repo", id: 123,
  visibility: "private", description: "A sample repository", default_branch: "main", updated_at: "2026-12-04T10:00:00Z", has_issues: true };
const issuesPath = `${base}/issues`;
const link = { login, owner, repo, token };
const publicationTarget = { owner, repo, repositoryId: repository.id, visibility: repository.visibility };
const observedAt = Date.parse("2026-12-04T10:00:00Z");
const issueNumber = 42;
const issuePath = `${issuesPath}/${issueNumber}`;
const issueUrl = `https://github.com/${owner}/${repo}/issues/${issueNumber}`;
const issue = { id: 908, number: issueNumber, state: "open", title: "Update the example", body: "  Réglage 🌱\r\n`literal; example`\n",
  updated_at: "2026-12-04T11:00:00Z", repository_url: `https://api.github.com${base}`, html_url: issueUrl, url: `https://api.github.com${issuePath}` };

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "github-reader-fixture-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const requests = [];
  let override;
  const reader = createGitHubReader({ dataDir, now: () => observedAt, async fetcher(url, options) {
    requests.push(url.pathname);
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer " + token);
    assert.equal(options.headers["X-GitHub-Api-Version"], "2026-03-10");
    const response = await override?.(url, options);
    if (response) return response;
    if (url.pathname === "/user") return Response.json(user);
    if (url.pathname === `/users/${owner}`) return Response.json(resourceOwner);
    if (url.pathname === base) return Response.json(repository);
    assert.equal(url.pathname, issuesPath);
    return Response.json([]);
  } });
  return { dataDir, path: join(dataDir, ".github-reader-credentials.json"), reader, requests, use(handler) { override = handler; } };
}

test("links only the named account and repository and saves one private binding", async t => {
  const f = fixture(t);
  assert.deepEqual(f.reader.status(), { status: "github_setup" });
  await assert.rejects(f.reader.connect({ ...link, token: "ghp_not-fine-grained-fixture" }), { code: "github_scope" });
  await assert.rejects(f.reader.connect({ ...link, repo: "owner/other" }), { code: "github_scope" });
  assert.deepEqual(f.requests, []);
  await assert.rejects(f.reader.connect({ ...link, login: "another-fixture" }), { code: "github_identity" });
  assert.deepEqual(f.requests, ["/user"]);
  f.use(url => url.pathname === base ? Response.json({ ...repository, owner: { login: "another-fixture" } }) : undefined);
  await assert.rejects(f.reader.connect(link), { code: "github_repository" });
  assert.deepEqual(f.reader.status(), { status: "github_setup" });
  f.use(undefined);
  const linked = await f.reader.connect({ ...link, login: "FIXTURE-USER", owner: "Fixture-Owner" });
  assert.match(linked.bindingId, /^[a-f0-9]{48}$/);
  assert.deepEqual(linked, { status: "connected", bindingId: linked.bindingId, owner, repo, repositoryId: repository.id, login });
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  assert.deepEqual(createGitHubReader({ dataDir: f.dataDir }).status(), linked);
  assert.deepEqual(githubRepositoryRequest(linked), { owner, repo, repositoryId: repository.id });
  await assert.rejects(f.reader.connect(link), { code: "github_connected" });
  f.reader.disconnect();
  assert.notEqual((await f.reader.connect(link)).bindingId, linked.bindingId);
});

test("a selected GitHub reader supplies only the exact publication binding and keeps its token private", async t => {
  const f = fixture(t);
  assert.equal(f.reader.publicationBinding(publicationTarget), null);
  const { bindingId } = await f.reader.connect(link);
  const binding = f.reader.publicationBinding({ ...publicationTarget, owner: "Fixture-Owner", repo: "Fixture-Repo" });
  assert.deepEqual(binding, { ...publicationTarget, bindingId, login, userId: user.id });
  assert.equal(Object.hasOwn(binding, "token"), false);
  for (const invalid of [{ owner: "another-owner" }, { repo: "another-repo" }, { repo: "fixture.git" },
    { repositoryId: repository.id + 1 }, { repositoryId: String(repository.id) }, { visibility: "unlisted" }]) {
    assert.equal(f.reader.publicationBinding({ ...publicationTarget, ...invalid }), null);
  }
  const credential = f.reader.publicationCredential(binding);
  assert.equal(credential.token, token);
  assert.deepEqual({ ...credential }, binding);
  assert.equal(JSON.stringify(credential), JSON.stringify(binding));
  assert.equal(f.reader.publicationCredential({ ...binding, login: "different-user" }), null);
  assert.equal(f.reader.publicationCredential({ ...binding, userId: user.id + 1 }), null);

  writeFileSync(f.path, JSON.stringify({ version: 1, ...link, bindingId, userId: user.id + 1, repositoryId: repository.id }));
  assert.equal(f.reader.publicationCredential(binding), null);
  f.reader.disconnect();
  assert.equal(f.reader.publicationCredential(binding), null);
  assert.deepEqual(f.requests, ["/user", base]);

  const replacement = await f.reader.connect(link);
  assert.notEqual(replacement.bindingId, bindingId);
  assert.equal(f.reader.publicationCredential(binding), null);
  assert.equal(f.reader.publicationCredential(f.reader.publicationBinding(publicationTarget)).token, token);
});

test("an owner-wide GitHub reader supplies a binding for an App target from the same owner", async t => {
  const f = fixture(t);
  const { bindingId } = await f.reader.connect({ login, owner, token, allRepositories: true });
  const target = { owner, repo: "another-repo", repositoryId: repository.id + 1, visibility: "internal" };
  const binding = f.reader.publicationBinding(target);
  assert.deepEqual(binding, { ...target, bindingId, login, userId: user.id });
  assert.equal(f.reader.publicationCredential(binding).token, token);
  for (const invalid of [{ owner: "another-owner" }, { repositoryId: undefined }, { visibility: undefined }, { repo: ".." }]) {
    assert.equal(f.reader.publicationBinding({ ...target, ...invalid }), null);
    assert.equal(f.reader.publicationCredential({ ...binding, ...invalid }), null);
  }
  assert.deepEqual(f.requests, ["/user", `/users/${owner}`]);
});

test("GitHub standing setup pins the numeric repository under an owner-wide link", async t => {
  const f = fixture(t);
  const { bindingId } = await f.reader.connect({ login, owner, token, allRepositories: true });
  const connections = createConnections({ github: f.reader });
  const selection = { source: "github", bindingId, query: `${owner.toUpperCase()}/${repo.toUpperCase()}` };
  assert.deepEqual(connections.standingTargetSelection(selection), { owner, repo });
  assert.equal(connections.standingTargetSelection({ ...selection, query: `${owner}/*` }), null);
  assert.equal(connections.standingTargetSelection({ ...selection, query: `another-owner/${repo}` }), null);
  f.requests.length = 0;
  const target = await connections.resolveStandingTarget(selection);
  assert.deepEqual(target, { owner, repo, repositoryId: repository.id });
  assert.deepEqual(f.requests, ["/user", base]);
  const standingRead = { source: "github", bindingId, target, generation: "fixture" };
  const raw = { service: "github", bindingId, query: selection.query };
  const { input, grant } = connections.approve(raw, { standingRead });
  assert.deepEqual(standingReadTarget(input), target);
  assert.equal(input.standingRepositoryId, repository.id);
  assert.match(grant.scope, new RegExp(`Repository ID ${repository.id}`));
  for (const change of [{ query: `${owner}/other-repo` }, { includeReviews: true }, { issueNumber: 3 }]) {
    assert.throws(() => connections.approve({ ...raw, ...change }, { standingRead }), /standing channel or repository/);
  }
  f.requests.length = 0;
  f.use(url => url.pathname === base ? Response.json({ ...repository, id: repository.id + 1 }) : undefined);
  await assert.rejects(connections.read(input, undefined, () => true), { code: "github_repository" });
  assert.deepEqual(f.requests, ["/user", base]);
  f.use(undefined);
  assert.equal((await connections.read(input, undefined, () => true)).verified, true);
  assert.equal(connections.approve(raw).input.standingRepositoryId, undefined);
});

test("reads the documented bounded issue page between numeric repository checks and returns only approved fields", async t => {
  const f = fixture(t);
  const connection = await f.reader.connect(link);
  const { bindingId, repositoryId } = connection;
  const checked = [];
  f.use(url => {
    if (url.pathname !== issuesPath) return;
    assert.deepEqual(Object.fromEntries(url.searchParams), { state: "open", sort: "updated", direction: "desc", per_page: "10", page: "1" });
    const current = { number: 12, title: "Hello\u0001 world " + token, state: "open", repository_url: `https://api.github.com${base}`,
      updated_at: "2026-12-04T11:00:00Z", body: "private fixture text", user: { login: "unselected-person" } };
    return Response.json([current, { ...current, number: 13, title: "Incomplete null marker", pull_request: { url: null } },
      { ...current, number: 14, title: "Excluded closed issue", state: "closed" },
      { ...current, number: 15, title: "Excluded repository", repository_url: "https://api.github.com/repos/someone/other" },
      { ...current, number: 16, title: "Null marker issue", pull_request: null },
      { ...current, number: 17, title: "Legacy null-default issue", pull_request: { url: null, html_url: null, diff_url: null, patch_url: null },
        html_url: `https://github.com/${owner}/${repo}/issues/17`, repository: { id: repository.id } },
      { ...current, number: 18, title: "Actual pull request", pull_request: { url: `https://api.github.com${base}/pulls/18` } },
      { ...current, number: 19, title: "Malformed pull request marker", pull_request: { unknown: null } },
      { ...current, number: 20, title: "Other repository ID", repository: { id: repository.id + 1 } },
      { ...current, number: 21, title: "Mismatching issue URL", html_url: `https://github.com/${owner}/${repo}/pull/21`, pull_request: null }],
    { headers: { Link: '<https://api.github.com/example>; rel="next"' } });
  });
  const result = await f.reader.read({ owner, repo, repositoryId, bindingId, authorize(approved) { checked.push(approved); } });
  const verifiedIssue = (number, title) => ({ number, title, state: "open", updatedAt: "2026-12-04T11:00:00Z" });
  assert.deepEqual(result, { repository: { owner, repo, description: repository.description, visibility: "private",
    defaultBranch: "main", updatedAt: repository.updated_at }, issues: [verifiedIssue(12, "Hello  world [redacted]"),
    verifiedIssue(16, "Null marker issue"), verifiedIssue(17, "Legacy null-default issue")], truncated: true });
  assert.deepEqual(checked, Array(5).fill({ owner, repo, repositoryId, bindingId }));
  assert.deepEqual(f.requests, ["/user", base, "/user", base, issuesPath, base]);
  assert.equal(githubScope(connection), `GitHub · ${owner}/${repo} · repository summary and up to 10 recent open issue titles`);
  assert.equal(githubScope({ ...connection, repositoryId: undefined }), null);
  assert.equal(githubScope(null), null);
});

test("reads one exact GitHub issue and pins its literal body to the approved repository and issue identity", async t => {
  const f = fixture(t);
  const linked = await f.reader.connect(link);
  const request = githubRepositoryRequest(linked, undefined, { issueNumber });
  const approved = { owner, repo, repositoryId: repository.id, issueNumber };
  assert.deepEqual(request, approved);
  assert.match(githubScope(request), /#42/);
  assert.notEqual(githubScope(request), githubScope({ ...request, issueNumber: 43 }));
  assert.doesNotMatch(githubScope(request), /recent open issue titles/);
  for (const invalid of ["42", 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(githubRepositoryRequest(linked, undefined, { issueNumber: invalid }), null);
    assert.equal(githubScope({ ...request, issueNumber: invalid }), null);
  }

  f.use(url => {
    if (url.pathname !== issuePath) return;
    assert.equal(url.search, "");
    return Response.json({ ...issue, user: { login: "unselected-person" }, comments_url: "https://unselected.invalid", labels: [{ name: "unused" }] });
  });
  const checks = [];
  const scope = { ...approved, bindingId: linked.bindingId };
  const result = await f.reader.read({ ...scope, authorize(value) { checks.push(value); return true; } });
  assert.deepEqual(result, { repository: { owner, repo, description: repository.description, visibility: "private",
    defaultBranch: "main", updatedAt: repository.updated_at }, issue: { owner, repo, repositoryId: repository.id, number: issueNumber, issueId: issue.id,
    title: issue.title, body: issue.body, bodySha256: createHash("sha256").update(issue.body, "utf8").digest("hex"), updatedAt: issue.updated_at, url: issueUrl } });
  assert.ok(checks.length >= 4);
  for (const checked of checks) assert.deepEqual(checked, scope);
  assert.deepEqual(f.requests, ["/user", base, "/user", base, issuePath, base]);

  f.use(url => url.pathname === issuePath ? Response.json({ ...issue, body: null, url: undefined }) : undefined);
  const empty = await f.reader.read({ ...scope, authorize: () => true });
  assert.equal(empty.issue.body, "");
  assert.equal(empty.issue.bodySha256, createHash("sha256").update("").digest("hex"));
  assert.deepEqual(f.requests.slice(-4), ["/user", base, issuePath, base]);
});

test("exact issue reads reject a different target, a pull request, and unsafe or invalid provider text", async t => {
  const f = fixture(t);
  const linked = await f.reader.connect(link);
  const read = () => f.reader.read({ ...linked, issueNumber, authorize: () => true });
  const patches = [{ id: 0 }, { number: issueNumber + 1 }, { state: "closed" },
    { repository_url: `https://api.github.com/repos/${owner}/different` }, { repository: { id: repository.id + 1 } },
    { url: `https://api.github.com${issuesPath}/${issueNumber + 1}` }, { html_url: `https://github.com/${owner}/${repo}/pull/${issueNumber}` },
    { pull_request: { url: `https://api.github.com${base}/pulls/${issueNumber}` } }, { updated_at: "tomorrow" }, { title: "🌱".repeat(61) },
    { body: 17 }, { body: undefined }, { body: token }, { body: "🌱".repeat(3001) }, { body: "a\u0000b" }];
  for (const patch of patches) {
    f.use(url => url.pathname === issuePath ? Response.json({ ...issue, ...patch }) : undefined);
    await assert.rejects(read(), error => {
      assert.equal(error.code, "github_issue_unavailable");
      assert.equal(error.diagnostic?.stage, "issue", JSON.stringify(patch));
      assert.doesNotMatch(JSON.stringify(error), /github_pat_FixtureOnly|unselected\.invalid/);
      return true;
    });
    assert.deepEqual(f.requests.slice(-3), ["/user", base, issuePath]);
  }
});

test("exact issue evidence stops when the repository rebounds or the read grant changes in flight", async t => {
  const f = fixture(t);
  const linked = await f.reader.connect({ login, owner, token, allRepositories: true });
  const approved = githubRepositoryRequest(linked, `${owner}/${repo}`, { issueNumber });
  assert.deepEqual(approved, { owner, repo, allRepositories: true, issueNumber });
  const read = authorize => f.reader.read({ ...approved, bindingId: linked.bindingId, authorize });
  for (const changed of [{ ...repository, id: repository.id + 1 }, { ...repository, owner: { ...resourceOwner, id: resourceOwner.id + 1 } }]) {
    let metadata = 0;
    f.use(url => {
      if (url.pathname === issuePath) return Response.json(issue);
      if (url.pathname === base && ++metadata === 2) return Response.json(changed);
    });
    await assert.rejects(read(() => true), { code: "github_repository", diagnostic: { stage: "repository_recheck", httpStatus: 200 } });
    assert.deepEqual(f.requests.slice(-4), ["/user", base, issuePath, base]);
  }

  let allowed = true;
  f.use(url => {
    if (url.pathname !== issuePath) return;
    allowed = false;
    return Response.json(issue);
  });
  await assert.rejects(read(() => allowed), { code: "github_scope" });
  assert.deepEqual(f.requests.slice(-3), ["/user", base, issuePath]);
  f.use(url => {
    if (url.pathname !== issuePath) return;
    f.reader.disconnect();
    return Response.json(issue);
  });
  await assert.rejects(read(() => true), { code: "github_setup" });
  assert.deepEqual(f.requests.slice(-3), ["/user", base, issuePath]);
});

test("rejects stale grants, account or repo drift, and lost consent before additional requests", async t => {
  const f = fixture(t);
  const connection = await f.reader.connect(link);
  const read = (input = {}) => f.reader.read({ ...connection, authorize() {}, ...input });
  for (const invalid of [{ bindingId: "f".repeat(48) }, { owner: "other-owner" }, { repositoryId: 124 }, { authorize: () => false }]) {
    await assert.rejects(read(invalid), { code: "github_scope" });
  }
  assert.deepEqual(f.requests, ["/user", base]);
  f.use(url => url.pathname === "/user" ? Response.json({ ...user, id: 121 }) : undefined);
  await assert.rejects(read(), { code: "github_identity" });
  assert.equal(f.requests.at(-1), "/user");
  f.use(url => url.pathname === base ? Response.json({ ...repository, id: 124 }) : undefined);
  await assert.rejects(read(), { code: "github_repository" });
  assert.equal(f.requests.at(-1), base);
  f.use(url => url.pathname === base ? Response.json({ ...repository, has_issues: false }) : undefined);
  assert.deepEqual((await read()).issues, []);
  assert.equal(f.requests.at(-1), base);
  f.use(undefined);
  let allowed = 0;
  await assert.rejects(read({ authorize: () => ++allowed < 3 }), { code: "github_scope" });
  assert.equal(f.requests.at(-1), base);
  f.use(url => { if (url.pathname === base) f.reader.disconnect(); });
  await assert.rejects(read(), { code: "github_setup" });
  assert.equal(f.requests.includes(issuesPath), false);
});

test("fails closed on redirects, malformed files, exhausted quota and oversized responses", async t => {
  const f = fixture(t);
  const decoy = join(f.dataDir, "decoy.json");
  writeFileSync(decoy, "{}", { mode: 0o600 });
  symlinkSync(decoy, f.path);
  assert.deepEqual(f.reader.status(), { status: "github_scope" });
  await assert.rejects(f.reader.connect(link), { code: "github_scope" });
  assert.deepEqual(f.requests, []);
  unlinkSync(f.path);
  const connection = await f.reader.connect(link);
  const read = () => f.reader.read({ ...connection, authorize() {} });
  f.use(() => Response.redirect("https://example.invalid"));
  await assert.rejects(read(), { code: "github_unavailable" });
  f.use(() => Response.json({ message: "private provider diagnostic" }, { status: 403, headers: { "X-RateLimit-Remaining": "0" } }));
  await assert.rejects(read(), { code: "github_quota" });
  f.use(() => Response.json({ content: "a".repeat(600_001) }));
  await assert.rejects(read(), { code: "github_unavailable" });
  chmodSync(f.path, 0o644);
  assert.deepEqual(f.reader.status(), { status: "github_scope" });
});

test("rechecks the repository and owner IDs after the slug-based issue page and loses no local access fence", async t => {
  const f = fixture(t);
  const current = await f.reader.connect({ ...link, ...reviews });
  const read = (authorize = () => true) => f.reader.read({ ...current, includeReviews: true, authorize });
  for (const changed of [{ ...repository, id: repository.id + 1 }, { ...repository, owner: { ...resourceOwner, id: resourceOwner.id + 1 } }]) {
    let metadata = 0;
    f.use(url => {
      if (url.pathname === base && ++metadata === 2) return Response.json(changed);
    });
    await assert.rejects(read(), { code: "github_repository", diagnostic: { stage: "repository_recheck", httpStatus: 200 } });
    assert.deepEqual(f.requests.slice(-4), ["/user", base, issuesPath, base]);
  }
  f.use(undefined);
  let checks = 0;
  await assert.rejects(read(() => ++checks < 5), { code: "github_scope" });
  assert.equal(f.requests.at(-1), base);
  assert.equal(f.requests.includes(pullsPath), false);
});

test("reports only the safe request stage and HTTP status for unrecognized GitHub responses", async t => {
  const f = fixture(t);
  const current = await f.reader.connect(link);
  const privateDetails = `https://example.invalid/private ${token}`;
  const read = () => f.reader.read({ ...current, authorize: () => true });
  for (const [path, response, code, diagnostic] of [
    ["/user", Response.json({ message: privateDetails }, { status: 401 }), "github_identity", { stage: "identity", httpStatus: 401 }],
    [base, Response.json({ message: privateDetails }, { status: 503 }), "github_unavailable", { stage: "repository", httpStatus: 503 }],
    [issuesPath, Response.json({ message: privateDetails }, { status: 422 }), "github_unavailable", { stage: "issues", httpStatus: 422 }],
    [issuesPath, new Response(privateDetails), "github_unavailable", { stage: "issues", httpStatus: 200 }],
    [issuesPath, new Response(privateDetails, { headers: { "Content-Type": "application/json" } }), "github_unavailable", { stage: "issues", httpStatus: 200 }],
    [issuesPath, Response.json({ message: privateDetails }), "github_unavailable", { stage: "issues", httpStatus: 200 }],
    [issuesPath, Response.json([], { status: 429 }), "github_quota", { stage: "issues", httpStatus: 429 }],
  ]) {
    f.use(url => url.pathname === path ? response : undefined);
    await assert.rejects(read(), error => {
      assert.equal(error.code, code);
      assert.deepEqual(error.diagnostic, diagnostic);
      assert.ok(!JSON.stringify(error).includes(privateDetails) && !error.message.includes(privateDetails));
      return true;
    });
  }
  f.use(url => { if (url.pathname === issuesPath) throw new Error(privateDetails); });
  await assert.rejects(read(), { code: "github_unavailable", diagnostic: { stage: "issues" } });
  f.use(url => url.pathname === issuesPath ? new Response("[]", { headers: { "Content-Type": "application/vnd.github+json; charset=utf-8" } }) : undefined);
  assert.deepEqual((await read()).issues, []);
});

test("account-wide linking binds one resource owner and reads only the exact approved repository", async t => {
  const f = fixture(t);
  const account = { login, owner, token, allRepositories: true };
  await assert.rejects(f.reader.connect({ ...account, repo }), { code: "github_scope" });
  assert.deepEqual(f.requests, []);
  const connected = await f.reader.connect({ ...account, owner: "Fixture-Owner" });
  assert.deepEqual(connected, { status: "connected", bindingId: connected.bindingId, owner, login, allRepositories: true });
  assert.deepEqual(createGitHubReader({ dataDir: f.dataDir }).status(), connected);
  assert.deepEqual(f.requests, ["/user", `/users/${owner}`]);
  for (const query of [undefined, "fixture-repo", "other-owner/fixture-repo", `${owner}/..`, `${owner}/a/b`, `https://github.com/${owner}/${repo}`]) {
    assert.equal(githubRepositoryRequest(connected, query), null);
  }
  const selected = githubRepositoryRequest(connected, " Fixture-Owner/Fixture-Repo ");
  assert.deepEqual(selected, { owner, repo, allRepositories: true });
  assert.equal(githubScope(selected), `GitHub · ${owner}/${repo} · repository summary and up to 10 recent open issue titles`);
  const checks = [];
  const reads = { ...selected, bindingId: connected.bindingId, authorize(value) { checks.push(value); } };
  for (const invalid of [{ owner: "other-owner" }, { allRepositories: false }, { repositoryId: 123 }, { bindingId: "a".repeat(48) }]) {
    await assert.rejects(f.reader.read({ ...reads, ...invalid }), { code: "github_scope" });
  }
  assert.deepEqual(f.requests, ["/user", `/users/${owner}`]);
  f.use(url => {
    if (url.pathname !== issuesPath) return;
    return Response.json([{ number: 1, title: "Selected issue", state: "open", repository_url: `https://api.github.com${base}` },
      { number: 2, title: "Other issue", state: "open", repository_url: `https://api.github.com/repos/${owner}/other` }]);
  });
  assert.deepEqual((await f.reader.read(reads)).issues.map(issue => issue.title), ["Selected issue"]);
  assert.deepEqual(f.requests, ["/user", `/users/${owner}`, "/user", base, issuesPath, base]);
  assert.equal(checks.length, 5);
  for (const approved of checks) assert.deepEqual(approved, { ...selected, bindingId: connected.bindingId });

  f.use(url => url.pathname === base ? Response.json({ ...repository, owner: { ...resourceOwner, id: resourceOwner.id + 1 } }) : undefined);
  await assert.rejects(f.reader.read(reads), { code: "github_repository" });
  assert.equal(f.requests.at(-1), base);
  f.reader.disconnect();
  assert.equal(f.reader.status().status, "github_setup");
});

test("the authenticated user is the resource owner for a personal account-wide binding", async t => {
  const f = fixture(t);
  const connected = await f.reader.connect({ login, owner: login, token, allRepositories: true });
  assert.equal(connected.owner, login);
  assert.deepEqual(f.requests, ["/user"]);
});

const reviews = { includeReviews: true, reviewPermissionAttested: true };
const pullsPath = base + "/pulls";
const requester = { login: user.login, id: user.id };

function pull(number, extras = {}) {
  return { number, title: `Pull ${number}`, state: "open", draft: false, base: { repo: repository }, updated_at: "2026-12-04T09:00:00Z",
    requested_reviewers: [], requested_teams: [], html_url: `https://github.com/Fixture-Owner/Fixture-Repo/pull/${number}`, ...extras };
}

test("GitHub review access needs a separate token attestation, followed by explicit per-read approval", async t => {
  const f = fixture(t);
  await assert.rejects(f.reader.connect({ ...link, includeReviews: true }), { code: "github_scope" });
  await assert.rejects(f.reader.connect({ ...link, reviewPermissionAttested: true }), { code: "github_scope" });
  assert.deepEqual(f.requests, []);
  const old = await f.reader.connect(link);
  assert.equal(githubRepositoryRequest(old, undefined, { includeReviews: true }), null);
  await assert.rejects(f.reader.read({ ...old, includeReviews: true, authorize: () => true }), { code: "github_reviews_setup" });
  assert.deepEqual(f.requests, ["/user", base]);
  await assert.rejects(f.reader.connect({ ...link, ...reviews }), { code: "github_connected" });
  f.reader.disconnect();
  const current = await f.reader.connect({ ...link, ...reviews });
  assert.notEqual(current.bindingId, old.bindingId);
  assert.equal(current.reviewsEnabled, true);
  assert.equal(createGitHubReader({ dataDir: f.dataDir }).status().reviewsEnabled, true);
  assert.equal(githubRepositoryRequest(current).includeReviews, undefined);
  const approved = githubRepositoryRequest(current, undefined, { includeReviews: true });
  assert.deepEqual(approved, { owner, repo, repositoryId: repository.id, includeReviews: true });
  assert.match(githubScope(approved), /direct review requests/);
  assert.doesNotMatch(githubScope({ ...approved, includeReviews: false }), /review requests/);
  assert.equal(githubScope({ ...approved, includeReviews: "yes" }), null);
  assert.equal(githubRepositoryRequest(current, undefined, { includeReviews: "yes" }), null);
  const result = await f.reader.read({ ...current, authorize: () => true });
  assert.equal(Object.hasOwn(result, "reviewEvidence"), false);
  assert.equal(f.requests.includes(pullsPath), false);
});

test("GitHub reports only direct review requests for the verified user from the bounded approved repository page", async t => {
  const f = fixture(t);
  const current = await f.reader.connect({ ...link, allRepositories: true, repo: undefined, ...reviews });
  const approved = githubRepositoryRequest(current, `${owner}/${repo}`, { includeReviews: true });
  const checkedScopes = [];
  f.use(url => {
    if (url.pathname !== pullsPath) return;
    assert.deepEqual(Object.fromEntries(url.searchParams), { state: "open", sort: "updated", direction: "desc", per_page: "10", page: "1" });
    return Response.json([
      pull(1, { requested_reviewers: [requester], title: `Review this\u202e ${token}`, body: "fixture private pull request body" }),
      pull(2, { requested_teams: [{ slug: "fixture-team", members: [requester] }] }),
      pull(3, { requested_reviewers: [{ id: 328, login: "someone-else" }], user: requester }),
      pull(4, { requested_reviewers: [requester], draft: true }),
      pull(5, { requested_reviewers: [{ ...requester, id: 321 }] }),
      pull(6, { requested_reviewers: null }),
      pull(7, { requested_reviewers: [requester], html_url: "https://example.invalid/pull/7" }),
    ], { headers: { Link: '<https://api.github.com/ignored>; rel="next"' } });
  });
  const result = await f.reader.read({ ...approved, bindingId: current.bindingId, authorize(scope) { checkedScopes.push(scope); return true; } });
  assert.deepEqual(result.reviewEvidence, { reviewer: { login, userId: user.id }, items: [{ number: 1, title: "Review this  [redacted]",
    url: `https://github.com/${owner}/${repo}/pull/1`, updatedAt: "2026-12-04T09:00:00Z" }], checked: 4, asOf: observedAt, truncated: true });
  assert.equal(JSON.stringify(result).includes("fixture private pull request body"), false);
  assert.deepEqual(f.requests, ["/user", `/users/${owner}`, "/user", base, issuesPath, base, pullsPath]);
  assert.deepEqual(checkedScopes, Array(6).fill({ ...approved, bindingId: current.bindingId }));
});

test("GitHub skips reviews if local access changes and fails closed on a re-bound slug or denied PR permissions", async t => {
  const f = fixture(t);
  const current = await f.reader.connect({ ...link, ...reviews });
  const selected = { ...current, includeReviews: true };
  const read = (options = {}) => f.reader.read({ ...selected, authorize: () => true, ...options });
  let checks = 0;
  await assert.rejects(read({ authorize: () => ++checks < 4 }), { code: "github_scope" });
  assert.equal(f.requests.includes(pullsPath), false);
  for (const response of [
    Response.json([pull(1, { base: { repo: { ...repository, id: repository.id + 1 } }, requested_reviewers: [requester] })]),
    Response.json({ message: "private provider diagnostic" }, { status: 403 }),
  ]) {
    f.use(url => url.pathname === pullsPath ? response : undefined);
    await assert.rejects(read(), error => error.code === "github_reviews" && !error.message.includes("private provider diagnostic"));
  }
  f.use(url => url.pathname === pullsPath ? Response.json([pull(1)]) : undefined);
  const noRequests = await read();
  assert.deepEqual(noRequests.reviewEvidence.items, []);
  assert.equal(noRequests.reviewEvidence.checked, 1);
  assert.equal(noRequests.reviewEvidence.truncated, false);
  f.use(url => {
    if (url.pathname !== pullsPath) return;
    f.reader.disconnect();
    return Response.json([pull(1, { requested_reviewers: [requester] })]);
  });
  await assert.rejects(read(), { code: "github_setup" });
});
