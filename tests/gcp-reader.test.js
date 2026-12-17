import assert from "node:assert/strict";
import test from "node:test";
import { buildGcpBody, createGcpReader, GcpError, runGcpRead } from "../src/gcp-reader.js";
import { understandLocally } from "../src/intent.js";
import { decide } from "../src/permissions.js";

const calls = [];
const exec = async (command, args) => {
  calls.push([command, ...args]);
  if (args[0] === "auth") return { code: 0, out: JSON.stringify([{ account: "me@example.com", status: "ACTIVE" }]) };
  return { code: 0, out: JSON.stringify([{ name: "vm-1", status: "RUNNING", ignoredMetadata: "private fixture field" }]) };
};

test("reports the signed-in account, or that sign-in is needed", async () => {
  assert.deepEqual(await createGcpReader({ exec }).status(), { state: "connected", account: "me@example.com" });
  const none = createGcpReader({ exec: async () => ({ code: 0, out: "[]" }) });
  assert.equal((await none.status()).state, "sign-in-needed");
  const missing = createGcpReader({ exec: async () => { throw new Error("ENOENT"); } });
  assert.equal((await missing.status()).state, "not-installed");
});

test("runs only fixed read-only listings and validates the project id", async () => {
  calls.length = 0;
  const reader = createGcpReader({ exec });
  const account = "me@example.com";
  const result = await reader.read({ what: "instances", project: "my-project-123", account });
  assert.match(result.text, /vm-1/);
  assert.deepEqual(JSON.parse(result.text), [{ name: "vm-1", status: "RUNNING" }]);
  assert.deepEqual(calls[0].slice(0, 4), ["gcloud", "compute", "instances", "list"]);
  assert.ok(calls[0].includes("--project=my-project-123"));
  assert.ok(calls[0].includes("--account=" + account));
  assert.ok(calls[0].includes("--format=json(name,zone,status)"));
  for (const bad of [{ what: "delete-everything" }, { what: "constructor" }, { what: "instances" },
    { what: "instances", project: "x; rm -rf /" }, { what: "instances", project: "--impersonate-service-account=a" }, { what: "projects", project: "my-project-123" }]) {
    await assert.rejects(reader.read({ account, ...bad }), GcpError);
  }
  assert.equal(calls.length, 1);
});

const project = "my-project-123";
const account = "me@example.com";
const latest = "2026-12-08T10:30:00.000Z";
const logRow = {
  timestamp: "2026-12-08T10:30:00.000000000Z", severity: "ERROR", logName: `projects/${project}/logs/private-stream`,
  textPayload: "private message", jsonPayload: { token: "private secret" }, protoPayload: { name: "private protocol" },
  resource: { labels: { instance_id: "private instance" } }, insertId: "private identifier",
};

function metadataReader(reply, { configuration = () => ({}), env = {} } = {}) {
  const calls = [];
  const reader = createGcpReader({ env, now: () => Date.parse(latest), async exec(command, args, options) {
    calls.push({ command, args, ...options });
    if (args[0] === "auth") return { code: 0, out: JSON.stringify([{ account, status: "ACTIVE" }]) };
    return { code: 0, out: JSON.stringify(args[0] === "config" ? configuration() : reply) };
  } });
  return { reader, calls };
}

test("Cloud Logging uses one bounded exact-project query and returns only canonical timestamp and severity", async () => {
  const { reader, calls } = metadataReader([logRow], { env: { CLOUDSDK_CORE_LOG_HTTP: "true", CLOUDSDK_CORE_DISABLE_FILE_LOGGING: "false" } });
  const read = { source: "gcp", what: "logs", project };
  const prompt = "show the latest Google Cloud warnings";
  assert.deepEqual(buildGcpBody({ fields: read, prompt }), { prompt, mode: "source-read", runner: "local", read });
  const result = await reader.read({ ...read, account });
  assert.deepEqual(JSON.parse(result.text), [{ timestamp: latest, severity: "ERROR" }]);
  assert.deepEqual(calls.map(call => call.args[0]), ["config", "logging", "config"]);
  assert.equal(calls[1].command, "gcloud");
  assert.deepEqual(calls[1].args, ["logging", "read",
    `severity>=WARNING AND logName =~ "^projects/${project}/logs/" AND timestamp >= "2026-12-07T10:30:00.000Z" AND timestamp <= "${latest}"`,
    "--format=json(logName,timestamp,severity)", "--limit=25", "--order=desc", "--quiet", `--account=${account}`, `--project=${project}`]);
  assert.deepEqual(calls[1].env, { CLOUDSDK_CORE_LOG_HTTP: "false", CLOUDSDK_CORE_DISABLE_FILE_LOGGING: "true" });
  const empty = metadataReader([]);
  assert.deepEqual(JSON.parse((await empty.reader.read({ ...read, account })).text), []);
});

test("Cloud Logging fails closed for an unbound, out-of-window, or oversized result", async () => {
  for (const reply of [Array(26).fill(logRow), {}, [{ ...logRow, logName: "projects/other-project/logs/private" }],
    [{ ...logRow, severity: "INFO" }], [{ ...logRow, timestamp: "2026-12-07T10:29:59.999Z" }],
    [{ ...logRow, timestamp: "2026-12-08T10:30:00.001Z" }], [{ ...logRow, timestamp: "2026-12-08T10:30:00.000000001Z" }],
    [{ ...logRow, timestamp: "2026-12-08T16:00:00+05:30" }]]) {
    await assert.rejects(metadataReader(reply).reader.read({ what: "logs", project, account }), { code: "gcp_scope_mismatch" });
  }
});

test("Cloud billing returns the exact project's enabled flag without its billing account", async () => {
  const input = { what: "billing", project, account };
  const { reader, calls } = metadataReader({ projectId: project, billingEnabled: false, billingAccountName: "private account" });
  assert.deepEqual(JSON.parse((await reader.read(input)).text), { projectId: project, billingEnabled: false });
  assert.deepEqual(calls[1].args, ["billing", "projects", "describe", project, "--format=json(projectId,billingEnabled)", "--quiet",
    `--account=${account}`, `--project=${project}`]);
  for (const reply of [{ projectId: "not-my-project", billingEnabled: true }, { projectId: project, billingEnabled: "false" }, { projectId: project }]) {
    await assert.rejects(metadataReader(reply).reader.read(input), { code: "gcp_scope_mismatch" });
  }
  for (const what of ["logs", "billing"]) {
    await assert.rejects(reader.read({ what, account }), GcpError);
    await assert.rejects(reader.read({ what, project: "--unbound", account }), GcpError);
  }
  assert.equal(calls.length, 3);
});

test("checks Cloud credential overrides and standing revocation before metadata provider I/O", async () => {
  const run = (reader, authorize = () => true) => runGcpRead({ reader, read: { source: "gcp", what: "logs", project }, bindingId: account, authorize });
  for (const env of [{ CLOUDSDK_AUTH_ACCESS_TOKEN: "private" }, { CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT: "other@account.invalid" },
    { CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "ignored-file" }, { CLOUDSDK_API_ENDPOINT_OVERRIDES_LOGGING: "https://example.invalid" },
    { CLOUDSDK_BILLING_QUOTA_PROJECT: "another-project" }]) {
    const { reader, calls } = metadataReader([logRow], { env });
    await assert.rejects(run(reader), { code: "gcp_account_override" });
    assert.deepEqual(calls.map(call => call.args[0]), ["auth"]);
  }
  let grant = true;
  const revoked = metadataReader([logRow], { configuration() { grant = false; return {}; } });
  await assert.rejects(run(revoked.reader, () => grant), { code: "gcp_revoked" });
  assert.deepEqual(revoked.calls.map(call => call.args[0]), ["auth", "config"]);
  let configChecks = 0;
  const changed = metadataReader([logRow], { configuration() {
    return ++configChecks > 1 ? { auth: { access_token_file: "private path" } } : {};
  } });
  await assert.rejects(run(changed.reader), { code: "gcp_account_override" });
  assert.deepEqual(changed.calls.map(call => call.args[0]), ["auth", "config", "logging", "config"]);
  const checked = await run(metadataReader([logRow]).reader);
  assert.equal(checked.verified, true);
});

test("Google Cloud preparation has no data and dispatch rejects a changed account or revoked generation", async () => {
  const account = "me@example.com";
  const prompt = "list my GCP projects";
  const read = { source: "gcp", what: "projects" };
  assert.deepEqual(buildGcpBody({ fields: { what: "projects" }, prompt }), { mode: "source-read", runner: "local", prompt, read });
  assert.equal(buildGcpBody({ fields: { what: "instances" }, prompt }), null);
  const approved = { read, bindingId: account };
  let current = account;
  let reads = 0;
  let grant = true;
  let invalidateAfterRead = false;
  const reader = {
    async status() { return { state: "connected", account: current }; },
    async read(input) {
      assert.equal(input.account, account);
      reads++;
      if (invalidateAfterRead) grant = false;
      return { text: "[{}]" };
    },
  };
  const run = () => runGcpRead({ ...approved, reader, authorize: () => grant });
  current = "someone-else@example.invalid";
  await assert.rejects(run(), { code: "gcp_account_changed" });
  assert.equal(reads, 0);
  current = account;
  assert.equal((await run()).verified, true);
  invalidateAfterRead = true;
  await assert.rejects(run(), { code: "gcp_revoked" });
  assert.equal(reads, 2);
});

test("understands a GCP question, and deleting or spending always asks", () => {
  const intent = understandLocally("list my gcp projects", new Date("2026-12-08T10:00:00"));
  assert.equal(intent.kind, "gcp-read");
  assert.equal(intent.fields.what, "projects");
  assert.equal(understandLocally("show my cloud run services on gcp", new Date()).fields.what, "run");
  for (const action of ["gcp-delete", "gcp-spend"]) assert.equal(decide({ action, app: "gcp", grants: new Set([action]) }).result, "approve");
});
