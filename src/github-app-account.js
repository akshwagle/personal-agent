import { constants as cryptoConstants, createHash, createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { saveCredentials } from "./calendar.js";
import { privateDataDir } from "./data-dir.js";
import { createGitHubAppCredentialBroker, createGitHubChecksAppCredentialBroker, createGitHubIssueAppCredentialBroker,
  createGitHubDescriptionAppCredentialBroker, createGitHubMergeAppCredentialBroker, createGitHubPullRequestAppCredentialBroker,
  createGitHubReleaseAppCredentialBroker } from "./github-app-credential.js";
import { githubRepositoryRequest } from "./github-connection.js";

const identityFields = ["appId", "appSlug", "installationId", "accountId", "accountType", "owner", "repo", "repositoryId", "visibility"];
const bindingPattern = /^[a-f0-9]{48}$/;
const slugPattern = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const fingerprintPattern = /^[a-f0-9]{64}$/;
const maxPemBytes = 8192;
const maxRecordBytes = 16_384;
const messages = {
  github_app_account_setup: "Link the selected GitHub App from the Mac first.",
  github_app_account_scope: "Approve the exact GitHub App, installation, account and repository on the Mac.",
  github_app_account_key: "Choose an owner-only 0600 file containing one GitHub App RSA private key.",
  github_app_account_storage: "The private GitHub App account record could not be read or saved.",
  github_app_account_busy: "A Mac GitHub App account change is still in progress.",
  github_app_account_connected: "Disconnect the existing GitHub App binding before replacing it.",
  github_app_account_cancelled: "The GitHub App account operation stopped.",
};

export class GitHubAppAccountError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GitHubAppAccountError";
    this.code = code;
  }
}

const fail = code => { throw new GitHubAppAccountError(code); };
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

function binding(value, kind) {
  const repository = githubRepositoryRequest(value);
  if (!repository || repository.allRepositories || repository.owner !== value.owner || repository.repo !== value.repo || /\.git$/i.test(value.repo) ||
      value.kind !== kind || !matches(bindingPattern, value.bindingId) || !matches(slugPattern, value.appSlug) ||
      !positive(value.appId) || !positive(value.installationId) || !positive(value.accountId) ||
      !["User", "Organization"].includes(value.accountType) || !["public", "private", "internal"].includes(value.visibility)) fail("github_app_account_scope");
  return Object.freeze({ kind, bindingId: value.bindingId, ...Object.fromEntries(identityFields.map(key => [key, value[key]])) });
}

function privateBytes(path, limit, error) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const state = fstatSync(fd);
    if (!state.isFile() || state.uid !== process.getuid() || (state.mode & 0o7777) !== 0o600 || state.nlink !== 1 ||
        state.size < 1 || state.size > limit || realpathSync(path) !== path) fail(error);
    const bytes = Buffer.alloc(state.size);
    let finished = false;
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (read === 0) fail(error);
        offset += read;
      }
      const latest = lstatSync(path);
      if (latest.dev !== state.dev || latest.ino !== state.ino || latest.size !== state.size || latest.ctimeMs !== state.ctimeMs || latest.mtimeMs !== state.mtimeMs) fail(error);
      finished = true;
      return bytes;
    } finally {
      if (!finished) bytes.fill(0);
    }
  } finally { closeSync(fd); }
}

function checkRsa(key) {
  const { modulusLength, publicExponent } = key.asymmetricKeyDetails ?? {};
  if (key.asymmetricKeyType !== "rsa" || !Number.isInteger(modulusLength) || modulusLength < 2048 || modulusLength > 4096 ||
      publicExponent !== 65537n) fail("github_app_account_key");
  return key;
}

function importPem(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) fail("github_app_account_key");
  let bytes;
  try {
    bytes = privateBytes(path, maxPemBytes, "github_app_account_key");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!/^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END \1-----(?:\r?\n)?$/.test(text)) fail("github_app_account_key");
    return checkRsa(createPrivateKey(bytes));
  } catch { fail("github_app_account_key"); }
  finally { bytes?.fill(0); }
}

function keyFingerprint(key) {
  return createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest("hex");
}

function savedKey(encoded, fingerprint) {
  if (!matches(/^[A-Za-z0-9+/]+={0,2}$/, encoded) || !matches(fingerprintPattern, fingerprint)) fail("github_app_account_storage");
  const bytes = Buffer.from(encoded, "base64");
  try {
    if (bytes.toString("base64") !== encoded) fail("github_app_account_storage");
    const key = checkRsa(createPrivateKey({ key: bytes, type: "pkcs8", format: "der" }));
    if (keyFingerprint(key) !== fingerprint) fail("github_app_account_storage");
    return key;
  } finally { bytes.fill(0); }
}

function cancellation(signal) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) fail("github_app_account_scope");
  if (signal?.aborted) fail("github_app_account_cancelled");
}

function appJwt(appId, key, now) {
  const issued = Math.floor(now() / 1000);
  if (!positive(issued)) fail("github_app_account_storage");
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: String(appId), iat: issued - 60, exp: issued + 480 })}`;
  const signature = sign("RSA-SHA256", Buffer.from(claims), { key, padding: cryptoConstants.RSA_PKCS1_PADDING }).toString("base64url");
  return `${claims}.${signature}`;
}

function actor({ appId, appSlug, installationId }) {
  return Object.freeze({ type: "github-app", appId, appSlug, installationId });
}

function accountView(scope) {
  return { status: "connected", ...scope, actor: actor(scope) };
}

function appAccount({ dataDir, fetcher = fetch, now = Date.now } = {}, { filename, kind, credentialBroker, readBroker }) {
  const credentialPath = () => join(privateDataDir(dataDir), filename);

  // Serialize the short local commit/revoke step across owner CLI processes.
  // Provider requests and status reads never hold the lock.
  function changeRecord(path, operation) {
    const lock = path + ".lock";
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch (error) { fail(error?.code === "EEXIST" ? "github_app_account_busy" : "github_app_account_storage"); }
    try { return operation(); }
    finally { rmdirSync(lock); }
  }

  function load() {
    let bytes;
    try {
      bytes = privateBytes(credentialPath(), maxRecordBytes, "github_app_account_storage");
      const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (value?.version !== 1) fail("github_app_account_storage");
      const scope = binding(value.scope, kind);
      const key = savedKey(value.key, value.fingerprint);
      return { scope, key, fingerprint: value.fingerprint };
    } catch (error) {
      fail(error?.code === "ENOENT" ? "github_app_account_setup" : "github_app_account_storage");
    } finally { bytes?.fill(0); }
  }

  function status() {
    try {
      const { scope } = load();
      return accountView(scope);
    } catch (error) { return { status: error.code }; }
  }

  function broker(current, makeBroker = credentialBroker) {
    return makeBroker({ fetcher, now,
      readGrant(bindingId) { return current(bindingId).scope; },
      signJwt({ appId, signal }) {
        cancellation(signal);
        const { scope, key } = current();
        if (scope.appId !== appId) fail("github_app_account_scope");
        return appJwt(appId, key, now);
      } });
  }

  async function connect(value = {}) {
    const { pemPath, approved, signal, ...identity } = value ?? {};
    if (approved !== true || Object.keys(identity).some(field => !identityFields.includes(field))) fail("github_app_account_scope");
    cancellation(signal);
    const scope = binding({ ...identity, kind, bindingId: randomBytes(24).toString("hex") }, kind);
    const path = credentialPath();
    function ensureEmpty() {
      const existing = status().status;
      if (existing !== "github_app_account_setup") fail(existing === "connected" ? "github_app_account_connected" : "github_app_account_storage");
    }
    ensureEmpty();
    const key = importPem(pemPath);
    const fingerprint = keyFingerprint(key);
    function provisional(expected) {
      if (expected !== undefined && expected !== scope.bindingId) fail("github_app_account_scope");
      cancellation(signal);
      return { scope, key, fingerprint };
    }
    await broker(provisional).mint(scope, { authorize: approvedScope => isDeepStrictEqual(approvedScope, scope), signal });
    cancellation(signal);
    changeRecord(path, () => {
      ensureEmpty();
      const der = key.export({ type: "pkcs8", format: "der" });
      try { saveCredentials(path, { version: 1, scope, fingerprint, key: der.toString("base64") }); }
      catch (error) { fail(error?.code === "calendar_connected" ? "github_app_account_connected" : "github_app_account_storage"); }
      finally { der.fill(0); }
    });
    return accountView(scope);
  }

  async function mint(bindingId, { authorize, signal } = {}, makeBroker) {
    if (!matches(bindingPattern, bindingId) || typeof authorize !== "function") fail("github_app_account_scope");
    cancellation(signal);
    const initial = load();
    if (initial.scope.bindingId !== bindingId) fail("github_app_account_scope");
    const checked = expected => {
      if (expected !== undefined && expected !== bindingId) fail("github_app_account_scope");
      const active = load();
      if (!isDeepStrictEqual(active.scope, initial.scope) || active.fingerprint !== initial.fingerprint) fail("github_app_account_scope");
      return active;
    };
    const minted = await broker(checked, makeBroker).mint(initial.scope, { authorize, signal });
    const credential = { ...minted };
    Object.defineProperties(credential, {
      token: { value: minted.token },
      isCurrent: { value() {
        try { cancellation(signal); checked(bindingId); return authorize(initial.scope) === true; }
        catch { return false; }
      } },
    });
    return Object.freeze(credential);
  }

  function revoke(bindingId) {
    if (!matches(bindingPattern, bindingId)) return false;
    const path = credentialPath();
    return changeRecord(path, () => {
      try {
        if (load().scope.bindingId !== bindingId) return false;
        unlinkSync(path);
        return true;
      } catch (error) {
        if (["github_app_account_setup", "ENOENT"].includes(error?.code)) return false;
        fail("github_app_account_storage");
      }
    });
  }

  return Object.freeze({ connect, status, mint: (id, options) => mint(id, options), revoke,
    ...(readBroker ? { mintRead: (id, options) => mint(id, options, readBroker) } : {}) });
}

export function createGitHubAppAccount(options) {
  return appAccount(options, { filename: ".github-app-publication-credentials.json", kind: "github-app-branch-publish",
    credentialBroker: createGitHubAppCredentialBroker });
}

export function createGitHubIssueAppAccount(options) {
  return appAccount(options, { filename: ".github-app-issue-comment-credentials.json", kind: "github-app-issue-comment",
    credentialBroker: createGitHubIssueAppCredentialBroker });
}

export function createGitHubPullRequestAppAccount(options) {
  return appAccount(options, { filename: ".github-app-pull-request-credentials.json", kind: "github-app-pull-request-create",
    credentialBroker: createGitHubPullRequestAppCredentialBroker });
}

export function createGitHubChecksAppAccount(options) {
  return appAccount(options, { filename: ".github-app-pr-checks-credentials.json", kind: "github-app-pr-checks-read",
    credentialBroker: createGitHubChecksAppCredentialBroker });
}

export function createGitHubMergeAppAccount(options) {
  return appAccount(options, { filename: ".github-app-pr-merge-check-credentials.json", kind: "github-app-pr-merge-read",
    credentialBroker: createGitHubMergeAppCredentialBroker });
}

export function createGitHubReleaseAppAccount(options) {
  return appAccount(options, { filename: ".github-app-draft-release-credentials.json", kind: "github-app-draft-release",
    credentialBroker: createGitHubReleaseAppCredentialBroker, readBroker: options => createGitHubReleaseAppCredentialBroker(options, true) });
}

export function createGitHubDescriptionAppAccount(options) {
  return appAccount(options, { filename: ".github-app-repository-description-credentials.json", kind: "github-app-repository-description",
    credentialBroker: createGitHubDescriptionAppCredentialBroker, readBroker: options => createGitHubDescriptionAppCredentialBroker(options, true) });
}
