import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureMobileService, inspectService, mobileHealth, parseClosedDisplayDiagnostics, parsePowerDiagnostics, readInstalled, renderPlist, serviceConfiguration, stageServiceFiles, helperReminder, installListener, removeListener, startListener, stopListener } from "../scripts/agent-service.mjs";
import { createMobileServer } from "../src/mobile-server.js";

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-service-")));
  const checkout = join(home, "Sample & <scoped> checkout");
  mkdirSync(join(checkout, "src"), { recursive: true });
  writeFileSync(join(checkout, "src", "main.js"), "// fixture\n");
  return { home, checkout, node: process.execPath };
}

test("LaunchAgent plan preserves only validated runtime configuration and round trips as a plist", () => {
  const sample = fixture();
  const env = {
    AGENT_PORT: "4210",
    AGENT_DATA_DIR: join(sample.home, "Queue & state"),
    AGENT_OLLAMA_MODEL: "qwen3:4b",
    AGENT_NATIVE_EXECUTABLE: process.execPath,
    AGENT_MOBILE_PORT: "4211",
    AGENT_MOBILE_ORIGIN: "https://mac.example.test",
    AGENT_MOBILE_TOKEN: "test-secret",
    CODEX_HOME: "/private/test-secret",
    OPENAI_API_KEY: "test-secret",
    NODE_OPTIONS: "--require /private/test-secret",
  };
  const config = serviceConfiguration({ ...sample, env });
  assert.deepEqual(config.ProgramArguments, [realpathSync(process.execPath), join(sample.checkout, "src", "main.js")]);
  assert.deepEqual(config.EnvironmentVariables, {
    AGENT_PORT: "4210",
    AGENT_DATA_DIR: env.AGENT_DATA_DIR,
    AGENT_OLLAMA_PORT: "11434",
    AGENT_OLLAMA_MODEL: "qwen3:4b",
    AGENT_NATIVE_EXECUTABLE: realpathSync(process.execPath),
    AGENT_MOBILE_PORT: "4211",
    AGENT_MOBILE_ORIGIN: "https://mac.example.test",
  });
  assert.equal(config.LimitLoadToSessionType, "Aqua");
  assert.equal(config.KeepAlive, true);
  assert.equal(config.Umask, 0o077);
  const xml = renderPlist(config);
  assert.match(xml, /&lt;scoped&gt;/);
  assert.doesNotMatch(xml, /test-secret|OPENAI_API_KEY|NODE_OPTIONS|CODEX_HOME|AGENT_MOBILE_TOKEN/);
  const path = join(sample.home, "service.plist");
  writeFileSync(path, xml, { mode: 0o600 });
  const roundTrip = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(roundTrip), config);
});

test("service plan rejects relative data, custom origin paths, shared ports and cloud model tags", () => {
  const sample = fixture();
  const plan = env => serviceConfiguration({ ...sample, env });
  assert.throws(() => plan({ AGENT_DATA_DIR: "./elsewhere" }), /absolute/);
  assert.throws(() => plan({ AGENT_PORT: "4100/inject" }), /port/);
  assert.throws(() => plan({ AGENT_OLLAMA_MODEL: "example-cloud" }), /local Ollama/);
  const portOnly = plan({ AGENT_MOBILE_PORT: "4211" }).EnvironmentVariables;
  assert.equal(portOnly.AGENT_MOBILE_PORT, "4211");
  assert.equal("AGENT_MOBILE_ORIGIN" in portOnly, false);
  assert.throws(() => plan({ AGENT_MOBILE_ORIGIN: "https://private.example.test" }), /mobile loopback port/);
  const mobile = { AGENT_MOBILE_PORT: "4211", AGENT_MOBILE_ORIGIN: "https://private.example.test" };
  assert.throws(() => plan({ ...mobile, AGENT_PORT: "4211" }), /separate port/);
  for (const origin of ["http://private.example.test", "https://private.example.test/", "https://private.example.test/?key=x", "https://a:b@private.example.test"]) {
    assert.throws(() => plan({ ...mobile, AGENT_MOBILE_ORIGIN: origin }), /exact private HTTPS origin/);
  }
});

test("power diagnostics disclose operational flags and keep output free of identifiers", () => {
  const read = parsePowerDiagnostics({
    custom: "Battery Power:\n displaysleep         4\n sleep                1\nAC Power:\n standby              1\n displaysleep         10\n sleep                0\nUPS Power:\n sleep                5\n",
    battery: "Now drawing from 'AC Power'\n -InternalBattery-0 (id=12345678)\t75%; charging\n",
    capabilities: "Capabilities for AC Power:\n displaysleep\n sleep\n autorestart\n",
    fileVault: "FileVault is On.\n",
  });
  assert.deepEqual(read, {
    powerSource: "ac", internalBattery: true, idleSleepOnAcMinutes: 0, displaySleepOnAcMinutes: 10,
    powerFailureAutoStartSupported: true, fileVault: "on",
  });
  assert.doesNotMatch(JSON.stringify(read), /12345678/);
  assert.deepEqual(parsePowerDiagnostics({ custom: "", battery: "", capabilities: "", fileVault: "" }), {
    powerSource: "unknown", internalBattery: null, idleSleepOnAcMinutes: null, displaySleepOnAcMinutes: null,
    powerFailureAutoStartSupported: null, fileVault: "unknown",
  });
});

test("closed-display diagnostics report only observed lid and external display status", () => {
  const builtIn = { spdisplays_online: "spdisplays_yes", spdisplays_connection_type: "spdisplays_internal" };
  const external = { spdisplays_online: "spdisplays_yes", spdisplays_connection_type: "spdisplays_displayport", _name: "Private monitor name" };
  const displays = (...connections) => JSON.stringify({ SPDisplaysDataType: [{ spdisplays_ndrvs: connections }] });
  assert.deepEqual(parseClosedDisplayDiagnostics({ clamshell: '    "AppleClamshellState" = No\n', displays: displays(builtIn) }),
    { lidState: "open", externalDisplayDetected: false });
  assert.deepEqual(parseClosedDisplayDiagnostics({ clamshell: '    "AppleClamshellState" = Yes\n', displays: displays(external) }),
    { lidState: "closed", externalDisplayDetected: true });
  assert.deepEqual(parseClosedDisplayDiagnostics({ clamshell: "", displays: "unavailable" }),
    { lidState: "unknown", externalDisplayDetected: null });
  assert.deepEqual(parseClosedDisplayDiagnostics({ clamshell: "", displays: displays({ ...external, spdisplays_online: "spdisplays_no" }) }),
    { lidState: "unknown", externalDisplayDetected: null });
});

test("staging preserves private task state and refuses to replace an installed plist or log symlink", () => {
  const sample = fixture();
  const config = serviceConfiguration({ ...sample, env: {} });
  const data = config.EnvironmentVariables.AGENT_DATA_DIR;
  mkdirSync(data, { mode: 0o700 });
  const taskState = join(data, "queue-fixture");
  writeFileSync(taskState, "saved work", { mode: 0o600 });
  const agents = join(sample.home, "LaunchAgents fixture");
  symlinkSync(taskState, config.StandardErrorPath);
  assert.throws(() => stageServiceFiles(config, agents), /private regular worker log/);
  const extraConfig = serviceConfiguration({ ...sample, env: { AGENT_DATA_DIR: join(sample.home, "clean fixture") } });
  const plist = stageServiceFiles(extraConfig, agents);
  assert.equal(statSync(plist).mode & 0o777, 0o600);
  assert.equal(statSync(extraConfig.StandardOutPath).mode & 0o777, 0o600);
  assert.equal(statSync(extraConfig.EnvironmentVariables.AGENT_DATA_DIR).mode & 0o777, 0o700);
  assert.throws(() => stageServiceFiles(extraConfig, agents), { code: "EEXIST" });
  assert.equal(readFileSync(plist, "utf8"), renderPlist(extraConfig));
  assert.equal(readFileSync(taskState, "utf8"), "saved work");
});

test("mobile-enabled status requires both private bindings and both verified HTTP services", async () => {
  const sample = fixture();
  const config = serviceConfiguration({ ...sample, env: { AGENT_MOBILE_PORT: "4211", AGENT_MOBILE_ORIGIN: "https://mac.example.test" } });
  const plist = stageServiceFiles(config, join(sample.home, "LaunchAgents fixture"));
  const installed = readInstalled(plist);
  assert.deepEqual(installed, config);
  const launch = { state: "running", pid: 12345 };
  const probe = value => { assert.equal(value, "4100"); return "ready"; };
  const result = (observations, mobileStatus = "ready") => inspectService({ installed, launch, env: {}, probe, probeMobile: value => {
    assert.equal(value, "4211");
    return mobileStatus;
  }, binding: (pid, value) => {
    assert.equal(pid, launch.pid);
    return observations[value];
  } });
  const healthy = await result({ 4100: "loopback", 4211: "loopback" });
  assert.equal(healthy.ready, true);
  assert.deepEqual(healthy.mobile, { configured: true, host: "127.0.0.1", port: 4211, http: "ready", binding: "loopback" });
  assert.doesNotMatch(JSON.stringify(healthy), /mac\.example\.test/);
  const exposed = await result({ 4100: "loopback", 4211: "unexpected" });
  assert.equal(exposed.ready, false);
  assert.equal(exposed.mobile.binding, "unexpected");
  const wrongService = await result({ 4100: "loopback", 4211: "loopback" }, "unexpected-response");
  assert.equal(wrongService.ready, false);
  assert.equal(wrongService.mobile.http, "unexpected-response");
  const disabled = await inspectService({ installed: null, launch, env: {}, probe, probeMobile: () => assert.fail("Mobile is disabled"),
    binding: () => "loopback" });
  assert.deepEqual(disabled.mobile, { configured: false });
});

async function listen(t, server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return String(server.address().port);
}

test("mobile HTTP readiness checks the real shell and anonymous session denial without credentials", async t => {
  const tokens = [];
  const requests = [];
  // Use a fixed private origin so the shell and API run through the real gateway.
  const origin = "https://mac.example.test";
  const server = createMobileServer({ origin, store: { mobile: { authenticate(token) { tokens.push(token); return null; } } } });
  const value = await listen(t, server);
  // Tailscale Serve forwards the configured virtual host in production. This relay
  // preserves the probe's loopback-only socket and supplies the fixture gateway host.
  const handle = server.listeners("request")[0];
  server.removeListener("request", handle);
  server.on("request", (request, response) => {
    requests.push({ method: request.method, path: request.url, host: request.headers.host, cookie: request.headers.cookie,
      authorization: request.headers.authorization });
    request.headers.host = new URL(origin).host;
    return handle(request, response);
  });
  assert.equal(await mobileHealth(value), "ready");
  assert.deepEqual(requests.sort((left, right) => left.path.localeCompare(right.path)), ["/", "/api/today"].map(path =>
    ({ method: "GET", path, host: `127.0.0.1:${value}`, cookie: undefined, authorization: undefined })));
  assert.deepEqual(tokens, [undefined]);
});

test("mobile HTTP readiness rejects other content, anonymous task access and redirects", async t => {
  const shell = readFileSync(new URL("../public/mobile/index.html", import.meta.url), "utf8");
  const anonymous = { "Content-Type": "application/json; charset=utf-8" };
  let scen;
  let redirectRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === "/elsewhere") { redirectRequests++; return response.end(); }
    if (request.url === "/") return response.end(scen.shell ?? shell);
    response.writeHead(scen.status, scen.headers ?? anonymous);
    response.end(scen.body ?? JSON.stringify({ error: "Pair this device from the Mac." }));
  });
  const value = await listen(t, server);
  for (scen of [{ shell: "<title>Personal Agent</title><script src=\"/dashboard.js\"></script>", status: 401 },
    { status: 200, body: "{\"online\":true,\"tasks\":[]}" }, { status: 302, headers: { Location: "/elsewhere" } },
    { status: 401, body: "{}" }, { status: 401, body: "!".repeat(1100) }]) {
    assert.equal(await mobileHealth(value), "unexpected-response");
  }
  assert.equal(redirectRequests, 0);
});

test("installed config rejects unrelated launchd options, extra environment and symlinked service directories", () => {
  const sample = fixture();
  const config = serviceConfiguration({ ...sample, env: {} });
  const directory = join(sample.home, "LaunchAgents fixture");
  const plist = stageServiceFiles(config, directory);
  const alias = join(sample.home, "symlinked fixture");
  symlinkSync(directory, alias);
  assert.throws(() => readInstalled(join(alias, "local.personal-agent.worker.plist")), /real, private service directory/);
  writeFileSync(plist, renderPlist({ ...config, RunAtLoad: true }));
  assert.throws(() => readInstalled(plist), /does not describe/);
  writeFileSync(plist, renderPlist({ ...config, EnvironmentVariables: { ...config.EnvironmentVariables, NODE_OPTIONS: "forbidden" } }));
  assert.throws(() => readInstalled(plist), /does not describe/);
});

test("mobile service changes retain the installed paths and queue and leave a stopped worker stopped", async () => {
  const sample = fixture();
  const installed = serviceConfiguration({ ...sample, env: {
    AGENT_DATA_DIR: join(sample.home, "Existing queue"), AGENT_PORT: "4210",
    AGENT_OLLAMA_MODEL: "qwen3:4b", AGENT_NATIVE_EXECUTABLE: sample.node,
  } });
  const plist = stageServiceFiles(installed, join(sample.home, "LaunchAgents fixture"));
  const queue = join(installed.EnvironmentVariables.AGENT_DATA_DIR, "tasks.sqlite");
  writeFileSync(queue, "checked receipt", { mode: 0o600 });
  const env = { AGENT_MOBILE_PORT: "4211", AGENT_MOBILE_ORIGIN: "https://mac.example.test", AGENT_DATA_DIR: "/other", AGENT_PORT: "4212" };
  const options = { plist, env, enable: true, launch: { state: "unloaded" }, reload: () => assert.fail("The worker is stopped") };

  await assert.rejects(configureMobileService({ ...options, env: {} }), /mobile loopback port/);
  await assert.rejects(configureMobileService({ ...options, env: { ...env, AGENT_MOBILE_PORT: "4210" } }), /separate port/);
  assert.equal(await configureMobileService(options), "saved");
  assert.deepEqual(readInstalled(plist), { ...installed, EnvironmentVariables: {
    ...installed.EnvironmentVariables, AGENT_MOBILE_PORT: "4211", AGENT_MOBILE_ORIGIN: "https://mac.example.test",
  } });
  assert.equal(await configureMobileService(options), "unchanged");
  assert.equal(await configureMobileService({ ...options, enable: false }), "saved");
  assert.deepEqual(readInstalled(plist), installed);
  assert.equal(readFileSync(queue, "utf8"), "checked receipt");
});

test("a failed mobile reload restores the exact prior plist and reloads the old configuration", async () => {
  const sample = fixture();
  const installed = serviceConfiguration({ ...sample, env: {} });
  const plist = stageServiceFiles(installed, join(sample.home, "LaunchAgents fixture"));
  const oldContents = "\n" + renderPlist(installed).split("\n").slice(1).join("\n");
  writeFileSync(plist, oldContents);
  const env = { AGENT_MOBILE_PORT: "4211", AGENT_MOBILE_ORIGIN: "https://mac.example.test" };
  const options = { plist, env, enable: true, launch: { state: "running" } };
  const calls = [];
  await assert.rejects(configureMobileService({ ...options, reload(configuration) {
    assert.deepEqual(readInstalled(plist), configuration);
    calls.push(configuration.EnvironmentVariables.AGENT_MOBILE_PORT);
    return calls.length === 2;
  } }), /previous configuration and running worker were restored/);
  assert.deepEqual(calls, ["4211", undefined]);
  assert.equal(readFileSync(plist, "utf8"), oldContents);
  assert.equal(statSync(plist).mode & 0o777, 0o600);

  const ready = Promise.withResolvers();
  const applying = configureMobileService({ ...options, reload: () => ready.promise });
  try {
    await assert.rejects(configureMobileService({ ...options, reload: () => assert.fail("Concurrent reload") }), /mobile change is active/);
  } finally {
    ready.resolve(true);
  }
  assert.equal(await applying, "reloaded");
});

test("removing the worker says the power helper is still installed and how to remove it", () => {
  assert.equal(helperReminder("/Users/x/personal agent/", () => false), null);
  assert.equal(helperReminder("/Users/x/personal agent/", () => true),
    "The power helper is still installed. Remove it with:\n  node '/Users/x/personal agent/scripts/power-helper.mjs' uninstall");
});

test("the Hey Baby listener gets a new Keychain token and a LaunchAgent that stays running, and both are removed", async () => {
  const sample = fixture();
  const app = join(sample.home, "Applications", "Personal Agent Listener.app");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(app, "Contents", "MacOS", "PersonalAgentListener"), "#!/bin/sh\n", { mode: 0o755 });
  const directory = join(sample.home, "Library", "LaunchAgents");
  const saved = new Map();
  const calls = [];
  const deps = { home: sample.home, port: "4210", directory, uid: 501,
    secrets: { async set(name, value) { saved.set(name, value); }, async remove(name) { saved.delete(name); } },
    run: (...args) => { calls.push(args.slice(1)); return { ok: true, output: "" }; } };
  await installListener(deps);
  assert.deepEqual([...saved.keys()], ["voice-listener"]);
  assert.match(saved.get("voice-listener"), /^[a-f0-9]{64}$/);
  const plist = join(directory, "local.personal-agent.listener.plist");
  const config = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }));
  assert.equal(config.Label, "local.personal-agent.listener");
  assert.deepEqual([config.RunAtLoad, config.KeepAlive, config.LimitLoadToSessionType], [true, true, "Aqua"]);
  assert.deepEqual(config.ProgramArguments.slice(1), ["--port", "4210"]);
  assert.doesNotMatch(readFileSync(plist, "utf8"), new RegExp(saved.get("voice-listener")));
  assert.equal(statSync(plist).mode & 0o077, 0);
  assert.ok(calls.some(args => args[0]?.[0] === "bootstrap"));
  await removeListener(deps);
  assert.equal(saved.size, 0);
  assert.throws(() => statSync(plist), { code: "ENOENT" });
  await removeListener(deps); // Removing again is harmless.
});

test("stop boots out the installed listener and start brings it back", () => {
  const directory = join(fixture().home, "LaunchAgents");
  mkdirSync(directory, { mode: 0o700 });
  const calls = [];
  const deps = { directory, uid: 501, run: (_file, args) => { calls.push(args); return { ok: true, output: "" }; } };
  assert.equal(stopListener(deps), true);
  assert.equal(startListener(deps), true);
  assert.deepEqual(calls, [], "nothing to do without a listener");
  const plist = join(directory, "local.personal-agent.listener.plist");
  writeFileSync(plist, "", { mode: 0o600 });
  const target = "gui/501/local.personal-agent.listener";
  assert.equal(stopListener(deps), true);
  assert.deepEqual(calls.splice(0), [["disable", target], ["bootout", target]]);
  assert.equal(startListener(deps), true);
  assert.deepEqual(calls.splice(0), [["enable", target], ["bootstrap", "gui/501", plist]]);
  // A listener that is still loaded after a failed bootout is reported.
  assert.equal(stopListener({ ...deps, run: (_file, args) => ({ ok: args[0] !== "bootout", output: "" }) }), false);
});
