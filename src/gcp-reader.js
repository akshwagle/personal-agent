// Read-only Google Cloud lookups through the owner's pinned gcloud account.
import { gcpAccountId, gcpProjectId } from "./access-policy.js";
import { sourceReadResult } from "./read-request.js";
import { runAsync } from "./run-async.js";
import { redactSecrets } from "./secrets.js";

export class GcpError extends Error {
  constructor(message, code = "gcp_unavailable") {
    super(message);
    this.code = code;
  }
}

// Each listing is one fixed command. A name that is not in this table is refused.
const listings = {
  projects: ["projects", "list"],
  instances: ["compute", "instances", "list"],
  run: ["run", "services", "list"],
  functions: ["functions", "list"],
  buckets: ["storage", "buckets", "list"],
  sql: ["sql", "instances", "list"],
  clusters: ["container", "clusters", "list"],
  logs: ["logging", "read"],
  billing: ["billing", "projects", "describe"],
};
export const gcpListings = Object.freeze(Object.keys(listings));
const fieldsByListing = {
  projects: ["projectId", "name", "lifecycleState"],
  instances: ["name", "zone", "status"],
  run: ["metadata.name"],
  functions: ["name", "state", "status"],
  buckets: ["name", "location", "storageClass"],
  sql: ["name", "region", "state", "databaseVersion"],
  clusters: ["name", "location", "status"],
};

const dayMs = 86_400_000;
const logLimit = 25;
const logSeverities = new Set(["WARNING", "ERROR", "CRITICAL", "ALERT", "EMERGENCY"]);
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const authOverrides = ["access_token_file", "credential_file_override", "impersonate_service_account"];

function parsedOutput(out) {
  try { return JSON.parse(out); } catch { throw new GcpError("Google Cloud did not return a checked response."); }
}

function listingText(out, fields) {
  const rows = parsedOutput(out);
  if (!Array.isArray(rows) || rows.length > 50) throw new GcpError("Google Cloud did not return a checked listing.");
  const projected = rows.map(row => {
    const entry = {};
    for (const field of fields) {
      const value = field === "metadata.name" ? row?.metadata?.name : row?.[field];
      if (typeof value === "string" && value && value.length <= 500) entry[field === "metadata.name" ? "name" : field] = redactSecrets(value);
    }
    if (!Object.keys(entry).length) throw new GcpError("Google Cloud did not return a checked listing.");
    return entry;
  });
  return JSON.stringify(projected, null, 2);
}

function logMetadata(out, project, start, end) {
  const rows = parsedOutput(out);
  const invalid = () => new GcpError("Google Cloud did not return the approved project's log metadata.", "gcp_scope_mismatch");
  if (!Array.isArray(rows) || rows.length > logLimit) throw invalid();
  const prefix = `projects/${project}/logs/`;
  return JSON.stringify(rows.map(row => {
    const { timestamp, severity, logName } = row ?? {};
    const time = typeof timestamp === "string" && utcTimestamp.test(timestamp) ? Date.parse(timestamp) : NaN;
    const afterEnd = time > end || (time === end && /[1-9]/.test(timestamp.slice(23, -1)));
    if (!Number.isFinite(time) || time < start || afterEnd || new Date(time).toISOString().slice(0, 19) !== timestamp.slice(0, 19) ||
      !logSeverities.has(severity) || typeof logName !== "string" || !logName.startsWith(prefix) || logName.length <= prefix.length) throw invalid();
    return { timestamp: new Date(time).toISOString(), severity };
  }), null, 2);
}

function billingMetadata(out, project) {
  const row = parsedOutput(out);
  if (row?.projectId !== project || typeof row.billingEnabled !== "boolean") {
    throw new GcpError("Google Cloud did not return the approved project's billing status.", "gcp_scope_mismatch");
  }
  return JSON.stringify({ projectId: project, billingEnabled: row.billingEnabled }, null, 2);
}

function accountOverride() {
  return new GcpError("Google Cloud has a credential, endpoint, or quota override. Select the approved direct gcloud account and project.", "gcp_account_override");
}

function enabledOverride(value) {
  return value != null && value !== "" && value !== false && value !== "false" && value !== "0";
}

async function checkGcpConfiguration(exec, env, project) {
  if (env.CLOUDSDK_AUTH_ACCESS_TOKEN || authOverrides.some(key => env[`CLOUDSDK_AUTH_${key.toUpperCase()}`]) ||
    enabledOverride(env.CLOUDSDK_AUTH_DISABLE_CREDENTIALS) ||
    (env.CLOUDSDK_BILLING_QUOTA_PROJECT && env.CLOUDSDK_BILLING_QUOTA_PROJECT !== project) ||
    Object.keys(env).some(key => key.startsWith("CLOUDSDK_API_ENDPOINT_OVERRIDES_") && env[key])) throw accountOverride();
  const args = ["config", "list", "--quiet",
    "--format=json(auth.access_token_file,auth.credential_file_override,auth.impersonate_service_account,auth.disable_credentials,api_endpoint_overrides,billing.quota_project)"];
  let result;
  try { result = await exec("gcloud", args, { env }); }
  catch { throw new GcpError("The active gcloud configuration could not be checked."); }
  const { code, out } = result;
  const config = code === 0 ? parsedOutput(out) : null;
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new GcpError("The active gcloud configuration could not be checked.");
  if (authOverrides.some(key => config.auth?.[key]) || enabledOverride(config.auth?.disable_credentials) ||
    (config.billing?.quota_project && config.billing.quota_project !== project) ||
    Object.keys(config.api_endpoint_overrides ?? {}).length) throw accountOverride();
}

async function run(command, args, { env } = {}) {
  const result = await runAsync(command, args, { timeoutMs: 30_000, maxBuffer: 400_000, env });
  if (result.error?.code === "ENOENT") throw result.error;
  return { code: result.code, out: result.stdout.toString() };
}

export function createGcpReader({ exec = run, now = Date.now, env = process.env } = {}) {
  return {
    async status() {
      try {
        const { code, out } = await exec("gcloud", ["auth", "list", "--filter=status:ACTIVE", "--format=json"]);
        const rows = code === 0 ? JSON.parse(out || "[]") : null;
        const account = Array.isArray(rows) && rows.length === 1 ? rows[0]?.account : null;
        return gcpAccountId.test(account ?? "") ? { state: "connected", account } : { state: "sign-in-needed" };
      } catch { return { state: "not-installed" }; }
    },
    async read({ what, project, account } = {}, { check } = {}) {
      const scope = normalizeGcpRead({ source: "gcp", what, ...(project === undefined ? {} : { project }) });
      if (!scope || typeof account !== "string" || !gcpAccountId.test(account)) throw new GcpError("Choose an approved Google Cloud account and listing.");
      const metadataRead = what === "logs" || what === "billing";
      const commandEnv = metadataRead ? { ...env, CLOUDSDK_CORE_LOG_HTTP: "false", CLOUDSDK_CORE_DISABLE_FILE_LOGGING: "true" } : undefined;
      check?.();
      if (metadataRead) {
        await checkGcpConfiguration(exec, commandEnv, project);
        check?.();
      }
      const end = what === "logs" ? now() : null;
      const start = end === null ? null : end - dayMs;
      const fields = fieldsByListing[what];
      const options = what === "logs" ? [
        `severity>=WARNING AND logName =~ "^projects/${project}/logs/" AND timestamp >= "${new Date(start).toISOString()}" AND timestamp <= "${new Date(end).toISOString()}"`,
        "--format=json(logName,timestamp,severity)", `--limit=${logLimit}`, "--order=desc",
      ] : what === "billing" ? [project, "--format=json(projectId,billingEnabled)"] : [`--format=json(${fields.join(",")})`, "--limit=50"];
      const args = [...listings[what], ...options, "--quiet", `--account=${account}`,
        ...(project === undefined ? [] : [`--project=${project}`])];
      let result;
      try { result = await exec("gcloud", args, { env: commandEnv }); } catch { throw new GcpError("gcloud is not installed on this Mac."); }
      check?.();
      if (result.code !== 0) throw new GcpError("gcloud could not complete the read. Check the linked account's access and try again.");
      if (metadataRead) {
        await checkGcpConfiguration(exec, commandEnv, project);
        check?.();
      }
      const text = what === "logs" ? logMetadata(result.out, project, start, end) : what === "billing" ? billingMetadata(result.out, project) : listingText(result.out, fields);
      return { what, text };
    },
  };
}

export function normalizeGcpRead(read) {
  if (!read || read.source !== "gcp" || typeof read.what !== "string" || !Object.hasOwn(listings, read.what)) return null;
  const { what, project } = read;
  if (what === "projects") return Object.keys(read).length === 2 ? { source: "gcp", what } : null;
  return Object.keys(read).length === 3 && typeof project === "string" && gcpProjectId.test(project)
    ? { source: "gcp", what, project } : null;
}

export function buildGcpBody({ fields, prompt }) {
  const { what = "projects", project } = fields ?? {};
  const read = normalizeGcpRead({ source: "gcp", what, ...(project === undefined ? {} : { project }) });
  const text = typeof prompt === "string" ? prompt.trim().slice(0, 1500) : "";
  return text && read ? { prompt: text, mode: "source-read", runner: "local", read } : null;
}

export async function runGcpRead({ reader, read, authorize, bindingId }) {
  const scope = normalizeGcpRead(read);
  if (!scope || !reader || typeof bindingId !== "string" || !gcpAccountId.test(bindingId)) {
    throw new GcpError("The standing Google Cloud read is unavailable.");
  }
  const check = () => {
    if (authorize?.() !== true) throw new GcpError("The standing Google Cloud read changed.", "gcp_revoked");
  };
  async function checkAccount() {
    check();
    const { state, account } = await reader.status();
    check();
    if (state !== "connected" || account !== bindingId) {
      throw new GcpError("The approved Google Cloud account is no longer active.", "gcp_account_changed");
    }
  }
  await checkAccount();
  const { text } = await reader.read({ ...scope, account: bindingId }, { check });
  await checkAccount();
  return sourceReadResult("gcp", scope, text);
}
