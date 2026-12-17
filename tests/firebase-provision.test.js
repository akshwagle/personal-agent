import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkAndroidConfig, provisionFirebase } from "../scripts/firebase-provision.mjs";

const project = "fixture-firebase";
const number = "12345678";
const appId = "1:12345678:android:abc123";
const app = { appId, packageName: "local.personalagent.android" };
const service = "personal-agent-fcm@" + project + ".iam.gserviceaccount.com";
const client = { project_info: { project_id: project, project_number: number }, client: [{
  client_info: { mobilesdk_app_id: appId, android_client_info: { package_name: app.packageName } },
  api_key: [{ current_key: "synthetic_firebase_build_value" }],
}] };
const role = "roles/firebasecloudmessaging.admin";

async function fixture(t, overrides = {}) {
  const data = await mkdtemp(join(tmpdir(), "firebase-provision-test-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const state = { firebase: false, app: false, service: false, bindings: [], keys: [], creates: [], verified: 0, ...overrides };
  const cloud = async args => {
    if (args[0] === "projects" && args[1] === "describe") return number;
    if (args[0] === "services") return "";
    if (args[0] === "auth") return "fixture-token";
    if (args[2] === "list") return JSON.stringify(state.service ? [{ email: service }] : []);
    if (args[2] === "create") { state.service = true; state.creates.push("service"); return ""; }
    if (args[1] === "get-iam-policy") return JSON.stringify({ bindings: state.bindings });
    if (args[1] === "add-iam-policy-binding") {
      assert.ok(args.includes("--member=serviceAccount:" + service));
      assert.ok(args.includes("--role=" + role));
      state.bindings.push({ role, members: ["serviceAccount:" + service] });
      return "";
    }
    if (args[3] === "list") return JSON.stringify(state.keys);
    if (args[3] === "create") {
      await writeFile(args[4], JSON.stringify({ client_email: service }), { mode: 0o600, flag: "wx" });
      state.keys.push({ name: "fixture-key" }); state.creates.push("key"); return "";
    }
    assert.fail("unexpected setup command");
  };
  const transport = async (url, options) => {
    const u = new URL(url);
    assert.equal(u.origin, "https://firebase.googleapis.com");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer fixture-token");
    assert.equal(options.headers["X-Goog-User-Project"], project);
    const path = decodeURIComponent(u.pathname).slice("/v1beta1/".length);
    const firebase = { projectId: project, projectNumber: number };
    if (path === "projects/" + project) return Response.json(state.firebase ? firebase : {}, { status: state.firebase ? 200 : 404 });
    if (path.endsWith(":addFirebase")) { state.firebase = true; state.creates.push("firebase"); return Response.json({ name: "operations/setup" }); }
    if (path === "operations/setup") return Response.json({ done: true, response: firebase });
    if (path.endsWith("/androidApps") && options.method === "POST") {
      state.app = true; state.creates.push("android"); return Response.json({ done: true, response: app });
    }
    if (path.endsWith("/androidApps")) {
      return Response.json(u.searchParams.get("pageToken") ? { apps: state.app ? [app] : [] } : { nextPageToken: "page2" });
    }
    if (path.endsWith("/" + appId + "/config")) {
      return Response.json({ configFileContents: Buffer.from(JSON.stringify(client)).toString("base64") });
    }
    assert.fail("unexpected management request");
  };
  const setup = () => provisionFirebase({ project, data, cloud, transport, wait: async () => {},
    verify: async () => { state.verified++; return { verified: true }; } });
  return { setup, state, data };
}

test("provisions the exact Android app and dedicated sender, then reuses them on retry", async t => {
  const { setup, state, data } = await fixture(t);
  await setup();
  await setup();
  assert.deepEqual(state.creates, ["firebase", "android", "service", "key"]);
  assert.equal(state.verified, 2);
  assert.deepEqual(JSON.parse(await readFile(join(data, "google-services.json"))), client);
  assert.equal((await stat(join(data, "google-services.json"))).mode & 0o777, 0o600);
});

test("avoids duplicate sender keys after uncertain provisioning", async t => {
  const { setup, state } = await fixture(t, { service: true, keys: [{ name: "key-without-local-copy" }] });
  await assert.rejects(setup(), /sender key already exists/);
  assert.ok(!state.creates.includes("key"));
  assert.equal(state.verified, 0);
});

test("keeps an existing broader or conditional IAM account binding out of the sender setup", async t => {
  const { setup, state } = await fixture(t, { service: true, bindings: [{ role: "roles/editor", members: ["serviceAccount:" + service] }] });
  await assert.rejects(setup(), /Review them in IAM/);
  assert.ok(!state.creates.includes("key"));
});

test("rejects mismatched project, sender number, package, or Firebase app ID before building", () => {
  checkAndroidConfig(client, project, appId);
  assert.throws(() => checkAndroidConfig(client, "different-project", appId));
  assert.throws(() => checkAndroidConfig(client, project, appId + "f"));
  assert.throws(() => checkAndroidConfig({ ...client, project_info: { ...client.project_info, project_number: "87654321" } }, project));
  assert.throws(() => checkAndroidConfig({ ...client, client: [] }, project));
});
