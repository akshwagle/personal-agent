import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readGoogleDesignation, readPrivateJson } from "../src/calendar.js";
import { privateDataDir } from "../src/data-dir.js";
import { createFcmPush } from "../src/fcm-push.js";
import { readInstalled } from "./agent-service.mjs";
import { checkAndroidConfig, provisionFirebase } from "./firebase-provision.mjs";

const exec = promisify(execFile);
const android = fileURLToPath(new URL("../mobile/android/", import.meta.url));
const app = "local.personalagent.android";
const action = process.argv[2] ?? "setup";
process.umask(0o077);

async function runTerminal(program, args, options, failure) {
  await new Promise((resolve, reject) => {
    const child = spawn(program, args, { ...options, stdio: "inherit" });
    child.on("error", () => reject(new Error(failure)));
    child.on("exit", code => code === 0 ? resolve() : reject(new Error(failure)));
  });
}

let config;
try {
  if (process.argv.length > 3 || !["setup", "verify", "build"].includes(action)) throw new Error("Use mobile:firebase -- setup, verify or build.");
  const info = readInstalled(join(homedir(), "Library/LaunchAgents/local.personal-agent.worker.plist"));
  const data = privateDataDir(info?.EnvironmentVariables.AGENT_DATA_DIR);
  const project = readPrivateJson(join(data, ".google-desktop-client.json"), 8192).installed?.project_id;
  const email = readGoogleDesignation(data);
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project ?? "") || !email) throw new Error("The project needs its designated Google account and Desktop OAuth project.");
  const keyPath = join(data, "mobile-fcm-service-account.json");
  const clientPath = join(data, "google-services.json");
  const verify = () => createFcmPush({ keyPath, projectId: project, packageName: app }).verifySender();
  if (action === "setup") {
    if (!process.stdin.isTTY) throw new Error("Open Terminal on the Mac and run npm run mobile:firebase so Google can complete sign-in.");
    config = await mkdtemp(join(tmpdir(), "personal-agent-firebase-"));
    // Only the temporary setup CLI gets the administrator login.
    const env = { HOME: homedir(), PATH: process.env.PATH, LANG: "en_US.UTF-8", CLOUDSDK_CONFIG: config,
      CLOUDSDK_CORE_DISABLE_USAGE_REPORTING: "true", CLOUDSDK_CORE_DISABLE_FILE_LOGGING: "true" };
    const cloud = async (args, label) => {
      try {
        const out = await exec("gcloud", [...args, "--account=" + email, "--project=" + project, "--quiet"], { env, timeout: 120000, maxBuffer: 2 * 1024 * 1024 });
        return out.stdout.trim();
      } catch { throw new Error(label + " failed. Check project membership, API access and organization policy."); }
    };
    console.log("Opening Google sign-in for the designated Personal Agent project.");
    await runTerminal("gcloud", ["auth", "login", email, "--brief"], { env }, "Google Cloud sign-in did not finish. Check gcloud is installed and retry in Terminal.");
    const active = await cloud(["auth", "list", "--filter=status:ACTIVE", "--format=value(account)"], "Checking signed-in account");
    if (active.toLowerCase() !== email.toLowerCase()) throw new Error("Sign in with the designated Google account.");
    await provisionFirebase({ project, data, cloud, verify });
  } else {
    const check = await verify();
    if (!check.verified) throw new Error("FCM sender validation is pending (" + check.reason + ").");
  }
  console.log("FCM accepted a validation-only request. No notification was sent.");
  if (action !== "verify") {
    checkAndroidConfig(readPrivateJson(clientPath, 131072), project);
    const env = { ...process.env, ANDROID_HOME: process.env.ANDROID_HOME || join(homedir(), "Library/Android/sdk") };
    await runTerminal("./gradlew", ["testDebugUnitTest", "assembleRelease", "-PagentGoogleServices=" + clientPath], { cwd: android, env }, "The Firebase-configured Android build failed.");
    await runTerminal("./sign-apk.sh", [], { cwd: android, env }, "The Android signing or signature check failed.");
    console.log("Signed Firebase APK ready. Reload the idle Mac worker to pick up its sender, then pair the phone and enable notifications.");
  }
} catch (error) {
  console.error(error instanceof SyntaxError ? "Invalid JSON from the provider or private configuration file." : error.message);
  process.exitCode = 1;
} finally {
  if (config) await rm(config, { recursive: true, force: true });
}
