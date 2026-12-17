import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { issueDashboardOwnerTicket, readDashboardOwnerCredentials } from "../src/dashboard-owner-session.js";

assert.equal(process.platform, "darwin", "The desktop fixture requires a logged-in macOS session.");
const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const evidence = process.env.AGENT_GOAL_EVIDENCE ?? join(root, ".goal-evidence");
const bundleId = "local.personal-agent.desktop-fixture";
const environment = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
const directory = await realpath(await mkdtemp(join(tmpdir(), "personal-agent-desktop-")));
const data = join(directory, "data");
const build = join(directory, "build");
const reportPath = join(directory, "observations.json");
const fixture = {
  name: "desktop-check.json",
  content: '{"verified":true,"fixture":"Mac desktop ✓"}\n',
  prompt: "Create the verified Mac desktop fixture file",
};
let service;
let launch;
let report;
let executable;
let origin;
let unrelatedEndpoint;

function start(command, args, env) {
  const child = spawn(command, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  const run = { child, result: null, output: "" };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", value => { run.output = (run.output + value.toString()).slice(-1000); });
  }
  run.closed = new Promise(resolve => {
    child.once("error", error => { run.result = { error }; resolve(run.result); });
    child.once("close", (code, signal) => { run.result = { code, signal }; resolve(run.result); });
  });
  return run;
}

async function until(label, check, milliseconds = 25_000) {
  const end = Date.now() + milliseconds;
  do {
    if (await check()) return;
    await delay(125);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for " + label + ".");
}

async function stop(run) {
  if (!run || run.result) return;
  run.child.kill("SIGTERM");
  await Promise.race([run.closed, delay(3000, undefined, { ref: false })]);
  if (!run.result) {
    run.child.kill("SIGKILL");
    await run.closed;
  }
}

async function loopbackPort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

async function verifyFixtureGuard() {
  let connections = 0;
  const canary = createServer(socket => {
    connections++;
    socket.destroy();
  });
  canary.listen(0, "127.0.0.1");
  await once(canary, "listening");
  const invalid = start(executable, ["--port", String(canary.address().port)], environment);
  try {
    await until("rejected fixture launch", () => invalid.result !== null, 6000);
    assert.equal(invalid.result.code, 0);
    assert.equal(connections, 0, "The app must validate its fixture launch before connecting.");
  } finally {
    await stop(invalid);
    await new Promise(resolve => canary.close(resolve));
  }
}

function request(path, headers) {
  return fetch(origin + path, { headers, redirect: "error", signal: AbortSignal.timeout(750) });
}

async function startService(port) {
  service = start(process.execPath, ["src/main.js"], {
    ...environment,
    AGENT_PORT: String(port),
    AGENT_DATA_DIR: data,
    AGENT_CODEX_EXECUTABLE: join(directory, "no-codex"),
    AGENT_NATIVE_EXECUTABLE: join(directory, "no-native-bridge"),
  });
  await until("fixture dashboard startup", async () => {
    if (service.result) throw new Error("The fixture dashboard exited. " + service.output.trim());
    return service.output.includes("Personal Agent dashboard: " + origin);
  }, 8000);
  const response = await request("/");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  await response.body.cancel();
  const anonymous = await request("/api/tasks");
  assert.equal(anonymous.status, 401);
  await anonymous.body.cancel();
  let descriptor;
  await until("local desktop TLS descriptor", async () => {
    try { descriptor = JSON.parse(await readFile(join(data, "desktop-endpoint.json"), "utf8")); }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
    return descriptor.browserPort === port && Number.isInteger(descriptor.port) && descriptor.port !== port;
  }, 8000);
  assert.equal(descriptor.version, 1);
  assert.match(descriptor.certificateSha256, /^[a-f0-9]{64}$/);
  return descriptor;
}

async function testForeignCertificate(descriptor, port = 0) {
  const key = join(directory, "unrelated-key.pem");
  const cert = join(directory, "unrelated-certificate.pem");
  await execute("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-batch",
    "-subj", "/CN=Personal-Agent-test-endpoint", "-keyout", key, "-out", cert], { env: environment, timeout: 10_000 });
  let attemptedConnections = 0;
  let requests = 0;
  unrelatedEndpoint = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (_request, response) => {
    requests++;
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.end("Separate certificate fixture.");
  });
  unrelatedEndpoint.on("connection", () => attemptedConnections++);
  unrelatedEndpoint.listen(port, "127.0.0.1");
  await once(unrelatedEndpoint, "listening");
  await writeFile(join(data, "desktop-endpoint.json"), JSON.stringify({ ...descriptor, port: unrelatedEndpoint.address().port }), { mode: 0o600 });
  return () => ({ attemptedConnections, requests });
}

async function stopForeignCertificate() {
  if (!unrelatedEndpoint?.listening) return;
  const closed = once(unrelatedEndpoint, "close");
  unrelatedEndpoint.close();
  unrelatedEndpoint.closeAllConnections();
  await closed;
}

async function waitStep(step) {
  await until("desktop fixture " + step, async () => {
    try {
      report = JSON.parse(await readFile(reportPath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (report) {
      assert.equal(report.bundleId, bundleId);
      if (report.failure) {
        let workerState = "unavailable";
        if (/^[a-f0-9-]{36}$/.test(report.taskId ?? "") && !service.result) {
          try {
            const response = await request("/api/tasks/" + report.taskId, await browserAuthorization());
            const task = await response.json();
            workerState = JSON.stringify({ state: task.state, reason: task.reason, verified: task.result?.verified });
          } catch { /* Keep the original fixture failure if the worker stopped. */ }
        }
        throw new Error(`Desktop fixture failed at ${report.failure}. ${report.diagnostic ?? ""} Worker: ${workerState}.`);
      }
      if (report.steps.includes(step)) return true;
    }
    if (launch.result) throw new Error("LaunchServices exited before " + step + ". " + launch.output.trim());
    return false;
  });
}

async function browserAuthorization() {
  const credentials = readDashboardOwnerCredentials({ dataDir: data });
  const ticket = issueDashboardOwnerTicket({ credentials, audience: "browser", origin });
  const response = await fetch(origin + "/api/owner/session", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(750),
    headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ ticket }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  const { token, expiresAt } = await response.json();
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(expiresAt) && expiresAt > Date.now());
  return { Authorization: "Bearer " + token };
}

async function verifyReceipt(taskId) {
  assert.match(taskId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const authorization = await browserAuthorization();
  const queue = await request("/api/tasks", authorization);
  assert.equal(queue.status, 200);
  assert.deepEqual((await queue.json()).tasks.map(task => task.id), [taskId]);
  const detail = await request("/api/tasks/" + taskId, authorization);
  assert.equal(detail.status, 200);
  const task = await detail.json();
  assert.equal(task.state, "completed");
  assert.equal(task.title, fixture.prompt);
  assert.equal(task.runner, "local");
  assert.equal(task.grant.kind, "workspace");
  assert.equal(task.grant.scope, "Isolated task workspace");
  assert.equal(task.result.verified, true);
  assert.deepEqual(task.result.files, [fixture.name]);
  assert.deepEqual(task.result.checks, [
    { name: "JSON syntax", passed: true },
    { name: "Saved file matches the approved content", passed: true },
  ]);
  assert.equal(task.result.workspace, join(data, "workspaces", taskId));
  assert.deepEqual(await readFile(join(task.result.workspace, fixture.name)), Buffer.from(fixture.content));
}

async function cleanupApp() {
  if (!launch || launch.result) return;
  await writeFile(join(directory, "stop-fixture"), "", { mode: 0o600 });
  await Promise.race([launch.closed, delay(2000, undefined, { ref: false })]);
  const pid = report?.pid;
  if (!launch.result && Number.isInteger(pid) && pid > 1 && executable) {
    try {
      const { stdout } = await execute("/bin/ps", ["-p", String(pid), "-o", "comm="], { env: environment, timeout: 1000 });
      if (stdout.trim() === executable) process.kill(pid, "SIGTERM");
    } catch (error) {
      if (error.code !== 1 && error.code !== "ESRCH") throw error;
    }
  }
  await stop(launch);
}

try {
  await mkdir(build, { mode: 0o700 });
  await mkdir(data, { mode: 0o700 });
  await writeFile(join(directory, "input.json"), JSON.stringify(fixture), { mode: 0o600 });
  await execute("/bin/sh", [join(root, "native", "build-desktop.sh"), build], {
    cwd: root, env: { ...environment, AGENT_DESKTOP_FIXTURE: "1" }, timeout: 120_000,
  });
  const apps = (await readdir(build)).filter(name => name.endsWith(".app"));
  assert.equal(apps.length, 1, "The fixture build must create one isolated app bundle.");
  const app = join(build, apps[0]);
  const plist = join(app, "Contents", "Info.plist");
  async function metadata(key) {
    const { stdout } = await execute("/usr/bin/plutil", ["-extract", key, "raw", plist], { env: environment });
    return stdout.trim();
  }
  assert.equal(await metadata("CFBundleIdentifier"), bundleId);
  const binary = await metadata("CFBundleExecutable");
  assert.match(binary, /^[a-zA-Z0-9_-]+$/);
  executable = join(app, "Contents", "MacOS", binary);
  await execute("/usr/bin/codesign", ["--verify", "--strict", app], { env: environment, timeout: 5000 });
  await verifyFixtureGuard();

  const port = await loopbackPort();
  origin = "http://127.0.0.1:" + port;
  const firstEndpoint = await startService(port);
  await stop(service);
  const foreign = await testForeignCertificate(firstEndpoint);
  launch = start("/usr/bin/open", ["-F", "-n", "-W", app, "--args", "--port", String(port), "--fixture-dir", directory], environment);
  await until("certificate validation attempt", () => foreign().attemptedConnections >= 1);
  await delay(250);
  assert.equal(foreign().requests, 0, "The Mac app must stop before sending HTTP requests on an untrusted TLS connection.");
  await writeFile(join(directory, "untrusted-endpoint-checked"), "", { mode: 0o600 });
  await waitStep("worker-pin");
  await stopForeignCertificate();
  const actualEndpoint = await startService(port);
  assert.equal(actualEndpoint.certificateSha256, firstEndpoint.certificateSha256);
  await until("pinned URLSession health response", async () => {
    try { await readFile(join(directory, "pinned-health-checked")); return true; }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  });
  await stop(service);
  const replacement = await testForeignCertificate(actualEndpoint, actualEndpoint.port);
  await writeFile(join(directory, "continue-navigation"), "", { mode: 0o600 });
  await until("independent WebKit TLS validation", async () => {
    try { await readFile(join(directory, "navigation-pin-rejected")); return replacement().attemptedConnections >= 1; }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  });
  assert.equal(replacement().requests, 0, "A health check must not authorize navigation to a different HTTPS peer.");
  await stopForeignCertificate();
  const connectedEndpoint = await startService(port);
  assert.equal(connectedEndpoint.certificateSha256, actualEndpoint.certificateSha256);
  await waitStep("download");
  await waitStep("exports");
  const { taskId } = report;
  assert.deepEqual(await readFile(join(directory, fixture.name)), Buffer.from(fixture.content));
  const project = JSON.parse(await readFile(join(directory, "personal-agent-project.json"), "utf8"));
  assert.equal(project.version, 1);
  assert.deepEqual(project.revisions.map(({ name, revision }) => ({ name, revision })), [{ name: "Desktop fixture project", revision: 1 }]);
  const memory = JSON.parse(await readFile(join(directory, "personal-agent-memory.json"), "utf8"));
  assert.equal(memory.version, 1);
  assert.ok(Array.isArray(memory.revisions));
  await verifyReceipt(taskId);
  await until("the native file chooser begins with the genuine worker", async () => {
    try { await readFile(join(directory, "chooser-awaiting-selection")); return true; }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  });
  await stop(service);
  await assert.rejects(request("/"), { name: "TypeError" });
  await writeFile(join(directory, "service-stopped"), "", { mode: 0o600 });
  await waitStep("offline");
  const restoredEndpoint = await startService(port);
  assert.equal(restoredEndpoint.certificateSha256, actualEndpoint.certificateSha256);
  await writeFile(join(directory, "service-restarted"), "", { mode: 0o600 });
  await waitStep("reconnect");
  assert.deepEqual(report.steps, ["worker-pin", "launch", "wake-command", "open-file", "task", "receipt", "download", "exports", "offline", "reconnect"]);
  assert.equal(report.taskId, taskId);
  await verifyReceipt(taskId);
  await until("fixture app exit", () => launch.result !== null, 5000);
  assert.equal(launch.result.code, 0, "LaunchServices did not exit cleanly.");

  const id = "mac-desktop-app-fixture";
  const record = {
    id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(), method: "node native/verify-desktop.mjs",
    observations: {
      "launch-services": "Launched the separately signed fixture bundle through macOS LaunchServices and observed its AppKit window.",
      "fixture-guard": "The test binary exited without contacting its temporary loopback listener when invoked without the private fixture directory.",
      "worker-pin": "URLSession and WebKit separately attempted TLS, issued no HTTP requests to a fixture with a different certificate, and later used the original pinned worker.",
      "owner-session": "The native app opened the gated dashboard, checked an exact task, and authorized again after restart. The separate browser readback used a browser owner ticket, and anonymous API access was denied.",
      "dashboard-hydration": "Removed the first authenticated dashboard's layout before readiness. The app stayed covered and then reopened the same worker automatically, revealed the initialized dashboard, and accepted the checked file command.",
      "wake-command": "Delivered a synthetic Hey Baby command through the wake listener's command callback without the microphone. The page's personalAgentVoice hook received the exact text, including quotes, markup, a backslash and non-ASCII characters, with source mac-wake and the utterance ID, exactly once.",
      "file-chooser": "A file-selection fixture passed with a verified document and returned no file when the worker stopped before the selection completed.",
      task: "Submitted one granted local JSON file task through the real dashboard in WKWebView.",
      receipt: "Matched the rendered checks to the completed task and exact saved bytes returned by the local service.",
      download: "Used the dashboard download link and verified the exact file bytes written by WKDownload.",
      exports: "Saved the project revision and memory exports through their dashboard links and checked the downloaded JSON.",
      reconnect: "Observed the app disconnect, restarted its temporary dashboard service, and verified the same task and receipt with no duplicate.",
    },
  };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  const staged = join(evidence, `.${id}.${process.pid}.json`);
  try {
    await writeFile(staged, JSON.stringify(record, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(staged, join(evidence, id + ".json"));
  } finally {
    await rm(staged, { force: true });
  }
  console.log("PASS mac-desktop-app-fixture [fixture]");
} finally {
  await Promise.allSettled([cleanupApp(), stop(service), stopForeignCertificate()]);
  await rm(directory, { recursive: true, force: true });
}
