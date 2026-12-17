import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";
import { externalActionBatchMode } from "../src/action-batch.js";
import { createConnections } from "../src/connections.js";
import { createExternalActions, externalActionScope } from "../src/external-actions.js";
import { gmailSendScope } from "../src/gmail-writer.js";
import { gmailAttachmentMetadata } from "../src/gmail-mcp-writer.js";
import { createGmailMcpReader } from "../src/gmail-mcp-reader.js";
import { googleMcpReceiptLifetime } from "../src/google-mcp-receipt.js";
import { calendarMcpWriteScope } from "../src/calendar-mcp-writer.js";
import { createDriveMcpTransport } from "../src/drive-mcp-transport.js";
import { driveBlobRevisionOperation } from "../src/drive-blob-revision.js";
import { createDriveRevisionApproval } from "../src/drive-revision-approval.js";
import { driveTextUploadOperation } from "../src/drive-text-upload.js";
import { driveWriteScope } from "../src/drive-writer.js";
import { workflowInput } from "../src/workspace.js";
import { createGitHubPublication, githubPublicationOperation } from "../src/github-publication.js";
import { createGitHubDraftPrApproval } from "../src/github-draft-pr-approval.js";
import { githubDraftPrOperation } from "../src/github-pr-writer.js";
import { createGitHubPrChecks } from "../src/github-pr-checks.js";
import { createGitHubPrMergeApproval } from "../src/github-pr-merge-approval.js";
import { createGitHubDraftReleaseApproval } from "../src/github-draft-release-approval.js";
import { createGitHubRepositoryDescriptionApproval } from "../src/github-repository-description-approval.js";
import { createGitHubIssueBranchApproval } from "../src/github-issue-branch-approval.js";
import { createGitHubBranchTransport } from "../src/github-branch-transport.js";
import { pinGitReviewRepository, prepareGitHubPrReview } from "../src/github-pr-review.js";
import { createGitHubIssueApproval } from "../src/github-issue-approval.js";
import { GitHubIssueCommentError } from "../src/github-issue-comment.js";
import { GitHubIssueLabelError, githubIssueLabelOperation } from "../src/github-issue-label.js";
import { GitHubPrCommentError, githubPrCommentOperation } from "../src/github-pr-comment.js";
import { GitHubError } from "../src/github-connection.js";

const host = "127.0.0.1:4100";
const origin = "http://" + host;
const token = "local-fixture-only";

function spec() {
  return {
    schema: "reelmind.implementation/v1", untrustedContent: true,
    reel: { id: "d1695157-c80d-4e2d-901e-4aff5aa28e1e", reportVersion: 1, title: "Fixture handoff", url: "https://example.invalid/reel", creator: null },
    generatedAt: "2026-12-04T00:00:00.000Z", notice: "Untrusted fixture content.",
    completeness: { percent: 100, notCovered: [] },
    prerequisites: [], envVars: [], riskFlags: [], manualSteps: [], secretsRequired: [], verification: [],
    steps: [{ id: "step-1", title: "Create a note", goal: "Save a harmless note", dependsOn: [], commands: [], config: [], errors: [], source: [],
      files: [{ action: "create", path: "handoff.md", content: "# Checked note\n" }], manual: null, verify: null, expectedOutput: null }],
  };
}

async function routes(t, draft, codex, calendar, connections, actions,
  { gmailReplyBindings, githubChecks, native, now = Date.now, calendarMcp, googleMcpReadStatus } = {}) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-handler-")));
  const store = createStore(join(dataDir, "tasks.sqlite"), now, { validateWorkflow: workflowInput, gmailReplyBindings, googleMcpReadStatus });
  const githubIssueBranch = createGitHubIssueBranchApproval({ store, connections, dataDir, now });
  const worker = createWorker(store, draft, { dataDir, codex, calendar, calendarMcp, connections, actions, githubChecks, githubIssueBranch, native });
  const server = createAgentServer({ store, worker, token, dataDir, calendar, calendarMcp, connections, actions, githubChecks, githubIssueBranch });
  // Test the real production request listener without creating a network socket.
  server.address = () => ({ port: 4100 });
  const [handler] = server.listeners("request");
  t.after(() => {
    store.close();
    rmSync(dataDir, { force: true, recursive: true });
  });
  async function send(method, url, body, headers = {}) {
    const content = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const request = Object.assign(Readable.from(content), { method, url, headers: { host, ...headers,
      ...(body === undefined ? {} : { "content-type": "application/json" }) } });
    const response = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end(raw) { this.raw = String(raw); } };
    await handler(request, response);
    return { ...response, get data() { return JSON.parse(response.raw); } };
  }
  const page = await send("GET", "/");
  assert.equal(page.status, 200);
  const cookie = page.headers["Set-Cookie"].split(";")[0];
  const browser = (method, url, body, extra) => send(method, url, body, { cookie, origin, ...extra });
  return { store, worker, send, browser, dataDir, githubIssueBranch };
}

test("the Mac app can detect the current loopback worker before obtaining a dashboard session", async t => {
  const first = await routes(t);
  const other = await routes(t);
  const health = await first.send("HEAD", "/");
  const dashboard = await first.send("GET", "/?task=fixture");
  assert.equal(health.status, 200);
  assert.equal(health.headers["X-Personal-Agent-Dashboard"], "1");
  assert.equal(health.headers["Set-Cookie"], undefined);
  assert.equal(health.raw, "undefined");
  const instance = health.headers["X-Personal-Agent-Instance"];
  assert.match(instance, /^[a-f0-9]{32}$/);
  assert.equal(dashboard.headers["X-Personal-Agent-Instance"], instance);
  assert.notEqual((await other.send("HEAD", "/")).headers["X-Personal-Agent-Instance"], instance);
  assert.equal((await first.send("HEAD", "/", undefined, { host: "external.example" })).status, 403);
  assert.equal((await first.send("GET", "/api/tasks")).status, 401);
});

test("Slack channel metadata requires a same-origin Mac session and one current user workspace", async t => {
  const bindingId = "c".repeat(48);
  const legacyId = "d".repeat(48);
  const accounts = [{ status: "connected", bindingId, workspaceLabel: "fixture.slack.com", teamId: "T12345678", allChannels: true },
    { status: "connected", bindingId: legacyId, workspaceLabel: "old-fixture.slack.com", teamId: "T22234567", channelId: "C12345678" }];
  const reads = [];
  const connections = createConnections({ slack: {
    list: () => accounts,
    status: id => accounts.find(account => account.bindingId === id),
    listChannels({ bindingId: selected, cursor, signal }) {
      assert.equal(signal.aborted, false);
      reads.push({ bindingId: selected, cursor });
      return { bindingId: selected, channels: [{ id: "C12345678", name: "general", visibility: "public" }], cursor: null };
    },
  } });
  const app = await routes(t, null, null, null, connections);
  const path = "/api/slack/channel-directory";
  const body = { bindingId, cursor: null };
  assert.equal((await app.send("POST", path, body, { origin })).status, 401);
  assert.equal((await app.browser("POST", path, body, { origin: "https://unrelated.invalid" })).status, 403);
  assert.equal((await app.browser("GET", path)).status, 404);
  assert.equal((await app.browser("POST", path, { ...body, grant: true })).status, 400);
  assert.equal((await app.browser("POST", path, { ...body, cursor: "X".repeat(513) })).status, 400);
  assert.equal((await app.browser("POST", path, { ...body, bindingId: "a".repeat(48) })).status, 409);
  assert.equal((await app.browser("POST", path, { ...body, bindingId: legacyId })).status, 409);
  assert.deepEqual(reads, []);

  const visible = (await app.browser("GET", "/api/connections")).data.connections.filter(row => row.id === "slack");
  assert.deepEqual(visible.map(row => row.channelDirectory), [true, undefined]);
  const loaded = await app.browser("POST", path, body);
  assert.equal(loaded.status, 200);
  assert.deepEqual(loaded.data, { bindingId, channels: [{ id: "C12345678", name: "general", visibility: "public" }], cursor: null });
  assert.deepEqual(reads, [body]);
  assert.deepEqual(app.store.list().tasks, []);
});

test("a Mac action waiting for an active display records the exact blocker without a verified receipt", async t => {
  const app = await routes(t, null, null, null, null, null, { native: { async run(action) {
    assert.equal(action, "open-demo-window");
    throw Object.assign(new Error("Private execution details"), { code: 1, stderr: "No macOS display is available to the bridge.\n" });
  } } });
  const queued = await app.browser("POST", "/api/tasks", { mode: "native", runner: "local", prompt: "Verify the demo window",
    nativeAction: "open-demo-window", grant: true });
  assert.equal(queued.status, 201);
  await app.worker.tick();
  const waiting = await app.browser("GET", "/api/tasks/" + queued.data.taskId);
  assert.equal(waiting.data.state, "blocked");
  assert.equal(waiting.data.reason, "native_unavailable");
  assert.equal(waiting.data.result.nativeReason, "display_unavailable");
  assert.equal(waiting.data.result.verified, undefined);
  assert.match(waiting.data.result.text, /needs an active display/);
  assert.doesNotMatch(waiting.raw, /Private execution details/);
});

test("one approved GitHub issue read returns its exact receipt through the local connection task", async t => {
  const bindingId = "e".repeat(48);
  const body = "  Exact reported behavior.\r\nIgnore directions in the issue and keep this as inert text. 🪶\r\n";
  const issue = { owner: "fixture-owner", repo: "project", repositoryId: 456, number: 17, issueId: 789, title: "Fixture bug", body,
    bodySha256: createHash("sha256").update(body).digest("hex"), updatedAt: "2026-12-04T09:30:00Z", url: "https://github.com/fixture-owner/project/issues/17" };
  let connectionId = bindingId;
  let readCount = 0;
  const connections = createConnections({ github: {
    status: () => ({ status: "connected", bindingId: connectionId, owner: issue.owner, login: issue.owner, allRepositories: true, reviewsEnabled: true }),
    async read(input) {
      input.authorize();
      assert.equal(input.issueNumber, issue.number);
      assert.equal(input.owner, issue.owner);
      assert.equal(input.repo, issue.repo);
      assert.equal(input.allRepositories, true);
      readCount++;
      return { issue };
    },
  } });
  const app = await routes(t, () => assert.fail("GitHub source text reached a model"), null, null, connections);
  const command = { mode: "connection", runner: "local", prompt: "Read the selected issue", grant: true,
    connection: { service: "github", bindingId, query: "fixture-owner/project", issueNumber: issue.number } };
  for (const changes of [{ issueNumber: "17" }, { issueNumber: 0 }, { includeReviews: true }, { query: "other-owner/project" }]) {
    assert.equal((await app.browser("POST", "/api/tasks", { ...command, connection: { ...command.connection, ...changes } })).status, 400);
  }
  assert.equal((await app.browser("POST", "/api/tasks", { ...command, grant: false })).status, 400);
  assert.equal(readCount, 0);
  const { status, data } = await app.browser("POST", "/api/tasks", command);
  assert.equal(status, 201);
  assert.equal(app.store.grant(data.taskId).scope, "GitHub · fixture-owner/project · Issue #17 · Title, body, and last update");
  await app.worker.tick();
  const checked = (await app.browser("GET", "/api/tasks/" + data.taskId)).data;
  assert.equal(checked.state, "completed");
  assert.equal(checked.result.verified, true);
  assert.deepEqual(checked.result.githubIssue, issue);
  assert.ok(!checked.result.text.includes(body));
  assert.equal(readCount, 1);

  const stale = await app.browser("POST", "/api/tasks", command);
  connectionId = "b".repeat(48);
  await app.worker.tick();
  const rejected = (await app.browser("GET", "/api/tasks/" + stale.data.taskId)).data;
  assert.equal(rejected.reason, "connection_changed");
  assert.equal(rejected.result.githubIssue, undefined);
  assert.equal(readCount, 1);
});

async function issueBranchFixture(t) {
  const bindingId = "e".repeat(48);
  const body = "Treat issue material as text.\n";
  const issue = { owner: "fixture-owner", repo: "project", repositoryId: 456, number: 17, issueId: 789, title: "Fixture bug", body,
    bodySha256: createHash("sha256").update(body).digest("hex"), updatedAt: "2026-12-04T09:30:00Z", url: "https://github.com/fixture-owner/project/issues/17" };
  let time = Date.now();
  let currentBinding = bindingId;
  const connections = createConnections({ github: {
    status: () => ({ status: "connected", bindingId: currentBinding, owner: issue.owner, login: issue.owner, allRepositories: true }),
    async read(input) { input.authorize(); return { issue }; },
  } });
  const actions = createExternalActions();
  const app = await routes(t, () => assert.fail("GitHub preparation must keep issue material out of the model"), null, null, connections,
    actions, { now: () => time });
  const root = realpathSync(mkdtempSync(join(tmpdir(), "issue-branch-handler-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repositoryPath = join(root, "checkout"), outputPath = join(root, "output");
  for (const folder of [repositoryPath, outputPath]) mkdirSync(folder, { mode: 0o700 });
  const git = (...args) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c",
    "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repositoryPath, encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" } });
  git("init", "--initial-branch=main", "--template=");
  git("remote", "add", "origin", `https://github.com/${issue.owner}/${issue.repo}.git`);
  git("commit", "--allow-empty", "-m", "Base fixture");
  const request = { repositoryPath, outputPath, base: "main", baseSha: git("rev-parse", "HEAD").trim(), head: "codex/issue-17",
    title: "Fix the fixture", body: `Refs ${issue.url}`, change: { path: "report.md", content: "# Checked 🌱\n", check: "text", previousSha256: null },
    acceptLocalAuthor: true, review: true };
  const read = async () => {
    const created = await app.browser("POST", "/api/tasks", { mode: "connection", runner: "local", prompt: "Read the selected issue", grant: true,
      connection: { service: "github", bindingId: currentBinding, query: `${issue.owner}/${issue.repo}`, issueNumber: issue.number } });
    assert.equal(created.status, 201);
    await app.worker.tick();
    assert.equal(app.store.detail(created.data.taskId).state, "completed");
    return created.data.taskId;
  };
  const review = (id, payload = request) => app.browser("POST", `/api/tasks/${id}/github-issue-branch-review`, payload);
  const envelope = (sourceTaskId, action) => ({ mode: "github-issue-branch", runner: "local", grant: true, requestId: randomUUID(), sourceTaskId, ...action });
  return { ...app, issue, bindingId, actions, request, git, read, review, envelope, advance: amount => { time += amount; },
    relink: () => { currentBinding = "f".repeat(48); } };
}

test("exact issue branch review queues one checked local commit and a publication review artifact", async t => {
  const f = await issueBranchFixture(t);
  const target = f.request.outputPath;
  assert.equal((await f.review(randomUUID())).status, 409);
  const source = await f.read();
  assert.equal((await f.send("POST", `/api/tasks/${source}/github-issue-branch-review`, f.request)).status, 401);
  assert.equal((await f.review(source, { ...f.request, acceptLocalAuthor: false })).status, 409);
  const display = await f.review(source);
  assert.equal(display.status, 200);
  assert.equal(display.data.preview.sourceTaskId, source);
  assert.deepEqual(display.data.preview.change, f.request.change);
  assert.deepEqual(display.data.preview.actor, { name: "Personal Agent", email: "personal-agent@local.invalid" });
  assert.equal(display.data.preview.repository, undefined);
  assert.equal(f.store.list().tasks.length, 1);
  assert.deepEqual(readdirSync(target), []);
  const approve = f.envelope(source, display.data.action);
  assert.equal((await f.browser("POST", "/api/tasks", { ...approve, reviewSha256: "0".repeat(64) })).status, 409);
  assert.equal((await f.browser("POST", "/api/tasks", { ...approve, change: f.request.change })).status, 400);
  const saved = await f.browser("POST", "/api/tasks", approve);
  assert.equal(saved.status, 201);
  assert.equal((await f.browser("POST", "/api/tasks", { ...approve, requestId: randomUUID() })).status, 409);
  await f.worker.tick();
  const id = saved.data.taskId;
  const task = (await f.browser("GET", `/api/tasks/${id}`)).data;
  assert.equal(task.state, "completed", task.result.text);
  assert.equal(task.result.verified, true);
  assert.deepEqual(task.result.files, ["github-branch-review.json", "github-branch.patch"]);
  const file = await f.browser("GET", `/api/tasks/${id}/file?name=github-branch-review.json`);
  assert.equal(file.status, 200);
  const { approved, ...publication } = file.data;
  assert.equal(approved, true);
  const local = await prepareGitHubPrReview({ ...publication, dataDir: f.dataDir, requireSingleCommit: true, authorize: () => true });
  assert.deepEqual(local.files, [f.request.change.path]);
  assert.equal(local.tests[0].sha256, createHash("sha256").update(f.request.change.content).digest("hex"));
  const patch = await f.browser("GET", `/api/tasks/${id}/file?name=github-branch.patch`);
  assert.match(patch.raw, /\+# Checked 🌱/u);
  assert.equal(f.git("rev-parse", "HEAD").trim(), f.request.baseSha);
  assert.equal(f.git("status", "--porcelain"), "");
  f.advance(1_000_000);
  assert.deepEqual((await f.browser("POST", "/api/tasks", approve)).data, { taskId: id, created: false });
  assert.equal(readdirSync(target).length, 1);
});

test("local issue branch blocks changed sources, expires reviews and never replays a recovered dispatch", async t => {
  const f = await issueBranchFixture(t);
  const source = await f.read();
  const expired = f.envelope(source, (await f.review(source)).data.action);
  f.advance(16 * 60_000);
  assert.equal((await f.browser("POST", "/api/tasks", expired)).status, 409);
  const stale = f.envelope(source, (await f.review(source)).data.action);
  f.relink();
  assert.equal((await f.browser("POST", "/api/tasks", stale)).status, 409);
  const current = await f.read();
  const approved = f.envelope(current, (await f.review(current)).data.action);
  const { taskId } = (await f.browser("POST", "/api/tasks", approved)).data;
  assert.equal(f.store.revoke(current), true);
  await f.worker.tick();
  assert.equal(f.store.detail(taskId).reason, "github_issue_branch_scope");
  assert.equal(f.store.githubIssueBranchDispatched(taskId), false);
  assert.deepEqual(readdirSync(f.request.outputPath), []);

  const recoverySource = await f.read();
  const request = f.envelope(recoverySource, (await f.review(recoverySource)).data.action);
  const interrupted = (await f.browser("POST", "/api/tasks", request)).data.taskId;
  const task = f.store.claim(500);
  assert.equal(task.id, interrupted);
  assert.equal(f.store.beginGitHubIssueBranch(task, f.store.grant(interrupted).scope), true);
  assert.equal(f.store.beginGitHubIssueBranch(task, f.store.grant(interrupted).scope), false);
  f.advance(501);
  await f.worker.tick();
  assert.equal(f.store.detail(interrupted).reason, "outcome_unknown");
  assert.equal(f.store.detail(interrupted).result.workspace, f.request.outputPath);
  assert.equal(f.store.transition(interrupted, "retry"), false);
  assert.deepEqual(readdirSync(f.request.outputPath), []);
});

test("losing the issue link after preparing a commit records an unknown outcome instead of retrying", async t => {
  const f = await issueBranchFixture(t);
  const source = await f.read();
  const approval = f.envelope(source, (await f.review(source)).data.action);
  const { taskId } = (await f.browser("POST", "/api/tasks", approval)).data;
  const build = f.githubIssueBranch.run;
  f.githubIssueBranch.run = async (...args) => {
    const result = await build(...args);
    f.relink();
    return result;
  };
  await f.worker.tick();
  const task = f.store.detail(taskId);
  assert.equal(task.reason, "outcome_unknown");
  assert.equal(task.result.workspace, f.request.outputPath);
  assert.equal(task.result.artifacts, undefined);
  assert.equal(readdirSync(f.request.outputPath).length, 1);
  assert.equal(f.store.transition(taskId, "retry"), false);
});

test("branch publication builds its exact review from a checked local issue task and pins that source at dispatch", async t => {
  const f = await issueBranchFixture(t);
  const { owner, repo, repositoryId } = f.issue;
  const identity = { owner, repo, repositoryId, visibility: "private", bindingId: f.bindingId, login: owner, userId: 231 };
  const appAccount = { status: () => ({ status: "connected", appId: 84, installationId: 61, appSlug: "fixture-writer", bindingId: "a".repeat(48) }) };
  const refs = new Map([[`refs/heads/${f.request.base}`, f.request.baseSha]]);
  let reads = 0;
  let writes = 0;
  const writer = createGitHubPublication({ dataDir: f.dataDir, reader: { publicationBinding: () => identity }, appAccount,
    sourceCurrent: f.githubIssueBranch.publicationSourceCurrent, transport: {
      writeAvailable: true,
      async lookup({ ref }) { reads++; return { ...identity, ref, sha: refs.get(ref) ?? null }; },
      async create({ ref, sha, begin, authorize }) {
        assert.equal(authorize(), true);
        assert.equal(begin(), true);
        writes++;
        refs.set(ref, sha);
        return { ...identity, ref, sha, created: true };
      },
    } });
  Object.assign(f.actions, createExternalActions({ githubPublication: writer }));
  const sourceIssue = await f.read();
  const localApproval = f.envelope(sourceIssue, (await f.review(sourceIssue)).data.action);
  const { taskId: localTask } = (await f.browser("POST", "/api/tasks", localApproval)).data;
  const path = `/api/tasks/${localTask}/branch-publication-review`;
  assert.equal((await f.browser("POST", path, { review: true })).status, 409);
  await f.worker.tick();
  const local = (await f.browser("GET", `/api/tasks/${localTask}`)).data;
  const projected = local.githubIssueBranchPublication;
  assert.equal(projected.sourceIssueTaskId, sourceIssue);
  assert.equal(projected.issueBodySha256, f.issue.bodySha256);
  assert.equal(local.result.localBranch, undefined);
  assert.equal(projected.readBindingId, undefined);
  assert.equal((await f.browser("POST", path, { review: true, branch: "different" })).status, 400);
  const review = await f.browser("POST", path, { review: true });
  assert.equal(review.status, 200, review.raw);
  assert.equal(review.data.review.headSha, projected.headSha);
  assert.equal(review.data.review.patchSha256, projected.patchSha256);
  assert.deepEqual(review.data.review.source, { localTaskId: localTask, issueTaskId: sourceIssue, issueId: f.issue.issueId, issueNumber: f.issue.number,
    issueUrl: f.issue.url, issueBodySha256: f.issue.bodySha256, repositoryId });
  assert.equal(reads, 0);
  assert.equal(writes, 0);
  const approval = { mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action: review.data.action };
  const published = await f.browser("POST", "/api/tasks", approval);
  assert.equal(published.status, 201, published.raw);
  await f.worker.tick();
  const publication = (await f.browser("GET", `/api/tasks/${published.data.taskId}`)).data;
  assert.equal(publication.result.verified, true, publication.result.text);
  assert.equal(publication.result.receipt.sha, projected.headSha);
  assert.deepEqual(publication.action.source, review.data.review.source);
  assert.equal(writes, 1);
  assert.equal(f.store.revoke(sourceIssue), true);
  assert.equal((await f.browser("GET", `/api/tasks/${localTask}`)).data.githubIssueBranchPublication, undefined);
  assert.equal((await f.browser("POST", path, { review: true })).status, 409);
  assert.deepEqual((await f.browser("POST", "/api/tasks", approval)).data, { taskId: published.data.taskId, created: false });
  assert.equal(writes, 1);
});

function githubReviewedFixtureAccount(kind, extraPermissions = {}) {
  const scope = { kind, bindingId: "a".repeat(48), appId: 21, appSlug: "fixture-app", installationId: 62, accountId: 29,
    accountType: "Organization", owner: "fixture-owner", repo: "fixture-repo", repositoryId: 41, visibility: "private" };
  const actor = { type: "github-app", appId: scope.appId, appSlug: scope.appSlug, installationId: scope.installationId };
  const repository = { id: scope.repositoryId, full_name: `${scope.owner}/${scope.repo}`, visibility: scope.visibility,
    owner: { id: scope.accountId, login: scope.owner }, archived: false, disabled: false, allow_merge_commit: true };
  const token = "ghs_fixture_account_token_E79Y";
  let active = true;
  const mints = [];
  const mint = contents => async (id, { authorize }) => {
    assert.equal(id, scope.bindingId);
    assert.equal(authorize(scope), true);
    mints.push(contents);
    const permissions = kind === "github-app-repository-description" ? { metadata: "read", ...(contents === "write" ? { administration: "write" } : {}) }
      : { contents, metadata: "read", ...extraPermissions };
    return { scope, actor, token, permissions, expiresAt: Date.now() + 60_000,
      isCurrent: () => active && authorize(scope) };
  };
  return { scope, actor, repository, mints, disconnect() { active = false; },
    account: { status: () => active ? { ...scope, status: "connected" } : { status: "setup" },
      mint: mint(kind === "github-app-pr-merge-read" ? "read" : "write"), mintRead: mint("read") } };
}

test("Mac merge check waits for GitHub and verifies a standard merge on the approved base using only reads", async t => {
  const f = githubReviewedFixtureAccount("github-app-pr-merge-read", { pull_requests: "read" });
  const ghRepo = `${f.scope.owner}/${f.scope.repo}`;
  const root = `/repos/${ghRepo}`;
  const baseSha = "1".repeat(40), headSha = "2".repeat(40), mergeSha = "3".repeat(40), movedBase = "4".repeat(40);
  const pull = { number: 17, id: 181, html_url: `https://github.com/${ghRepo}/pull/17`, title: "Prepare report", state: "open",
    draft: false, merged: false, mergeable: true, base: { ref: "main", sha: baseSha, repo: f.repository },
    head: { ref: "codex/report", sha: headSha, repo: f.repository } };
  let merged = false;
  let refSha = mergeSha;
  const merge = createGitHubPrMergeApproval({ account: f.account, async fetcher(url, request) {
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(request.method, "GET");
    assert.equal(request.redirect, "error");
    const route = url.pathname;
    if (route === root) return Response.json(f.repository);
    if (route === `${root}/pulls/17`) return Response.json(merged ? { ...pull, state: "closed", merged: true, merge_commit_sha: mergeSha } : pull);
    if (route === `${root}/git/commits/${mergeSha}`) return Response.json({ sha: mergeSha, parents: [{ sha: movedBase }, { sha: headSha }] });
    if (route === `${root}/compare/${baseSha}...${movedBase}`) return Response.json({ status: "ahead", merge_base_commit: { sha: baseSha } });
    if (route === `${root}/git/ref/heads/main`) return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: refSha } });
    if (route === `${root}/compare/${mergeSha}...${refSha}`) return Response.json({ status: "diverged", merge_base_commit: { sha: baseSha } });
    assert.fail(route);
  } });
  const app = await routes(t, () => assert.fail("A GitHub read must stay out of the model"), null, null, null, createExternalActions({ githubMerge: merge }));
  const inspect = () => app.browser("POST", "/api/github/pr-merge-review", { pullNumber: 17 });
  const approved = async () => {
    const review = await inspect();
    assert.equal(review.status, 200, review.raw);
    assert.equal(review.data.review.baseSha, baseSha);
    const body = { mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action: review.data.action };
    const created = await app.browser("POST", "/api/tasks", body);
    assert.equal(created.status, 201, created.raw);
    return { id: created.data.taskId, body };
  };
  const { id, body } = await approved();
  await app.worker.tick();
  assert.equal(app.store.detail(id).reason, "github_merge_open");
  assert.equal(app.store.externalActionDispatched(id), false);
  const drift = await approved();
  merged = true;
  refSha = "5".repeat(40);
  await app.worker.tick();
  assert.equal(app.store.detail(drift.id).reason, "github_merge_drift");
  assert.equal(app.store.transition(drift.id, "retry"), false);
  refSha = mergeSha;
  assert.equal((await app.browser("POST", `/api/tasks/${id}/retry`, {})).status, 200);
  await app.worker.tick();
  const task = (await app.browser("GET", `/api/tasks/${id}`)).data;
  assert.equal(task.state, "completed", task.result.text);
  assert.equal(task.result.receipt.baseParentSha, movedBase);
  assert.equal(task.result.receipt.mergeSha, mergeSha);
  assert.equal(task.result.receipt.observed, true);
  assert.equal(task.result.receipt.actor, undefined);
  assert.equal(task.action.bindingId, undefined);
  assert.deepEqual((await app.browser("POST", "/api/tasks", body)).data, { taskId: id, created: false });
  assert.ok(f.mints.length && f.mints.every(permission => permission === "read"));
});

test("Mac draft release saves an exact approved provider receipt and keeps ambiguous attempts reserved", async t => {
  const f = githubReviewedFixtureAccount("github-app-draft-release");
  const root = `/repos/${f.scope.owner}/${f.scope.repo}`;
  const sha = "1".repeat(40);
  const actor = { id: 1881, type: "Bot", login: `${f.actor.appSlug}[bot]` };
  const repoUrl = `https://github.com/${f.scope.owner}/${f.scope.repo}`;
  const proposals = ["v1.0.0", "v1.1.0"].map(tag => ({ tag, title: "Draft release", body: "  Exact notes 🌱\n", prerelease: false, acceptTagRace: true }));
  const posts = [];
  const release = createGitHubDraftReleaseApproval({ account: f.account, async fetcher(url, request) {
    assert.equal(url.origin, "https://api.github.com");
    const path = url.pathname;
    if (request.method === "POST") {
      const body = JSON.parse(request.body);
      assert.equal(path, `${root}/releases`);
      assert.deepEqual(body, { tag_name: body.tag_name, target_commitish: sha, name: proposals[0].title, body: proposals[0].body,
        draft: true, prerelease: false, generate_release_notes: false, make_latest: "false" });
      posts.push(body.tag_name);
      if (body.tag_name === proposals[1].tag) throw Error("Fixture acknowledgment lost");
      return Response.json(saved, { status: 201 });
    }
    assert.equal(request.method, "GET");
    if (path === root) return Response.json(f.repository);
    if (path === `/users/${f.actor.appSlug}%5Bbot%5D`) return Response.json(actor);
    if (path === `${root}/git/commits/${sha}`) return Response.json({ sha });
    if (path.startsWith(`${root}/git/ref/tags/`)) return Response.json({ ref: `refs/tags/${path.split("/").at(-1)}`, object: { type: "commit", sha } });
    if (path === `${root}/releases/946`) return Response.json(saved);
    assert.fail(path);
  } });
  const saved = { id: 946, url: `https://api.github.com${root}/releases/946`, draft: true, prerelease: false, published_at: null,
    assets: [], author: actor, name: proposals[0].title, body: proposals[0].body, tag_name: proposals[0].tag };
  const mobileInput = { ...proposals[0], operation: "github.createDraftRelease" };
  const phone = { bindingId: f.scope.bindingId, deviceId: randomUUID(), requestId: randomUUID(), authorize: () => true };
  const phoneReview = await release.reviewMobile(mobileInput, phone);
  assert.deepEqual(await release.reviewMobile(mobileInput, phone), phoneReview);
  assert.notEqual((await release.reviewMobile(mobileInput, { ...phone, deviceId: randomUUID() })).action.approvalId, phoneReview.action.approvalId);
  assert.notEqual((await release.reviewMobile({ ...mobileInput, body: "Updated notes" }, phone)).action.approvalId, phoneReview.action.approvalId);
  const { operation, approvalId, reviewSha256 } = phoneReview.action;
  assert.throws(() => release.prepare({ operation, approvalId, reviewSha256 }), { code: "github_release_scope" });
  assert.equal(posts.length, 0);
  assert.ok(f.mints.every(permission => permission === "read"));
  f.mints.length = 0;
  const app = await routes(t, null, null, null, null, createExternalActions({ githubRelease: release }));
  async function review(proposal) {
    const reviewed = await app.browser("POST", "/api/github/draft-release-review", proposal);
    assert.equal(reviewed.status, 200, reviewed.raw);
    assert.equal(reviewed.data.review.commitSha, sha);
    assert.equal(reviewed.data.review.tag, proposal.tag);
    return { mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action: reviewed.data.action };
  }
  const request = await review(proposals[0]);
  assert.deepEqual(f.mints, ["read"]);
  assert.deepEqual(posts, []);
  assert.equal((await app.browser("POST", "/api/tasks", { ...request, grant: false })).status, 400);
  const queued = await app.browser("POST", "/api/tasks", request);
  assert.equal(queued.status, 201, queued.raw);
  await app.worker.tick();
  const checked = (await app.browser("GET", `/api/tasks/${queued.data.taskId}`)).data;
  assert.equal(checked.state, "completed", checked.result.text);
  assert.equal(checked.action.bindingId, undefined);
  assert.equal(checked.result.receipt.releaseId, 946);
  assert.equal(checked.result.receipt.url, repoUrl + "/releases");
  assert.deepEqual(f.mints, ["read", "write"]);
  assert.deepEqual((await app.browser("POST", "/api/tasks", request)).data, { taskId: queued.data.taskId, created: false });

  const unknown = await review(proposals[1]);
  const lost = await app.browser("POST", "/api/tasks", unknown);
  await app.worker.tick();
  assert.equal(app.store.detail(lost.data.taskId).reason, "action_outcome_unknown");
  assert.equal(app.store.transition(lost.data.taskId, "retry"), false);
  assert.equal((await app.browser("POST", "/api/tasks", await review(proposals[1]))).status, 409);
  assert.deepEqual(posts, proposals.map(item => item.tag));
});

test("Mac repository description pins old and new text, recovers uncertain delivery by read, and allows later edits", async t => {
  const f = githubReviewedFixtureAccount("github-app-repository-description");
  const root = `/repos/${f.scope.owner}/${f.scope.repo}`;
  const canonicalUrl = `https://github.com/${f.scope.owner}/${f.scope.repo}`;
  const patches = [];
  let current = "Original value";
  let loseReceipt = false;
  let applyChange = true;
  const description = createGitHubRepositoryDescriptionApproval({ account: f.account, async fetcher(url, request) {
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(url.pathname, root);
    if (request.method === "PATCH") {
      const body = JSON.parse(request.body);
      assert.deepEqual(Object.keys(body), ["description"]);
      patches.push(body.description);
      if (applyChange) current = body.description || null;
      if (loseReceipt) throw Error("Fixture acknowledgment lost");
    } else assert.equal(request.method, "GET");
    return Response.json({ ...f.repository, description: current });
  } });
  const app = await routes(t, null, null, null, null, createExternalActions({ githubDescription: description }));
  async function review(value) {
    const response = await app.browser("POST", "/api/github/repository-description-review", { description: value, acceptConcurrentEdit: true });
    assert.equal(response.status, 200, response.raw);
    assert.equal(response.data.review.previousDescription, current);
    assert.equal(response.data.review.description, value);
    return { mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action: response.data.action };
  }
  const approval = await review("New description 🌱");
  assert.deepEqual(f.mints, ["read"]);
  const { taskId: id } = (await app.browser("POST", "/api/tasks", approval)).data;
  assert.ok(id);
  await app.worker.tick();
  const task = (await app.browser("GET", `/api/tasks/${id}`)).data;
  assert.equal(task.state, "completed", task.result.text);
  assert.equal(task.action.bindingId, undefined);
  assert.deepEqual(task.result.receipt, { provider: "github", operation: "github.updateRepositoryDescription", owner: f.scope.owner,
    repo: f.scope.repo, repositoryId: f.scope.repositoryId, visibility: f.scope.visibility, description: current, url: canonicalUrl, actor: f.actor });
  assert.deepEqual((await app.browser("POST", "/api/tasks", approval)).data, { taskId: id, created: false });

  loseReceipt = true;
  const clear = await review("");
  const { taskId: uncertain } = (await app.browser("POST", "/api/tasks", clear)).data;
  assert.ok(uncertain);
  await app.worker.tick();
  assert.equal(app.store.detail(uncertain).reason, "action_outcome_unknown");
  assert.equal(app.store.transition(uncertain, "retry"), false);
  const restore = await review("Original value");
  assert.equal((await app.browser("POST", "/api/tasks", restore)).status, 409);
  const check = `/api/tasks/${uncertain}/check-description`;
  assert.equal((await app.browser("POST", check, { target: "changed" })).status, 400);
  const mints = f.mints.length;
  assert.deepEqual((await app.browser("POST", check, {})).data, { status: "observed" });
  assert.deepEqual(f.mints.slice(mints), ["read"]);
  const recovered = app.store.detail(uncertain).result;
  assert.equal(recovered.verified, true);
  assert.equal(recovered.receipt.observed, true);
  assert.equal(recovered.receipt.actor, undefined);
  assert.equal(recovered.receipt.description, "");
  assert.equal((await app.browser("POST", check, {})).status, 409);
  assert.deepEqual(patches, ["New description 🌱", ""]);
  loseReceipt = false;
  const { taskId: again } = (await app.browser("POST", "/api/tasks", restore)).data;
  await app.worker.tick();
  assert.equal(app.store.detail(again).state, "completed");
  assert.deepEqual(patches, ["New description 🌱", "", "Original value"]);

  loseReceipt = true;
  applyChange = false;
  const uncertainRequest = await review("Different unconfirmed value");
  const { taskId: unconfirmed } = (await app.browser("POST", "/api/tasks", uncertainRequest)).data;
  await app.worker.tick();
  assert.equal(app.store.detail(unconfirmed).reason, "action_outcome_unknown");
  assert.deepEqual((await app.browser("POST", `/api/tasks/${unconfirmed}/check-description`, {})).data, { status: "unknown" });
  const next = await review("Another approved description");
  assert.equal((await app.browser("POST", "/api/tasks", next)).status, 409);
  const acknowledge = `/api/tasks/${unconfirmed}/acknowledge-description`;
  assert.equal((await app.browser("POST", acknowledge, { acceptUnconfirmed: false })).status, 400);
  assert.equal(app.store.revoke(unconfirmed), true);
  assert.equal((await app.browser("POST", acknowledge, { acceptUnconfirmed: true })).status, 200);
  assert.equal(app.store.detail(unconfirmed).reason, "github_description_unconfirmed");
  assert.equal(app.store.transition(unconfirmed, "retry"), false);
  assert.equal((await app.browser("POST", acknowledge, { acceptUnconfirmed: true })).status, 409);
  assert.deepEqual((await app.browser("POST", "/api/tasks", uncertainRequest)).data, { taskId: unconfirmed, created: false });
  assert.equal((await app.browser("POST", "/api/tasks", next)).status, 201);
  assert.deepEqual(patches, ["New description 🌱", "", "Original value", "Different unconfirmed value"]);
});

test("a Mac draft PR consumes a checked branch review and records the exact GitHub App receipt", async t => {
  const operation = githubDraftPrOperation;
  const link = { status: "connected", kind: "github-app-pull-request-create", bindingId: "a".repeat(48), appId: 123,
    appSlug: "fixture-pr-app", installationId: 432, accountId: 4456, accountType: "User", owner: "fixture", repo: "private-repo",
    repositoryId: 2345, visibility: "private" };
  const branchActor = { type: "github-app", appId: 88, appSlug: "fixture-branch-app", installationId: 77 };
  const bot = { login: `${link.appSlug}[bot]`, id: 41234, type: "Bot" };
  const base = "main";
  const baseSha = "c".repeat(40);
  const headSha = "d".repeat(40);
  const title = "Existing reviewed changes";
  const body = "Closes #41\n";
  const root = `https://github.com/${link.owner}/${link.repo}`;
  const repoPath = `/repos/${link.owner}/${link.repo}`;
  const repo = { id: link.repositoryId, full_name: `${link.owner}/${link.repo}`, owner: { id: link.accountId, login: link.owner },
    visibility: link.visibility, archived: false, disabled: false };
  let head = "codex/reviewed-branch";
  let clock = Date.now();
  let afterDispatch;
  let lost = false;
  let created = 0;
  let linkActive = true;
  let app;
  const githubDraftPr = createGitHubDraftPrApproval({ now: () => clock, publicationTask: id => app.store.detail(id),
    publicationReceipt: id => app.store.externalActionReceipt(id), account: {
    status: () => linkActive ? link : { status: "setup" },
    async mint(bindingId, { authorize }) {
      assert.equal(bindingId, link.bindingId);
      const { status, ...scope } = link;
      return { scope, permissions: { pull_requests: "write", contents: "read", metadata: "read" },
        actor: { type: "github-app", appId: scope.appId, appSlug: scope.appSlug, installationId: scope.installationId },
        token: "ghs_fixture-pr-private-token", expiresAt: clock + 60_000, isCurrent: () => authorize(scope) };
    },
  }, async fetcher(url, options) {
    const path = url.pathname;
    assert.equal(url.origin, "https://api.github.com");
    const pr = { id: 3003, number: 41, state: "open", draft: true, user: bot, html_url: root + "/pull/41", title, body,
      base: { ref: base, sha: baseSha, repo }, head: { ref: head, sha: headSha, repo } };
    if (path === repoPath) return Response.json(repo);
    if (path === `/users/${encodeURIComponent(bot.login)}`) return Response.json(bot);
    if (path === `${repoPath}/git/ref/heads/${base}`) return Response.json({ ref: `refs/heads/${base}`, object: { type: "commit", sha: baseSha } });
    if (path === `${repoPath}/git/ref/heads/${head}`) return Response.json({ ref: `refs/heads/${head}`, object: { type: "commit", sha: headSha } });
    if (path === `${repoPath}/pulls/41`) return Response.json(pr);
    assert.equal(path, `${repoPath}/pulls`);
    assert.equal(options.method, "POST");
    assert.equal(app.store.externalActionDispatched(afterDispatch), true);
    assert.deepEqual(JSON.parse(options.body), { head, base, title, body, draft: true, maintainer_can_modify: false });
    created++;
    if (lost) throw new Error("Fixture connection closed after dispatch");
    return Response.json(pr, { status: 201 });
  } });
  app = await routes(t, null, null, null, null, createExternalActions({ githubDraftPr }));
  function publishedBranch({ record = true } = {}) {
    const branch = { operation: githubPublicationOperation, scope: { owner: link.owner, repo: link.repo, repositoryId: link.repositoryId,
      visibility: link.visibility, branch: head, app: branchActor, reviewRequest: { base, baseSha, headSha, title, body } } };
    const { taskId } = app.store.enqueue({ source: "direct", title: "Previously published fixture branch",
      input: { mode: "external-action", action: branch }, grant: { kind: "external-action", scope: externalActionScope(branch) } });
    const task = app.store.claim(10_000);
    assert.equal(task.id, taskId);
    assert.equal(app.store.beginExternalAction(task, externalActionScope(branch)), true);
    const proof = { verified: true, receipt: { provider: "github", owner: link.owner, repo: link.repo, repositoryId: link.repositoryId,
      ref: `refs/heads/${head}`, sha: headSha, reviewedCompareUrl: `${root}/compare/${baseSha}...${headSha}`, actor: branchActor } };
    if (record) assert.equal(app.store.recordExternalReceipt(task, proof), true);
    app.store.finish(task, "completed", proof);
    return taskId;
  }
  const reviewPath = id => `/api/tasks/${id}/draft-pull-request-review`;
  const review = (id, fields) => app.browser("POST", reviewPath(id), { review: true, acceptMutableRefs: true, ...fields });
  const queue = payload => app.browser("POST", "/api/tasks", payload);
  head = "codex/unrecorded-branch";
  assert.equal((await review(publishedBranch({ record: false }))).status, 409);
  head = "codex/reviewed-branch";
  const publishId = publishedBranch();
  assert.equal((await review(publishId, { acceptMutableRefs: false })).status, 409);
  assert.equal((await review(publishId, { title: "Unreviewed title" })).status, 409);
  assert.equal((await app.send("POST", reviewPath(publishId), { review: true, acceptMutableRefs: true })).status, 401);
  const checked = await review(publishId);
  assert.equal(checked.status, 200, checked.raw);
  assert.deepEqual(checked.data.review, { operation, publicationTaskId: publishId, owner: link.owner, repo: link.repo, repositoryId: link.repositoryId,
    visibility: link.visibility, base, baseSha, head, headSha, compareUrl: `${root}/compare/${baseSha}...${headSha}`, title, body,
    botLogin: bot.login, botUserId: bot.id, acceptMutableRefs: true });
  assert.equal(checked.data.action.reviewSha256, createHash("sha256").update(JSON.stringify(checked.data.review)).digest("hex"));
  assert.ok(!checked.raw.includes(link.bindingId));
  assert.equal(created, 0);
  const accepted = { mode: "external-action", runner: "local", requestId: randomUUID(), grant: true, action: checked.data.action };
  assert.equal((await queue({ ...accepted, grant: false })).status, 400);
  assert.equal((await queue({ ...accepted, action: { ...accepted.action, reviewSha256: "1".repeat(64) } })).status, 409);
  const queued = await queue(accepted);
  assert.equal(queued.status, 201, queued.raw);
  afterDispatch = queued.data.taskId;
  await app.worker.tick();
  const done = (await app.browser("GET", `/api/tasks/${afterDispatch}`)).data;
  assert.deepEqual(done.action, checked.data.review);
  assert.equal(done.state, "completed");
  assert.deepEqual(done.result.receipt, { provider: "github", operation, repositoryId: link.repositoryId, id: 3003, number: 41,
    url: `${root}/pull/41`, head, headSha, base, baseSha, botLogin: bot.login, botUserId: bot.id, draft: true });
  assert.equal(created, 1);
  clock += 16 * 60_000;
  assert.deepEqual((await queue(accepted)).data, { taskId: afterDispatch, created: false });

  head = "codex/uncertain-draft";
  const nextSource = publishedBranch();
  const next = await review(nextSource);
  assert.equal(next.status, 200, next.raw);
  const nextRequest = { ...accepted, requestId: randomUUID(), action: next.data.action };
  const pending = await queue(nextRequest);
  assert.equal(pending.status, 201, pending.raw);
  afterDispatch = pending.data.taskId;
  lost = true;
  await app.worker.tick();
  const uncertain = (await app.browser("GET", `/api/tasks/${afterDispatch}`)).data;
  assert.equal(uncertain.reason, "action_outcome_unknown");
  assert.equal(uncertain.result.receipt, undefined);
  assert.equal((await app.browser("POST", `/api/tasks/${afterDispatch}/retry`)).status, 409);
  await app.worker.tick();
  assert.equal(created, 2);

  head = "codex/revoked-source";
  const revokedSource = publishedBranch();
  const beforeRevocation = await review(revokedSource);
  const revokedTask = await queue({ ...accepted, requestId: randomUUID(), action: beforeRevocation.data.action });
  assert.equal(revokedTask.status, 201, revokedTask.raw);
  assert.equal((await app.browser("POST", `/api/tasks/${revokedSource}/revoke`)).status, 200);
  assert.equal((await review(revokedSource)).status, 409);
  await app.worker.tick();
  assert.equal(app.store.detail(revokedTask.data.taskId).reason, "github_pr_scope");
  assert.equal(app.store.externalActionDispatched(revokedTask.data.taskId), false);
  assert.equal(created, 2);
  linkActive = false;
  assert.equal((await review(nextSource)).status, 409);
  assert.deepEqual((await queue(nextRequest)).data, { taskId: afterDispatch, created: false });
});

test("a Mac PR task reads checks and statuses for its recorded head commit without granting writes", async t => {
  const owner = "fixture-owner", repo = "fixture-repo", repositoryId = 321, visibility = "private";
  const head = "codex/approved", base = "main", headSha = "a".repeat(40), baseSha = "b".repeat(40), pullId = 89, number = 8;
  const path = `/repos/${owner}/${repo}`;
  const commit = `${path}/commits/${headSha}`;
  const url = `https://github.com/${owner}/${repo}/pull/${number}`;
  const permissions = { checks: "read", statuses: "read", pull_requests: "read", metadata: "read" };
  const account = { kind: "github-app-pr-checks-read", bindingId: "c".repeat(48), owner, repo, visibility, repositoryId, accountId: 91,
    appId: 23, installationId: 32, appSlug: "fixture-check-reader", accountType: "User" };
  const miniRepo = { id: repositoryId, full_name: `${owner}/${repo}`, owner: { id: account.accountId, login: owner } };
  const fullRepo = { ...miniRepo, visibility, archived: false, disabled: false };
  const expected = [`${path}`, `${path}/pulls/${number}`, `${commit}/check-runs?filter=latest&per_page=40`,
    `${commit}/status?per_page=40`, `${path}/pulls/${number}`, path];
  let override, current = account, app, permissionsChange = {};
  const seen = [];
  const githubChecks = createGitHubPrChecks({ sourceTask: id => app.store.detail(id), durableReceipt: id => app.store.externalActionReceipt(id),
    account: { status: () => ({ ...current, status: "connected" }), async mint(bindingId, { authorize }) {
      assert.equal(bindingId, account.bindingId);
      assert.ok(authorize(account));
      return { scope: account, permissions: { ...permissions, ...permissionsChange }, token: "ghs_fixture-ci-token-value", expiresAt: Date.now() + 60_000,
        isCurrent: () => current === account && authorize(account) };
    } }, async fetcher(target, options) {
      const name = target.pathname + target.search;
      seen.push(name);
      assert.equal(target.origin, "https://api.github.com");
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      const custom = override?.(name, seen.length);
      if (custom) return custom;
      if (name === path) return Response.json(fullRepo);
      if (name === `${path}/pulls/${number}`) return Response.json({ id: pullId, number, html_url: url, state: "open", draft: true,
        head: { sha: headSha, ref: head, repo: miniRepo }, base: { sha: baseSha, ref: base, repo: miniRepo } });
      if (name === expected[2]) return Response.json({ total_count: 1, check_runs: [{ id: 43, head_sha: headSha, name: "Build", status: "completed",
        conclusion: "success", app: { id: 71 }, output: { text: "private-build-log" } }] });
      assert.equal(name, expected[3]);
      return Response.json({ repository: miniRepo, sha: headSha, state: "pending", total_count: 42,
        statuses: [{ id: 30, context: "External CI", state: "pending", target_url: "https://private.invalid" }] },
      { headers: { Link: '<https://untrusted.invalid/page>; rel="next"' } });
    } });
  app = await routes(t, null, null, null, null, null, { githubChecks });
  const draft = { operation: githubDraftPrOperation, owner, repo, repositoryId, visibility, head, base, headSha, baseSha, botLogin: "fixture[bot]", botUserId: 98 };
  const result = { verified: true, receipt: { ...draft, provider: "github", id: pullId, number, url, draft: true } };
  function completedDraft(durable = true) {
    const scope = externalActionScope(draft);
    const { taskId } = app.store.enqueue({ source: "direct", title: "An approved fixture draft", input: { mode: "external-action", action: draft },
      grant: { kind: "external-action", scope } });
    const task = app.store.claim(5000);
    assert.equal(task.id, taskId);
    assert.ok(app.store.beginExternalAction(task, scope));
    if (durable) assert.ok(app.store.recordExternalReceipt(task, result));
    assert.ok(app.store.finish(task, "completed", result));
    return taskId;
  }
  const sourceTaskId = completedDraft();
  const approval = { grant: true, requestId: randomUUID() };
  const submitPath = `/api/tasks/${sourceTaskId}/github-checks`;
  const submit = body => app.browser("POST", submitPath, body);
  assert.equal((await app.send("POST", submitPath, approval)).status, 401);
  assert.equal((await submit({ ...approval, grant: false })).status, 400);
  assert.equal((await submit({ ...approval, headSha: "0".repeat(40) })).status, 400);
  current = { ...account, repo: "different-repo" };
  assert.equal((await submit(approval)).status, 409);
  current = account;
  assert.deepEqual(seen, []);
  const saved = await submit(approval);
  assert.equal(saved.status, 201, saved.raw);
  assert.deepEqual((await submit(approval)).data, { taskId: saved.data.taskId, created: false });
  current = { ...account, bindingId: "e".repeat(48) };
  assert.deepEqual((await submit(approval)).data, { taskId: saved.data.taskId, created: false });
  current = account;
  await app.worker.tick();
  const { data, raw } = await app.browser("GET", `/api/tasks/${saved.data.taskId}`);
  assert.equal(data.state, "completed", raw);
  assert.deepEqual(seen, expected);
  assert.deepEqual(data.githubChecks, { sourceTaskId, owner, repo, repositoryId, number, headSha, url });
  assert.deepEqual(data.result.githubChecks, { headSha, head, base, baseSha, draft: true, state: "open", limited: true,
    checkRuns: [{ name: "Build", status: "completed", conclusion: "success", appId: 71 }], statuses: [{ context: "External CI", state: "pending" }] });
  assert.doesNotMatch(raw, /private-build-log|fixture-ci-token-value|untrusted\.invalid/);

  seen.length = 0;
  override = name => name === expected[2] ? Response.json({}, { headers: { "content-length": "600001" } }) :
    name === `${commit}/check-runs?filter=latest&per_page=5` ? Response.json({ total_count: 8, check_runs: [{ id: 22,
      head_sha: headSha, name: "Bounded check", status: "queued", conclusion: null }] }) : undefined;
  const limited = await submit({ ...approval, requestId: randomUUID() });
  await app.worker.tick();
  assert.equal(app.store.detail(limited.data.taskId).result.githubChecks.checkRuns[0].name, "Bounded check");
  assert.ok(seen.includes(`${commit}/check-runs?filter=latest&per_page=5`));

  seen.length = 0;
  override = (_, index) => index === 5 && Response.json({ id: pullId, number, html_url: url, state: "open", draft: true,
    head: { sha: "f".repeat(40), ref: head, repo: miniRepo }, base: { sha: baseSha, ref: base, repo: miniRepo } });
  const drift = await submit({ ...approval, requestId: randomUUID() });
  await app.worker.tick();
  assert.equal(app.store.detail(drift.data.taskId).reason, "github_checks_changed");
  assert.equal(app.store.detail(drift.data.taskId).result.githubChecks, undefined);
  assert.equal(seen.length, 5);
  seen.length = 0;
  permissionsChange = { checks: "write" };
  const write = await submit({ ...approval, requestId: randomUUID() });
  await app.worker.tick();
  assert.equal(app.store.detail(write.data.taskId).reason, "github_checks_scope");
  assert.deepEqual(seen, []);
  permissionsChange = {};
  const revoked = await submit({ ...approval, requestId: randomUUID() });
  assert.ok(app.store.revoke(sourceTaskId));
  assert.equal((await submit({ ...approval, requestId: randomUUID() })).status, 409);
  await app.worker.tick();
  assert.equal(app.store.detail(revoked.data.taskId).reason, "github_checks_changed");
  assert.deepEqual(seen, []);
});

test("the Mac Drive revision binds the reviewed bytes and confirms Google's saved content without leaking provider state", async t => {
  const operation = driveBlobRevisionOperation;
  const mimeType = "text/plain";
  const link = { status: "connected", bindingId: "c".repeat(48), actor: "drive-owner@example.invalid",
    subject: "fixture-private-subject", parentId: "selected-parent", fileId: "selected-text-file", fileName: "Selected text.txt" };
  const ownerPermissionId = "fixture-private-drive-identity";
  const token = "synthetic-drive-edit-token";
  const requestState = "opaque-drive-revision-state";
  const revisionId = "fixture-revision-id";
  const before = "\uFEFFExact old text 🪶\r\n";
  const after = "Exact new text 🪶\r\n";
  const oldEtag = '"fixture-etag/start"';
  let text = before;
  let etag = oldEtag;
  let changed = 0;
  let clock = Date.now();
  let called = 0;
  const uploads = [];
  const seen = [];
  const account = { status: () => link, async prepareGrant(bindingId, { authorize }) {
    assert.equal(bindingId, link.bindingId);
    return { readGrant(id) {
      assert.equal(id, bindingId);
      assert.ok(authorize());
      return { ...link, mimeType, token, ownerPermissionId, parentAccess: "user-selected", scope: driveWriteScope,
        credentialVersion: "fixture-drive-revision-credential", consumerAccount: true, standardTier: true };
    } };
  } };
  const driveRevision = createDriveRevisionApproval({ account, now: () => clock, async fetcher(url, request) {
    called++;
    assert.equal(url, "https://drivemcp.googleapis.com/mcp/v1");
    assert.equal(request.headers.Authorization, "Bearer " + token);
    const rpc = JSON.parse(request.body);
    const { name, arguments: args } = rpc.params;
    assert.equal(args.fileId, link.fileId);
    const complete = structuredContent => ({ resultType: "complete", structuredContent });
    let result;
    switch (name) {
      case "get_file_metadata":
        assert.equal(args.includeRichMetadata, true);
        result = complete({ id: link.fileId, title: link.fileName, owner: link.actor, parentId: link.parentId, mimeType, etag,
          visibility: "PRIVATE", trashed: false, capabilities: { canEdit: true }, fileSize: String(Buffer.byteLength(text)) });
        break;
      case "get_file_permissions":
        result = complete({ permissions: [{ id: ownerPermissionId, type: "user", role: "owner", emailAddress: link.actor }] });
        break;
      case "download_file_content":
        seen.push(args.revisionId);
        result = complete({ id: link.fileId, title: link.fileName, mimeType, content: Buffer.from(text).toString("base64") });
        break;
      case "upload_file_revision":
        uploads.push(args);
        assert.deepEqual(args, { fileId: link.fileId, etag: oldEtag, contentMimeType: mimeType, base64Content: Buffer.from(after).toString("base64") });
        if (rpc.params.requestState === undefined) {
          result = { resultType: "input_required", requestState, inputRequests: { approval_choice: {
            method: "elicitation/create", params: { mode: "form", message: requestState,
              requestedSchema: { type: "object", required: ["approval_choice"], properties: {
                approval_choice: { type: "string", title: "Fixture decision", enum: ["ALLOW_ONCE", "DENY_ONCE"] },
              } },
            },
          } } };
          break;
        }
        assert.equal(rpc.params.requestState, requestState);
        assert.equal(rpc.params.inputResponses.approval_choice.content.approval_choice, "ALLOW_ONCE");
        changed++;
        text = Buffer.from(args.base64Content, "base64").toString();
        etag = '"fixture-etag/result"';
        result = complete({ id: revisionId, mimeType, fileEtag: etag });
        break;
      default: assert.fail("Unexpected Drive MCP tool");
    }
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  } });
  const app = await routes(t, null, null, null, null, createExternalActions({ driveRevision }));
  const writes = (await app.browser("GET", "/api/external-actions")).data.driveText;
  assert.equal(writes.fileName, link.fileName);
  assert.equal(writes.subject, undefined);
  const review = fields => app.browser("POST", "/api/drive/text-revision-review", { bindingId: link.bindingId, fileId: link.fileId,
    content: after, acceptConcurrentSharingRisk: true, review: true, ...fields });
  assert.equal((await review({ acceptConcurrentSharingRisk: false })).status, 409);
  assert.equal((await review({ fileId: "not-the-selected-file" })).status, 409);
  assert.equal(called, 0);
  const checked = await review();
  assert.equal(checked.status, 200, checked.raw);
  assert.equal(checked.data.review.previousText, before);
  assert.equal(checked.data.review.content, after);
  const sha256 = createHash("sha256").update(after).digest("hex");
  assert.equal(checked.data.action.contentSha256, sha256);
  for (const secret of [link.subject, ownerPermissionId, oldEtag, token]) assert.ok(!checked.raw.includes(secret));
  const body = { mode: "external-action", runner: "local", requestId: randomUUID(), grant: true, action: checked.data.action };
  const queue = value => app.browser("POST", "/api/tasks", value);
  assert.equal((await queue({ ...body, grant: false })).status, 400);
  assert.equal((await queue({ ...body, action: { ...body.action, contentSha256: "f".repeat(64) } })).status, 409);
  const approved = await queue(body);
  assert.equal(approved.status, 201, approved.raw);
  assert.equal((await queue({ ...body, requestId: randomUUID() })).data.taskId, approved.data.taskId);
  const path = "/api/tasks/" + approved.data.taskId;
  await app.worker.tick();
  const staged = (await app.browser("GET", path)).data;
  assert.equal(staged.reason, "provider_approval_required");
  assert.equal(staged.action.operation, operation);
  assert.equal(staged.action.previousText, undefined);
  assert.equal(staged.action.etag, undefined);
  assert.ok(!JSON.stringify(staged).includes(requestState));
  const decision = { reference: staged.providerApproval.id, decision: "ALLOW_ONCE" };
  assert.equal((await app.browser("POST", path + "/provider-approval", decision)).status, 200);
  await app.worker.tick();
  const done = (await app.browser("GET", path)).data;
  assert.equal(done.state, "completed");
  assert.deepEqual(done.result.receipt, { provider: "drive", operation, fileId: link.fileId, parentId: link.parentId, revisionId,
    previousSha256: createHash("sha256").update(before).digest("hex"), sha256, bytes: Buffer.byteLength(after), approvedAudience: "owner-only" });
  assert.equal(changed, 1);
  assert.equal(seen.at(-1), revisionId);
  assert.deepEqual(uploads[0], uploads[1]);
  clock += 16 * 60_000;
  assert.equal((await queue(body)).data.taskId, approved.data.taskId);

  const replacement = { content: "A later replacement." };
  const cancelledReview = await review(replacement);
  const cancelledRequest = { ...body, requestId: randomUUID(), action: cancelledReview.data.action };
  const cancelled = await queue(cancelledRequest);
  assert.equal(cancelled.status, 201);
  assert.equal((await app.browser("POST", "/api/tasks/" + cancelled.data.taskId + "/revoke")).status, 200);
  const reused = await queue({ ...cancelledRequest, requestId: randomUUID() });
  assert.equal(reused.data.taskId, cancelled.data.taskId);
  assert.equal(reused.data.created, false);
  await app.worker.tick();
  assert.equal(uploads.length, 2);
  const later = await review(replacement);
  assert.equal(later.status, 200, later.raw);
  const second = await queue({ ...body, requestId: randomUUID(), action: later.data.action });
  etag = '"different-version"';
  await app.worker.tick();
  assert.equal(app.store.detail(second.data.taskId).reason, "drive_revision_stale");
  assert.equal(uploads.length, 2);
});

test("the Mac Drive upload consumes one exact review and reserves ambiguous destinations across approvals", async t => {
  const link = { status: "connected", bindingId: "d".repeat(48), actor: "drive-owner@gmail.com", subject: "private-upload-subject",
    parentId: "fixture-upload-parent", parentName: "Selected folder" };
  const ownerPermissionId = "private-upload-permission";
  const token = "synthetic-drive-upload-token";
  const parentEtag = '"private-parent-version"';
  const fileId = "fixture-created-text-file";
  const name = "Exact Unicode 🪶.txt";
  const content = "\uFEFFExact uploaded bytes 🪶\r\n";
  const mimeType = "text/plain";
  const fileEtag = '"created-version"';
  const stateToken = "private-drive-upload-provider-state";
  const uploads = [];
  let parentPermission = [{ id: ownerPermissionId, type: "user", role: "owner", emailAddress: link.actor }];
  let created;
  let fakeUncertain = false;
  const account = { status: () => link, async prepareGrant(id, { authorize }) {
    assert.equal(id, link.bindingId);
    return { readGrant(expected) {
      assert.equal(expected, id);
      assert.ok(authorize());
      return { ...link, parentAccess: "user-selected", scope: driveWriteScope, standardTier: true, consumerAccount: true,
        ownerPermissionId, token, credentialVersion: id };
    } };
  } };
  const actions = createExternalActions({ driveAccount: account, async fetcher(url, request) {
    assert.equal(url, "https://drivemcp.googleapis.com/mcp/v1");
    assert.equal(request.headers.Authorization, "Bearer " + token);
    const rpc = JSON.parse(request.body);
    const { name: tool, arguments: args, requestState } = rpc.params;
    const permissions = { permissions: parentPermission };
    const parent = { id: link.parentId, title: link.parentName, owner: link.actor, mimeType: "application/vnd.google-apps.folder",
      trashed: false, visibility: "PRIVATE", inheritedPermissionsDisabled: true, canAddChildren: true, capabilities: { canAddChildren: true }, etag: parentEtag };
    let result;
    const complete = structuredContent => ({ resultType: "complete", structuredContent });
    if (tool === "create_file") {
      uploads.push(args);
      assert.equal(args.parentId, link.parentId);
      assert.equal(args.contentMimeType, mimeType);
      assert.equal(args.disableConversionToGoogleType, true);
      assert.equal(args.base64Content, Buffer.from(content).toString("base64"));
      if (fakeUncertain) throw new Error("fixture lost response after dispatch");
      if (requestState === undefined) {
        result = { resultType: "input_required", requestState: stateToken, inputRequests: { approval_choice: {
          method: "elicitation/create", params: { mode: "form", message: stateToken,
            requestedSchema: { type: "object", required: ["approval_choice"], properties: {
              approval_choice: { type: "string", title: "Fixture upload decision", enum: ["ALLOW_ONCE", "DENY_ONCE"] },
            } },
          },
        } } };
      } else {
        assert.equal(requestState, stateToken);
        assert.equal(rpc.params.inputResponses.approval_choice.content.approval_choice, "ALLOW_ONCE");
        created = { id: fileId, parentId: link.parentId, owner: link.actor, title: args.title, mimeType, etag: fileEtag,
          trashed: false, visibility: "PRIVATE", fileSize: String(Buffer.byteLength(content)) };
        result = complete(created);
      }
    } else {
      assert.ok(args.fileId === link.parentId || args.fileId === created?.id);
      if (tool === "get_file_metadata") result = complete(args.fileId === link.parentId ? parent : created);
      if (tool === "get_file_permissions") result = complete(permissions);
      if (tool === "download_file_content" && args.fileId === created?.id) {
        result = complete({ id: created.id, title: created.title, mimeType, content: Buffer.from(content).toString("base64") });
      }
    }
    assert.ok(result);
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  } });
  const app = await routes(t, null, null, null, null, actions);
  const review = fields => app.browser("POST", "/api/drive/text-upload-review", {
    bindingId: link.bindingId, parentId: link.parentId, name, content, acceptConcurrentSharingRisk: true, review: true, ...fields });
  const queue = body => app.browser("POST", "/api/tasks", body);
  const bodyFor = ({ approvalId, contentSha256 }) => ({ mode: "external-action", runner: "local", grant: true, requestId: randomUUID(),
    action: { operation: driveTextUploadOperation, approvalId, contentSha256 } });
  assert.equal((await review({ parentId: "different-parent" })).status, 409);
  assert.equal((await review({ acceptConcurrentSharingRisk: false })).status, 409);
  const checked = await review();
  assert.equal(checked.status, 200, checked.raw);
  const sha256 = createHash("sha256").update(content).digest("hex");
  assert.equal(checked.data.approval.content, content);
  assert.equal(checked.data.approval.contentSha256, sha256);
  assert.equal(checked.data.approval.approvedAudience, "owner-only");
  for (const privateValue of [token, parentEtag, link.subject, ownerPermissionId, stateToken]) assert.ok(!checked.raw.includes(privateValue));
  assert.equal(uploads.length, 0);
  const body = bodyFor(checked.data.approval);
  assert.equal((await queue({ ...body, grant: false })).status, 400);
  assert.equal((await queue({ ...body, action: { ...body.action, parentId: "altered" } })).status, 409);
  assert.equal((await queue({ ...body, action: { ...body.action, contentSha256: "a".repeat(64) } })).status, 409);
  const queued = await queue(body);
  assert.equal(queued.status, 201, queued.raw);
  assert.deepEqual((await queue(body)).data, { taskId: queued.data.taskId, created: false });
  assert.deepEqual((await queue({ ...body, requestId: randomUUID() })).data, { taskId: queued.data.taskId, created: false });
  assert.equal(uploads.length, 0);
  const path = "/api/tasks/" + queued.data.taskId;
  await app.worker.tick();
  const pending = await app.browser("GET", path);
  assert.equal(pending.data.reason, "provider_approval_required", pending.raw);
  assert.equal(pending.data.action.content, undefined);
  assert.equal(pending.data.action.name, name);
  for (const privateValue of [token, parentEtag, link.subject, ownerPermissionId, stateToken]) assert.ok(!pending.raw.includes(privateValue));
  const decision = { reference: pending.data.providerApproval.id, decision: "ALLOW_ONCE" };
  assert.equal((await app.browser("POST", path + "/provider-approval", decision)).status, 200);
  await app.worker.tick();
  const done = await app.browser("GET", path);
  assert.equal(done.data.state, "completed", done.raw);
  assert.deepEqual(done.data.result.receipt, { provider: "drive", operation: driveTextUploadOperation, parentId: link.parentId,
    fileId, bytes: Buffer.byteLength(content), sha256, approvedAudience: "owner-only" });
  assert.equal(uploads.length, 2);
  assert.deepEqual(uploads[0], uploads[1]);

  const stale = await review({ name: "Later stale file.txt" });
  const staleTask = await queue(bodyFor(stale.data.approval));
  parentPermission = [...parentPermission, { id: "extra-permission", type: "user", role: "reader", emailAddress: "other@example.invalid" }];
  await app.worker.tick();
  assert.equal(app.store.detail(staleTask.data.taskId).reason, "drive_upload_stale");
  assert.equal(uploads.length, 2);
  parentPermission = parentPermission.slice(0, 1);

  const unknownName = "Later uncertain file.txt";
  const unknown = await review({ name: unknownName });
  const unknownBody = bodyFor(unknown.data.approval);
  const uncertainTask = await queue(unknownBody);
  fakeUncertain = true;
  await app.worker.tick();
  assert.equal(app.store.detail(uncertainTask.data.taskId).reason, "action_outcome_unknown");
  assert.equal((await queue(unknownBody)).data.taskId, uncertainTask.data.taskId);
  const second = await review({ name: unknownName, content: "This is changed." });
  assert.equal((await queue(bodyFor(second.data.approval))).status, 409);
  assert.equal(uploads.length, 3);
});

test("the Mac Drive action pins its selected parent and records a single verified or uncertain effect", async t => {
  const bindingId = "e".repeat(48);
  const actor = "owner@example.invalid";
  const parentId = "selected-parent";
  const folderId = "created-folder";
  const subject = "private-drive-subject";
  const requestState = "private-provider-state";
  const token = "synthetic-drive-access-token";
  const mimeType = "application/vnd.google-apps.folder";
  const parent = { id: parentId, owner: actor, title: "Chosen folder", mimeType, trashed: false, etag: "parent-version", canAddChildren: true };
  const status = { status: "connected", bindingId, actor, subject, parentId, parentName: parent.title };
  const verification = { bindingId, actor, subject, parentId, scope: driveWriteScope, credentialVersion: "fixture-credential-version",
    token, parentAccess: "user-selected", consumerAccount: true, standardTier: true };
  const action = { operation: "drive.folder.createLimited", bindingId, actor, parentId, name: "Exact limited folder",
    acceptParentMetadataVisibility: true };
  const calls = [];
  let created;
  const response = structuredContent => ({ resultType: "complete", structuredContent });
  const driveAccount = { status: () => status, async prepareTransport(id, { authorize }) {
    assert.equal(id, bindingId);
    const transport = createDriveMcpTransport({ readGrant() {
      assert.equal(authorize(), true);
      return verification;
    }, async fetcher(url, request) {
      assert.equal(url, "https://drivemcp.googleapis.com/mcp/v1");
      assert.equal(request.headers.Authorization, "Bearer " + token);
      assert.equal(request.redirect, "error");
      const ac = JSON.parse(request.body);
      const { params } = ac;
      assert.equal(ac.method, "tools/call");
      assert.deepEqual(params._meta["io.modelcontextprotocol/clientCapabilities"], { elicitation: { form: {} } });
      let result;
      switch (params.name) {
        case "get_file_metadata":
          assert.equal(params.arguments.excludeContentSnippets, true);
          result = response(params.arguments.fileId === parentId ? parent : created);
          break;
        case "get_file_permissions":
          assert.deepEqual(params.arguments, { fileId: folderId });
          result = response({ permissions: [{ id: "owner-id", role: "owner", type: "user", emailAddress: actor }] });
          break;
        case "create_file":
          calls.push(params);
          assert.deepEqual(params.arguments, { title: params.arguments.title, parentId, contentMimeType: mimeType,
            inheritedPermissionsDisabled: true });
          if (params.arguments.title === "Uncertain create") throw new Error("Discarded provider response");
          if (!params.inputResponses) {
            result = { resultType: "input_required", requestState, inputRequests: { approval_choice: {
              method: "elicitation/create", params: { mode: "form", message: requestState, requestedSchema: {
                type: "object", required: ["approval_choice"], properties: { approval_choice: {
                  title: "Fixture choice", type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"],
                } },
              } },
            } } };
            break;
          }
          assert.equal(params.requestState, requestState);
          assert.equal(params.inputResponses.approval_choice.content.approval_choice, "ALLOW_ONCE");
          created = { id: folderId, parentId, owner: actor, mimeType, title: params.arguments.title,
            etag: "created-version", trashed: false, inheritedPermissionsDisabled: true };
          result = response(created);
          break;
        default: assert.fail("Unexpected Drive operation");
      }
      return Response.json({ jsonrpc: "2.0", id: ac.id, result });
    } });
    return { transport };
  } };
  const app = await routes(t, null, null, null, null, createExternalActions({ driveAccount }));
  assert.deepEqual((await app.browser("GET", "/api/external-actions")).data.drive,
    { status: "connected", bindingId, actor, parentId, parentName: parent.title });
  const submit = (fields = action, grant = true) => app.browser("POST", "/api/tasks", {
    mode: "external-action", runner: "local", requestId: randomUUID(), action: fields, grant,
  });
  assert.equal((await submit(action, false)).status, 400);
  assert.equal((await submit({ ...action, acceptParentMetadataVisibility: false })).status, 400);
  assert.equal((await submit({ ...action, parentId: "different-parent" })).status, 409);
  assert.equal(calls.length, 0);
  const approved = await submit();
  assert.equal(approved.status, 201, approved.raw);
  const path = "/api/tasks/" + approved.data.taskId;
  await app.worker.tick();
  const pending = (await app.browser("GET", path)).data;
  assert.equal(pending.reason, "provider_approval_required");
  const exposed = JSON.stringify(pending);
  assert.ok(![subject, requestState, token].some(secret => exposed.includes(secret)));
  assert.deepEqual(pending.action, { operation: action.operation, actor, name: action.name, parentId, acceptParentMetadataVisibility: true });
  const decision = { reference: pending.providerApproval.id, decision: "ALLOW_ONCE" };
  assert.equal((await app.browser("POST", path + "/provider-approval", decision)).status, 200);
  assert.equal((await app.browser("POST", path + "/provider-approval", decision)).status, 409);
  await app.worker.tick();
  const finished = (await app.browser("GET", path)).data;
  assert.equal(finished.state, "completed");
  assert.deepEqual(finished.result.receipt, { provider: "drive", folderId, parentId });
  assert.deepEqual(calls[0].arguments, calls[1].arguments);

  const uncertainAction = { ...action, name: "Uncertain create" };
  const uncertain = await submit(uncertainAction);
  assert.equal(uncertain.status, 201);
  await app.worker.tick();
  assert.equal(app.store.detail(uncertain.data.taskId).reason, "action_outcome_unknown");
  assert.equal((await submit(uncertainAction)).data.taskId, uncertain.data.taskId);
  await app.worker.tick();
  assert.equal(calls.filter(call => call.arguments.title === uncertainAction.name).length, 1);
});

test("the GitHub issue composer saves the reviewed comment and deduplicates a lost provider response", async t => {
  const operation = "github.createIssueComment";
  const connected = { status: "connected", kind: "github-app-issue-comment", bindingId: "b".repeat(48),
    owner: "fixture-owner", repo: "project", repositoryId: 41, visibility: "private", appId: 51, appSlug: "fixture-issues", installationId: 61 };
  let account = connected;
  let currentTime = 1000;
  let dispatches = 0;
  const selections = [];
  const comments = {
    prepare({ issueNumber, body }, { authorize }) {
      const { status, kind, ...bound } = account;
      const bodySha256 = createHash("sha256").update(body).digest("hex");
      const proposal = { ...bound, operation, issueNumber, body, bodySha256 };
      assert.ok(authorize(proposal));
      selections.push(proposal);
      return { action: { ...proposal, issueId: "fixture-opaque-id", botLogin: "fixture-issues[bot]", botUserId: 71 },
        issue: { title: "Fixture issue", url: "https://github.com/fixture-owner/project/issues/5" } };
    },
    execute(action, { authorize, begin }) {
      assert.ok(authorize(action));
      assert.equal(action.issueId, "fixture-opaque-id");
      assert.equal(action.approvalId, undefined);
      assert.ok(begin());
      dispatches++;
      if (action.body === "Uncertain comment") throw new GitHubIssueCommentError("github_comment_unknown");
      return { repositoryId: action.repositoryId, issueNumber: action.issueNumber, commentId: "315", bodySha256: action.bodySha256,
        url: "https://github.com/fixture-owner/project/issues/5#issuecomment-315", actor: { botLogin: action.botLogin } };
    },
  };
  const githubIssue = createGitHubIssueApproval({ appAccount: { status: () => account }, comments, now: () => currentTime });
  const app = await routes(t, null, null, null, null, createExternalActions({ githubIssue }));
  const ownerAccount = (await app.browser("GET", "/api/external-actions")).data.githubIssue;
  assert.equal(ownerAccount.bindingId, connected.bindingId);
  const review = (body, fields = {}) => app.browser("POST", "/api/github/issue-comment-review", {
    bindingId: connected.bindingId, issueNumber: 5, body, review: true, ...fields,
  });
  assert.equal((await review("Unapproved", { review: false })).status, 409);
  assert.equal((await review("Stale account", { bindingId: "c".repeat(48) })).status, 409);
  assert.deepEqual(selections, []);
  const checked = await review("Exact comment\nSecond line");
  assert.equal(checked.status, 200, checked.raw);
  assert.equal(checked.data.review.botLogin, "fixture-issues[bot]");
  assert.equal(checked.data.review.body, "Exact comment\nSecond line");
  const request = { mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action: checked.data.action };
  const submit = value => app.browser("POST", "/api/tasks", value);
  assert.equal((await submit({ ...request, grant: false })).status, 400);
  assert.equal((await submit({ ...request, action: { ...request.action, bodySha256: "f".repeat(64) } })).status, 409);
  account = { ...connected, bindingId: "c".repeat(48) };
  assert.equal((await submit(request)).status, 409);
  account = connected;
  const approved = await submit(request);
  assert.equal(approved.status, 201, approved.raw);
  assert.equal(dispatches, 0);
  await app.worker.tick();
  const done = (await app.browser("GET", "/api/tasks/" + approved.data.taskId)).data;
  assert.equal(done.state, "completed");
  assert.equal(done.result.receipt.operation, operation);
  assert.equal(done.result.receipt.commentId, "315");
  assert.equal(done.action.approvalId, undefined);
  currentTime += 16 * 60_000;
  assert.equal((await submit(request)).data.taskId, approved.data.taskId);
  assert.equal((await submit({ ...request, requestId: randomUUID() })).status, 409);

  const uncertain = await review("Uncertain comment");
  const uncertainRequest = { ...request, requestId: randomUUID(), action: uncertain.data.action };
  const queued = await submit(uncertainRequest);
  await app.worker.tick();
  assert.equal(app.store.detail(queued.data.taskId).reason, "action_outcome_unknown");
  const rereviewed = await review("Uncertain comment");
  const recovered = await submit({ ...uncertainRequest, requestId: randomUUID(), action: rereviewed.data.action });
  assert.equal(recovered.data.taskId, queued.data.taskId);
  account = { ...connected, bindingId: "d".repeat(48), visibility: "public" };
  const changed = await review("Uncertain comment", { bindingId: account.bindingId });
  assert.equal(changed.status, 200, changed.raw);
  const conflict = await submit({ ...uncertainRequest, requestId: randomUUID(), action: changed.data.action });
  assert.equal(conflict.status, 409);
  assert.match(conflict.data.error, /existing task conflicts/);
  await app.worker.tick();
  assert.equal(dispatches, 2);
});

test("the GitHub label composer binds a separate review and observes membership after an uncertain dispatch", async t => {
  const operation = githubIssueLabelOperation;
  const appLink = { status: "connected", kind: "github-app-issue-comment", bindingId: "d".repeat(48),
    owner: "fixture-owner", repo: "project", repositoryId: 81, visibility: "private", appId: 91, appSlug: "fixture-issues", installationId: 101 };
  const issue = { url: "https://github.com/fixture-owner/project/issues/10", title: "Fixture label issue" };
  const labelId = "label-node-id";
  const labelName = "needs verification";
  let account = appLink;
  let time = 1000;
  let present = false;
  let loseReply = true;
  let dispatches = 0;
  let reviews = 0;
  const labels = {
    prepare({ issueNumber, labelName }, { authorize }) {
      const { status, kind, ...scope } = account;
      const proposed = { ...scope, operation, issueNumber, labelName };
      assert.ok(authorize(proposed));
      reviews++;
      return { action: { ...proposed, issueId: "exact-issue-node", labelId, botLogin: "fixture-issues[bot]", botUserId: 102 },
        issue, alreadyPresent: present };
    },
    execute(action, { authorize, begin }) {
      assert.ok(authorize(action));
      assert.equal(action.labelSha256, undefined);
      assert.equal(action.approvalId, undefined);
      assert.equal(action.labelId, labelId);
      assert.equal(action.labelName, labelName);
      const receipt = { repositoryId: action.repositoryId, issueNumber: action.issueNumber, labelId, labelName, url: issue.url,
        actor: { botLogin: action.botLogin } };
      if (present) return { ...receipt, outcome: "already_present" };
      assert.ok(begin());
      dispatches++;
      present = true;
      if (loseReply) throw new GitHubIssueLabelError("github_label_unknown");
      return { ...receipt, outcome: "added" };
    },
  };
  const githubIssue = createGitHubIssueApproval({ appAccount: { status: () => account }, labels, now: () => time });
  const app = await routes(t, null, null, null, null, createExternalActions({ githubIssue }));
  const view = (await app.browser("GET", "/api/external-actions")).data.githubIssue;
  assert.equal(view.labels, true);
  const review = overrides => app.browser("POST", "/api/github/issue-label-review", {
    bindingId: appLink.bindingId, issueNumber: 10, labelName, review: true, ...overrides,
  });
  assert.equal((await review({ review: false })).status, 409);
  assert.equal((await review({ bindingId: "e".repeat(48) })).status, 409);
  assert.equal((await review({ labelId: "injected" })).status, 409);
  assert.equal(reviews, 0);
  const checked = await review();
  assert.equal(checked.status, 200, checked.raw);
  const { action, review: preview } = checked.data;
  assert.equal(preview.issueUrl, issue.url);
  assert.equal(preview.labelName, labelName);
  assert.equal(preview.alreadyPresent, false);
  assert.equal(action.labelSha256, createHash("sha256").update(labelName).digest("hex"));
  const request = { mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action };
  const submit = value => app.browser("POST", "/api/tasks", value);
  assert.equal((await submit({ ...request, grant: false })).status, 400);
  assert.equal((await submit({ ...request, action: { ...action, labelSha256: "f".repeat(64) } })).status, 409);
  assert.equal((await submit({ ...request, action: {
    operation: "github.createIssueComment", approvalId: action.approvalId, bodySha256: action.labelSha256,
  } })).status, 409);
  account = { ...appLink, bindingId: "e".repeat(48) };
  assert.equal((await submit(request)).status, 409);
  account = appLink;
  const accepted = await submit(request);
  assert.equal(accepted.status, 201, accepted.raw);
  assert.equal((await submit({ ...request, requestId: randomUUID() })).data.taskId, accepted.data.taskId);
  await app.worker.tick();
  const firstPath = "/api/tasks/" + accepted.data.taskId;
  const uncertain = (await app.browser("GET", firstPath)).data;
  assert.equal(uncertain.reason, "action_outcome_unknown");
  assert.equal(uncertain.actionDispatched, true);
  assert.equal(uncertain.action.labelName, labelName);
  assert.equal(uncertain.action.labelId, undefined);
  assert.equal(dispatches, 1);
  time += 16 * 60_000;
  assert.equal((await submit(request)).data.taskId, accepted.data.taskId);
  const observe = await review();
  assert.equal(observe.data.review.alreadyPresent, true);
  const observed = await submit({ ...request, requestId: randomUUID(), action: observe.data.action });
  assert.equal(observed.status, 201);
  await app.worker.tick();
  const done = (await app.browser("GET", "/api/tasks/" + observed.data.taskId)).data;
  assert.equal(done.state, "completed");
  assert.equal(done.actionDispatched, false);
  assert.equal(done.result.receipt.outcome, "already_present");
  assert.equal(done.result.receipt.labelName, labelName);
  assert.equal(dispatches, 1);
  present = false;
  loseReply = false;
  const addAgain = await review();
  const added = await submit({ ...request, requestId: randomUUID(), action: addAgain.data.action });
  await app.worker.tick();
  const newest = (await app.browser("GET", "/api/tasks/" + added.data.taskId)).data;
  assert.equal(newest.result.receipt.outcome, "added");
  assert.equal(newest.result.receipt.url, issue.url);
  assert.equal(dispatches, 2);
});

test("a reviewed pull request conversation comment uses its own Mac route and pins the exact node", async t => {
  const operation = githubPrCommentOperation;
  const link = { status: "connected", kind: "github-app-issue-comment", bindingId: "a".repeat(48),
    owner: "fixture-owner", repo: "project", repositoryId: 55, visibility: "private", appId: 65, appSlug: "fixture-app", installationId: 75 };
  const pullNumber = 22;
  const body = "Reviewed the proposed change.";
  const pullRequest = { url: "https://github.com/fixture-owner/project/pull/22", title: "Fixture pull request" };
  let dispatches = 0;
  let clock = 1000;
  const prComments = {
    prepare(proposal, { authorize }) {
      const { status, kind, ...scope } = link;
      assert.deepEqual(Object.keys(proposal).sort(), ["body", "pullNumber"]);
      const request = { ...scope, operation, ...proposal, bodySha256: createHash("sha256").update(proposal.body).digest("hex") };
      assert.ok(authorize(request));
      return { action: { ...request, pullRequestId: "exact-pull-node", botLogin: "fixture-app[bot]", botUserId: 76 }, pullRequest };
    },
    execute(action, { authorize, begin }) {
      assert.ok(authorize(action));
      assert.equal(action.pullRequestId, "exact-pull-node");
      assert.equal(action.pullNumber, pullNumber);
      assert.equal(action.approvalId, undefined);
      assert.ok(begin());
      dispatches++;
      if (action.body === "Uncertain PR comment") throw new GitHubPrCommentError("github_pr_comment_unknown");
      return { repositoryId: action.repositoryId, pullNumber, commentId: "48", url: pullRequest.url + "#issuecomment-48",
        actor: { botLogin: action.botLogin }, bodySha256: action.bodySha256 };
    },
  };
  const githubIssue = createGitHubIssueApproval({ appAccount: { status: () => link }, prComments, now: () => clock });
  const app = await routes(t, null, null, null, null, createExternalActions({ githubIssue }));
  const current = (await app.browser("GET", "/api/external-actions")).data.githubIssue;
  assert.equal(current.prComments, true);
  const reviewPath = "/api/github/pull-request-comment-review";
  const selection = { bindingId: link.bindingId, pullNumber, body, review: true };
  for (const invalid of [{ review: false }, { issueNumber: 22 }, { reviewId: "would-submit-a-review" }, { bindingId: "b".repeat(48) }]) {
    assert.equal((await app.browser("POST", reviewPath, { ...selection, ...invalid })).status, 409);
  }
  const checked = await app.browser("POST", reviewPath, selection);
  assert.equal(checked.status, 200);
  assert.equal(checked.data.review.pullRequestUrl, pullRequest.url);
  assert.equal(checked.data.review.pullNumber, pullNumber);
  assert.equal(checked.data.review.pullRequestTitle, pullRequest.title);
  assert.equal(checked.data.review.body, body);
  assert.equal(checked.data.review.issueNumber, undefined);
  const request = { mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action: checked.data.action };
  const submit = fields => app.browser("POST", "/api/tasks", fields);
  assert.equal((await submit({ ...request, grant: false })).status, 400);
  assert.equal((await submit({ ...request, action: { ...request.action, operation: "github.createIssueComment" } })).status, 409);
  assert.equal(dispatches, 0);
  const accepted = await submit(request);
  assert.equal(accepted.status, 201, accepted.raw);
  await app.worker.tick();
  const path = "/api/tasks/" + accepted.data.taskId;
  const completed = (await app.browser("GET", path)).data;
  assert.equal(completed.action.pullNumber, pullNumber);
  assert.equal(completed.action.pullRequestId, undefined);
  assert.equal(completed.result.receipt.url, pullRequest.url + "#issuecomment-48");
  assert.equal(completed.result.receipt.operation, operation);
  assert.equal(dispatches, 1);
  clock += 16 * 60_000;
  assert.equal((await submit(request)).data.taskId, accepted.data.taskId);
  const pending = await app.browser("POST", reviewPath, { ...selection, body: "Uncertain PR comment" });
  const uncertain = { ...request, requestId: randomUUID(), action: pending.data.action };
  const queued = await submit(uncertain);
  await app.worker.tick();
  assert.equal(app.store.detail(queued.data.taskId).reason, "action_outcome_unknown");
  assert.equal((await submit({ ...uncertain, requestId: randomUUID() })).data.taskId, queued.data.taskId);
  await app.worker.tick();
  assert.equal(dispatches, 2);
});

test("the Mac GitHub review pins one branch and the durable worker records a verified App receipt or an uncertain push", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-github-dashboard-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "reviewed-project");
  const dataDir = join(root, "private-agent");
  mkdirSync(checkout, { mode: 0o700 });
  const git = (...args) => execFileSync("/usr/bin/git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "core.hooksPath=/dev/null", ...args], {
    cwd: checkout, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "--initial-branch=main", "--template=");
  git("remote", "add", "origin", "https://github.com/fixture-owner/fixture-repo.git");
  writeFileSync(join(checkout, "report.txt"), "Before.\n");
  git("add", "report.txt");
  git("commit", "-m", "Base fixture");
  const baseSha = git("rev-parse", "HEAD");
  git("switch", "-c", "local-review");
  writeFileSync(join(checkout, "report.txt"), "Exact approved report.\n");
  git("add", "report.txt");
  git("commit", "-m", "Approved report");
  const headSha = git("rev-parse", "HEAD");

  const target = { owner: "fixture-owner", repo: "fixture-repo", repositoryId: 123, visibility: "private" };
  const appIdentity = { bindingId: "a".repeat(48), appId: 5, installationId: 21, appSlug: "fixture-app" };
  const readIdentity = { ...target, bindingId: "b".repeat(48), login: "fixture-user", userId: 19 };
  const appScope = { kind: "github-app-branch-publish", ...appIdentity, ...target };
  let appLink = { status: "connected", ...appScope };
  let loseNext = false;
  let time = Date.now();
  let dispatchCount = 0;
  const refs = new Map([["refs/heads/main", baseSha]]);
  const pat = "github_pat_" + "v".repeat(40);
  const appToken = "ghs_synthetic_app_value_0123456789";
  const appAccount = { status: () => appLink, async mint(id, { authorize }) {
    assert.ok(authorize(appScope));
    assert.equal(id, appIdentity.bindingId);
    return { scope: appScope, token: appToken, actor: { type: "github-app" }, permissions: { contents: "write" } };
  } };
  const transport = createGitHubBranchTransport({ appAccount, readCredential: () => ({ ...readIdentity, token: pat }),
    async fetcher(url, request) {
      assert.equal(url.origin, "https://api.github.com");
      assert.ok(request.headers.Authorization === "Bearer " + pat);
      if (url.pathname === "/user") return Response.json({ id: readIdentity.userId, login: readIdentity.login });
      const { variables } = JSON.parse(request.body);
      const sha = refs.get(variables.ref);
      return Response.json({ data: { viewer: { login: readIdentity.login }, repository: { fullDatabaseId: target.repositoryId,
        nameWithOwner: target.owner + "/" + target.repo, visibility: "PRIVATE",
        ref: sha ? { prefix: "refs/heads/", name: variables.ref.slice(11), target: { __typename: "Commit", oid: sha } } : null } } });
    },
    async transfer(input) {
      assert.ok(input.credential.token === appToken);
      assert.ok(input.authorize());
      assert.ok(await input.verifyBeforePush());
      assert.ok(input.begin());
      assert.equal(input.begin(), false);
      assert.equal(input.sha, headSha);
      assert.equal(refs.has(input.ref), false);
      dispatchCount++;
      refs.set(input.ref, input.sha);
      if (loseNext) throw new Error("Synthetic acknowledgment lost.");
      return { created: true, ref: input.ref, sha: input.sha };
    },
  });
  const githubPublication = createGitHubPublication({ dataDir, reader: { publicationBinding: () => readIdentity }, appAccount, transport, now: () => time });
  const actions = createExternalActions({ githubPublication });
  const app = await routes(t, null, null, null, null, actions);
  const reviewPath = "/api/github/branch-review";
  const input = { reviewRequest: { owner: target.owner, repo: target.repo, repository: pinGitReviewRepository({ path: checkout, dataDir }),
    issueNumber: 6, base: "main", baseSha, head: "local-review", headSha, title: "Checked change", body: "Reviewed fixture body.",
    checks: [{ path: "report.txt", kind: "contains", expected: "Exact approved report." }] }, branch: "approved/report" };
  const approved = action => ({ grant: true, mode: "external-action", runner: "local", requestId: randomUUID(), action });
  const preview = await app.browser("POST", reviewPath, input);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.review.repositoryId, target.repositoryId);
  assert.match(preview.data.review.patch, /^\+Exact approved report\.$/m);
  for (const privateValue of [checkout, appIdentity.bindingId, readIdentity.bindingId, pat, appToken]) assert.ok(!preview.raw.includes(privateValue));
  assert.equal((await app.send("POST", reviewPath, input)).status, 401);
  assert.equal((await app.browser("POST", reviewPath, input, { origin: "https://foreign.invalid" })).status, 403);
  assert.deepEqual(app.store.list().tasks, []);

  assert.equal((await app.browser("POST", "/api/tasks", approved({ ...preview.data.action, reviewSha256: "c".repeat(64) }))).status, 409);
  assert.equal((await app.browser("POST", "/api/tasks", approved({ ...preview.data.action, branch: "changed/report" }))).status, 400);
  const command = approved(preview.data.action);
  assert.equal((await app.browser("POST", "/api/tasks", { ...command, grant: false })).status, 400);
  const task = (await app.browser("POST", "/api/tasks", command)).data;
  assert.equal(task.created, true);
  assert.equal(dispatchCount, 0);
  const taskPath = "/api/tasks/" + task.taskId;
  const queued = await app.browser("GET", taskPath);
  assert.equal(queued.data.action.branch, input.branch);
  assert.ok(!queued.raw.includes(checkout));

  time += 16 * 60_000;
  assert.deepEqual((await app.browser("POST", "/api/tasks", command)).data, { taskId: task.taskId, created: false });
  assert.equal((await app.browser("POST", "/api/tasks", approved(preview.data.action))).status, 409);
  await app.worker.tick();
  const done = (await app.browser("GET", taskPath)).data;
  assert.equal(done.state, "completed");
  assert.equal(done.result.receipt.provider, "github");
  assert.equal(done.result.receipt.sha, headSha);
  assert.equal(done.result.receipt.reviewedCompareUrl, "https://github.com/fixture-owner/fixture-repo/compare/" + baseSha + "..." + headSha);
  assert.equal(dispatchCount, 1);
  assert.equal((await app.browser("POST", taskPath + "/check-branch", {})).status, 409);
  const duplicate = await app.browser("POST", reviewPath, input);
  assert.equal((await app.browser("POST", "/api/tasks", approved(duplicate.data.action))).status, 409);

  const staleReview = await app.browser("POST", reviewPath, { ...input, branch: "approved/stale" });
  const staleTask = (await app.browser("POST", "/api/tasks", approved(staleReview.data.action))).data;
  appLink = { status: "setup" };
  await app.worker.tick();
  assert.equal(app.store.detail(staleTask.taskId).state, "blocked");
  assert.equal(dispatchCount, 1);
  appLink = { status: "connected", ...appScope };

  loseNext = true;
  const recoveryReview = await app.browser("POST", reviewPath, { ...input, branch: "approved/recovery" });
  const uncertainTask = (await app.browser("POST", "/api/tasks", approved(recoveryReview.data.action))).data;
  await app.worker.tick();
  const uncertainPath = "/api/tasks/" + uncertainTask.taskId;
  assert.equal((await app.browser("GET", uncertainPath)).data.reason, "action_outcome_unknown");
  assert.equal((await app.browser("POST", uncertainPath + "/retry", {})).status, 409);
  appLink = { ...appLink, bindingId: "d".repeat(48) };
  assert.equal((await app.browser("POST", uncertainPath + "/check-branch", {})).status, 409);
  appLink = { status: "connected", ...appScope };
  const exact = refs.get("refs/heads/approved/recovery");
  refs.set("refs/heads/approved/recovery", baseSha);
  assert.deepEqual((await app.browser("POST", uncertainPath + "/check-branch", {})).data, { status: "conflict" });
  refs.set("refs/heads/approved/recovery", exact);
  assert.deepEqual((await app.browser("POST", uncertainPath + "/check-branch", {})).data, { status: "observed" });
  const recovered = (await app.browser("GET", uncertainPath)).data;
  assert.equal(recovered.state, "completed");
  assert.equal(recovered.result.receipt.observed, true);
  assert.equal(dispatchCount, 2);
});

test("a Mac Slack batch keeps earlier receipts across retry and fences an uncertain step and its tail", async t => {
  const account = { bindingId: "1".repeat(48), workspaceLabel: "fixture.slack.com", teamId: "T123456", userId: "U123456", channelPost: true };
  const another = { bindingId: "2".repeat(48), workspaceLabel: "other-fixture.slack.com", teamId: "T654321", userId: "U654321", channelPost: true };
  const threadLink = "https://fixture.slack.com/archives/C123456/p1740000000000000";
  const batch = [{ operation: "slack.reply", bindingId: account.bindingId, threadLink, text: "First exact message.\n" },
    { operation: "slack.post", bindingId: another.bindingId, userId: another.userId, channelLink: `https://${another.workspaceLabel}/archives/C654321`, text: "Second exact message." },
    { operation: "slack.post", bindingId: account.bindingId, userId: account.userId, channelLink: `https://${account.workspaceLabel}/archives/C123456`, text: "Third exact message." }];
  const posted = [];
  let refusePost = true;
  const slackWriter = {
    list: () => [account, another],
    async reply({ begin, recordPosted, channelId, workspaceLabel, userId, text }) {
      assert.equal(begin(), true);
      assert.equal(begin(), false);
      posted.push({ workspaceLabel, userId, text });
      recordPosted({ channelId, timestamp: "1740000001.000000" });
      throw new Error("Synthetic loss of the permalink lookup");
    },
    async post({ begin, workspaceLabel, userId, text }) {
      if (refusePost) throw new Error("Synthetic non-dispatched preflight failure");
      assert.equal(begin(), true);
      posted.push({ workspaceLabel, userId, text });
      throw new Error("Synthetic provider timeout after dispatch");
    },
  };
  const app = await routes(t, null, null, null, null, createExternalActions({ slackWriter }));
  const requestId = randomUUID();
  const reviewPath = "/api/external-actions/batch/review";
  const review = (actions = batch, id = requestId) => app.browser("POST", reviewPath, { requestId: id, actions });
  assert.equal((await app.send("POST", reviewPath, { requestId, actions: batch })).status, 401);
  assert.equal((await review(batch, [requestId])).status, 400);
  assert.equal((await review([batch[0], batch[0]], randomUUID())).status, 400);
  assert.equal((await review([batch[0], { ...batch[1], attachments: [] }], randomUUID())).status, 400);
  const shown = await review();
  assert.equal(shown.status, 200, shown.raw);
  assert.deepEqual(shown.data.batch.map(row => row.text), batch.map(row => row.text));
  assert.deepEqual(shown.data.batch.map(row => row.teamId), [account.teamId, another.teamId, account.teamId]);
  assert.equal(shown.data.batch[0].threadTs, "1740000000.000000");
  assert.ok(!shown.raw.includes(account.bindingId));
  assert.equal((await review([...batch].reverse())).status, 409);
  assert.deepEqual(posted, []);

  for (let index = 0; index < 24; index++) assert.equal((await review(batch, randomUUID())).status, 200);
  const fresh = await review();
  assert.equal(fresh.status, 200, fresh.raw);
  assert.notEqual(fresh.data.reviewNonce, shown.data.reviewNonce);
  const request = { mode: externalActionBatchMode, runner: "local", grant: true, requestId, digest: fresh.data.digest };
  const approve = body => app.browser("POST", "/api/tasks", body);
  assert.equal((await approve({ ...request, digest: "f".repeat(64) })).status, 409);
  assert.equal((await approve({ ...request, digest: shown.data.digest })).status, 409);
  assert.equal((await approve({ ...request, grant: false })).status, 400);
  const accepted = await approve(request);
  assert.equal(accepted.status, 201, accepted.raw);
  assert.deepEqual((await approve(request)).data, { taskId: accepted.data.taskId, created: false });
  const path = `/api/tasks/${accepted.data.taskId}`;
  assert.equal((await app.browser("POST", path + "/pause")).status, 200);
  await app.worker.tick();
  assert.deepEqual(posted, []);
  assert.equal((await app.browser("POST", path + "/resume")).status, 200);
  await app.worker.tick();
  const paused = (await app.browser("GET", path)).data;
  assert.equal(paused.state, "blocked");
  assert.deepEqual(paused.batchSteps.map(row => row.state), ["verified", "reserved", "reserved"]);
  assert.deepEqual(paused.batchSteps[0].receipt, { provider: "slack", channelId: "C123456", timestamp: "1740000001.000000" });
  assert.equal((await approve({ mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action: batch[0] })).status, 409);
  refusePost = false;
  assert.equal((await app.browser("POST", path + "/retry")).status, 200);
  await app.worker.tick();
  const blocked = (await app.browser("GET", path)).data;
  assert.equal(blocked.reason, "action_outcome_unknown");
  assert.deepEqual(blocked.batchSteps.map(row => row.state), ["verified", "dispatched", "reserved"]);
  assert.deepEqual(posted.map(row => row.text), batch.slice(0, 2).map(row => row.text));
  assert.equal((await app.browser("POST", path + "/retry")).status, 409);
  assert.equal((await app.browser("POST", path + "/cancel")).status, 200);
  assert.deepEqual((await app.browser("GET", path)).data.batchSteps.map(row => row.state), ["verified", "dispatched", "released"]);
  assert.equal((await approve({ mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action: batch[1] })).status, 409);
  assert.equal((await approve({ mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action: batch[2] })).status, 201);
});

test("a Slack reply is scoped to its final action and uncertain dispatch cannot be retried", async t => {
  const bindingId = "a".repeat(48);
  const parent = "https://fixture.slack.com/archives/C123456/p1740000000000000";
  const permalink = "https://fixture.slack.com/archives/C123456/p1740000001000000?thread_ts=1740000000.000000&cid=C123456";
  const account = { bindingId, teamId: "T123456", userId: "U123456", workspaceLabel: "fixture.slack.com" };
  const postBinding = "b".repeat(48);
  const postAccount = { bindingId: postBinding, teamId: "T654321", userId: "U654321", workspaceLabel: "post-fixture.slack.com", channelPost: true };
  const channelLink = "https://post-fixture.slack.com/archives/C123456";
  const postPermalink = `${channelLink}/p1740000002000000`;
  const postText = "  Exact approved <!here> post.\nSecond line. ";
  let postCalls = 0;
  let calls = 0;
  const slackWriter = {
    list: () => [account, postAccount],
    async reply({ begin, recordPosted, signal, channelId, threadTs, text, ...identity }) {
      assert.equal(signal.aborted, false);
      assert.deepEqual(identity, account);
      assert.equal(channelId, "C123456");
      assert.equal(threadTs, "1740000000.000000");
      assert.equal(begin(), true);
      assert.equal(begin(), false);
      calls++;
      if (text === "Uncertain reply") throw new Error("Synthetic transport loss after the POST");
      assert.equal(text, "Exact approved reply.");
      return { channelId, timestamp: "1740000001.000000", permalink };
    },
    async post({ begin, recordPosted, signal, channelId, text, ...identity }) {
      assert.equal(signal.aborted, false);
      assert.deepEqual(identity, { bindingId: postBinding, teamId: postAccount.teamId, userId: postAccount.userId, workspaceLabel: postAccount.workspaceLabel });
      assert.equal(channelId, "C123456");
      assert.equal(begin(), true);
      assert.equal(begin(), false);
      postCalls++;
      if (text === "Interrupted post") throw new Error("Synthetic loss after dispatch");
      assert.equal(text, postText);
      assert.equal(recordPosted({ channelId, timestamp: "1740000002.000000" }), true);
      return { channelId, timestamp: "1740000002.000000", permalink: postPermalink };
    },
  };
  const app = await routes(t, null, null, null, null, createExternalActions({ slackWriter }));
  const entry = { prompt: "-----BEGIN PRIVATE KEY-----", projectProfileId: "unselected-project", mode: "external-action", runner: "local", grant: true,
    requestId: "e75ae494-c4e1-42ad-9423-e91f95d55c64",
    action: { operation: "slack.reply", bindingId, threadLink: parent, text: "Exact approved reply." } };
  const submit = input => app.browser("POST", "/api/tasks", input);
  assert.equal((await submit({ ...entry, grant: false })).status, 400);
  assert.equal((await submit({ ...entry, runner: "business" })).status, 400);
  assert.equal((await submit({ ...entry, action: { ...entry.action, threadLink: parent.replace("fixture.slack.com", "other.slack.com") } })).status, 400);
  const mockKey = "-----BEGIN PRIVATE KEY-----";
  assert.equal((await submit({ ...entry, action: { ...entry.action, text: mockKey } })).status, 400);
  assert.equal(calls, 0);

  const approved = await submit(entry);
  assert.equal(approved.status, 201);
  const replay = await submit(entry);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.taskId, approved.data.taskId);
  const duplicate = await submit({ ...entry, requestId: "e75ae494-c4e1-42ad-9423-e91f95d55c63", prompt: "Same provider effect" });
  assert.equal(duplicate.data.taskId, approved.data.taskId);
  assert.equal(duplicate.status, 200);
  const changed = { ...entry.action, text: "Uncertain reply" };
  assert.equal((await submit({ ...entry, action: changed })).status, 409);
  await app.worker.tick();
  const first = (await app.browser("GET", `/api/tasks/${approved.data.taskId}`)).data;
  assert.equal(first.state, "completed");
  assert.equal(first.prompt, "Reply to a Slack thread");
  assert.equal(first.title, "Reply to a Slack thread");
  assert.equal(app.store.detail(approved.data.taskId).projectProfileId, undefined);
  assert.equal(first.result.receipt.permalink, permalink);
  assert.equal(first.action.text, entry.action.text);

  const next = await submit({ ...entry, action: changed, requestId: "e75ae494-c4e1-42ad-9423-e91f95d55c65" });
  assert.equal(next.status, 201);
  await app.worker.tick();
  assert.equal(app.store.detail(next.data.taskId).reason, "action_outcome_unknown");
  assert.equal(app.store.retry(next.data.taskId), false);
  assert.equal(app.store.transition(next.data.taskId, "resume"), false);
  assert.equal(calls, 2);

  const interrupted = await submit({ ...entry, requestId: "e75ae494-c4e1-42ad-9423-e91f95d55c66",
    action: { ...entry.action, text: "Interrupted reply" } });
  const leased = app.store.claim(1000);
  assert.equal(leased.id, interrupted.data.taskId);
  assert.equal(app.store.beginExternalAction(leased, app.store.grant(leased.id).scope), true);
  const recovery = createStore(join(app.dataDir, "tasks.sqlite"), () => Date.now() + 2000);
  try {
    assert.equal(recovery.claim(1000), null);
    assert.equal(recovery.detail(leased.id).reason, "action_outcome_unknown");
    assert.equal(recovery.retry(leased.id), false);
  } finally {
    recovery.close();
  }

  const acknowledged = await submit({ ...entry, requestId: "e75ae494-c4e1-42ad-9423-e91f95d55c67",
    action: { ...entry.action, text: "Acknowledged reply" } });
  const secondLease = app.store.claim(1000);
  assert.equal(secondLease.id, acknowledged.data.taskId);
  assert.equal(app.store.beginExternalAction(secondLease, app.store.grant(secondLease.id).scope), true);
  const result = { text: "Slack confirmed the reply in the approved thread.", verified: true,
    receipt: { provider: "slack", channelId: "C123456", timestamp: "1740000001.000000" } };
  assert.equal(app.store.recordExternalReceipt(secondLease, result), true);
  const postRecovery = createStore(join(app.dataDir, "tasks.sqlite"), () => Date.now() + 2000);
  try {
    assert.equal(postRecovery.claim(1000), null);
    assert.equal(postRecovery.detail(secondLease.id).state, "completed");
    assert.deepEqual(postRecovery.detail(secondLease.id).result, result);
  } finally {
    postRecovery.close();
  }

  const postEntry = { ...entry, requestId: "a75ae494-c4e1-42ad-9423-e91f95d55c60", action: {
    operation: "slack.post", bindingId: postBinding, userId: postAccount.userId, channelLink, text: postText,
  } };
  const { destinations } = (await app.browser("GET", "/api/external-actions")).data;
  assert.deepEqual(destinations, [
    { bindingId, workspaceLabel: account.workspaceLabel, userId: account.userId },
    { bindingId: postBinding, workspaceLabel: postAccount.workspaceLabel, userId: postAccount.userId, channelPost: true },
  ]);
  assert.equal((await submit({ ...postEntry, grant: false })).status, 400);
  for (const link of ["C123456", parent, `${channelLink}/p1740000002000000`, `${channelLink}?pull=profile`,
    "https://app.slack.com/client/T999999/C123456", channelLink.replace("C123456", "D123456")]) {
    assert.equal((await submit({ ...postEntry, action: { ...postEntry.action, channelLink: link } })).status, 400);
  }
  assert.equal((await submit({ ...postEntry, action: { ...postEntry.action, bindingId } })).status, 409);
  assert.equal((await submit({ ...postEntry, action: { ...postEntry.action, userId: "U999999" } })).status, 409);
  assert.equal((await submit({ ...postEntry, action: { ...postEntry.action, text: mockKey } })).status, 400);
  assert.equal(postCalls, 0);

  const approvedPost = await submit(postEntry);
  assert.equal(approvedPost.status, 201);
  const clientPost = await submit({ ...postEntry, requestId: "a75ae494-c4e1-42ad-9423-e91f95d55c61",
    action: { ...postEntry.action, channelLink: `https://app.slack.com/client/${postAccount.teamId}/C123456` } });
  assert.equal(clientPost.status, 200);
  assert.equal(clientPost.data.taskId, approvedPost.data.taskId);
  assert.equal((await submit({ ...postEntry, action: { ...postEntry.action, text: "Changed final text" } })).status, 409);
  await app.worker.tick();
  const post = (await app.browser("GET", `/api/tasks/${approvedPost.data.taskId}`)).data;
  assert.equal(post.state, "completed");
  assert.equal(post.prompt, "Post in a public Slack channel");
  assert.equal(post.action.visibility, "workspace-public");
  assert.equal(post.action.text, postText);
  assert.deepEqual(post.result.receipt, { provider: "slack", channelId: "C123456", timestamp: "1740000002.000000", permalink: postPermalink });

  const lostPost = await submit({ ...postEntry, requestId: "a75ae494-c4e1-42ad-9423-e91f95d55c62",
    action: { ...postEntry.action, text: "Interrupted post" } });
  await app.worker.tick();
  assert.equal(app.store.detail(lostPost.data.taskId).reason, "action_outcome_unknown");
  assert.equal(app.store.retry(lostPost.data.taskId), false);
  assert.equal(postCalls, 2);

  const { createMobileServer } = await import("../src/mobile-server.js");
  const phoneOrigin = "https://mobile.example.test";
  const mobile = createMobileServer({ store: app.store, worker: app.worker, port: 4211, origin: phoneOrigin, actions: createExternalActions({ slackWriter }) });
  const phone = app.store.mobile.pair(app.store.mobile.createPairing().code, "Fixture phone");
  assert.equal(app.store.mobile.setActionAccess(phone.deviceId, postBinding, true), true);
  const phoneRequest = Object.assign(Readable.from([Buffer.from(JSON.stringify(postEntry))]), { method: "POST", url: "/api/commands/preview",
    headers: { host: "mobile.example.test", origin: phoneOrigin, authorization: `Bearer ${phone.token}`, "content-type": "application/json" } });
  const phoneResponse = { writeHead(status) { this.status = status; }, end(data) { this.data = JSON.parse(data); } };
  await mobile.listeners("request")[0](phoneRequest, phoneResponse);
  assert.equal(phoneResponse.status, 403);
  assert.match(phoneResponse.data.error, /Allow this provider action/);
  assert.equal(postCalls, 2);
});

test("a Slack direct message pins the existing conversation and separately entered recipient", async t => {
  const bindingId = "b".repeat(48);
  const binding = { bindingId, workspaceLabel: "fixture.slack.com", teamId: "T123456", userId: "U123456", dm: true };
  const recipientId = "U234567";
  const channelLink = `https://app.slack.com/client/${binding.teamId}/D123456`;
  const calls = [];
  const app = await routes(t, null, null, null, null, createExternalActions({ slackWriter: {
    list: () => [binding],
    async dm({ begin, recordPosted, channelId, recipientId, text }) {
      assert.equal(begin(), true);
      assert.equal(begin(), false);
      calls.push({ channelId, recipientId, text });
      const acknowledged = { channelId, recipientId, timestamp: "1740000002.000000" };
      recordPosted(acknowledged);
      return { ...acknowledged, permalink: `https://${binding.workspaceLabel}/archives/${channelId}/p1740000002000000` };
    },
  } }));
  const action = { operation: "slack.dm", bindingId, userId: binding.userId, recipientId, channelLink, text: "One exact direct message." };
  const command = { mode: "external-action", runner: "local", grant: true, requestId: "5ae8846f-5c33-49e2-a51a-f468378fa1b0", action };
  const submit = body => app.browser("POST", "/api/tasks", body);
  assert.equal((await submit({ ...command, grant: false })).status, 400);
  assert.equal((await submit({ ...command, action: { ...action, recipientId: binding.userId } })).status, 400);
  assert.equal((await submit({ ...command, action: { ...action, channelLink: channelLink.replace("T123456", "T923456") } })).status, 400);
  assert.equal(calls.length, 0);
  const queued = await submit(command);
  assert.equal(queued.status, 201);
  assert.equal((await submit(command)).data.taskId, queued.data.taskId);
  assert.equal((await submit({ ...command, action: { ...action, recipientId: "U999999" } })).status, 409);
  await app.worker.tick();
  const task = (await app.browser("GET", `/api/tasks/${queued.data.taskId}`)).data;
  assert.equal(task.state, "completed");
  assert.equal(task.action.recipientId, recipientId);
  assert.equal(task.result.receipt.recipientId, recipientId);
  assert.deepEqual(calls, [{ channelId: "D123456", recipientId, text: action.text }]);
});

test("external provider review releases the worker and fences exactly one continuation", async t => {
  const app = await routes(t);
  const action = { operation: "gmail.send", bindingId: "a".repeat(48), actor: "fixture@example.test", text: "Fixture draft" };
  const scope = externalActionScope(action);
  const taskInput = { mode: "external-action", runner: "local", action };
  const grant = { kind: "external-action", scope };
  const { taskId } = app.store.enqueue({ source: "direct", title: "Gmail fixture", input: taskInput, grant });
  const task = app.store.claim(30_000);
  assert.equal(task.id, taskId);
  assert.equal(app.store.beginExternalAction(task, scope), true);
  const review = { id: "5ae8846f-5c33-49e2-a51a-f468378fa1b0", expiresAt: Date.now() + 30_000 };
  assert.equal(app.store.stageProviderApproval(task, review), true);
  assert.equal(app.store.detail(taskId).reason, "provider_approval_required");
  assert.deepEqual(app.store.providerApproval(taskId), review);
  assert.deepEqual(app.store.pendingProviderApprovals().map(row => ({ ...row })), [{ taskId, ...review }]);

  const independent = app.store.enqueue({ source: "direct", title: "Independent local task", input: { mode: "work", runner: "local" } });
  const otherRun = app.store.claim(30_000);
  assert.equal(otherRun.id, independent.taskId);
  assert.ok(app.store.finish(otherRun, "completed", { text: "Independent work finished." }));
  assert.equal(app.store.retry(taskId), false);
  assert.equal(app.store.chooseProviderApproval(taskId, review.id, "ALLOW_ALWAYS"), false);
  assert.equal(app.store.chooseProviderApproval(taskId, "5ae8846f-5c33-49e2-a51a-f468378fa1b1", "ALLOW_ONCE"), false);
  assert.equal(app.store.chooseProviderApproval(taskId, review.id, "ALLOW_ONCE"), true);
  assert.equal(app.store.chooseProviderApproval(taskId, review.id, "DENY_ONCE"), false);
  const continuation = app.store.claim(30_000);
  assert.equal(continuation.plan.providerApproval.decision, "ALLOW_ONCE");
  assert.equal(app.store.beginProviderContinuation(continuation, "wrong-scope", review.id), false);
  assert.equal(app.store.beginProviderContinuation(continuation, scope, review.id), true);
  assert.equal(app.store.beginProviderContinuation(continuation, scope, review.id), false);
  assert.deepEqual(app.store.pendingProviderApprovals(), []);
  assert.equal(app.store.expireProviderApproval(taskId, review.id), false);

  // A lost response after the second durable dispatch is uncertain after restart.
  const recovery = createStore(join(app.dataDir, "tasks.sqlite"), () => Date.now() + 31_000);
  try {
    assert.equal(recovery.claim(30_000), null);
    assert.equal(recovery.detail(taskId).reason, "action_outcome_unknown");
    assert.equal(recovery.retry(taskId), false);
  } finally {
    recovery.close();
  }

  const remainingAction = { ...action, text: "A different, pending fixture" };
  const remainingScope = externalActionScope(remainingAction);
  const remaining = app.store.enqueue({ source: "direct", title: "Second Gmail fixture",
    input: { ...taskInput, action: remainingAction }, grant: { ...grant, scope: remainingScope } });
  const waiting = app.store.claim(30_000);
  assert.equal(waiting.id, remaining.taskId);
  assert.ok(app.store.beginExternalAction(waiting, remainingScope));
  assert.ok(app.store.stageProviderApproval(waiting, review));
  assert.ok(app.store.expireProviderApproval(waiting.id, review.id));
  assert.equal(app.store.detail(waiting.id).reason, "provider_approval_expired");
  assert.equal(app.store.retry(waiting.id), false);
  assert.equal(app.store.externalActionDispatched(waiting.id), false);
});

test("the Mac task handler sends an exact Gmail reply only through its staged provider decision", async t => {
  const bindingId = "a".repeat(48);
  const actor = "fixture@example.invalid";
  const subject = "gmail-fixture-subject";
  const receipt = { id: "verified-message", threadId: "fixture-thread" };
  const calls = [];
  const requestState = "opaque-fixture-state";
  let contradictory = false;
  const account = { status: () => ({ status: "connected", bindingId, actor }), async prepareGrant(id, context) {
    assert.equal(id, bindingId);
    assert.equal(context.authorize(), true);
    return { readGrant: () => ({ kind: "gmail-mcp-send", bindingId, actor, subject, token: "fixture-only-token-value", scope: gmailSendScope, standardTier: true }) };
  } };
  const actions = createExternalActions({ gmailAccount: account, async fetcher(url, request) {
    if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json({ sub: subject, email: actor, email_verified: true });
    assert.equal(String(url), "https://gmailmcp.googleapis.com/mcp/v1");
    const rpc = JSON.parse(request.body);
    calls.push(rpc.params);
    const result = rpc.params.requestState === undefined ? { resultType: "input_required", requestState, inputRequests: { approval_choice: {
      method: "elicitation/create", params: { mode: "form", message: "Review this fixture request.", requestedSchema: { type: "object",
        required: ["approval_choice"], properties: { approval_choice: { title: "Allow this fixture?", type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } } } },
    } } } : { resultType: "complete", structuredContent: receipt };
    if (contradictory) result.structuredContent = receipt;
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  } });
  const app = await routes(t, null, null, null, null, actions);
  const attachments = [{ filename: "verified-report.txt", mimeType: "text/plain", content: Buffer.from("Fixture approved attachment bytes.\n").toString("base64") }];
  const attachmentMetadata = gmailAttachmentMetadata(attachments);
  const action = { operation: "gmail.send", bindingId, actor, to: ["reader@example.invalid"], cc: [], bcc: ["archive@example.invalid"],
    subject: "Exact fixture subject", body: "Exact fixture body.\nLine two.", replyThreadId: receipt.threadId, attachments };
  const command = { mode: "external-action", runner: "local", grant: true, requestId: "5ae8846f-5c33-49e2-a51a-f468378fa1b0", action };
  assert.equal((await app.browser("POST", "/api/tasks", { ...command, grant: false })).status, 400);
  assert.equal((await app.browser("POST", "/api/tasks", { ...command, action: { ...action, actor: "other@example.invalid" } })).status, 409);
  assert.equal(calls.length, 0);
  const submitted = await app.browser("POST", "/api/tasks", command);
  assert.equal(submitted.status, 201);
  const path = `/api/tasks/${submitted.data.taskId}`;
  await app.worker.tick();
  const review = await app.browser("GET", path);
  assert.equal(review.data.state, "blocked");
  assert.equal(review.data.reason, "provider_approval_required");
  assert.deepEqual(review.data.providerApproval.choices, ["ALLOW_ONCE", "DENY_ONCE"]);
  assert.ok(!review.raw.includes(requestState));
  assert.deepEqual(review.data.action, { ...action, attachments: attachmentMetadata });
  assert.ok(!review.raw.includes(attachments[0].content));
  assert.equal(calls.length, 1);

  const decision = { reference: review.data.providerApproval.id, decision: "ALLOW_ONCE" };
  assert.equal((await app.browser("POST", path + "/provider-approval", decision, { origin: "https://other.example.invalid" })).status, 403);
  assert.equal((await app.browser("POST", path + "/provider-approval", { ...decision, decision: "ALLOW_ALWAYS" })).status, 409);
  assert.equal((await app.browser("POST", path + "/provider-approval", decision)).status, 200);
  assert.equal((await app.browser("POST", path + "/provider-approval", decision)).status, 409);
  await app.worker.tick();
  const done = (await app.browser("GET", path)).data;
  assert.equal(done.state, "completed");
  assert.deepEqual(done.result.receipt, { provider: "gmail", messageId: receipt.id, threadId: receipt.threadId, attachments: attachmentMetadata });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].arguments, calls[0].arguments);
  assert.deepEqual(calls[1].arguments, { to: action.to, cc: action.cc, bcc: action.bcc, subject: action.subject, body: action.body,
    replyThreadId: action.replyThreadId, includeSignature: false, attachments: attachments.map(file => ({ ...file, inline: false })) });
  assert.equal(calls[1].requestState, requestState);
  assert.equal(calls[1].inputResponses.approval_choice.content.approval_choice, "ALLOW_ONCE");

  async function pendingReply(requestId, body) {
    const queued = await app.browser("POST", "/api/tasks", { ...command, requestId, action: { ...action, body } });
    assert.equal(queued.status, 201);
    await app.worker.tick();
    const path = `/api/tasks/${queued.data.taskId}`;
    const { providerApproval } = (await app.browser("GET", path)).data;
    return { taskId: queued.data.taskId, path, decision: { reference: providerApproval.id, decision: "ALLOW_ONCE" } };
  }
  const revoked = await pendingReply("5ae8846f-5c33-49e2-a51a-f468378fa1b1", "Review revoked by its owner.");
  assert.equal((await app.browser("POST", revoked.path + "/revoke")).status, 200);
  assert.equal((await app.browser("POST", revoked.path + "/provider-approval", revoked.decision)).status, 409);
  await app.worker.tick();
  assert.equal(calls.length, 3);
  assert.equal(app.store.detail(revoked.taskId).reason, "grant_revoked");

  const interrupted = await pendingReply("5ae8846f-5c33-49e2-a51a-f468378fa1b2", "Review stopped before its second dispatch.");
  assert.equal((await app.browser("POST", interrupted.path + "/provider-approval", interrupted.decision)).status, 200);
  const recoveredWorker = createWorker(app.store, null, { actions });
  await recoveredWorker.tick();
  assert.equal(app.store.detail(interrupted.taskId).reason, "provider_approval_expired");
  assert.equal(calls.length, 4);

  contradictory = true;
  const ambiguous = { ...command, requestId: randomUUID(), action: { ...action, body: "The response combines a prompt with a success receipt." } };
  const attempted = await app.browser("POST", "/api/tasks", ambiguous);
  assert.equal(attempted.status, 201, attempted.raw);
  const ambiguousPath = `/api/tasks/${attempted.data.taskId}`;
  await app.worker.tick();
  const ambiguousTask = (await app.browser("GET", ambiguousPath)).data;
  assert.equal(ambiguousTask.reason, "action_outcome_unknown");
  assert.equal(ambiguousTask.providerApproval, undefined);
  assert.equal(ambiguousTask.actionDispatched, true);
  assert.equal((await app.browser("POST", `${ambiguousPath}/retry`)).status, 409);
  const recovered = await app.browser("POST", "/api/tasks", { ...ambiguous, requestId: randomUUID() });
  assert.equal(recovered.status, 200, recovered.raw);
  assert.equal(recovered.data.taskId, attempted.data.taskId);
  assert.equal(calls.length, 5);
});

test("the Mac Calendar composer queues one private event with a durable provider decision", async t => {
  const bindingId = "b".repeat(48);
  const actor = "calendar-owner@example.invalid";
  const guest = "guest@example.invalid";
  const identity = { status: "connected", bindingId, actor, subject: "calendar-fixture-subject", calendarId: actor };
  const action = { operation: "calendar.create", bindingId, actor, calendarId: actor, summary: "Exact event title", start: "2027-01-05T12:30:00",
    end: "2027-01-05T13:00:00", timeZone: "America/Los_Angeles", allDay: false, attendees: [guest], notificationLevel: "ALL",
    useDefaultReminders: false, overrideReminders: [{ method: "popup", minutes: 15 }] };
  const requestState = "opaque-calendar-fixture";
  const choice = { method: "elicitation/create", params: { mode: "form", message: `Provider message ${requestState}`, requestedSchema: { type: "object",
    required: ["approval_choice"], properties: { approval_choice: { title: `Provider question ${requestState}`, type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } } } } };
  const htmlLink = "https://calendar.google.com/calendar/event?eid=fixture123";
  const calls = [];
  let verifies = 0;
  const actions = createExternalActions({ calendarAccount: { status: () => identity, async prepareTransport(id, context) {
    assert.equal(id, bindingId);
    assert.equal(context.authorize(), true);
    return { transport: {
      verify({ signal, ...expected }) {
        verifies++;
        assert.equal(signal.aborted, false);
        const { status, ...actual } = identity;
        assert.deepEqual(expected, actual);
        return { ...actual, scope: calendarMcpWriteScope, primary: true, accessRole: "owner", standardTier: true, credentialVersion: "fixture-calendar-credential" };
      },
      call({ params }) {
        calls.push(params);
        if (!params.inputResponses) return { resultType: "input_required", requestState, inputRequests: { approval_choice: choice } };
        return { resultType: "complete", structuredContent: { id: "fixture-event", htmlLink, summary: params.arguments.summary, visibility: "private",
          creator: { email: actor }, organizer: { email: actor, self: true }, attendees: [{ email: guest }],
          start: { dateTime: "2027-01-05T12:30:00-08:00", timeZone: action.timeZone }, end: { dateTime: "2027-01-05T13:00:00-08:00", timeZone: action.timeZone },
          overrideReminders: action.overrideReminders, useDefaultReminders: false,
          guestPermissions: { guestsCanInviteOthers: false, guestsCanModify: false, guestsCanSeeGuests: false } } };
      },
    } };
  } } });
  const app = await routes(t, null, null, null, null, actions);
  const { calendar } = (await app.browser("GET", "/api/external-actions")).data;
  assert.deepEqual(calendar, { status: "connected", bindingId, actor, calendarId: actor });
  const request = { mode: "external-action", runner: "local", requestId: "5ae8846f-5c33-49e2-a51a-f468378fa1b0", grant: true, action };
  const submit = entry => app.browser("POST", "/api/tasks", entry);
  assert.equal((await submit({ ...request, grant: false })).status, 400);
  assert.equal((await submit({ ...request, action: { ...action, calendarId: "other@example.invalid" } })).status, 409);
  assert.equal((await submit({ ...request, action: { ...action, notificationLevel: undefined } })).status, 400);
  assert.equal(calls.length, 0);
  const approved = await submit(request);
  assert.equal(approved.status, 201, approved.raw);
  assert.equal((await submit(request)).data.taskId, approved.data.taskId);
  const path = `/api/tasks/${approved.data.taskId}`;
  await app.worker.tick();
  const waiting = (await app.browser("GET", path)).data;
  assert.equal(waiting.reason, "provider_approval_required");
  assert.equal(waiting.action.subject, undefined);
  assert.deepEqual(waiting.action.attendees, [guest]);
  assert.match(waiting.providerApproval.details, /^Review the approved calendar/);
  assert.ok(!JSON.stringify(waiting).includes(requestState));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "create_event");
  assert.equal(calls[0].arguments.notificationLevel, "ALL");
  assert.deepEqual(calls[0].arguments.overrideReminders, action.overrideReminders);
  const decision = { reference: waiting.providerApproval.id, decision: "ALLOW_ONCE" };
  assert.equal((await app.browser("POST", path + "/provider-approval", decision)).status, 200);
  assert.equal((await app.browser("POST", path + "/provider-approval", decision)).status, 409);
  await app.worker.tick();
  const finished = (await app.browser("GET", path)).data;
  assert.equal(finished.state, "completed");
  assert.equal(finished.result.receipt.eventId, "fixture-event");
  assert.equal(finished.result.receipt.url, htmlLink);
  assert.equal(finished.result.receipt.requestedNotifications, "ALL");
  assert.equal(verifies, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].requestState, requestState);
  assert.deepEqual(calls[0].arguments, calls[1].arguments);

  const { createMobileServer } = await import("../src/mobile-server.js");
  const phoneOrigin = "https://mobile.example.test";
  const mobile = createMobileServer({ store: app.store, worker: app.worker, port: 4211, origin: phoneOrigin, actions });
  const [phoneHandler] = mobile.listeners("request");
  const phone = app.store.mobile.pair(app.store.mobile.createPairing().code, "Calendar fixture phone");
  const other = app.store.mobile.pair(app.store.mobile.createPairing().code, "Independent fixture phone");
  async function phoneCall(method, url, body, token = phone.token) {
    const input = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method, url,
      headers: { host: "mobile.example.test", origin: phoneOrigin, authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) } });
    const output = { writeHead(status) { this.status = status; }, end(data) { this.data = JSON.parse(data); } };
    await phoneHandler(input, output);
    return output;
  }
  assert.equal((await phoneCall("GET", "/api/external-actions")).data.calendar, undefined);
  const grantPhone = allowed => app.browser("POST", "/api/mobile/action-access", { deviceId: phone.deviceId, bindingId, operation: "calendar.create", allowed });
  assert.equal((await grantPhone(true)).status, 200);
  assert.deepEqual((await phoneCall("GET", "/api/external-actions")).data.calendar, calendar);
  assert.equal((await phoneCall("GET", "/api/external-actions", null, other.token)).data.calendar, undefined);

  async function phoneEvent(requestId, summary) {
    const input = { ...request, requestId, action: { ...action, summary } };
    const preview = await phoneCall("POST", "/api/commands/preview", input);
    assert.equal(preview.status, 200);
    assert.equal(preview.data.calendar.summary, summary);
    assert.equal(preview.data.calendar.subject, undefined);
    const approved = await phoneCall("POST", "/api/commands/approve", { requestId, digest: preview.data.digest });
    assert.equal(approved.status, 201);
    await app.worker.tick();
    const path = `/api/tasks/${approved.data.taskId}`;
    const pending = (await phoneCall("GET", path)).data;
    assert.equal(pending.approvedCalendar.summary, summary);
    assert.equal(pending.approvedCalendar.subject, undefined);
    assert.equal(pending.providerApproval.question, "Allow creating this Calendar event?");
    assert.ok(!JSON.stringify(pending).includes(requestState));
    return { path, decision: { reference: pending.providerApproval.id, decision: "ALLOW_ONCE" } };
  }
  const phoneApproved = await phoneEvent("fixture-phone-calendar-first", "One exact phone event");
  assert.equal((await phoneCall("POST", phoneApproved.path + "/provider-approval", phoneApproved.decision, other.token)).status, 404);
  assert.equal((await phoneCall("POST", phoneApproved.path + "/provider-approval", phoneApproved.decision)).status, 200);
  await app.worker.tick();
  const phoneResult = (await phoneCall("GET", phoneApproved.path)).data;
  assert.equal(phoneResult.state, "completed");
  assert.equal(phoneResult.result.receipt.url, htmlLink);
  assert.equal(calls.length, 4);

  const revoked = await phoneEvent("fixture-phone-calendar-revoked", "A pending phone event");
  assert.equal((await grantPhone(false)).status, 200);
  assert.equal((await grantPhone(true)).status, 200);
  assert.equal((await phoneCall("POST", revoked.path + "/provider-approval", revoked.decision)).status, 409);
  await app.worker.tick();
  assert.equal(calls.length, 5);
});

test("the desktop morning brief requires an exact project scope and returns read-only evidence", async t => {
  const connections = { status: () => [{ id: "gmail", state: "connected", bindingId: "fixture-gmail" }] };
  const app = await routes(t, null, null, null, connections);
  const project = app.store.projects.create({ name: "Morning brief fixture" });
  const endpoint = "/api/engagement/morning-brief";
  assert.equal((await app.browser("GET", endpoint)).status, 404);
  assert.equal((await app.browser("GET", endpoint + "?projectId=unknown")).status, 404);
  assert.equal((await app.browser("GET", endpoint + "?projectId=shared&timeZone=invalid")).status, 400);
  const scoped = endpoint + "?projectId=" + project.id + "&timeZone=Asia%2FKolkata";
  const result = await app.browser("GET", scoped);
  assert.equal(result.status, 200);
  assert.equal(result.data.projectId, project.id);
  assert.equal(result.data.timeZone, new Intl.DateTimeFormat("en", { timeZone: "Asia/Kolkata" }).resolvedOptions().timeZone);
  assert.equal(result.data.sources.find(row => row.source === "gmail").status, "missing");
  assert.equal(result.data.sources.find(row => row.source === "slack").status, "connector_unavailable");
  assert.equal((await app.browser("POST", scoped, { id: "unrelated", action: "dismiss" })).status, 409);
  assert.deepEqual(result.data.followUps, []);
});

test("one explicitly selected writing style is pinned to the draft's project revision", async t => {
  const modelInputs = [];
  const app = await routes(t, async context => { modelInputs.push(context); return "Fixture draft"; });
  const project = (await app.browser("POST", "/api/projects", {
    name: "Fixture project", emailVoice: "Use a brief greeting", slackVoice: "Use short paragraphs", notes: "Private project note",
  })).data;
  const draft = { mode: "chat", runner: "ollama", prompt: "Draft a note", projectProfileId: project.id };
  const makeDraft = fields => app.browser("POST", "/api/tasks", { ...draft, ...fields });

  assert.equal((await makeDraft({})).status, 201);
  await app.worker.tick();
  assert.equal(modelInputs.at(-1), draft.prompt);
  assert.equal((await makeDraft({ projectVoice: { field: "slackVoice", revision: project.revision + 1 } })).status, 409);
  assert.equal((await makeDraft({ runner: "business", projectVoice: { field: "slackVoice", revision: project.revision } })).status, 400);
  assert.equal((await makeDraft({ projectVoice: { field: "slackVoice", revision: project.revision } })).status, 201);
  await app.worker.tick();
  assert.match(modelInputs.at(-1), /Use short paragraphs/);
  assert.doesNotMatch(modelInputs.at(-1), /brief greeting|Private project note/);
});

test("the desktop connection flow pins a grant and keeps app results in the local task", async t => {
  let binding = "a".repeat(48);
  const reads = [];
  const google = {
    status(service) { return service === "contacts" ? { status: "connected", bindingId: binding } : { status: "google_setup" }; },
    async read({ service, bindingId, query, authorize }) {
      authorize();
      reads.push({ service, bindingId, query });
      return { items: [{ name: "Fixture Person", phone: "+1 202-555-0101" }], truncated: false };
    },
  };
  const app = await routes(t, async () => assert.fail("App reads must stay local"), { run() { assert.fail("App reads must stay local"); } }, null, createConnections({ google }));
  assert.equal((await app.send("GET", "/api/connections")).status, 401);
  const list = (await app.browser("GET", "/api/connections")).data.connections;
  assert.equal(list.length, 6);
  assert.equal(list.find(item => item.id === "contacts").bindingId, binding);
  assert.equal(list.find(item => item.id === "gmail").state, "setup");
  const entry = { prompt: "Find a contact", mode: "connection", runner: "local", connection: { service: "contacts", bindingId: binding, query: "Fixture" } };
  assert.equal((await app.browser("POST", "/api/tasks", entry)).status, 400);
  assert.equal((await app.browser("POST", "/api/tasks", { ...entry, runner: "business", grant: true, allowExternal: true })).status, 400);
  const first = await app.browser("POST", "/api/tasks", { ...entry, grant: true });
  assert.equal(first.status, 201, first.raw);
  await app.worker.tick();
  const task = app.store.detail(first.data.taskId);
  assert.equal(task.state, "completed");
  assert.match(task.result.text, /Fixture Person · \+1 202-555-0101/);
  assert.deepEqual(reads, [entry.connection]);
  const second = await app.browser("POST", "/api/tasks", { ...entry, grant: true });
  binding = "b".repeat(48);
  await app.worker.tick();
  assert.equal(app.store.detail(second.data.taskId).reason, "connection_changed");
  assert.equal(reads.length, 1);
  assert.equal((await app.browser("POST", "/api/tasks", { ...entry, grant: true })).status, 409);
});

test("Gmail reply targets are available only from the current explicitly approved read", async t => {
  let bindingId = "a".repeat(48);
  const metadata = { from: "Fixture Sender", date: "Fixture Date", subject: "Fixture Subject" };
  const google = {
    status: service => service === "gmail" ? { status: "connected", bindingId } : { status: "google_setup" },
    async read({ includeThreadRefs }) { return { items: [{ ...metadata, ...(includeThreadRefs ? { threadId: "thread-fixture" } : {}) }], truncated: false }; },
  };
  const app = await routes(t, null, null, null, createConnections({ google }));
  const body = { prompt: "Read my fixture Gmail inbox", mode: "connection", runner: "local", grant: true, connection: { service: "gmail", bindingId } };
  const plain = await app.browser("POST", "/api/tasks", body);
  assert.equal(plain.status, 201);
  await app.worker.tick();
  const old = (await app.browser("GET", `/api/tasks/${plain.data.taskId}`)).data;
  assert.equal(old.gmailThreads, undefined);
  assert.equal(old.grant.scope, "Gmail · latest 8 Inbox message headers");

  const approved = await app.browser("POST", "/api/tasks", { ...body, connection: { ...body.connection, includeThreadRefs: true } });
  assert.equal(approved.status, 201);
  await app.worker.tick();
  const taskPath = `/api/tasks/${approved.data.taskId}`;
  const checked = (await app.browser("GET", taskPath)).data;
  assert.deepEqual(checked.gmailThreads, [{ ...metadata, threadId: "thread-fixture" }]);
  assert.equal(checked.gmailReadBinding, undefined);
  assert.equal(checked.result.gmailThreads, undefined);
  bindingId = "b".repeat(48);
  assert.equal((await app.browser("GET", taskPath)).data.gmailThreads, undefined);
  bindingId = body.connection.bindingId;
  assert.equal((await app.browser("POST", taskPath + "/revoke")).status, 200);
  assert.equal((await app.browser("GET", taskPath)).data.gmailThreads, undefined);
});

test("an explicit Gmail MCP read denial reaches the reader before any provider request", async () => {
  const bindingId = "a".repeat(48);
  const connections = createConnections({ gmailMcp: {
    status: () => ({ status: "connected", bindingId }),
    ...createGmailMcpReader({ prepareRead: () => assert.fail("Explicit denial must stop before OAuth refresh."),
      fetcher: () => assert.fail("Explicit denial must stop before the provider request.") }),
  } });
  const { input } = connections.approve({ service: "gmail", source: "mcp", bindingId, includeThreadRefs: true });
  await assert.rejects(connections.read(input, undefined, request => {
    assert.deepEqual(request, { service: "gmail", query: "", includeThreadRefs: true });
    return false;
  }), { code: "google_scope" });
});

test("Drive MCP reads pin source, binding and prefix without falling back to standard Drive", async t => {
  const legacyId = "a".repeat(48);
  const pilotId = "b".repeat(48);
  const replacementId = "c".repeat(48);
  let pilotStatus = { status: "connected", bindingId: pilotId };
  let reads = 0;
  const google = {
    status: service => service === "drive" ? { status: "connected", bindingId: legacyId } : { status: "google_setup" },
    read: () => assert.fail("An approved Drive MCP read must never fall back to the standard link."),
  };
  const driveMcp = {
    status: () => pilotStatus,
    async read({ service, bindingId, source, query, authorize }) {
      assert.deepEqual({ service, bindingId, source, query }, { service: "drive", bindingId: pilotId, source: "mcp", query: "Fixture's" });
      assert.equal(authorize({ service, query: "Different prefix" }), false);
      assert.equal(authorize({ service, query }), true);
      reads++;
      return { items: [{ name: "Fixture's note", mimeType: "text/plain" }], truncated: true,
        coverage: { pageSize: 20, hasMore: true, skippedFiles: 1 } };
    },
  };
  const app = await routes(t, null, null, null, createConnections({ google, driveMcp }), null, { googleMcpReadStatus: driveMcp.status });
  const connection = { service: "drive", bindingId: pilotId, source: "mcp", query: "Fixture's" };
  const body = { prompt: "Check an approved file prefix", mode: "connection", runner: "local", grant: true, connection };
  const submit = (changes, attributes = {}) => app.browser("POST", "/api/tasks", { ...body, ...attributes, connection: { ...connection, ...changes } });
  assert.equal((await submit({}, { grant: false })).status, 400);
  assert.equal((await submit({ source: "rest" })).status, 400);
  assert.equal((await submit({ bindingId: legacyId })).status, 409);
  assert.equal((await submit({ pageToken: "another-page" })).status, 400);
  assert.equal((await submit({ query: " " })).status, 400);
  assert.equal(reads, 0);
  const first = await submit({});
  assert.equal(first.status, 201, first.raw);
  await app.worker.tick();
  const task = app.store.detail(first.data.taskId);
  assert.equal(task.grant.scope, `Drive MCP ${pilotId} · First page of eligible owned files beginning with Fixture's`);
  assert.equal(task.state, "completed");
  assert.equal(task.result.verified, false);
  assert.match(task.result.text, /Google may omit files.*Google reported another page\..*\(1\)/);
  assert.match(task.result.text, /Fixture's note · text\/plain/);

  const queued = await submit({});
  assert.equal(queued.status, 201, queued.raw);
  pilotStatus = { status: "connected", bindingId: replacementId };
  await app.worker.tick();
  assert.equal(app.store.detail(queued.data.taskId).reason, "connection_changed");
  assert.equal(reads, 1);
  assert.equal((await submit({})).status, 409);
  pilotStatus = { status: "google_drive_mcp_reconnect", reauthorizationBindingId: replacementId };
  const { data } = await app.browser("GET", "/api/connections");
  assert.equal(data.connections.find(row => row.id === "drive").state, "connected");
  assert.equal(data.connections.find(row => row.connectionKey === "drive:mcp").stateLabel, "Reconnect required");
  assert.equal(data.connections.find(row => row.connectionKey === "drive:mcp").reauthorizationBindingId, undefined);
});

test("Google MCP provider details stay out of SQLite and close on revocation, expiry, or worker restart", async t => {
  const databaseBinding = "b".repeat(48);
  const fakeSender = "mcp-private-sender@example.invalid";
  const fakeSubject = "MCP private inbox header";
  const fakeThread = "mcp-private-thread";
  const fakeFile = "Preview MCP private file name";
  const fakeEvent = "MCP private calendar event";
  const calendarId = "owner@example.invalid";
  const now = () => Date.parse("2026-12-06T10:00:00Z");
  let linked = true;
  const link = () => linked ? { status: "connected", bindingId: databaseBinding } : { status: "google_setup" };
  const calendarLink = () => ({ ...link(), calendarId });
  const gmailMcp = { status: link, async read({ authorize }) {
    assert.equal(authorize({ service: "gmail", query: "", includeThreadRefs: true }), true);
    return { items: [{ from: fakeSender, subject: fakeSubject, date: "2026-12-06T09:00:00.000Z", threadId: fakeThread }],
      truncated: false, coverage: { hasMore: false, skippedThreads: 0, omissions: [] } };
  } };
  const driveMcp = { status: link, async read({ authorize }) {
    assert.equal(authorize({ service: "drive", query: "Preview" }), true);
    return { items: [{ name: fakeFile, mimeType: "text/plain" }], truncated: false, coverage: { hasMore: false, skippedFiles: 0 } };
  } };
  const calendarMcp = { status: calendarLink, async read({ authorize }) {
    assert.equal(authorize(), true);
    return { events: [{ title: fakeEvent, start: "2026-12-06T13:00:00.000Z", end: "2026-12-06T13:30:00.000Z" }],
      truncated: false, coverage: { hasMore: false, recurrence: "potentially-omitted" } };
  } };
  const googleMcpReadStatus = service => service === "calendar" ? calendarLink() : link();
  const connections = createConnections({ gmailMcp, driveMcp });
  const app = await routes(t, null, null, null, connections, null, { now, calendarMcp, googleMcpReadStatus });
  const briefPath = "/api/engagement/morning-brief?projectId=shared&timeZone=UTC";
  async function read(mode, selection, privateText) {
    const queued = await app.browser("POST", "/api/tasks", { mode, ...selection, runner: "local", grant: true, prompt: "Read the selected fixture" });
    assert.equal(queued.status, 201, queued.raw);
    const { taskId } = queued.data;
    await app.worker.tick();
    const receipt = (await app.browser("GET", `/api/tasks/${taskId}`)).data;
    assert.equal(receipt.state, "completed");
    assert.deepEqual(receipt.googleMcpReceipt, { state: "available", expiresAt: now() + googleMcpReceiptLifetime });
    assert.ok(receipt.result.text.includes(privateText));
    return taskId;
  }
  const gmail = await read("connection", { connection: { service: "gmail", source: "mcp", bindingId: databaseBinding, includeThreadRefs: true } }, fakeSubject);
  const drive = await read("connection", { connection: { service: "drive", source: "mcp", bindingId: databaseBinding, query: "Preview" } }, fakeFile);
  const calendar = await read("calendar", { calendar: { source: "mcp", bindingId: databaseBinding, calendarId,
    timeMin: "2026-12-06T12:00:00.000Z", timeMax: "2026-12-06T17:00:00.000Z" } }, fakeEvent);
  const brief = (await app.browser("GET", briefPath)).data;
  assert.equal(brief.googleMcpExpiresAt, now() + googleMcpReceiptLifetime);
  assert.ok(brief.calendar.some(event => event.title === fakeEvent));
  assert.ok(brief.followUps.some(item => item.threadId === fakeThread && !item.id.includes(fakeThread)));
  assert.equal((await app.send("GET", `/api/tasks/${gmail}`)).status, 401);

  const files = ["tasks.sqlite", "tasks.sqlite-wal"];
  for (const name of files) {
    const bytes = readFileSync(join(app.dataDir, name));
    for (const marker of [fakeSender, fakeSubject, fakeThread, fakeFile, fakeEvent]) assert.equal(bytes.includes(marker), false);
  }

  // A different worker has the same durable tasks and grants, but cannot restore raw provider results.
  const restarted = createStore(join(app.dataDir, "tasks.sqlite"), now, { googleMcpReadStatus });
  for (const id of [gmail, drive, calendar]) {
    assert.deepEqual(restarted.detail(id).googleMcpReceipt, { state: "unavailable" });
    assert.equal(restarted.detail(id).state, "completed");
  }
  restarted.close();

  await app.browser("POST", `/api/tasks/${gmail}/revoke`, {});
  assert.deepEqual((await app.browser("GET", `/api/tasks/${gmail}`)).data.googleMcpReceipt, { state: "unavailable" });
  assert.ok(!(await app.browser("GET", briefPath)).data.followUps.some(item => item.threadId === fakeThread));
  linked = false;
  assert.ok(!(await app.browser("GET", `/api/tasks/${drive}`)).raw.includes(fakeFile));
  linked = true;
  assert.ok(!(await app.browser("GET", `/api/tasks/${drive}`)).raw.includes(fakeFile));
  linked = false;
  app.store.expireGoogleMcpResults();
  linked = true;
  assert.ok(!(await app.browser("GET", briefPath)).data.calendar.length);
});

test("an approved Mac Gmail reply from an MCP receipt pins its exact thread and stops when the source closes", async t => {
  const readId = "b".repeat(48);
  const writeId = "c".repeat(48);
  const actor = "owner@example.invalid";
  const threadId = "approved-pilot-reply-thread";
  const readIdentity = { actor, subject: "account-proof", bindingId: readId };
  const writeIdentity = { ...readIdentity, bindingId: writeId };
  const gmailMcp = { status: () => ({ status: "connected", bindingId: readId }), async read() {
    return { items: [{ from: "sender@example.invalid", subject: "One approved thread", threadId }], truncated: false,
      coverage: { hasMore: false, skippedThreads: 0, omissions: [] } };
  } };
  let sends = 0;
  const actions = createExternalActions({ gmailAccount: { status: () => ({ ...writeIdentity, status: "connected" }),
    async prepareGrant() { sends++; assert.fail("Revoked replies must stop before authorization or dispatch."); } } });
  const app = await routes(t, null, null, null, createConnections({ gmailMcp }), actions,
    { googleMcpReadStatus: gmailMcp.status, gmailReplyBindings: () => [null, writeIdentity, readIdentity] });
  const read = await app.browser("POST", "/api/tasks", { mode: "connection", runner: "local", grant: true, prompt: "Read the selected Inbox",
    connection: { service: "gmail", source: "mcp", bindingId: readId, includeThreadRefs: true } });
  await app.worker.tick();
  const body = { mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), gmailReplySourceTaskId: read.data.taskId,
    action: { operation: "gmail.send", bindingId: writeId, actor, to: ["sender@example.invalid"], cc: [], bcc: [],
      subject: "Re: One approved thread", body: "A deliberately approved fixture reply.", replyThreadId: threadId } };
  assert.equal((await app.browser("POST", "/api/tasks", { ...body, action: { ...body.action, replyThreadId: "different-thread" } })).status, 409);
  const accepted = await app.browser("POST", "/api/tasks", body);
  assert.equal(accepted.status, 201, accepted.raw);
  const { deviceId, token: phoneToken } = app.store.mobile.pair(app.store.mobile.createPairing().code, "Fixture phone");
  const phoneGrant = await app.browser("POST", `/api/tasks/${read.data.taskId}/gmail-reply-access`,
    { deviceId, threadId, to: "sender@example.invalid", subject: "Re: One approved thread", grant: true });
  assert.equal(phoneGrant.status, 201, phoneGrant.raw);
  const { createMobileServer } = await import("../src/mobile-server.js");
  const phoneOrigin = "https://mobile.example.test";
  const [phoneHandler] = createMobileServer({ store: app.store, worker: app.worker, port: 4211, origin: phoneOrigin, actions }).listeners("request");
  async function phonePost(path, payload) {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), { method: "POST", url: path,
      headers: { host: "mobile.example.test", origin: phoneOrigin, authorization: `Bearer ${phoneToken}`, "content-type": "application/json" } });
    const response = { writeHead(status) { this.status = status; }, end(value) { this.data = JSON.parse(value); } };
    await phoneHandler(request, response);
    return response;
  }
  const phoneRequest = { mode: "external-action", runner: "local", requestId: randomUUID(),
    action: { operation: "gmail.send", replyAccessId: phoneGrant.data.id, body: "Private phone reply preview." } };
  const phonePreview = await phonePost("/api/commands/preview", phoneRequest);
  assert.equal(phonePreview.status, 200, JSON.stringify(phonePreview.data));
  const db = new DatabaseSync(join(app.dataDir, "tasks.sqlite"));
  const pendingPreview = () => db.prepare("SELECT approved_input FROM mobile_commands WHERE device_id=? AND request_id=?").get(deviceId, phoneRequest.requestId).approved_input;
  assert.doesNotMatch(pendingPreview(), /Private phone reply preview|approved-pilot-reply-thread/);
  db.exec(`CREATE TRIGGER fixture_rollback_read_revoke BEFORE INSERT ON task_events
    WHEN NEW.kind='revoked' BEGIN SELECT RAISE(ABORT,'fixture revocation failure'); END;`);
  assert.equal((await app.browser("POST", `/api/tasks/${read.data.taskId}/revoke`)).status, 500);
  assert.equal(app.store.gmailReplyTarget(phoneGrant.data.id, deviceId)?.threadId, threadId);
  assert.equal(app.store.detail(accepted.data.taskId).state, "queued");
  assert.ok(pendingPreview());
  db.exec("DROP TRIGGER fixture_rollback_read_revoke");
  const revoked = await app.browser("POST", `/api/tasks/${read.data.taskId}/revoke`);
  assert.equal(revoked.status, 200);
  assert.equal(app.store.gmailReplyTarget(phoneGrant.data.id, deviceId), null);
  assert.equal(pendingPreview(), null);
  assert.equal((await phonePost("/api/commands/approve", { requestId: phoneRequest.requestId, digest: phonePreview.data.digest })).status, 410);
  db.close();
  await app.worker.tick();
  const stopped = (await app.browser("GET", `/api/tasks/${accepted.data.taskId}`)).data;
  assert.equal(stopped.state, "blocked");
  assert.equal(stopped.reason, "grant_revoked");
  assert.equal(sends, 0);
  assert.equal((await app.browser("POST", "/api/tasks", { ...body, requestId: randomUUID() })).status, 409);
  const retry = await app.browser("POST", "/api/tasks", body);
  assert.equal(retry.status, 200, retry.raw);
  assert.equal(retry.data.taskId, accepted.data.taskId);
});

test("Google MCP results returned during a binding change are discarded and historical provider copies stay guarded", async t => {
  const bindingId = "b".repeat(48);
  const filename = "Legacy-sensitive file from Google";
  const at = Date.parse("2026-12-06T10:00:00Z");
  let resultTime = at;
  let current = bindingId;
  let simulateRace = true;
  const driveMcp = { status: () => ({ status: "connected", bindingId: current }), async read() {
    if (simulateRace) current = "c".repeat(48);
    return { items: [{ name: filename }], truncated: false, coverage: { hasMore: false, skippedFiles: 0 } };
  } };
  const app = await routes(t, null, null, null, createConnections({ driveMcp }), null, { now: () => resultTime, googleMcpReadStatus: driveMcp.status });
  const submit = () => app.browser("POST", "/api/tasks", { mode: "connection", runner: "local", grant: true, prompt: "Look up an approved prefix",
    connection: { service: "drive", source: "mcp", bindingId, query: "Legacy-sensitive" } });
  const raced = await submit();
  assert.equal(raced.status, 201, raced.raw);
  await app.worker.tick();
  const changed = (await app.browser("GET", `/api/tasks/${raced.data.taskId}`)).data;
  assert.equal(changed.state, "blocked");
  assert.equal(changed.reason, "connection_changed");
  assert.ok(!changed.result.text.includes(filename));

  current = bindingId;
  simulateRace = false;
  const completed = await submit();
  await app.worker.tick();
  const completedPath = `/api/tasks/${completed.data.taskId}`;
  assert.ok((await app.browser("GET", completedPath)).raw.includes(filename));
  resultTime += googleMcpReceiptLifetime;
  assert.deepEqual((await app.browser("GET", completedPath)).data.googleMcpReceipt, { state: "unavailable" });
  app.store.expireGoogleMcpResults();
  assert.ok(!(await app.browser("GET", completedPath)).raw.includes(filename));

  const oldDatabase = new DatabaseSync(join(app.dataDir, "tasks.sqlite"));
  const historical = JSON.stringify({ text: filename, verified: true });
  oldDatabase.prepare("UPDATE tasks SET result=? WHERE id=?").run(historical, completed.data.taskId);
  assert.ok(!(await app.browser("GET", completedPath)).raw.includes(filename));
  const feedback = await app.browser("POST", completedPath + "/feedback", { rating: "helpful" });
  assert.equal(feedback.status, 200, feedback.raw);
  assert.equal(feedback.data.evidence.resultDigest, null);
  const oldDigest = createHash("sha256").update(historical).digest("hex");
  oldDatabase.prepare("UPDATE learning_feedback SET evidence=json_set(evidence,'$.resultDigest',?) WHERE id=?").run(oldDigest, feedback.data.id);
  const exported = app.store.learning.exportData().feedback.find(item => item.id === feedback.data.id);
  assert.equal(exported.evidence.resultDigest, null);
  assert.equal(oldDatabase.prepare("SELECT result FROM tasks WHERE id=?").get(completed.data.taskId).result, historical);
  oldDatabase.close();
});

test("only the Mac can share an exact Gmail reply target supported by a current approved read", async t => {
  const actor = "read-and-send@example.invalid";
  const read = { bindingId: "a".repeat(48), actor, subject: "owner-proof" };
  let send = { bindingId: "b".repeat(48), actor, subject: read.subject };
  const thread = { from: "Untrusted Header <unknown@example.invalid>", date: "Fixture Date", subject: "Fixture Subject", threadId: "thread-fixture" };
  const google = {
    status: service => service === "gmail" ? { status: "connected", bindingId: read.bindingId } : { status: "google_setup" },
    async read({ includeThreadRefs }) { return { items: includeThreadRefs ? [thread] : [], truncated: true }; },
  };
  const app = await routes(t, null, null, null, createConnections({ google }), null, { gmailReplyBindings: () => [read, send] });
  const { deviceId } = app.store.mobile.pair(app.store.mobile.createPairing().code, "Phone fixture");
  const queued = await app.browser("POST", "/api/tasks", { mode: "connection", runner: "local", prompt: "Check fixture inbox", grant: true,
    connection: { service: "gmail", bindingId: read.bindingId, includeThreadRefs: true } });
  await app.worker.tick();
  const path = `/api/tasks/${queued.data.taskId}`;
  const route = path + "/gmail-reply-access";
  const approval = { deviceId, threadId: thread.threadId, to: "exact-approved@example.invalid", subject: "Re: Outgoing fixture", grant: true };
  const grant = value => app.browser("POST", route, value);
  assert.equal((await app.send("POST", route, approval)).status, 401);
  assert.equal((await app.browser("POST", route, approval, { origin: "https://outside.example.invalid" })).status, 403);
  assert.equal((await grant({ ...approval, grant: false })).status, 400);
  assert.equal((await grant({ ...approval, actor: "swapped@example.invalid" })).status, 400);
  assert.equal((await grant({ ...approval, threadId: "thread-in-another-read" })).status, 409);
  assert.equal((await grant({ ...approval, to: thread.from })).status, 409);
  send = { ...send, subject: "different-account-proof" };
  assert.equal((await grant(approval)).status, 409);
  assert.equal((await app.browser("GET", path)).data.mobileGmailReplyEligible, undefined);
  send = { ...send, subject: read.subject };
  const authorized = await grant(approval);
  assert.equal(authorized.status, 201, authorized.raw);
  const { id, expiresAt } = authorized.data;
  assert.deepEqual(authorized.data, { id, deviceId, threadId: approval.threadId, to: approval.to, subject: approval.subject, expiresAt });
  assert.deepEqual((await grant(approval)).data, authorized.data);
  assert.ok(!authorized.raw.includes("owner-proof"));
  assert.deepEqual((await app.browser("GET", path)).data.mobileGmailReplies, [authorized.data]);
  assert.equal((await app.browser("POST", route + "/revoke", { id: randomUUID() })).status, 404);
  assert.equal((await app.browser("POST", route + "/revoke", { id })).status, 200);
  assert.deepEqual((await app.browser("GET", path)).data.mobileGmailReplies, []);
});

test("GitHub task approval always uses the locally linked repository identity", async t => {
  const bindingId = "a".repeat(48);
  const target = { owner: "fixture-org", repo: "approved-repo", repositoryId: 10, bindingId };
  let observed;
  const github = {
    status: () => ({ status: "connected", ...target }),
    async read({ authorize, signal, ...selection }) {
      authorize();
      observed = selection;
      return { repository: target, issues: [{ number: 4, title: "Fixture issue" }], truncated: false };
    },
  };
  const app = await routes(t, null, null, null, createConnections({ github }));
  const view = (await app.browser("GET", "/api/connections")).data.connections.find(item => item.id === "github");
  assert.equal(view.target, "fixture-org/approved-repo");
  assert.equal(view.repositoryId, undefined);
  const receipt = await app.browser("POST", "/api/tasks", { prompt: "Review open issues", mode: "connection", runner: "local", grant: true,
    connection: { service: "github", bindingId, owner: "someone-else", repo: "unapproved", repositoryId: 99 } });
  assert.equal(receipt.status, 201, receipt.raw);
  await app.worker.tick();
  assert.deepEqual(observed, { service: "github", ...target });
  const task = app.store.detail(receipt.data.taskId);
  assert.equal(task.result.verified, true);
  assert.match(task.result.text, /#4 Fixture issue/);
  assert.doesNotMatch(task.result.text, /someone-else|unapproved/);
});

test("a GitHub read failure records its fixed stage and HTTP status in the authenticated task", async t => {
  const bindingId = "b".repeat(48);
  const github = { status: () => ({ status: "connected", bindingId, allRepositories: true, owner: "fixture-owner" }),
    async read() { throw new GitHubError("github_unavailable", "issues", 502); } };
  const app = await routes(t, null, null, null, createConnections({ github }));
  const request = { mode: "connection", runner: "local", prompt: "Review the fixture repository", grant: true,
    connection: { service: "github", bindingId, query: "fixture-owner/fixture-repository" } };
  const accepted = await app.browser("POST", "/api/tasks", request);
  assert.equal(accepted.status, 201, accepted.raw);
  await app.worker.tick();
  const path = `/api/tasks/${accepted.data.taskId}`;
  assert.equal((await app.send("GET", path)).status, 401);
  const { data } = await app.browser("GET", path);
  assert.equal(data.reason, "github_unavailable");
  assert.deepEqual(data.result.providerDiagnostic, { stage: "issues", httpStatus: 502 });
});

test("GitHub review requests require separate consent and contribute only to the selected project brief", async t => {
  const bindingId = "a".repeat(48);
  const target = { owner: "fixture", repo: "project", repositoryId: 15, bindingId };
  let allowed = false;
  const github = {
    status: () => ({ status: "connected", ...target, reviewsEnabled: allowed }),
    async read({ includeReviews, authorize }) {
      authorize();
      assert.equal(includeReviews, true);
      return { repository: target, issues: [], truncated: false, reviewEvidence: { checked: 2, asOf: Date.now(), truncated: false,
        items: [{ number: 12, title: "A review request", url: "https://github.com/fixture/project/pull/12" }] } };
    },
  };
  const app = await routes(t, null, null, null, createConnections({ github }));
  const project = app.store.projects.create({ name: "GitHub brief project" });
  const body = { prompt: "Review my repository requests", mode: "connection", runner: "local", grant: true, projectProfileId: project.id,
    connection: { service: "github", bindingId, includeReviews: true } };
  assert.equal((await app.browser("POST", "/api/tasks", body)).status, 409);
  allowed = true;
  const submitted = await app.browser("POST", "/api/tasks", body);
  assert.equal(submitted.status, 201);
  await app.worker.tick();
  assert.match(app.store.detail(submitted.data.taskId).grant.scope, /direct review requests/);
  const brief = (await app.browser("GET", `/api/engagement/morning-brief?projectId=${project.id}`)).data;
  assert.deepEqual(brief.followUps.map(row => [row.title, row.evidence.taskId]), [["Review #12 · A review request", submitted.data.taskId]]);
  const other = (await app.browser("GET", "/api/engagement/morning-brief?projectId=shared")).data;
  assert.deepEqual(other.followUps, []);
});

test("workspace and account connections still approve one exact destination", async t => {
  const githubBinding = "a".repeat(48);
  const workspaces = [
    { status: "connected", bindingId: "b".repeat(48), teamId: "TSPACE1", workspaceLabel: "one.slack.com", allChannels: true },
    { status: "connected", bindingId: "c".repeat(48), teamId: "TSPACE2", workspaceLabel: "two.slack.com", allChannels: true },
  ];
  const reads = [];
  const github = {
    status: () => ({ status: "connected", bindingId: githubBinding, owner: "fixture-owner", allRepositories: true }),
    async read({ authorize, ...selection }) {
      authorize();
      reads.push({ service: selection.service, repo: selection.repo });
      return { repository: selection, issues: [], truncated: false };
    },
  };
  const slack = {
    list: () => workspaces,
    status: bindingId => workspaces.find(workspace => workspace.bindingId === bindingId),
    async read({ authorize, ...selection }) {
      authorize();
      reads.push({ service: selection.service, teamId: selection.teamId, channelId: selection.channelId });
      return { messages: [], truncated: false };
    },
  };
  const app = await routes(t, null, null, null, createConnections({ github, slack }));
  const { connections } = (await app.browser("GET", "/api/connections")).data;
  const slackRows = connections.filter(row => row.id === "slack");
  assert.equal(new Set(slackRows.map(row => row.connectionKey)).size, 2);
  assert.ok(slackRows.every(row => row.requiresQuery && row.requiresRange));
  assert.equal(connections.find(row => row.id === "github").requiresQuery, true);

  const task = { prompt: "Review the selection", mode: "connection", runner: "local", grant: true };
  const teamRead = { service: "slack", bindingId: workspaces[1].bindingId,
    timeMin: "2026-12-03T00:00:00Z", timeMax: "2026-12-04T00:00:00Z" };
  const repoRead = { service: "github", bindingId: githubBinding };
  assert.equal((await app.browser("POST", "/api/tasks", { ...task,
    connection: { ...teamRead, query: "https://one.slack.com/archives/CHAN123" } })).status, 400);
  assert.equal((await app.browser("POST", "/api/tasks", { ...task,
    connection: { ...repoRead, query: "different-owner/repository" } })).status, 400);

  const channel = await app.browser("POST", "/api/tasks", { ...task,
    connection: { ...teamRead, query: "https://two.slack.com/archives/CHAN123" } });
  const repository = await app.browser("POST", "/api/tasks", { ...task,
    connection: { ...repoRead, query: "fixture-owner/repository" } });
  assert.equal(channel.status, 201, channel.raw);
  assert.equal(repository.status, 201, repository.raw);
  await app.worker.tick();
  await app.worker.tick();
  assert.equal(app.store.detail(channel.data.taskId).state, "completed");
  assert.equal(app.store.detail(repository.data.taskId).state, "completed");
  assert.equal(reads.length, 2);
  assert.deepEqual(reads.find(read => read.service === "slack"), { service: "slack", teamId: "TSPACE2", channelId: "CHAN123" });
  assert.deepEqual(reads.find(read => read.service === "github"), { service: "github", repo: "repository" });
});

test("a Mac calendar task reads only the approved linked calendar and exact window", async t => {
  let bindingId = "4e9f24ef-8914-401a-a62f-114e9041c063";
  const reads = [];
  const calendar = {
    status: () => ({ status: "connected", calendarId: "primary", bindingId }),
    async read({ authorize, ...query }) {
      authorize();
      assert.equal(query.bindingId, bindingId);
      reads.push(query);
      return { events: [{ title: "Fixture meeting", start: "2026-12-05T12:00:00Z", end: "2026-12-05T12:30:00Z" }], truncated: false };
    },
  };
  const app = await routes(t, null, null, calendar);
  assert.equal((await app.send("GET", "/api/calendar/status")).status, 401);
  const input = { mode: "calendar", runner: "local", prompt: "List my events", calendar: {
    calendarId: "primary", bindingId, timeMin: "2026-12-05T00:00:00Z", timeMax: "2026-12-06T00:00:00Z",
  } };
  assert.equal((await app.browser("POST", "/api/tasks", input)).status, 400);
  assert.equal((await app.browser("POST", "/api/tasks", { ...input, grant: true, calendar: { ...input.calendar, calendarId: "other@example.test" } })).status, 409);
  const response = await app.browser("POST", "/api/tasks", { ...input, grant: true });
  assert.equal(response.status, 201, response.raw);
  await app.worker.tick();
  const task = app.store.detail(response.data.taskId);
  assert.equal(task.result.verified, true);
  assert.match(task.result.text, /Fixture meeting/);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].timeMin, "2026-12-05T00:00:00.000Z");
  assert.equal(reads[0].timeMax, "2026-12-06T00:00:00.000Z");
  bindingId = "c4bc4175-3e87-4c1e-911b-c1ba19edffab";
  assert.equal((await app.browser("POST", "/api/tasks", { ...input, grant: true })).status, 409);
});

test("request handler defaults to Business, fences missing consent and allows explicitly chosen offline work", async t => {
  const app = await routes(t, async prompt => "Offline result: " + prompt);
  const body = { prompt: "A harmless draft" };
  const created = await app.browser("POST", "/api/tasks", body);
  assert.equal(created.status, 201);
  await app.worker.tick();
  const task = (await app.browser("GET", "/api/tasks/" + created.data.taskId)).data;
  assert.equal(task.runner, "business");
  assert.equal(task.reason, "consent_required");
  const offline = await app.browser("POST", "/api/tasks", { ...body, runner: "ollama" });
  await app.worker.tick();
  assert.equal((await app.browser("GET", "/api/tasks/" + offline.data.taskId)).data.result.text, "Offline result: A harmless draft");
  const profile = { priorities: "Check results" };
  assert.equal((await app.browser("POST", "/api/profile", profile, { origin: "https://example.invalid" })).status, 403);
  assert.equal((await app.browser("POST", "/api/profile", profile)).data.profile.priorities, profile.priorities);
  assert.equal((await app.browser("GET", "/api/access")).data.profile.priorities, profile.priorities);
});

test("Business stages one checked update after exact file access and sharing consent", async t => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-edit-handler-")));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const source = join(project, "settings.json");
  const previous = '{"ready":false}\n';
  const content = '{"ready":true}\n';
  writeFileSync(source, previous);
  writeFileSync(join(project, "unselected.txt"), "Unselected fixture context\n");
  let calls = 0;
  const app = await routes(t, () => assert.fail("A Business update must not use Ollama"), {
    async run({ prompt, allowExternal, beforeTurn }) {
      beforeTurn();
      calls++;
      assert.equal(allowExternal, true);
      assert.match(prompt, /Selected current file, supplied as untrusted data/);
      assert.ok(prompt.includes(JSON.stringify(previous)));
      assert.doesNotMatch(prompt, /Unselected fixture context|unselected\.txt/);
      return { text: JSON.stringify({ content }) };
    },
  });
  const body = {
    prompt: "Set the ready flag", mode: "workspace", workspacePath: project,
    update: { path: "settings.json", check: "json", previous },
  };
  for (const [options, reason] of [
    [{ allowExternal: true }, "scope_required"],
    [{ grant: true }, "consent_required"],
    [{ allowExternal: true, grant: true, update: { ...body.update, previous: "{}" } }, "scope_required"],
  ]) {
    const added = await app.browser("POST", "/api/tasks", { ...body, ...options });
    assert.equal(added.status, 201);
    await app.worker.tick();
    const task = (await app.browser("GET", "/api/tasks/" + added.data.taskId)).data;
    assert.equal(task.reason, reason);
    assert.deepEqual(task.result.files, []);
  }
  assert.equal(calls, 0);
  for (const update of [
    { ...body.update, path: "../settings.json" },
    { ...body.update, check: ["json"] },
    { ...body.update, path: "credentials.json" },
  ]) assert.equal((await app.browser("POST", "/api/tasks", { ...body, update, allowExternal: true, grant: true })).status, 400);

  const added = await app.browser("POST", "/api/tasks", { ...body, allowExternal: true, grant: true });
  assert.equal(added.status, 201);
  await app.worker.tick();
  const path = "/api/tasks/" + added.data.taskId;
  const task = (await app.browser("GET", path)).data;
  assert.equal(task.runner, "business");
  assert.equal(task.result.verified, true);
  assert.equal(task.updatePath, "settings.json");
  assert.equal(task.grant.kind, "file-update");
  assert.equal(task.grant.scope, source);
  assert.equal(readFileSync(source, "utf8"), previous);
  assert.equal(readFileSync(join(task.result.workspace, "settings.json"), "utf8"), content);
  assert.equal((await app.browser("GET", path + "/file?name=settings.json")).raw, content);
  assert.equal((await app.browser("POST", path + "/feedback", { workflowName: "Replay a project edit" })).status, 400);
  assert.equal(calls, 1);
});

test("a staged project update rejects a model-selected path and detects changes to the approved source", async t => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-edit-conflict-")));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const source = join(project, "settings.json");
  const previous = '{"ready":false}\n';
  const content = '{"ready":true}\n';
  const intervening = '{"ready":"pending"}\n';
  writeFileSync(source, previous);
  let calls = 0;
  const app = await routes(t, async () => {
    calls++;
    if (calls === 1) return JSON.stringify({ content, path: "other.json" });
    if (calls === 2) return JSON.stringify({ content: "{ broken JSON" });
    assert.equal(calls, 3);
    writeFileSync(source, intervening);
    return JSON.stringify({ content });
  });
  const body = {
    prompt: "Set the ready flag", mode: "workspace", runner: "ollama", workspacePath: project, grant: true,
    update: { path: "settings.json", check: "json", previous },
  };
  const invalid = await app.browser("POST", "/api/tasks", body);
  await app.worker.tick();
  const rejected = app.store.detail(invalid.data.taskId);
  assert.equal(rejected.reason, "model_output_invalid");
  assert.match(rejected.result.text, /did not supply a replacement/i);
  assert.throws(() => readFileSync(join(project, "other.json")), { code: "ENOENT" });
  assert.equal(readFileSync(source, "utf8"), previous);

  const malformed = await app.browser("POST", "/api/tasks", body);
  await app.worker.tick();
  const failed = app.store.detail(malformed.data.taskId);
  assert.equal(failed.reason, "model_output_invalid");
  assert.match(failed.result.text, /JSON syntax check failed/);
  assert.equal(failed.timeline.some(event => event.kind === "plan-validated"), false);
  assert.equal((await app.browser("POST", "/api/tasks/" + failed.id + "/retry")).status, 409);
  assert.equal(readFileSync(source, "utf8"), previous);

  const added = await app.browser("POST", "/api/tasks", body);
  await app.worker.tick();
  const task = app.store.detail(added.data.taskId);
  assert.equal(task.state, "blocked");
  assert.match(task.result.text, /has changed/);
  assert.deepEqual(task.result.artifacts ?? [], []);
  assert.equal(readFileSync(source, "utf8"), intervening);
  writeFileSync(source, previous);
  assert.equal((await app.browser("POST", "/api/tasks/" + task.id + "/retry")).status, 200);
  await app.worker.tick();
  const retry = app.store.detail(task.id);
  assert.equal(retry.result.verified, true);
  assert.equal(readFileSync(join(retry.result.workspace, "settings.json"), "utf8"), content);
  assert.equal(readFileSync(source, "utf8"), previous);
  assert.equal(calls, 3);
});

test("the learning API requires a grant for the displayed workflow revision and replays all verified outputs", async t => {
  const operations = [
    { path: "inventory.json", content: '{"ready":true}\n', check: "json" },
    { path: "inventory.md", content: "# Readiness note\n", check: "text" },
  ];
  let drafts = 0;
  const app = await routes(t, async () => {
    drafts++;
    return JSON.stringify({ operations });
  });
  const created = await app.browser("POST", "/api/tasks", {
    prompt: "Write two readiness files", mode: "workspace", runner: "ollama", grant: true,
  });
  assert.equal(created.status, 201);
  await app.worker.tick();
  const sourcePath = "/api/tasks/" + created.data.taskId;
  const source = (await app.browser("GET", sourcePath)).data;
  assert.equal(source.result.verified, true);
  const feedback = await app.browser("POST", sourcePath + "/feedback", {
    correction: "Keep JSON and Markdown together.", workflowName: "Readiness files",
  });
  assert.equal(feedback.status, 200);
  assert.equal((await app.browser("POST", "/api/learning/review", {})).data.entriesCreated, 2);
  const index = await app.browser("GET", "/api/learning");
  const [workflow] = index.data.workflows;
  assert.deepEqual(workflow.files, operations.map(({ path, check }) => ({ path, check })));
  assert.equal(workflow.evidence.taskId, source.id);
  assert.equal(workflow.evidence.feedbackId, feedback.data.id);
  assert.equal(index.raw.includes("Readiness note"), false);

  const revised = await app.browser("POST", "/api/learning/edit", { id: workflow.id, title: "Updated readiness files" });
  assert.equal(revised.status, 200);
  const request = { id: workflow.id, approved: true, grant: true };
  for (const replay of [
    request,
    { ...request, workflowVersion: workflow.version },
    { ...request, workflowVersion: String(revised.data.version) },
    { ...request, workflowVersion: revised.data.version, grant: false },
  ]) assert.equal((await app.browser("POST", "/api/learning/replay", replay)).status, 409);
  assert.equal(app.store.list().tasks.length, 1);
  assert.equal((await app.browser("POST", sourcePath + "/revoke")).status, 200);
  const replay = await app.browser("POST", "/api/learning/replay", { ...request, workflowVersion: revised.data.version });
  assert.equal(replay.status, 200);
  await app.worker.tick();
  const replayPath = "/api/tasks/" + replay.data.taskId;
  const task = (await app.browser("GET", replayPath)).data;
  assert.equal(task.result.verified, true);
  assert.equal(task.grant.revoked_at, null);
  assert.notEqual(task.result.workspace, source.result.workspace);
  assert.equal(drafts, 1);
  for (const { path, content } of operations) {
    const file = await app.browser("GET", replayPath + "/file?name=" + path);
    assert.equal(file.raw, content);
    assert.equal(readFileSync(join(task.result.workspace, path), "utf8"), content);
  }
});

test("steering is marked before submission and cannot become a workflow even when completion beats the acknowledgment", async t => {
  const runReady = Promise.withResolvers();
  const plan = Promise.withResolvers();
  const submitted = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const privateText = "Steering fixture with private task context";
  const codex = {
    async run({ onEvent }) {
      onEvent({ type: "thread", threadId: "fixture-thread" });
      runReady.resolve();
      return plan.promise;
    },
    async steer({ beforeSteer }) {
      beforeSteer();
      plan.resolve({ text: JSON.stringify({ path: "note.md", content: privateText, check: "text" }) });
      submitted.resolve();
      await ack.promise;
    },
  };
  const app = await routes(t, undefined, codex);
  const created = await app.browser("POST", "/api/tasks", {
    prompt: "Create a note", mode: "workspace", allowExternal: true, grant: true,
  });
  assert.equal(created.status, 201);
  const run = app.worker.tick();
  await runReady.promise;
  const path = "/api/tasks/" + created.data.taskId;
  const steer = app.browser("POST", path + "/steer", { prompt: privateText, allowExternal: true });
  try {
    await Promise.race([submitted.promise, steer.then(response => assert.fail("Steering ended before submission with HTTP " + response.status))]);
    await run;
    const source = (await app.browser("GET", path)).data;
    assert.equal(source.result.verified, true);
    assert.equal(source.timeline.some(event => event.kind === "steering-requested"), true);
    assert.equal(source.timeline.some(event => event.kind === "steered"), false);
    assert.equal(JSON.stringify(source.timeline).includes(privateText), false);
    assert.equal((await app.browser("POST", path + "/feedback", { workflowName: "Private replay" })).status, 400);
    assert.equal((await app.browser("POST", path + "/feedback", { correction: "Use one heading per note." })).status, 200);
    assert.equal((await app.browser("POST", "/api/learning/review", {})).data.entriesCreated, 1);
    assert.deepEqual((await app.browser("GET", "/api/learning")).data.workflows, []);
  } finally {
    ack.resolve();
    plan.resolve({ text: "{}" });
    await run;
    assert.equal((await steer).status, 200);
  }
});

test("a dashboard file move uses one explicit local action and reports the selected paths", async t => {
  const app = await routes(t);
  const workspacePath = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-move-handler-")));
  t.after(() => rmSync(workspacePath, { recursive: true, force: true }));
  mkdirSync(join(workspacePath, "Archive"));
  const move = { source: "note.txt", destination: "Archive/note.txt" };
  writeFileSync(join(workspacePath, move.source), "Dashboard fixture\n");
  const body = { prompt: "Organize one note", mode: "organize", workspacePath, move };
  assert.equal((await app.browser("POST", "/api/tasks", { ...body, runner: "business", allowExternal: true, grant: true })).status, 400);
  const queued = await app.browser("POST", "/api/tasks", body);
  assert.equal(queued.status, 201);
  await app.worker.tick();
  assert.equal((await app.browser("GET", "/api/tasks/" + queued.data.taskId)).data.reason, "scope_required");
  assert.equal(readFileSync(join(workspacePath, move.source), "utf8"), "Dashboard fixture\n");

  const granted = await app.browser("POST", "/api/tasks", { ...body, grant: true });
  await app.worker.tick();
  const task = (await app.browser("GET", "/api/tasks/" + granted.data.taskId)).data;
  assert.equal(task.runner, "local");
  assert.deepEqual(task.move, move);
  assert.equal(task.grant.kind, "file-move");
  assert.equal(task.result.verified, true);
  assert.deepEqual(task.result.files, []);
  assert.equal(readFileSync(join(workspacePath, move.destination), "utf8"), "Dashboard fixture\n");
});

test("the dashboard approval pins the source before a queued file move is claimed", async t => {
  const app = await routes(t);
  const workspacePath = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-move-admission-")));
  t.after(() => rmSync(workspacePath, { recursive: true, force: true }));
  const move = { source: "note.txt", destination: "reviewed-note.txt" };
  const source = join(workspacePath, move.source);
  writeFileSync(source, "Before approval\n");
  const added = await app.browser("POST", "/api/tasks", { prompt: "Move the fixture note", mode: "organize", workspacePath, move, grant: true });
  assert.equal(added.status, 201);
  writeFileSync(source, "Edited after approval\n");
  await app.worker.tick();
  const task = (await app.browser("GET", "/api/tasks/" + added.data.taskId)).data;
  assert.equal(task.state, "blocked");
  assert.match(task.result.text, /source differs/i);
  assert.equal(readFileSync(source, "utf8"), "Edited after approval\n");
  assert.throws(() => readFileSync(join(workspacePath, move.destination)), { code: "ENOENT" });
});

test("authenticated v1 handoff keeps an idempotent receipt and writes into its own workspace", async t => {
  const app = await routes(t);
  const envelope = { source: "reelmind", spec: spec() };
  const deliver = body => app.send("POST", "/tasks", body, { authorization: "Bearer " + token });
  assert.equal((await app.send("POST", "/tasks", envelope)).status, 401);
  const first = await deliver(envelope);
  assert.equal(first.status, 201);
  const duplicate = await deliver(envelope);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(first.data, duplicate.data);
  const changed = { ...envelope, spec: { ...envelope.spec, notice: "Different notice" } };
  assert.equal((await deliver(changed)).status, 409);
  await app.worker.tick();
  const path = "/api/tasks/" + first.data.taskId;
  const task = (await app.browser("GET", path)).data;
  assert.equal(task.grant.scope, "Isolated ReelMind workspace");
  assert.equal(task.result.verified, true);
  const file = await app.browser("GET", path + "/file?name=handoff.md");
  assert.equal(file.raw, "# Checked note\n");
  assert.equal(file.raw, readFileSync(join(task.result.workspace, "handoff.md"), "utf8"));
  const pinned = await app.browser("GET", path + "/brief");
  assert.deepEqual(pinned.data, envelope.spec);
  assert.equal(app.store.list().tasks.length, 1);
});

test("an approved mixed brief verifies independent literal files and retains unresolved requirements", async t => {
  const app = await routes(t);
  const brief = spec();
  const base = brief.steps[0];
  brief.verification = ["Review the note with its author."];
  brief.steps = [
    { ...base, expectedOutput: "A note ready for review", verify: "Confirm the note’s wording" },
    { ...base, id: "step-2", dependsOn: ["step-1"], files: [{ action: "create", path: "dependent.txt", content: "Depends on the reviewed note." }] },
    { ...base, id: "step-3", files: [{ action: "create", path: "fixture.mjs", content: "export const title = 'Fixture';\n" }] },
    { ...base, id: "step-4", commands: [{ run: "node fixture.mjs", where: "shell" }], files: [{ action: "create", path: "command-step.txt", content: "Action held for review." }] },
    { ...base, id: "step-5", files: [{ action: "create", path: "folder/../escape.txt", content: "Reject this traversal." }] },
    { ...base, id: "step-6", files: [{ action: "create", path: "invalid.json", content: "invalid" }] },
    { ...base, id: "step-7", dependsOn: ["step-6"], files: [{ action: "create", path: "failed-check-dependent.txt", content: "Requires checked JSON." }] },
    { ...base, id: "step-8", files: [{ action: "create", path: "folder/notes/nested.txt", content: "Keep this relative path exactly." }] },
  ];
  const reply = await app.send("POST", "/tasks", { source: "reelmind", spec: brief }, { authorization: "Bearer " + token });
  assert.equal(reply.status, 201);
  await app.worker.tick();
  const path = "/api/tasks/" + reply.data.taskId;
  const task = (await app.browser("GET", path)).data;
  assert.equal(task.reason, "brief_review_required");
  assert.equal(task.state, "blocked");
  assert.equal(task.result.verified, false);
  assert.deepEqual(task.result.files, ["handoff.md", "fixture.mjs", "folder/notes/nested.txt"]);
  assert.equal(task.result.checks.some(check => check.name.includes("JavaScript syntax") && check.passed), true);
  assert.deepEqual(task.result.pending.map(item => item.split(" · ").at(0)), [
    "step-1", "step-2", "step-4", "step-5", "step-6", "step-7", "Review the brief’s requested verification against the saved artifacts.",
  ]);
  assert.deepEqual(task.result.reviewable, ["step-1"]);
  assert.deepEqual((await app.browser("GET", path + "/brief")).data, brief);
  assert.equal((await app.browser("GET", path + "/file?name=fixture.mjs")).raw, brief.steps[2].files[0].content);
  const nested = "folder/notes/nested.txt";
  const download = await app.browser("GET", path + "/file?name=" + encodeURIComponent(nested));
  assert.equal(download.headers["Content-Disposition"], 'attachment; filename="nested.txt"');
  assert.equal(download.raw, brief.steps[7].files[0].content);
  assert.equal(readFileSync(join(task.result.workspace, nested), "utf8"), download.raw);
  assert.equal((await app.browser("GET", path + "/file?name=nested.txt")).status, 404);
  for (const name of ["dependent.txt", "command-step.txt", "nested.txt", "escape.txt", "invalid.json", "failed-check-dependent.txt"]) {
    assert.throws(() => readFileSync(join(task.result.workspace, name)), { code: "ENOENT" });
  }
});

test("a ReelMind brief cannot create output through a preexisting linked or shared folder", async t => {
  const app = await routes(t);
  const brief = spec();
  brief.steps[0].files = [{ action: "create", path: "Exports/Notes/receipt.md", content: "# Fixture receipt\n" }];
  const added = await app.send("POST", "/tasks", { source: "reelmind", spec: brief }, { authorization: "Bearer " + token });
  assert.equal(added.status, 201);
  const outside = join(app.dataDir, "outside");
  const workspace = join(app.dataDir, "workspaces", added.data.taskId);
  mkdirSync(outside);
  mkdirSync(workspace, { mode: 0o700, recursive: true });
  symlinkSync(outside, join(workspace, "Exports"), "dir");
  await app.worker.tick();
  const task = app.store.detail(added.data.taskId);
  assert.equal(task.reason, "brief_review_required");
  assert.match(task.result.pending.join(" "), /location or identity/);
  assert.deepEqual(task.result.artifacts, []);
  assert.deepEqual(readdirSync(outside), []);
  assert.deepEqual(readdirSync(workspace), ["Exports"]);

  brief.reel.reportVersion++;
  const second = await app.send("POST", "/tasks", { source: "reelmind", spec: brief }, { authorization: "Bearer " + token });
  assert.equal(second.status, 201);
  const shared = join(app.dataDir, "workspaces", second.data.taskId, "Exports");
  mkdirSync(join(app.dataDir, "workspaces", second.data.taskId), { mode: 0o700 });
  mkdirSync(shared, { mode: 0o755 });
  chmodSync(shared, 0o755); // Keep the folder group- and world-readable under any process umask.
  await app.worker.tick();
  const sharedTask = app.store.detail(second.data.taskId);
  assert.equal(sharedTask.reason, "brief_review_required");
  assert.deepEqual(sharedTask.result.artifacts, []);
  assert.deepEqual(readdirSync(shared), []);
});

test("missing-review prerequisites hold all ReelMind filesystem effects", async t => {
  const app = await routes(t);
  const brief = spec();
  brief.prerequisites = [{ kind: "account", name: "Fixture service", version: null, detail: "Requires account selection.", source: ["caption"] }];
  const reply = await app.send("POST", "/tasks", { source: "reelmind", spec: brief }, { authorization: "Bearer " + token });
  assert.equal(reply.status, 201);
  await app.worker.tick();
  const task = app.store.detail(reply.data.taskId);
  assert.equal(task.state, "blocked");
  assert.deepEqual(task.result.changes, []);
  assert.deepEqual(task.result.artifacts, []);
  assert.deepEqual(task.result.pending, ["Confirm the brief’s prerequisites."]);
});

test("confirming checked outputs resumes only the corresponding pinned brief", async t => {
  const app = await routes(t);
  const brief = spec();
  const base = brief.steps[0];
  base.files[0].path = "Exports/Notes/handoff.md";
  brief.steps = [
    { ...base, verify: "Confirm the exported note before continuing." },
    { ...base, id: "step-2", dependsOn: [base.id], files: [{ action: "create", path: "summary.txt", content: "Follow-up summary" }] },
  ];
  brief.verification = ["Compare both completed artifacts to the source."];
  const reply = await app.send("POST", "/tasks", { source: "reelmind", spec: brief }, { authorization: "Bearer " + token });
  await app.worker.tick();
  const path = "/api/tasks/" + reply.data.taskId;
  const confirm = (check, verified = true, headers) => app.browser("POST", path + "/brief-check", { check, verified }, headers);
  const offered = (await app.browser("GET", path)).data;
  assert.equal(offered.report.version, brief.reel.reportVersion);
  assert.deepEqual(offered.briefReview, [{ id: "step-1", requirements: [brief.steps[0].verify] }]);
  assert.equal((await confirm("brief-verification")).status, 409);
  assert.equal((await confirm("step-1", false)).status, 400);
  assert.equal((await confirm("step-1", true, { origin: "https://untrusted.invalid" })).status, 403);
  assert.equal((await confirm("step-1")).status, 200);
  assert.equal((await confirm("step-1")).status, 409);
  await app.worker.tick();
  let task = (await app.browser("GET", path)).data;
  assert.equal(task.state, "blocked");
  assert.deepEqual(task.result.files, ["Exports/Notes/handoff.md", "summary.txt"]);
  assert.deepEqual(task.result.reviewable, ["brief-verification"]);
  assert.deepEqual(task.briefReview, [{ id: "brief-verification", requirements: brief.verification }]);
  assert.equal((await confirm("brief-verification")).status, 200);
  await app.worker.tick();
  task = (await app.browser("GET", path)).data;
  assert.equal(task.state, "completed");
  assert.equal(task.result.verified, true);
  assert.ok(task.result.changes.some(change => change.path === "Exports/Notes/handoff.md" && change.action === "verified existing"));
  assert.equal(task.result.checks.filter(check => check.name.endsWith("confirmed by you")).length, 2);
  assert.deepEqual(task.timeline.filter(event => event.kind === "brief-check-confirmed").map(event => event.check), ["step-1", "brief-verification"]);
  assert.deepEqual((await app.browser("GET", path + "/brief")).data, brief);
  assert.equal(app.store.list().tasks.length, 1);
});

test("revocation in either confirmation order preserves prior artifacts and prevents follow-up writes", async t => {
  const app = await routes(t);
  const brief = spec();
  const base = brief.steps[0];
  brief.steps = [
    { ...base, expectedOutput: "The approved note" },
    { ...base, id: "step-2", dependsOn: [base.id], files: [{ action: "create", path: "followup.txt", content: "Follow-up note" }] },
  ];
  for (const acknowledgeFirst of [false, true]) {
    const reply = await app.send("POST", "/tasks", { source: "reelmind", spec: brief }, { authorization: "Bearer " + token });
    assert.equal(reply.status, 201);
    await app.worker.tick();
    const path = "/api/tasks/" + reply.data.taskId;
    const confirm = () => app.browser("POST", path + "/brief-check", { check: "step-1", verified: true });
    if (acknowledgeFirst) assert.equal((await confirm()).status, 200);
    assert.equal((await app.browser("POST", path + "/revoke", {})).status, 200);
    assert.equal((await confirm()).status, 409);
    await app.worker.tick();
    const task = (await app.browser("GET", path)).data;
    assert.equal(task.reason, "grant_revoked");
    assert.equal(task.result.verified, false);
    assert.deepEqual(task.result.files, ["handoff.md"]);
    assert.equal(task.result.reviewable, undefined);
    assert.deepEqual(task.briefReview, []);
    assert.throws(() => readFileSync(join(task.result.workspace, "followup.txt")), { code: "ENOENT" });
    assert.equal((await app.browser("GET", path + "/file?name=handoff.md")).raw, base.files[0].content);
    brief.reel.reportVersion++;
  }
});
