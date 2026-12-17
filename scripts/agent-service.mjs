import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  constants, accessSync, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { helperPath } from "../src/away.js";
import { createKeychainSecrets } from "../src/secrets.js";
import { listenerSecretName } from "../src/voice-route.js";

const label = "local.personal-agent.worker";
const root = fileURLToPath(new URL("../", import.meta.url));
const localHost = "127.0.0.1";
const launchctl = "/bin/launchctl";
const plutil = "/usr/bin/plutil";
const toolEnv = { LANG: "C", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
const serviceKeys = new Set([
  "Label", "ProgramArguments", "WorkingDirectory", "EnvironmentVariables", "LimitLoadToSessionType", "KeepAlive",
  "ProcessType", "ThrottleInterval", "ExitTimeOut", "Umask", "StandardOutPath", "StandardErrorPath",
]);
const variableKeys = new Set([
  "AGENT_DATA_DIR", "AGENT_PORT", "AGENT_MOBILE_PORT", "AGENT_MOBILE_ORIGIN", "AGENT_OLLAMA_MODEL", "AGENT_OLLAMA_PORT",
  "AGENT_NATIVE_EXECUTABLE", "AGENT_CODEX_EXECUTABLE",
]);

function absolute(value, name) {
  if (!isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Use an absolute ${name} path.`);
  return resolve(value);
}

function port(value) {
  if (!/^[1-9]\d{3,4}$/.test(value) || Number(value) < 1024 || Number(value) > 65535) {
    throw new Error("Use a port between 1024 and 65535.");
  }
  return value;
}

function mobileConfiguration(env, dashboardPort) {
  if (!env.AGENT_MOBILE_PORT && !env.AGENT_MOBILE_ORIGIN) return null;
  if (!env.AGENT_MOBILE_PORT) throw new Error("Set the mobile loopback port (AGENT_MOBILE_PORT).");
  const mobilePort = port(env.AGENT_MOBILE_PORT);
  if (mobilePort === dashboardPort) throw new Error("Use a separate port for the mobile listener.");
  // The worker no longer needs an origin; one that is set is still checked and kept.
  if (!env.AGENT_MOBILE_ORIGIN) return { port: mobilePort };
  const origin = URL.parse(env.AGENT_MOBILE_ORIGIN);
  if (!origin || origin.protocol !== "https:" || origin.origin !== env.AGENT_MOBILE_ORIGIN) {
    throw new Error("Use an exact private HTTPS origin without a path, credentials, query or fragment.");
  }
  return { port: mobilePort, origin: origin.origin };
}

const mobileVariables = ({ port, origin }) => ({ AGENT_MOBILE_PORT: port, ...(origin ? { AGENT_MOBILE_ORIGIN: origin } : {}) });

function executable(value, name) {
  const file = realpathSync(absolute(value, name));
  if (!statSync(file).isFile()) throw new Error(`${name} must be an executable file.`);
  accessSync(file, constants.X_OK);
  return file;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function serviceConfiguration({ env, checkout, node, home }) {
  const directory = realpathSync(absolute(checkout, "checkout"));
  const main = join(directory, "src", "main.js");
  if (!lstatSync(main).isFile()) throw new Error("The checkout is missing src/main.js.");
  const data = absolute(env.AGENT_DATA_DIR || join(home, ".personal-agent"), "agent data directory");
  const variables = { AGENT_DATA_DIR: data, AGENT_PORT: port(env.AGENT_PORT || "4100") };
  const mobile = mobileConfiguration(env, variables.AGENT_PORT);
  if (mobile) Object.assign(variables, mobileVariables(mobile));
  if (env.AGENT_OLLAMA_MODEL) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(env.AGENT_OLLAMA_MODEL) || /cloud/i.test(env.AGENT_OLLAMA_MODEL)) {
      throw new Error("Use an installed local Ollama model tag.");
    }
    variables.AGENT_OLLAMA_MODEL = env.AGENT_OLLAMA_MODEL;
    variables.AGENT_OLLAMA_PORT = port(env.AGENT_OLLAMA_PORT || "11434");
  }
  if (env.AGENT_NATIVE_EXECUTABLE) variables.AGENT_NATIVE_EXECUTABLE = executable(env.AGENT_NATIVE_EXECUTABLE, "native bridge");
  if (env.AGENT_CODEX_EXECUTABLE) variables.AGENT_CODEX_EXECUTABLE = executable(env.AGENT_CODEX_EXECUTABLE, "Codex executable");
  return {
    Label: label,
    ProgramArguments: [executable(node, "Node.js"), main],
    WorkingDirectory: directory,
    EnvironmentVariables: variables,
    LimitLoadToSessionType: "Aqua",
    KeepAlive: true,
    ProcessType: "Background",
    ThrottleInterval: 15,
    ExitTimeOut: 30,
    Umask: 0o077,
    StandardOutPath: join(data, "worker.stdout.log"),
    StandardErrorPath: join(data, "worker.stderr.log"),
  };
}

function escapeXml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function valueXml(value, depth) {
  const indent = "  ".repeat(depth);
  if (typeof value === "string") return `${indent}<string>${escapeXml(value)}</string>`;
  if (typeof value === "number") return `${indent}<integer>${value}</integer>`;
  if (typeof value === "boolean") return `${indent}<${String(value)}/>`;
  if (Array.isArray(value)) return [`${indent}<array>`, ...value.map(item => valueXml(item, depth + 1)), `${indent}</array>`].join("\n");
  const contents = Object.entries(value).flatMap(([key, item]) => [`${indent}  <key>${escapeXml(key)}</key>`, valueXml(item, depth + 1)]);
  return [`${indent}<dict>`, ...contents, `${indent}</dict>`].join("\n");
}

export function renderPlist(configuration) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${valueXml(configuration, 1)}\n</plist>\n`;
}

function command(file, args) {
  try {
    return { ok: true, output: execFileSync(file, args, { env: toolEnv, cwd: "/", timeout: 3000, encoding: "utf8", maxBuffer: 1_048_576, stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (error) {
    return { ok: false, output: typeof error.stderr === "string" ? error.stderr : "" };
  }
}

function statIfPresent(file) {
  try { return lstatSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

function ownDirectory(file, modeMask) {
  const info = lstatSync(file);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & modeMask || realpathSync(file) !== file) {
    throw new Error("Use a real, private service directory owned by your macOS user.");
  }
}

function processOwnsData(directory) {
  try { ownDirectory(directory, 0o077); return true; } catch { return false; }
}

function ownRegularFile(info) {
  return info.isFile() && info.uid === process.getuid() && info.nlink === 1 && (info.mode & 0o077) === 0;
}

function sameServiceFile(original, current) {
  return ownRegularFile(current) && current.ino === original.ino && current.dev === original.dev && current.ctimeMs === original.ctimeMs;
}

function privateLog(file) {
  const info = statIfPresent(file);
  if (!info) writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  else if (!ownRegularFile(info)) throw new Error("Use a private regular worker log file.");
}

export function stageServiceFiles(config, directory) {
  const data = config.EnvironmentVariables.AGENT_DATA_DIR;
  mkdirSync(data, { mode: 0o700, recursive: true });
  ownDirectory(data, 0o077);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  ownDirectory(directory, 0o022);
  privateLog(config.StandardOutPath);
  privateLog(config.StandardErrorPath);
  const plist = join(directory, `${label}.plist`);
  writeFileSync(plist, renderPlist(config), { mode: 0o600, flag: "wx" });
  if (!command(plutil, ["-lint", plist]).ok) {
    unlinkSync(plist);
    throw new Error("Could not validate the worker plist.");
  }
  return plist;
}

export function readInstalled(file) {
  const directory = dirname(file);
  if (!statIfPresent(directory)) return null;
  ownDirectory(directory, 0o022);
  const info = statIfPresent(file);
  if (!info) return null;
  if (!ownRegularFile(info)) throw new Error("The LaunchAgent file must be owned by you and private.");
  const json = command(plutil, ["-convert", "json", "-o", "-", file]);
  if (!json.ok) throw new Error("The installed worker plist cannot be read. Review it using plutil.");
  const configuration = JSON.parse(json.output);
  const invalid = "The installed plist does not describe this Personal Agent service.";
  if (!isPlainObject(configuration) || Object.keys(configuration).length !== serviceKeys.size ||
      Object.keys(configuration).some(key => !serviceKeys.has(key))) throw new Error(invalid);
  const { Label, LimitLoadToSessionType, ProgramArguments, WorkingDirectory, EnvironmentVariables } = configuration;
  if (Label !== label || LimitLoadToSessionType !== "Aqua" || !Array.isArray(ProgramArguments) || ProgramArguments.length !== 2 ||
      typeof ProgramArguments[0] !== "string" || !isAbsolute(ProgramArguments[0]) ||
      typeof WorkingDirectory !== "string" || !isAbsolute(WorkingDirectory) || ProgramArguments[1] !== join(WorkingDirectory, "src", "main.js") ||
      !isPlainObject(EnvironmentVariables) || Object.entries(EnvironmentVariables).some(([key, value]) => !variableKeys.has(key) || typeof value !== "string") ||
      typeof EnvironmentVariables.AGENT_DATA_DIR !== "string" || !isAbsolute(EnvironmentVariables.AGENT_DATA_DIR) || !EnvironmentVariables.AGENT_PORT ||
      configuration.StandardOutPath !== join(EnvironmentVariables.AGENT_DATA_DIR, "worker.stdout.log") ||
      configuration.StandardErrorPath !== join(EnvironmentVariables.AGENT_DATA_DIR, "worker.stderr.log") ||
      configuration.KeepAlive !== true || configuration.ProcessType !== "Background" || configuration.Umask !== 0o077 ||
      configuration.ThrottleInterval !== 15 || configuration.ExitTimeOut !== 30) {
    throw new Error(invalid);
  }
  const dashboardPort = port(EnvironmentVariables.AGENT_PORT);
  mobileConfiguration(EnvironmentVariables, dashboardPort);
  return configuration;
}

export async function configureMobileService({ plist, env, enable, launch, reload }) {
  const original = statIfPresent(plist);
  const installed = readInstalled(plist);
  if (!installed) throw new Error("Install the Personal Agent service first.");
  if (launch.state === "unknown") throw new Error("Could not read the worker state. Log in to the Mac desktop and try again.");
  const directory = dirname(plist);
  const staging = join(directory, `.${label}.mobile-change`);
  const concurrentChange = `A mobile change is active or needs review at ${staging}.`;
  if (statIfPresent(staging)) throw new Error(concurrentChange);

  const variables = { ...installed.EnvironmentVariables };
  const current = mobileConfiguration(variables, variables.AGENT_PORT);
  const next = enable ? mobileConfiguration(env, variables.AGENT_PORT) : null;
  if (enable && !next) throw new Error("Set the mobile loopback port (AGENT_MOBILE_PORT).");
  if (current?.port === next?.port && current?.origin === next?.origin) return "unchanged";

  delete variables.AGENT_MOBILE_PORT;
  delete variables.AGENT_MOBILE_ORIGIN;
  if (next) Object.assign(variables, mobileVariables(next));
  const updated = { ...installed, EnvironmentVariables: variables };
  validateStartPaths(updated);

  try { mkdirSync(staging, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(concurrentChange);
  }
  const backup = join(staging, "previous.plist");
  let keepBackup = false;
  try {
    const staged = stageServiceFiles(updated, staging);
    if (!original || !sameServiceFile(original, lstatSync(plist))) throw new Error("The service file changed. Review it before trying again.");
    copyFileSync(plist, backup, constants.COPYFILE_EXCL);
    if (!sameServiceFile(original, lstatSync(plist))) throw new Error("The service file changed. Review it before trying again.");
    renameSync(staged, plist);
    if (launch.state === "unloaded") return "saved";

    keepBackup = true;
    const applied = lstatSync(plist);
    try {
      if (!await reload(updated)) throw new Error("The new service did not become ready.");
    } catch {
      ownDirectory(directory, 0o022);
      const currentFile = statIfPresent(plist);
      if (!currentFile || !sameServiceFile(applied, currentFile)) {
        throw new Error(`The service file changed during reload. The previous plist is saved at ${backup}.`);
      }
      renameSync(backup, plist);
      keepBackup = false;
      const restored = await Promise.resolve().then(() => reload(installed)).catch(() => false);
      if (!restored) throw new Error("The previous configuration is restored. Use start and status to recover the worker.");
      throw new Error("The mobile change failed. The previous configuration and running worker were restored.");
    }
    keepBackup = false;
    return "reloaded";
  } finally {
    if (!keepBackup) rmSync(staging, { recursive: true, force: true });
  }
}

function launchStatus(target) {
  const result = command(launchctl, ["print", target]);
  if (!result.ok) return /could not find service/i.test(result.output) ? { state: "unloaded" } : { state: "unknown" };
  const state = result.output.match(/^\s*state = ([\w -]+)$/m)?.[1];
  const exit = result.output.match(/^\s*last exit code = (-?\d+)$/m)?.[1];
  const pid = result.output.match(/^\s*pid = ([1-9]\d*)$/m)?.[1];
  return { state: state ?? "loaded", ...(exit !== undefined ? { lastExitCode: Number(exit) } : {}), ...(pid ? { pid: Number(pid) } : {}) };
}

async function waitFor(check) {
  const deadline = Date.now() + 8000;
  do {
    if (await check()) return true;
    await delay(250);
  } while (Date.now() < deadline);
  return false;
}

async function reloadService({ domain, target, plist, configuration }) {
  if (launchStatus(target).state !== "unloaded") {
    command(launchctl, ["bootout", target]);
    if (!await waitFor(() => launchStatus(target).state === "unloaded")) return false;
  }
  if (!command(launchctl, ["bootstrap", domain, plist]).ok) return false;
  return waitFor(async () => {
    const launch = launchStatus(target);
    if (launch.state !== "running") return false;
    return (await inspectService({ installed: configuration, launch, env: {} })).ready;
  });
}

function listenerBinding(pid, value) {
  if (!Number.isSafeInteger(pid)) return "unknown";
  const result = command("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), `-iTCP:${value}`, "-sTCP:LISTEN", "-Fn"]);
  if (!result.ok) return "unknown";
  const addresses = result.output.split("\n").filter(line => line.startsWith("n")).map(line => line.slice(1));
  if (!addresses.length) return "unknown";
  return addresses.every(address => address === `${localHost}:${value}`) ? "loopback" : "unexpected";
}

export async function inspectService({ installed, launch, env, probe = dashboardHealth, probeMobile = mobileHealth, binding = listenerBinding }) {
  const variables = installed?.EnvironmentVariables;
  const localPort = port(variables?.AGENT_PORT || env.AGENT_PORT || "4100");
  const mobile = mobileConfiguration(variables ?? env, localPort);
  const [http, mobileHttp] = await Promise.all([probe(localPort), mobile ? probeMobile(mobile.port) : null]);
  const dashboardBinding = binding(launch.pid, localPort);
  const mobileBinding = mobile ? binding(launch.pid, mobile.port) : null;
  const runtimeFilesPresent = installed ? [
    ...installed.ProgramArguments, variables.AGENT_NATIVE_EXECUTABLE, variables.AGENT_CODEX_EXECUTABLE,
  ].filter(item => item !== undefined).every(file => typeof file === "string" && statIfPresent(file)?.isFile()) : null;
  const privateDataAvailable = installed ? processOwnsData(variables.AGENT_DATA_DIR) : null;
  return {
    installed: Boolean(installed), launch, dashboard: { host: localHost, port: Number(localPort), http, binding: dashboardBinding },
    mobile: mobile ? { configured: true, host: localHost, port: Number(mobile.port), http: mobileHttp, binding: mobileBinding } : { configured: false },
    runtimeFilesPresent, privateDataAvailable,
    ready: Boolean(installed && launch.state === "running" && http === "ready" && dashboardBinding === "loopback" &&
      (!mobile || (mobileHttp === "ready" && mobileBinding === "loopback")) && runtimeFilesPresent && privateDataAvailable),
  };
}

function validateStartPaths(configuration) {
  const variables = configuration.EnvironmentVariables;
  ownDirectory(variables.AGENT_DATA_DIR, 0o077);
  executable(configuration.ProgramArguments[0], "Node.js");
  if (!statIfPresent(configuration.ProgramArguments[1])?.isFile()) throw new Error("The Personal Agent checkout has moved. Review the service configuration.");
  if (variables.AGENT_NATIVE_EXECUTABLE) executable(variables.AGENT_NATIVE_EXECUTABLE, "native bridge");
  if (variables.AGENT_CODEX_EXECUTABLE) executable(variables.AGENT_CODEX_EXECUTABLE, "Codex executable");
  privateLog(configuration.StandardOutPath);
  privateLog(configuration.StandardErrorPath);
}

function loopbackHealth(value, path, status, maxBytes, matches) {
  return new Promise(resolveHealth => {
    let done = false;
    const finish = status => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      resolveHealth(status);
    };
    const health = request({ host: localHost, port: Number(port(value)), path, method: "GET", agent: false }, response => {
      if (response.statusCode !== status) {
        finish("unexpected-response");
        response.destroy();
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        body += chunk;
        if (Buffer.byteLength(body) > maxBytes) {
          finish("unexpected-response");
          response.destroy();
        }
      });
      response.on("end", () => finish(matches(response.headers, body) ? "ready" : "unexpected-response"));
      response.on("error", () => finish("unavailable"));
    });
    const timeout = setTimeout(() => { finish("unavailable"); health.destroy(); }, 2000);
    health.on("error", () => finish("unavailable"));
    health.end();
  });
}

export function dashboardHealth(value) {
  return loopbackHealth(value, "/", 200, 128_000, (_headers, html) => html.includes("<title>Personal Agent</title>") &&
    html.includes('src="/dashboard.js"'));
}

export async function mobileHealth(value) {
  const [shell, api] = await Promise.all([
    loopbackHealth(value, "/", 200, 128_000, (_headers, html) => html.includes("<title>Personal Agent</title>") &&
      html.includes('src="/app.js"') && html.includes('href="/manifest.webmanifest"')),
    loopbackHealth(value, "/api/today", 401, 1024, (headers, body) => {
      if (!headers["content-type"]?.startsWith("application/json")) return false;
      try {
        const result = JSON.parse(body);
        return isPlainObject(result) && Object.keys(result).length === 1 && result.error === "Pair this device from the Mac.";
      } catch { return false; }
    }),
  ]);
  if (shell === "unexpected-response" || api === "unexpected-response") return "unexpected-response";
  return shell === "ready" && api === "ready" ? "ready" : "unavailable";
}

export function parsePowerDiagnostics({ custom, battery, capabilities, fileVault }) {
  const power = custom.split(/^AC Power:[ \t]*\n/m)[1]?.split(/^[^\s]/m, 1)[0] ?? "";
  const setting = key => Number(power.match(new RegExp(`^[ \\t]*${key}[ \\t]+(\\d+)[ \\t]*$`, "m"))?.[1] ?? NaN);
  const sleep = setting("sleep");
  const displaySleep = setting("displaysleep");
  return {
    powerSource: /Now drawing from 'AC Power'/.test(battery) ? "ac" : /Now drawing from 'Battery Power'/.test(battery) ? "battery" : "unknown",
    internalBattery: battery ? /InternalBattery/i.test(battery) : null,
    idleSleepOnAcMinutes: Number.isInteger(sleep) ? sleep : null,
    displaySleepOnAcMinutes: Number.isInteger(displaySleep) ? displaySleep : null,
    powerFailureAutoStartSupported: capabilities ? /^\s*autorestart\s*$/m.test(capabilities) : null,
    fileVault: /^FileVault is On\./m.test(fileVault) ? "on" : /^FileVault is Off\./m.test(fileVault) ? "off" : "unknown",
  };
}

export function parseClosedDisplayDiagnostics({ clamshell, displays }) {
  const lid = clamshell.match(/^\s*"AppleClamshellState"\s*=\s*(Yes|No)\s*$/m)?.[1];
  let externalDisplayDetected = null;
  try {
    const adapters = JSON.parse(displays).SPDisplaysDataType;
    if (Array.isArray(adapters)) {
      const connections = adapters.flatMap(adapter => Array.isArray(adapter?.spdisplays_ndrvs) ? adapter.spdisplays_ndrvs : []);
      const online = connections.filter(display => display?.spdisplays_online === "spdisplays_yes" &&
        typeof display.spdisplays_connection_type === "string");
      if (online.length) externalDisplayDetected = online.some(display => display.spdisplays_connection_type !== "spdisplays_internal");
    }
  } catch { /* Display inventory may be unavailable outside the console session. */ }
  return { lidState: lid === "Yes" ? "closed" : lid === "No" ? "open" : "unknown", externalDisplayDetected };
}

function diagnosticStatus(domain, configuredNative) {
  const value = (file, args) => {
    const result = command(file, args);
    return result.ok ? result.output : "";
  };
  const power = parsePowerDiagnostics({
    custom: value("/usr/bin/pmset", ["-g", "custom"]), battery: value("/usr/bin/pmset", ["-g", "batt"]),
    capabilities: value("/usr/bin/pmset", ["-g", "cap"]), fileVault: value("/usr/bin/fdesetup", ["status"]),
  });
  const closedDisplay = parseClosedDisplayDiagnostics({
    clamshell: value("/usr/sbin/ioreg", ["-r", "-n", "IOPMrootDomain", "-d", "1"]),
    displays: value("/usr/sbin/system_profiler", ["SPDisplaysDataType", "-json"]),
  });
  const consoleOwner = statIfPresent("/dev/console")?.uid;
  let displayAvailable = null;
  if (configuredNative && isAbsolute(configuredNative)) {
    try {
      const result = JSON.parse(value(configuredNative, ["status"]));
      if (result.schema === "personal-agent.native-status/v1" && typeof result.capabilities?.displayAvailable === "boolean") {
        displayAvailable = result.capabilities.displayAvailable;
      }
    } catch { /* The bridge can be unavailable in this session. */ }
  }
  return {
    architecture: process.arch,
    ...power,
    ...closedDisplay,
    currentUserOwnsConsole: typeof consoleOwner === "number" ? consoleOwner === process.getuid() : null,
    guiDomainAccessible: command(launchctl, ["print", domain]).ok,
    displayAvailableFromThisProcess: displayAvailable,
  };
}

// Removing the worker leaves the root helper; only the owner can remove it, with the Mac's password.
export function helperReminder(checkout, exists = () => existsSync(helperPath)) {
  if (!exists()) return null;
  const script = join(checkout, "scripts", "power-helper.mjs").replaceAll("'", "'\\''");
  return `The power helper is still installed. Remove it with:\n  node '${script}' uninstall`;
}

const listenerLabel = "local.personal-agent.listener";

// "Hey Baby" with the desktop app closed: native/Listener, built beside the desktop app by build-desktop.sh.
export async function installListener({ home, port: dashboardPort, directory, uid, secrets, run }) {
  const program = executable(join(home, "Applications", "Personal Agent Listener.app", "Contents", "MacOS", "PersonalAgentListener"),
    "the listener app (build it with npm run app:build)");
  mkdirSync(directory, { mode: 0o700, recursive: true });
  ownDirectory(directory, 0o022);
  const plist = join(directory, `${listenerLabel}.plist`);
  if (statIfPresent(plist)) throw new Error("The listener is already installed. Use listener-remove first.");
  await secrets.set(listenerSecretName, randomBytes(32).toString("hex"));
  writeFileSync(plist, renderPlist({ Label: listenerLabel, ProgramArguments: [program, "--port", port(dashboardPort)],
    LimitLoadToSessionType: "Aqua", RunAtLoad: true, KeepAlive: true, ThrottleInterval: 15, Umask: 0o077 }), { mode: 0o600, flag: "wx" });
  const domain = `gui/${uid}`;
  if (!run(launchctl, ["enable", `${domain}/${listenerLabel}`]).ok || !run(launchctl, ["bootstrap", domain, plist]).ok) {
    throw new Error("The listener plist is saved. Log in to the Mac desktop, then use listener-remove and listener-install.");
  }
}

export async function removeListener({ directory, uid, secrets, run }) {
  const plist = join(directory, `${listenerLabel}.plist`);
  const info = statIfPresent(plist);
  if (info) {
    if (!ownRegularFile(info)) throw new Error("The listener LaunchAgent file must be owned by you and private.");
    run(launchctl, ["bootout", `gui/${uid}/${listenerLabel}`]);
    unlinkSync(plist);
  }
  await secrets.remove(listenerSecretName);
}

// The listener only works with the worker, so stop and start take it along. Its plist and token stay.
export function stopListener({ directory, uid, run }) {
  if (!statIfPresent(join(directory, `${listenerLabel}.plist`))) return true;
  const target = `gui/${uid}/${listenerLabel}`;
  const disabled = run(launchctl, ["disable", target]).ok;
  const gone = run(launchctl, ["bootout", target]).ok || !run(launchctl, ["print", target]).ok;
  return disabled && gone;
}

export function startListener({ directory, uid, run }) {
  const plist = join(directory, `${listenerLabel}.plist`);
  if (!statIfPresent(plist)) return true;
  const target = `gui/${uid}/${listenerLabel}`;
  return run(launchctl, ["enable", target]).ok &&
    (run(launchctl, ["bootstrap", `gui/${uid}`, plist]).ok || run(launchctl, ["kickstart", target]).ok);
}

async function main([action, ...extra]) {
  if (extra.length || !["plan", "install", "start", "stop", "uninstall", "status", "diagnose", "mobile-on", "mobile-off", "listener-install", "listener-remove"].includes(action)) {
    throw new Error("Use agent-service.mjs plan|install|start|stop|uninstall|status|diagnose|mobile-on|mobile-off|listener-install|listener-remove.");
  }
  const home = realpathSync(homedir());
  const configuration = () => serviceConfiguration({ env: process.env, checkout: root, node: process.execPath, home });
  if (action === "plan") return process.stdout.write(renderPlist(configuration()));
  if (process.platform !== "darwin" || process.getuid() === 0) throw new Error("Use the macOS login account that will run Personal Agent.");
  const plistDirectory = join(home, "Library", "LaunchAgents");
  const plist = join(plistDirectory, `${label}.plist`);
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${label}`;
  const listener = () => ({ home, directory: plistDirectory, uid: process.getuid(), secrets: createKeychainSecrets(), run: command });
  if (action === "listener-install") {
    const worker = readInstalled(plist);
    if (!worker) throw new Error("Install the Personal Agent service first.");
    await installListener({ ...listener(), port: worker.EnvironmentVariables.AGENT_PORT });
    console.log("Hey Baby is listening in the background. Allow Microphone, Speech Recognition and Notifications when macOS asks.");
    return;
  }
  if (action === "listener-remove") {
    await removeListener(listener());
    console.log("The Hey Baby listener and its token are removed.");
    return;
  }
  if (action === "mobile-on" || action === "mobile-off") {
    const result = await configureMobileService({
      plist, env: process.env, enable: action === "mobile-on", launch: launchStatus(target),
      reload: configuration => reloadService({ domain, target, plist, configuration }),
    });
    const messages = {
      unchanged: "The mobile listener configuration is already set. Use status to verify readiness.",
      saved: "The mobile listener configuration is saved. Use start to run the worker.",
      reloaded: "The worker reloaded and passed its loopback readiness checks.",
    };
    console.log(messages[result]);
    return;
  }
  const beforeRemoval = action === "uninstall" ? statIfPresent(plist) : null;
  const installed = readInstalled(plist);
  const launch = launchStatus(target);

  if (action === "status" || action === "diagnose") {
    const variables = installed?.EnvironmentVariables;
    const status = await inspectService({ installed, launch, env: process.env });
    console.log(JSON.stringify({ ...status,
      ...(action === "diagnose" ? { hardware: diagnosticStatus(domain, variables?.AGENT_NATIVE_EXECUTABLE ?? process.env.AGENT_NATIVE_EXECUTABLE) } : {}),
    }, null, 2));
    if (action === "status" && !status.ready) process.exitCode = 1;
    return;
  }

  if (action === "install") {
    if (installed) throw new Error("The worker is already installed. Use start, or mobile-on and mobile-off to change the mobile listener.");
    if (launch.state !== "unloaded") throw new Error("Could not confirm that the service label is free in this macOS login session.");
    const config = configuration();
    const occupied = await dashboardHealth(config.EnvironmentVariables.AGENT_PORT);
    if (occupied !== "unavailable") throw new Error("Stop the existing process on this dashboard port before installing the worker.");
    stageServiceFiles(config, plistDirectory);
  } else if (!installed) {
    throw new Error("Install the Personal Agent service first.");
  }

  if (action === "install" || action === "start") {
    if (action === "start") validateStartPaths(installed);
    const enabled = command(launchctl, ["enable", target]).ok;
    const started = enabled && (
      launch.state === "running" || command(launchctl, ["bootstrap", domain, plist]).ok || command(launchctl, ["kickstart", target]).ok
    );
    if (!started) {
      throw new Error("The plist is saved. Log in to the Mac desktop and retry using start.");
    }
    console.log("Personal Agent is enabled for this login. Use status to verify readiness.");
    if (!startListener(listener())) console.log("The Hey Baby listener did not start. Use listener-remove, then listener-install.");
    return;
  }

  if (action === "uninstall" && (!beforeRemoval || !sameServiceFile(beforeRemoval, lstatSync(plist)))) {
    throw new Error("The service file changed before removal. Review it before retrying.");
  }
  if (!command(launchctl, ["disable", target]).ok ||
      (launch.state !== "unloaded" && !command(launchctl, ["bootout", target]).ok && launchStatus(target).state !== "unloaded")) {
    throw new Error("Could not confirm the worker stopped. The private data and service file are retained.");
  }
  if (beforeRemoval) {
    ownDirectory(plistDirectory, 0o022);
    const current = lstatSync(plist);
    if (!sameServiceFile(beforeRemoval, current)) {
      throw new Error("The service file changed while stopping the worker. Review it before retrying removal.");
    }
    unlinkSync(plist);
  }
  if (action === "uninstall" && statIfPresent(join(plistDirectory, `${listenerLabel}.plist`))) await removeListener(listener());
  if (action === "stop" && !stopListener(listener())) throw new Error("The worker stopped, but the Hey Baby listener did not. Use listener-remove.");
  console.log(`Personal Agent service ${action === "stop" ? "stopped" : "removed"}. Task data is retained.`);
  const reminder = action === "uninstall" ? helperReminder(root) : null;
  if (reminder) console.log(reminder);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.code ? `The service operation failed (${error.code}).` : error.message);
    process.exitCode = 1;
  });
}
