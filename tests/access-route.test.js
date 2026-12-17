import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAccessPolicy } from "../src/access-policy.js";
import { createConnections } from "../src/connections.js";
import { randomUUID } from "node:crypto";
import { createFolderReader } from "../src/folder-reader.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const TOKEN = "b".repeat(64);

const host = "127.0.0.1:4100";
const origin = "http://" + host;
const gmailBinding = "a".repeat(48);
const driveBinding = "d".repeat(48);

async function start(t, appConnections) {
  const store = createStore(":memory:");
  const data = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-access-")));
  const access = createAccessPolicy({ store });
  const rows = [{ id: "gmail", name: "Gmail", state: "connected", bindingId: gmailBinding, requiresRange: true },
    { id: "drive", name: "Drive", state: "connected", bindingId: driveBinding, requiresQuery: true }];
  const connections = appConnections ?? { status: () => rows,
    approve: input => ({ input, grant: { kind: "connection-read", scope: "Fixture Gmail" } }) };
  const sourceReads = { access, home: data, folderReader: createFolderReader({ access }) };
  const worker = createWorker(store, () => assert.fail("A standing read must stay on the Mac."), { sourceReads, connections });
  const server = createAgentServer({ store, worker, token: TOKEN, dataDir: data, access, sourceReads, connections,
    inventory: async () => ({ apps: ["Messages", "HDFC Bank"] }) });
  server.address = () => ({ port: 4100 });
  const [handler] = server.listeners("request");
  t.after(() => { store.close(); rmSync(data, { recursive: true, force: true }); });
  const send = async (method, url, body, headers = {}) => {
    const content = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const request = Object.assign(Readable.from(content), { method, url, headers: { host, ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) } });
    const response = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end(raw) { this.raw = String(raw); } };
    await handler(request, response);
    return { status: response.status, body: JSON.parse(response.raw) };
  };
  const cookie = await (async () => {
    const request = Object.assign(Readable.from([]), { method: "GET", url: "/", headers: { host } });
    const response = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end() {} };
    await handler(request, response);
    return response.headers["Set-Cookie"].split(";")[0];
  })();
  return Object.assign((method, url, body) => send(method, url, body, { cookie, origin }), { data, store, worker });
}

test("the owner grants one standing Slack channel and GitHub repository, and the worker rechecks before reads", async t => {
  const githubBinding = "e".repeat(48);
  const slackBinding = "f".repeat(48);
  const teamId = "T111111";
  const channelId = "C111111";
  const repositoryId = 112233;
  const slackAccount = { status: "connected", bindingId: slackBinding, teamId, workspaceLabel: "fixture.slack.com", allChannels: true };
  const requests = [];
  const github = { status: () => ({ status: "connected", bindingId: githubBinding, owner: "fixture", allRepositories: true }),
    async resolveStandingRepository({ owner, repo }) { return { owner, repo, repositoryId }; },
    async read({ owner, repo, standingRepositoryId }) {
      assert.equal(standingRepositoryId, repositoryId);
      requests.push(`${owner}/${repo}`);
      return { repository: { owner, repo }, issues: [{ number: 43, title: "A fixture issue" }] };
    } };
  const slack = { list: () => [slackAccount], status: () => slackAccount,
    async resolveStandingChannel({ teamId, channelId }) { return { teamId, channelId }; },
    async read(input) {
      requests.push(input.channelId);
      assert.equal(Date.parse(input.timeMax) - Date.parse(input.timeMin), 86_400_000);
      return { messages: [{ ts: "1760000000.000001", text: "Fixture exact channel" }] };
    } };
  const call = await start(t, createConnections({ github, slack }));
  const grant = (source, bindingId, query) => call("POST", "/api/standing-access", { op: "grant-read", source, bindingId, query });
  const request = (service, query) => call("POST", "/api/commands/standing-read", { kind: "app-read", fields: { service, query },
    prompt: `Read ${query}`, requestId: randomUUID() });
  assert.equal((await grant("slack", slackBinding, "*")).status, 400);
  assert.equal((await grant("github", githubBinding, "fixture/docs")).status, 200);
  assert.equal((await grant("slack", slackBinding, channelId)).status, 200);
  assert.equal((await request("github", "fixture/another")).body.reviewRequired, true);
  assert.equal((await request("slack", "C222222")).body.reviewRequired, true);
  assert.equal((await request("github", "GitHub issues in fixture/docs #43")).body.reviewRequired, true);
  assert.deepEqual(requests, []);
  const slackTask = await request("slack", `Slack messages from ${channelId}`);
  const gitTask = await request("github", "GitHub issues in fixture/docs");
  assert.equal(gitTask.status, 201);
  assert.equal(slackTask.status, 201);
  for (let i = 0; i < 2; i++) await call.worker.tick();
  assert.deepEqual(requests.sort(), [channelId, "fixture/docs"].sort());
  assert.equal(call.store.detail(gitTask.body.taskId).result.verified, true);
  const revoked = await request("github", "fixture/docs");
  const response = await call("POST", "/api/standing-access", { op: "revoke-read", source: "github", bindingId: githubBinding,
    target: { owner: "fixture", repo: "docs", repositoryId } });
  assert.equal(response.status, 200);
  await call.worker.tick();
  assert.equal(call.store.detail(revoked.body.taskId).reason, "grant_revoked");
  assert.equal(requests.length, 2);
});

test("the owner can grant and revoke a standing read, and an unknown source is refused", async t => {
  const call = await start(t);
  assert.deepEqual((await call("GET", "/api/standing-access")).body.reads, []);
  assert.equal((await call("POST", "/api/standing-access", { op: "grant-read", source: "gmail", bindingId: driveBinding })).status, 409);
  const granted = await call("POST", "/api/standing-access", { op: "grant-read", source: "gmail", bindingId: gmailBinding });
  assert.deepEqual([granted.status, granted.body.reads], [200, ["gmail"]]);
  assert.equal(granted.body.bindings.find(row => row.source === "gmail").granted, true);
  assert.deepEqual((await call("POST", "/api/standing-access", { op: "revoke-read", source: "gmail", bindingId: driveBinding })).body.reads, ["gmail"]);
  assert.equal((await call("POST", "/api/standing-access", { op: "grant-read", source: "banking" })).status, 400);
  assert.deepEqual((await call("POST", "/api/standing-access", { op: "revoke-read", source: "gmail", bindingId: gmailBinding })).body.reads, []);
});

test("an exact standing request keeps the same receipt when its default read window changes", async t => {
  const call = await start(t);
  const request = { kind: "app-read", fields: { service: "gmail", query: "inbox" }, prompt: "check my Gmail", requestId: randomUUID() };
  assert.deepEqual((await call("POST", "/api/commands/standing-read", request)).body, { reviewRequired: true });
  await call("POST", "/api/standing-access", { op: "grant-read", source: "gmail", bindingId: gmailBinding });
  const first = await call("POST", "/api/commands/standing-read", request);
  assert.equal(first.status, 201);
  const replay = await call("POST", "/api/commands/standing-read", request);
  assert.deepEqual(replay, { status: 200, body: { taskId: first.body.taskId, created: false } });
  assert.equal((await call("POST", "/api/commands/standing-read", { ...request, prompt: "check Gmail differently" })).status, 409);
  assert.equal(call.store.list().tasks.length, 1);
});

test("folder data appears only in the checked local worker receipt", async t => {
  const call = await start(t);
  const folder = join(call.data, "Documents");
  mkdirSync(folder);
  writeFileSync(join(folder, "fixture-project.txt"), "fixture");
  const request = { kind: "folder-read", fields: { path: "Documents" }, prompt: "list my Documents", requestId: randomUUID() };
  assert.equal((await call("POST", "/api/commands/standing-read", request)).status, 403);
  await call("POST", "/api/standing-access", { op: "grant-root", path: folder });
  await call("POST", "/api/standing-access", { op: "grant-read", source: "files" });
  const queued = await call("POST", "/api/commands/standing-read", request);
  assert.equal(queued.status, 201);
  assert.deepEqual(Object.keys(queued.body).sort(), ["created", "taskId"]);
  await call.worker.tick();
  const receipt = await call("GET", `/api/tasks/${queued.body.taskId}`);
  assert.equal(receipt.body.state, "completed");
  assert.match(receipt.body.result.text, /fixture-project\.txt/);
  assert.equal(receipt.body.result.sourceRead.source, "files");
  assert.match(receipt.body.result.sourceRead.digest, /^[a-f0-9]{64}$/);

  const held = await call("POST", "/api/commands/standing-read", { ...request, requestId: randomUUID() });
  await call("POST", "/api/standing-access", { op: "revoke-root", path: folder });
  await call.worker.tick();
  const revoked = await call("GET", `/api/tasks/${held.body.taskId}`);
  assert.notEqual(revoked.body.state, "completed");
  assert.doesNotMatch(JSON.stringify(revoked.body.result), /fixture-project\.txt/);
});

test("a folder is granted only when it exists, and a bad operation is refused", async t => {
  const call = await start(t);
  assert.equal((await call("POST", "/api/standing-access", { op: "grant-root", path: "/definitely/not/here" })).status, 400);
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-root-")));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  assert.deepEqual((await call("POST", "/api/standing-access", { op: "grant-root", path: folder })).body.roots, [folder]);
  assert.equal((await call("POST", "/api/standing-access", { op: "delete-everything" })).status, 400);
});

test("the owner sees every app and can allow or block a sensitive category", async t => {
  const browser = await start(t);
  const first = await browser("GET", "/api/apps");
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.apps.map(app => [app.name, app.state]), [["Messages", "ready"], ["HDFC Bank", "allow-first"]]);
  const { terms } = first.body;
  assert.ok(terms.version && terms.text.length > 40);
  assert.equal((await browser("POST", "/api/apps", { op: "allow", category: "banking" })).status, 400);
  assert.equal((await browser("POST", "/api/apps", { op: "allow", category: "banking", acceptTerms: true, termsVersion: "old" })).status, 400);
  assert.equal((await browser("GET", "/api/apps")).body.allowed.length, 0);
  const allowed = await browser("POST", "/api/apps", { op: "allow", category: "banking", acceptTerms: true, termsVersion: terms.version });
  assert.equal(allowed.body.apps[1].state, "ready");
  assert.equal(browser.store.setting("apps:terms", [])[0].category, "banking");
  assert.equal(allowed.body.apps[1].moneyAlwaysAsks, true);
  assert.equal((await browser("POST", "/api/apps", { op: "block", category: "banking" })).body.apps[1].state, "allow-first");
  assert.equal((await browser("POST", "/api/apps", { op: "allow", category: "other" })).status, 400);
});

test("phone inventory identifies the active device without exposing its pairing token", async t => {
  const browser = await start(t);
  const pair = name => browser.store.mobile.pair(browser.store.mobile.createPairing().code, name);
  const first = pair("Fixture Android");
  const second = pair("Other fixture");
  browser.store.saveSetting("phoneApps", { [first.deviceId]: { names: ["Maps"] }, [second.deviceId]: { names: ["Maps"] } });
  const seen = await browser("GET", "/api/apps");
  assert.deepEqual(seen.body.phone.map(app => [app.name, app.device]), [["Maps", "Fixture Android"], ["Maps", "Other fixture"]]);
  assert.ok(!JSON.stringify(seen).includes(first.token));
  browser.store.mobile.revoke(first.deviceId);
  assert.deepEqual((await browser("GET", "/api/apps")).body.phone.map(app => app.device), ["Other fixture"]);
});

test("the owner attaches an installed app as a plugin, and only apps that exist can be attached", async t => {
  const browser = await start(t);
  assert.deepEqual((await browser("GET", "/api/app-plugins")).body.plugins, []);
  const first = await browser("POST", "/api/app-plugins", { op: "attach", device: "mac", name: "Messages" });
  assert.deepEqual(first.body.plugins.map(plugin => [plugin.id, plugin.state]), [["mac:messages", "ready"]]);
  assert.equal((await browser("POST", "/api/app-plugins", { op: "attach", device: "mac", name: "Messages" })).body.plugins.length, 1);
  const bank = await browser("POST", "/api/app-plugins", { op: "attach", device: "mac", name: "HDFC Bank" });
  assert.equal(bank.body.plugins.find(plugin => plugin.id === "mac:hdfc-bank").state, "allow-first");
  await browser("POST", "/api/apps", { op: "allow", category: "banking", acceptTerms: true, termsVersion: (await browser("GET", "/api/apps")).body.terms.version });
  const later = (await browser("GET", "/api/app-plugins")).body.plugins.find(plugin => plugin.id === "mac:hdfc-bank");
  assert.equal(later.state, "ready");
  assert.equal(later.moneyAlwaysAsks, true);
  assert.equal((await browser("POST", "/api/app-plugins", { op: "attach", device: "mac", name: "NoSuchApp" })).status, 400);
  assert.equal((await browser("POST", "/api/app-plugins", { op: "attach", device: "tablet", name: "Messages" })).status, 400);
  const gone = await browser("POST", "/api/app-plugins", { op: "detach", device: "mac", name: "Messages" });
  assert.deepEqual(gone.body.plugins.map(plugin => plugin.id), ["mac:hdfc-bank"]);
});
