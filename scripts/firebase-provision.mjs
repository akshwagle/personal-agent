import { lstat, mkdir, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readPrivateJson } from "../src/calendar.js";

const senderId = "personal-agent-fcm";
const role = "roles/firebasecloudmessaging.admin";
const appName = "local.personalagent.android";
const exists = file => lstat(file).then(() => true, error => {
  if (error.code === "ENOENT") return false;
  throw error;
});

export function checkAndroidConfig(config, project, appId) {
  const number = config?.project_info?.project_number;
  const candidates = config?.client?.filter(client => client?.client_info?.android_client_info?.package_name === appName);
  const identity = candidates?.[0]?.client_info?.mobilesdk_app_id;
  if (config?.project_info?.project_id !== project || !/^\d{5,30}$/.test(number) || candidates?.length !== 1 ||
      typeof identity !== "string" || !/^1:\d+:android:[a-f0-9]+$/.test(identity) || identity.split(":")[1] !== number ||
      (appId && identity !== appId) || !/^[A-Za-z0-9_-]{20,120}$/.test(candidates[0]?.api_key?.[0]?.current_key ?? "")) {
    throw new Error("Firebase returned an Android configuration for a different or invalid project, sender or package.");
  }
}

export async function provisionFirebase({ project, data, cloud, verify, transport = fetch, wait = delay }) {
  const key = join(data, "mobile-fcm-service-account.json");
  const clientFile = join(data, "google-services.json");
  const lock = join(data, ".firebase-setup-lock");
  await mkdir(lock, { mode: 0o700 }).catch(error => {
    if (error.code === "EEXIST") throw new Error("Another setup holds the Firebase setup lock. Check that run before retrying.");
    throw error;
  });
  try {
    if (await exists(clientFile)) checkAndroidConfig(readPrivateJson(clientFile, 131072), project);
    const service = senderId + "@" + project + ".iam.gserviceaccount.com";
    const keyPresent = await exists(key);
    if (keyPresent && readPrivateJson(key, 16384).client_email !== service) {
      throw new Error("An existing sender is installed. Keep it and use verify, or review it locally before changing the sender.");
    }
    const number = await cloud(["projects", "describe", project, "--format=value(projectNumber)"], "Checking the project");
    if (!/^\d{5,30}$/.test(number)) throw new Error("Google Cloud did not confirm this project's number.");
    await cloud(["services", "enable", "firebase.googleapis.com", "fcm.googleapis.com", "iam.googleapis.com"], "Enabling Firebase services");
    const token = await cloud(["auth", "print-access-token"], "Authorizing Firebase setup");
    const request = async (path, body, allowMissing = false) => {
      const response = await transport("https://firebase.googleapis.com/v1beta1/" + path, {
        method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(30000),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Goog-User-Project": project },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (allowMissing && response.status === 404) return null;
      if (!response.ok) throw new Error("Firebase management returned HTTP " + response.status + ". Check Firebase access and any pending terms in the project console.");
      return response.json();
    };
    const finish = async operation => {
      for (let attempt = 0; attempt < 60; attempt++) {
        if (operation.error) throw new Error("Firebase could not finish the setup operation. Review the project in Firebase Console.");
        if (operation.done) return operation.response;
        if (!/^operations\/[a-zA-Z0-9_.:%-]+$/.test(operation.name ?? "")) throw new Error("Invalid Firebase operation name.");
        await wait(2000);
        operation = await request(operation.name);
      }
      throw new Error("Firebase setup is still pending. Retry after the operation finishes.");
    };
    const base = "projects/" + project;
    let firebase = await request(base, null, true);
    if (!firebase) firebase = await finish(await request(base + ":addFirebase", {}));
    if (firebase?.projectId !== project || String(firebase.projectNumber) !== number) throw new Error("Firebase project identity mismatch.");
    let pageToken = "";
    const matches = [];
    do {
      const page = await request(base + "/androidApps?pageSize=100&pageToken=" + encodeURIComponent(pageToken));
      matches.push(...(page.apps ?? []).filter(app => app.packageName === appName));
      pageToken = page.nextPageToken;
    } while (pageToken);
    if (matches.length > 1) throw new Error("Multiple Firebase Android apps match this package.");
    const app = matches[0] ?? await finish(await request(base + "/androidApps", { packageName: appName, displayName: "Personal Agent" }));
    if (app?.packageName !== appName || !/^1:\d+:android:[a-f0-9]+$/.test(app.appId) || app.appId.split(":")[1] !== number) throw new Error("Firebase app identity mismatch.");
    const payload = await request(base + "/androidApps/" + encodeURIComponent(app.appId) + "/config");
    const client = JSON.parse(Buffer.from(payload.configFileContents, "base64").toString("utf8"));
    checkAndroidConfig(client, project, app.appId);
    if (await exists(clientFile)) {
      checkAndroidConfig(readPrivateJson(clientFile, 131072), project, app.appId);
    }
    const stageClient = join(lock, "google-services.json");
    await writeFile(stageClient, JSON.stringify(client) + "\n", { mode: 0o600, flag: "wx" });
    await rename(stageClient, clientFile);
    const accounts = JSON.parse(await cloud(["iam", "service-accounts", "list", "--format=json(email,disabled)"], "Checking the notification sender"));
    const existing = accounts.find(account => account.email === service);
    if (existing?.disabled) throw new Error("The notification sender is disabled in IAM.");
    if (!existing) await cloud(["iam", "service-accounts", "create", senderId, "--display-name=Personal Agent notifications"], "Creating the notification sender");
    const policy = JSON.parse(await cloud(["projects", "get-iam-policy", project, "--format=json(bindings)"], "Checking sender permissions"));
    const member = "serviceAccount:" + service;
    const bindings = (policy.bindings ?? []).filter(binding => binding.members?.includes(member));
    if (bindings.some(binding => binding.role !== role || binding.condition)) throw new Error("The sender has other or conditional project grants. Review them in IAM before setup.");
    if (!bindings.length) await cloud(["projects", "add-iam-policy-binding", project, "--member=" + member, "--role=" + role, "--condition=None"], "Granting the notification sender role");
    if (!keyPresent) {
      const existingKeys = JSON.parse(await cloud(["iam", "service-accounts", "keys", "list", "--iam-account=" + service, "--managed-by=user", "--format=json(name)"], "Checking existing sender keys"));
      if (existingKeys.length) throw new Error("A sender key already exists. Restore its private key file or review the old key in IAM before retrying.");
      // gcloud creates the file in the private worker directory. Keep it across retries if IAM is still propagating.
      await cloud(["iam", "service-accounts", "keys", "create", key, "--iam-account=" + service, "--key-file-type=json"], "Creating the private sender key");
    }
    const result = await verify();
    if (!result.verified) throw new Error("FCM sender validation is pending (" + result.reason + "). Retry verify after IAM propagation.");
  } finally {
    await unlink(join(lock, "google-services.json")).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(lock);
  }
}
