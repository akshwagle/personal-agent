import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer as createProxy } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { createGitHubHttpsTransfer, createGitHubIsolatedTransfer, pinGitHubTransferFixture } from "../src/github-isolated-transfer.js";
import { pinGitReviewRepository, prepareGitHubPrReview } from "../src/github-pr-review.js";
import { createGitHubBranchPublisher, githubBranchReviewDigest } from "../src/github-branch-publisher.js";
import { createGitHubBranchTransport } from "../src/github-branch-transport.js";

const ref = "refs/heads/approved/fixture";
const token = "ghs_test_fixture_12345678901234";

function git(path, ...args) {
  const result = spawnSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd: path, encoding: "utf8", timeout: 6000,
    env: { PATH: "/usr/bin:/bin", LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file" },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trimEnd();
}

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-git-isolated-fixture-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "working checkout");
  const dataDir = join(root, "agent-data");
  const remote = join(root, "exact target.git");
  const separate = join(root, "unrelated.git");
  mkdirSync(cwd, { mode: 0o700 });
  for (const path of [remote, separate]) {
    mkdirSync(path, { mode: 0o700 });
    git(path, "init", "--bare", "--template=");
  }
  git(cwd, "init", "--initial-branch=main", "--template=");
  const file = join(cwd, "reviewed.txt");
  writeFileSync(file, "Base fixture.\n");
  git(cwd, "add", "reviewed.txt");
  git(cwd, "commit", "-m", "Base commit");
  const base = git(cwd, "rev-parse", "HEAD");
  git(cwd, "push", "--", remote, `${base}:refs/heads/main`);
  writeFileSync(file, "Approved commit.\n");
  git(cwd, "add", "reviewed.txt");
  git(cwd, "commit", "-m", "Approved commit");
  const sha = git(cwd, "rev-parse", "HEAD");
  git(cwd, "tag", "unasked-tag", sha);
  git(cwd, "switch", "-c", "unasked-branch");
  const unasked = join(cwd, "unasked.txt");
  writeFileSync(unasked, "A different committed file.\n");
  git(cwd, "add", "unasked.txt");
  git(cwd, "commit", "-m", "Unasked commit");
  const unrelatedSha = git(cwd, "rev-parse", "HEAD");
  writeFileSync(file, "Staged local material.\n");
  git(cwd, "add", "reviewed.txt");
  writeFileSync(file, "Unstaged local material.\n");
  writeFileSync(join(cwd, "untracked.txt"), "Untracked local material.\n");

  const repository = pinGitReviewRepository({ path: cwd, dataDir });
  const destination = pinGitHubTransferFixture({ root, path: remote });
  const transfer = createGitHubIsolatedTransfer({ dataDir, destination });
  const scope = { repository, destination, sha, ref, expectedSha: null };
  const request = { repository, sha, ref, expectedSha: null, authorize(value) { assert.deepEqual(value, scope); return true; } };
  function assertCleaned() {
    assert.equal(readdirSync(root).some(name => name.startsWith("agent-git-transfer-")), false);
  }
  return { root, dataDir, cwd, remote, separate, file, base, sha, unrelatedSha, destination, request, transfer, assertCleaned };
}

test("HTTPS publication hands the approved reachable objects and token to only one isolated Git push", async t => {
  const f = fixture(t);
  const now = 1_790_000_000_000;
  const owner = "fixture-owner";
  const repo = "fixture-repo";
  const repositoryId = 127;
  const credential = { scope: { owner, repo, repositoryId }, actor: { type: "github-app" },
    expiresAt: now + 120_000, permissions: { contents: "write" } };
  Object.defineProperty(credential, "token", { value: token });
  const calls = [];
  let keepGrant = true;
  let acknowledge = true;
  const transfer = createGitHubHttpsTransfer({ dataDir: f.dataDir, now: () => now, launch(program, args, options) {
    calls.push("launch");
    assert.equal(program, "/usr/bin/git");
    assert.equal(options.detached, true);
    assert.ok(!JSON.stringify([args, options]).includes(token));
    assert.equal(options.env.GIT_ALLOW_PROTOCOL, "https");
    assert.equal(options.env.NETRC, "/dev/null");
    assert.equal(options.env.GIT_CONFIG_GLOBAL, "/dev/null");
    for (const flag of ["http.proactiveAuth=basic", "http.maxRetries=0", "http.followRedirects=false", "--force-with-lease=" + ref + ":"]) {
      assert.ok(args.includes(flag), flag);
    }
    assert.deepEqual(args.slice(-3), ["--", "https://x-access-token@github.com/fixture-owner/fixture-repo.git", f.sha + ":" + ref]);
    assert.equal(git(options.cwd, "--git-dir=" + options.cwd, "show", f.sha + ":reviewed.txt"), "Approved commit.");
    assert.ok(!git(options.cwd, "--git-dir=" + options.cwd, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").includes(f.unrelatedSha));
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdio = [null, child.stdout, child.stderr, new Writable({ write(chunk, encoding, done) {
      assert.ok(chunk.equals(Buffer.from(token)));
      done();
    }, final(done) {
      if (acknowledge) child.stdout.end("*\t" + f.sha + ":" + ref + "\t[new branch]\n");
      child.stderr.end("Fixture private diagnostics");
      setImmediate(() => child.emit("close", acknowledge ? 0 : 1));
      done();
    } })];
    return child;
  } });
  const request = { owner, repo, repositoryId, repository: f.request.repository, sha: f.sha, ref, credential, authorize: () => keepGrant,
    verifyBeforePush: async () => { calls.push("verify"); return true; }, begin() { calls.push("begin"); return true; } };
  const snapshot = () => ({ refs: git(f.cwd, "show-ref"), state: git(f.cwd, "status", "--porcelain=v1"),
    index: readFileSync(join(f.cwd, ".git", "index")), checkedFile: readFileSync(f.file) });
  const before = snapshot();
  assert.deepEqual(await transfer(request), { created: true, sha: f.sha, ref });
  assert.deepEqual(calls, ["verify", "begin", "launch"]);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(readdirSync(f.dataDir), []);

  calls.length = 0;
  await assert.rejects(transfer({ ...request, repositoryId: 128 }), { code: "github_transfer_scope" });
  await assert.rejects(transfer({ ...request, begin: async () => true }), { code: "github_transfer_scope" });
  await assert.rejects(transfer({ ...request, verifyBeforePush: async () => { keepGrant = false; return true; } }), { code: "github_transfer_scope" });
  assert.deepEqual(calls, ["verify"]);
  assert.deepEqual(readdirSync(f.dataDir), []);

  keepGrant = true;
  acknowledge = false;
  await assert.rejects(transfer(request), { code: "github_transfer_unknown" });
  assert.deepEqual(calls.slice(-3), ["verify", "begin", "launch"]);
  assert.deepEqual(readdirSync(f.dataDir), []);
});

test("the real Git HTTPS helper authenticates and creates only the approved branch on a loopback Git server", { timeout: 12_000 }, async t => {
  const f = fixture(t);
  const key = join(f.root, "fixture.key");
  const cert = join(f.root, "fixture.crt");
  const config = join(f.root, "fixture-cert.conf");
  writeFileSync(config, "[req]\ndistinguished_name=subject\nx509_extensions=extensions\n[subject]\n[extensions]\nsubjectAltName=DNS:github.com\n");
  execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=github.com", "-config", config, "-keyout", key, "-out", cert], { stdio: "ignore" });

  const requests = [];
  const connections = [];
  const sockets = new Set();
  const authorization = "Basic " + Buffer.from("x-access-token:" + token).toString("base64");
  const info = "/fixture-owner/fixture-repo.git/info/refs?service=git-receive-pack";
  const receive = "/fixture-owner/fixture-repo.git/git-receive-pack";
  const https = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (request, response) => {
    const match = request.headers.authorization === authorization;
    requests.push({ path: request.url, match });
    if (!match) return response.writeHead(403).end();
    if (!(request.method === "GET" && request.url === info) && !(request.method === "POST" && request.url === receive)) {
      return response.writeHead(404).end();
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = Buffer.concat(chunks);
    const describing = request.url === info;
    const backend = spawnSync("/usr/bin/git", ["http-backend"], { cwd: f.root, input, timeout: 4000, maxBuffer: 100_000,
      env: { PATH: "/usr/bin:/bin", LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: f.root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: "/" + basename(f.remote) + (describing ? "/info/refs" : "/git-receive-pack"),
        QUERY_STRING: describing ? "service=git-receive-pack" : "", REMOTE_USER: "x-access-token", REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"] || "", CONTENT_LENGTH: String(input.length) } });
    const data = backend.stdout;
    const split = data?.indexOf("\r\n\r\n") ?? -1;
    if (backend.status !== 0 || split < 0) return response.writeHead(500).end();
    const headers = Object.fromEntries(data.toString("ascii", 0, split).split("\r\n").flatMap(row => {
      const index = row.indexOf(":");
      return index > 0 ? [[row.slice(0, index).toLowerCase(), row.slice(index + 1).trim()]] : [];
    }));
    const status = Number.parseInt(headers.status || "200", 10);
    delete headers.status;
    response.writeHead(status, headers);
    response.end(data.subarray(split + 4));
  });
  const proxy = createProxy((_request, response) => response.writeHead(405).end());
  proxy.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  proxy.on("connect", (request, socket, head) => {
    connections.push(request.url);
    if (request.url !== "github.com:443") return socket.destroy();
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    https.emit("connection", socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => proxy.close(resolve));
  });
  const target = { owner: "fixture-owner", repo: "fixture-repo", repositoryId: 127, visibility: "private" };
  const transfer = createGitHubHttpsTransfer({ dataDir: f.dataDir, launch(program, args, options) {
    // All "github.com" traffic terminates here. Address resolution also stays on
    // loopback if an implementation ignores the fixture's explicit proxy.
    const position = args.indexOf("push");
    const proxyAddress = "http://127.0.0.1:" + proxy.address().port;
    const localOnly = ["-c", "http.proxy=" + proxyAddress, "-c", "http.sslCAInfo=" + cert,
      "-c", "http.curloptResolve=github.com:443:127.0.0.1"];
    return spawn(program, [...args.slice(0, position), ...localOnly, ...args.slice(position)], options);
  } });
  git(f.cwd, "config", "remote.origin.url", "https://github.com/fixture-owner/fixture-repo.git");
  git(f.cwd, "update-ref", "refs/heads/main", f.base);
  git(f.cwd, "update-ref", "refs/heads/review/ready", f.sha);
  const reviewRequest = { repository: f.request.repository, owner: target.owner, repo: target.repo, issueNumber: 2,
    base: "main", baseSha: f.base, head: "review/ready", headSha: f.sha, title: "Review exact checked file", body: "Fixture.",
    checks: [{ path: "reviewed.txt", kind: "contains", expected: "Approved commit." }] };
  const review = await prepareGitHubPrReview({ ...reviewRequest, dataDir: f.dataDir, authorize: () => true, requireSingleCommit: true });
  const app = { bindingId: "a".repeat(48), appId: 100, installationId: 200, appSlug: "fixture-app" };
  const readBinding = { ...target, bindingId: "b".repeat(48), login: "fixture-user", userId: 300 };
  const appScope = { kind: "github-app-branch-publish", ...target, ...app };
  const transport = createGitHubBranchTransport({ transfer, readCredential: () => ({ ...readBinding, token: "github_pat_" + "s".repeat(40) }),
    appAccount: { status: () => appScope, async mint(id, { authorize }) {
      assert.equal(id, app.bindingId);
      assert.ok(authorize(appScope));
      return { scope: appScope, token, actor: { type: "github-app" }, expiresAt: Date.now() + 120_000, permissions: { contents: "write" } };
    } }, async fetcher(url, request) {
      assert.equal(url.origin, "https://api.github.com");
      if (url.pathname === "/user") return Response.json({ id: readBinding.userId, login: readBinding.login });
      const query = JSON.parse(request.body);
      const requested = query.variables.ref;
      assert.equal([ref, "refs/heads/main"].includes(requested), true);
      const [match] = git(f.remote, "show-ref").split("\n").filter(line => line.endsWith(" " + requested));
      const observed = match ? { prefix: "refs/heads/", name: requested.slice(11),
        target: { __typename: "Commit", oid: match.split(" ")[0] } } : null;
      return Response.json({ data: { viewer: { login: readBinding.login }, repository: { fullDatabaseId: target.repositoryId,
        nameWithOwner: "fixture-owner/fixture-repo", visibility: "PRIVATE", ref: observed } } });
    },
  });
  const approvalId = "c".repeat(48);
  const grant = { ...readBinding, app, kind: "github-branch-publish", approvalId, branch: ref.slice(11),
    reviewRequest, reviewSha256: githubBranchReviewDigest(review) };
  const publisher = createGitHubBranchPublisher({ dataDir: f.dataDir, transport, readGrant: id => id === approvalId ? grant : null });
  let dispatches = 0;
  const published = await publisher.publish({ approvalId, begin(plan) {
    assert.deepEqual(plan.app, app);
    assert.equal(git(f.remote, "show-ref"), f.base + " refs/heads/main");
    return ++dispatches === 1;
  } });
  assert.equal(published.status, "published");
  assert.deepEqual(published.actor, { type: "github-app", appId: 100, appSlug: "fixture-app", installationId: 200 });
  assert.equal(published.reviewedCompareUrl, "https://github.com/fixture-owner/fixture-repo/compare/" + f.base + "..." + f.sha);
  assert.equal((await publisher.reconcile({ approvalId })).status, "observed");
  assert.equal(dispatches, 1);
  assert.ok(connections.length >= 1 && connections.every(host => host === "github.com:443"));
  assert.deepEqual(requests, [{ path: info, match: true }, { path: receive, match: true }]);
  assert.equal(git(f.remote, "show-ref"), f.sha + " " + ref + "\n" + f.base + " refs/heads/main");
  assert.equal(git(f.remote, "show", ref + ":reviewed.txt"), "Approved commit.");
});

test("transfer stages exact reachable objects without checkout config, hooks or other refs", async t => {
  const f = fixture(t);
  const hooks = join(f.root, "checkout-hooks");
  mkdirSync(hooks, { mode: 0o700 });
  const hit = join(f.root, "unexpected-hook");
  writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\nprintf invoked > '" + hit + "'\nexit 1\n", { mode: 0o700 });
  git(f.cwd, "config", "core.hooksPath", hooks);
  git(f.cwd, "config", "remote.origin.url", f.separate);
  git(f.cwd, "config", "remote.origin.mirror", "true");
  git(f.cwd, "config", `url.${f.separate}.insteadOf`, f.remote);
  git(f.cwd, "gc", "--quiet");
  const checkout = () => ({ refs: git(f.cwd, "show-ref"), config: readFileSync(join(f.cwd, ".git", "config")),
    index: readFileSync(join(f.cwd, ".git", "index")), file: readFileSync(f.file), untracked: readFileSync(join(f.cwd, "untracked.txt")) });
  const before = checkout();
  assert.deepEqual(await f.transfer.transfer(f.request), { created: true, ref, sha: f.sha });
  assert.equal(git(f.remote, "show-ref"), `${f.sha} ${ref}\n${f.base} refs/heads/main`);
  assert.equal(git(f.remote, "show", `${ref}:reviewed.txt`), "Approved commit.");
  assert.equal(git(f.remote, "rev-list", "--all").split("\n").includes(f.unrelatedSha), false);
  assert.equal(git(f.remote, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n").includes(f.unrelatedSha), false);
  assert.equal(git(f.separate, "for-each-ref"), "");
  assert.equal(existsSync(hit), false);
  assert.deepEqual(checkout(), before);
  f.assertCleaned();
});

test("transfer refuses unauthorized scope and nonlocal or changed fixture destinations", async t => {
  const f = fixture(t);
  for (const action of [{ ref: "refs/tags/fixture" }, { sha: "HEAD" }, { expectedSha: f.base }, { authorize: () => false }, { authorize: async () => true }]) {
    await assert.rejects(async () => f.transfer.transfer({ ...f.request, ...action }), { code: "github_transfer_scope" });
  }
  await assert.rejects(async () => f.transfer.transfer({ ...f.request, signal: AbortSignal.abort() }), { code: "github_transfer_cancelled" });
  assert.throws(() => createGitHubIsolatedTransfer({ dataDir: f.dataDir, destination: { ...f.destination, path: "https://github.com/fixture/repo" } }),
    { code: "github_transfer_destination" });
  chmodSync(f.remote, 0o755);
  await assert.rejects(async () => f.transfer.transfer(f.request), { code: "github_transfer_destination" });
  chmodSync(f.remote, 0o700);
  assert.equal(git(f.remote, "show-ref"), `${f.base} refs/heads/main`);
  const worktree = join(f.root, "non-bare target.git");
  mkdirSync(worktree, { mode: 0o700 });
  git(worktree, "init", "--template=");
  const destination = pinGitHubTransferFixture({ root: f.root, path: worktree });
  const other = createGitHubIsolatedTransfer({ dataDir: f.dataDir, destination });
  await assert.rejects(async () => other.transfer({ ...f.request, authorize: () => true }), { code: "github_transfer_destination" });
  f.assertCleaned();
});

test("a preexisting branch or a ref created after lookup cannot be overwritten", async t => {
  const f = fixture(t);
  let checks = 0;
  await assert.rejects(async () => f.transfer.transfer({ ...f.request, authorize() {
    if (++checks === 3) git(f.remote, "update-ref", ref, f.base);
    return true;
  } }), { code: "github_transfer_unknown" });
  assert.equal(git(f.remote, "rev-parse", ref), f.base);
  await assert.rejects(async () => f.transfer.transfer(f.request), { code: "github_transfer_conflict" });
  assert.equal(git(f.remote, "rev-parse", ref), f.base);
  f.assertCleaned();
});

test("transfer rejects an external object link, loose-store drift, and excessive object input", async t => {
  const f = fixture(t);
  const objects = join(f.cwd, ".git", "objects");
  const approved = join(objects, f.sha.slice(0, 2), f.sha.slice(2));
  const outside = join(f.root, "outside-object");
  renameSync(approved, outside);
  symlinkSync(outside, approved);
  await assert.rejects(async () => f.transfer.transfer(f.request), { code: "github_transfer_source" });
  rmSync(approved);
  renameSync(outside, approved);

  const alternates = join(objects, "info", "alternates");
  writeFileSync(alternates, f.separate + "\n");
  await assert.rejects(async () => f.transfer.transfer(f.request), { code: "github_transfer_source" });
  rmSync(alternates);

  const oversized = join(objects, f.sha.slice(0, 2), "a".repeat(38));
  writeFileSync(oversized, "", { flag: "wx" });
  truncateSync(oversized, 32 * 1024 * 1024 + 1);
  await assert.rejects(async () => f.transfer.transfer(f.request), { code: "github_transfer_source" });
  f.assertCleaned();
  assert.equal(git(f.remote, "show-ref"), `${f.base} refs/heads/main`);
});

test("transfer bounds expanded objects even when they fit in the copied object store", async t => {
  const f = fixture(t);
  writeFileSync(f.file, Buffer.alloc(16 * 1024 * 1024 + 1, 65));
  git(f.cwd, "add", "reviewed.txt");
  git(f.cwd, "commit", "-m", "Large compressed fixture");
  const sha = git(f.cwd, "rev-parse", "HEAD");
  await assert.rejects(async () => f.transfer.transfer({ ...f.request, sha, authorize: () => true }), { code: "github_transfer_source" });
  assert.equal(git(f.remote, "show-ref"), `${f.base} refs/heads/main`);
  f.assertCleaned();
});
