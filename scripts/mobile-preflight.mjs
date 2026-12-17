import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, readFile, realpath } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readInstalled } from "./agent-service.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const firebaseNames = ["google_app_id", "google_api_key", "gcm_defaultSenderId", "project_id"];

async function run(program, args, timeout = 4000) {
  try {
    const { stdout } = await exec(program, args, { cwd: root, timeout, maxBuffer: 1_048_576 });
    return { state: "observed", stdout };
  } catch (error) {
    return { state: error.code === "ENOENT" ? "tool-unavailable" : "check-failed" };
  }
}

async function tool(candidates, fallback) {
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; }
    catch { /* Try the next installed executable. */ }
  }
  return fallback;
}

function json(result) {
  if (result.state !== "observed") return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

export function adbCounts(output) {
  const result = { physical: 0, physicalReady: 0, emulators: 0, emulatorsReady: 0 };
  for (const row of output.matchAll(/^([^\s]+)\t([^\s]+)(?:[ \t][^\n]*)?$/gm)) {
    const [, reference, state] = row;
    if (/^emulator-\d+$/.test(reference)) {
      result.emulators++;
      if (state === "device") result.emulatorsReady++;
    } else {
      result.physical++;
      if (state === "device") result.physicalReady++;
    }
  }
  return result;
}

export function readAdbDevices(port = 5037) {
  return new Promise(resolveDevices => {
    const socket = connect({ host: "127.0.0.1", port });
    const failure = { state: "check-failed" };
    const chunks = [];
    let bytes = 0;
    const timeout = setTimeout(() => finish(failure), 2000);

    function finish(result) {
      clearTimeout(timeout);
      socket.destroy();
      resolveDevices(result);
    }

    // The SDK client can start or replace an ADB server. Query the existing loopback server directly.
    socket.once("connect", () => socket.write("000Chost:devices"));
    socket.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > 0xffff + 8) finish(failure);
      else chunks.push(chunk);
    });
    socket.once("end", () => {
      const response = Buffer.concat(chunks, bytes);
      const header = response.subarray(0, 8).toString("ascii");
      const length = /^OKAY([0-9a-fA-F]{4})$/.exec(header)?.[1];
      finish(length && parseInt(length, 16) === bytes - 8 ? adbCounts(response.subarray(8).toString("utf8")) : failure);
    });
    socket.once("error", error => finish(error.code === "ECONNREFUSED" ? { state: "server-unavailable" } : failure));
  });
}

export function apkFirebaseResources(output) {
  const names = new Set([...output.matchAll(/^\s*resource 0x[0-9a-fA-F]+ string\/([\w]+)\s*$/gm)].map(([, name]) => name));
  const included = firebaseNames.filter(name => names.has(name)).length;
  return included === firebaseNames.length ? "present" : included === 0 ? "absent" : "incomplete";
}

// The state the worker writes for the direct phone link (no addresses or secrets). "idle" means no phone is paired.
export function linkReport(text, workerReady) {
  let value = null;
  try { value = JSON.parse(text); } catch { /* No report yet. */ }
  const state = workerReady && { idle: "not-paired", waiting: "waiting", connected: "connected" }[value?.state];
  return state ? { state, path: ["direct", "relay"].includes(value.path) ? value.path : null } : { state: "unknown", path: null };
}

async function linkStatusText(installed) {
  if (!installed) return null;
  try {
    const file = join(installed.EnvironmentVariables.AGENT_DATA_DIR, "direct-link-status.json");
    const stat = await lstat(file);
    return stat.isFile() && stat.size <= 1024 ? await readFile(file, "utf8") : null;
  } catch { return null; }
}

async function installedWorker(home) {
  try { return readInstalled(join(await realpath(home), "Library", "LaunchAgents", "local.personal-agent.worker.plist")); }
  catch { return null; }
}

async function serviceAccountPresence(installed) {
  if (!installed) return "unknown";
  try {
    const file = join(installed.EnvironmentVariables.AGENT_DATA_DIR, "mobile-fcm-service-account.json");
    const stat = await lstat(file);
    return stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 && (stat.mode & 0o7777) === 0o600 &&
      stat.size > 0 && stat.size <= 16_384 && await realpath(file) === file ? "present-private" : "unsafe-metadata";
  } catch (error) { return error.code === "ENOENT" ? "absent" : "unavailable"; }
}

function serviceView(status) {
  if (!status) return null;
  const { ready, mobile, hardware } = status;
  return {
    ready: ready === true,
    mobileLoopbackReady: mobile?.configured === true && mobile.binding === "loopback" && mobile.http === "ready",
    powerSource: ["ac", "battery"].includes(hardware?.powerSource) ? hardware.powerSource : "unknown",
    lidState: ["open", "closed"].includes(hardware?.lidState) ? hardware.lidState : "unknown",
    externalDisplayDetected: typeof hardware?.externalDisplayDetected === "boolean" ? hardware.externalDisplayDetected : null,
    idleSleepOnAcMinutes: Number.isInteger(hardware?.idleSleepOnAcMinutes) ? hardware.idleSleepOnAcMinutes : null,
  };
}

async function apkStatus(sdkDirs) {
  const path = join(root, "mobile", "android", "app", "build", "outputs", "apk", "release", "personal-agent.apk");
  const stat = await lstat(path).catch(() => null);
  if (!stat?.isFile()) return { state: stat ? "unexpected-file" : "absent" };
  const artifacts = ["apksigner", "aapt2"].map(name => tool(sdkDirs.map(dir => join(dir, "build-tools", "36.0.0", name)), name));
  const [apksigner, aapt2] = await Promise.all(artifacts);
  const [signature, resources] = await Promise.all([
    run(apksigner, ["verify", "--verbose", path], 8000),
    run(aapt2, ["dump", "resources", "--no-values", path]),
  ]);
  return {
    state: "present",
    signature: signature.state === "observed" ? {
      verified: /^Verifies\s*$/m.test(signature.stdout),
      v2: /^Verified using v2 scheme[^\n]*: true\s*$/m.test(signature.stdout),
      v3: /^Verified using v3 scheme[^\n]*: true\s*$/m.test(signature.stdout),
    } : { state: signature.state },
    firebaseClient: resources.state === "observed" ? apkFirebaseResources(resources.stdout) : resources.state,
  };
}

async function preflight() {
  const home = homedir();
  const sdkDirs = [...new Set([process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(home, "Library", "Android", "sdk")]
    .filter(value => typeof value === "string" && isAbsolute(value)))];
  const installed = await installedWorker(home);
  const [service, devices, apk, key, linkText] = await Promise.all([
    run(process.execPath, [join(root, "scripts", "agent-service.mjs"), "diagnose"], 15_000).then(json),
    readAdbDevices(),
    apkStatus(sdkDirs),
    serviceAccountPresence(installed),
    linkStatusText(installed),
  ]);
  const mac = serviceView(service);
  return {
    mac,
    link: linkReport(linkText, mac?.ready === true),
    adb: devices,
    apk,
    firebaseServiceAccount: key,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) {
    console.error("Use npm run mobile:preflight without arguments.");
    process.exitCode = 1;
  } else {
    try { console.log(JSON.stringify(await preflight(), null, 2)); }
    catch {
      console.error("The mobile preflight could not read local readiness metadata.");
      process.exitCode = 1;
    }
  }
}
