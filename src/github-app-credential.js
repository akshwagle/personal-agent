import { githubRepositoryRequest } from "./github-connection.js";

const apiOrigin = "https://api.github.com";
const apiVersion = "2026-03-10";
const branchGrantKind = "github-app-branch-publish";
const issueGrantKind = "github-app-issue-comment";
const pullRequestGrantKind = "github-app-pull-request-create";
const checksGrantKind = "github-app-pr-checks-read";
const mergeGrantKind = "github-app-pr-merge-read";
const releaseGrantKind = "github-app-draft-release";
const descriptionGrantKind = "github-app-repository-description";
const maxResponseBytes = 65_536;
const fields = ["kind", "bindingId", "appId", "appSlug", "installationId", "accountId", "accountType", "owner", "repo", "repositoryId", "visibility"];
const messages = {
  github_app_scope: "Approve a selected GitHub App installation for this exact repository.",
  github_app_identity: "GitHub did not confirm the approved App, installation or repository.",
  github_app_permissions: "GitHub did not confirm a Contents write token limited to the approved repository.",
  github_app_unavailable: "GitHub App credential verification is unavailable.",
  github_app_cancelled: "GitHub App credential verification stopped.",
};

export class GitHubAppCredentialError extends Error {
  constructor(code, message = messages[code]) {
    super(message);
    this.name = "GitHubAppCredentialError";
    this.code = code;
  }
}

const failure = code => new GitHubAppCredentialError(code);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const validId = value => Number.isSafeInteger(value) && value > 0;
const loginMatches = (value, expected) => typeof value === "string" && value.toLowerCase() === expected;
const object = value => value && typeof value === "object" && !Array.isArray(value);

function approvedScope(value, grantKind) {
  const repo = githubRepositoryRequest(value);
  if (!repo || repo.allRepositories || repo.owner !== value.owner || repo.repo !== value.repo || /\.git$/i.test(repo.repo) ||
      value.kind !== grantKind || !matches(/^[a-f0-9]{48}$/, value.bindingId) || !matches(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/, value.appSlug) ||
      !validId(value.appId) || !validId(value.installationId) || !validId(value.accountId) ||
      !["User", "Organization"].includes(value.accountType) || !["public", "private", "internal"].includes(value.visibility)) {
    throw failure("github_app_scope");
  }
  return Object.freeze(Object.fromEntries(fields.map(key => [key, value[key]])));
}

function checkConsent(authorize, scope) {
  try {
    const consent = authorize(scope);
    if (consent === true) return true;
    if (consent instanceof Promise) void consent.catch(() => {});
  } catch { /* A failed consent check denies access. */ }
  return false;
}

function repositoryMatches(value, scope) {
  return value?.id === scope.repositoryId && loginMatches(value.name, scope.repo) && loginMatches(value.full_name, `${scope.owner}/${scope.repo}`) &&
    value.owner?.id === scope.accountId && loginMatches(value.owner.login, scope.owner) && value.visibility === scope.visibility &&
    value.archived === false && value.disabled === false;
}

async function responseJson(response, guard) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let content = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      guard();
      if (done) return JSON.parse(content + decoder.decode());
      size += value.byteLength;
      if (size > maxResponseBytes) throw failure("github_app_unavailable");
      content += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function githubRequest(fetcher, path, token, signal, guard, payload) {
  guard();
  const url = new URL(path, apiOrigin);
  const timeout = AbortSignal.timeout(8000);
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": apiVersion };
  const request = { method: payload ? "POST" : "GET", headers, redirect: "error", cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
  if (payload) {
    headers["Content-Type"] = "application/json";
    request.body = JSON.stringify(payload);
  }
  try {
    const response = await fetcher(url, request);
    if (response.status !== (payload ? 201 : 200) || response.redirected || (response.url && response.url !== url.href) ||
        response.headers.has("link") || Number(response.headers.get("content-length")) > maxResponseBytes || !response.body ||
        response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      await response.body?.cancel().catch(() => {});
      throw failure("github_app_unavailable");
    }
    return await responseJson(response, guard);
  } catch {
    guard();
    throw failure("github_app_unavailable");
  }
}

function verifyInstallation(installation, scope) {
  if (installation?.id !== scope.installationId || installation.app_id !== scope.appId || !loginMatches(installation.app_slug, scope.appSlug) ||
      installation.target_id !== scope.accountId || installation.target_type !== scope.accountType ||
      installation.account?.id !== scope.accountId || !loginMatches(installation.account.login, scope.owner) ||
      installation.repository_selection !== "selected" || installation.suspended_at !== null || installation.suspended_by !== null) {
    throw failure("github_app_identity");
  }
}

function checkedToken(response, scope, now, denied) {
  // GitHub may return either an opaque token or the longer stateless ghs_APPID_JWT format.
  const token = response?.token;
  const expiresAt = matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/, response?.expires_at) ? Date.parse(response.expires_at) : NaN;
  const lifetime = expiresAt - now();
  if (!matches(/^ghs_[A-Za-z0-9_.-]{16,4096}$/, token) || !Number.isFinite(lifetime) || lifetime < 60_000 || lifetime > 3_660_000 ||
      response.repository_selection !== "selected" ||
      !Array.isArray(response.repositories) || response.repositories.length !== 1 || !repositoryMatches(response.repositories[0], scope)) {
    throw denied();
  }
  return { token, expiresAt };
}

function credentialBroker({ signJwt, readGrant, fetcher, now = Date.now } = {}, grantKind, requestedPermissions, permissionMessage, installationPermissions = requestedPermissions) {
  if ([signJwt, readGrant, fetcher, now].some(value => typeof value !== "function")) throw failure("github_app_scope");
  const denied = () => new GitHubAppCredentialError("github_app_permissions", permissionMessage);
  const permissions = Object.freeze({ ...requestedPermissions, metadata: "read" });
  function checkPermissions(value, expected) {
    if (!object(value) || Object.entries(expected).some(([key, level]) => !Object.hasOwn(value, key) || value[key] !== level) ||
        Object.entries(value).some(([key, level]) => (key === "metadata" ? "read" : expected[key]) !== level)) throw denied();
  }
  return Object.freeze({
    async mint(input, { authorize, signal } = {}) {
      const scope = approvedScope(input, grantKind);
      if (typeof authorize !== "function" || (signal !== undefined && !(signal instanceof AbortSignal))) throw failure("github_app_scope");
      function guard() {
        if (signal?.aborted) throw failure("github_app_cancelled");
        let current;
        try { current = approvedScope(readGrant(scope.bindingId), grantKind); } catch { throw failure("github_app_scope"); }
        if (fields.some(key => current[key] !== scope[key]) || !checkConsent(authorize, scope)) throw failure("github_app_scope");
        if (signal?.aborted) throw failure("github_app_cancelled");
      }
      guard();
      let jwt;
      try { jwt = await signJwt({ appId: scope.appId, signal }); } catch {
        guard();
        throw failure("github_app_unavailable");
      }
      guard();
      if (!matches(/^[A-Za-z0-9_-]{2,1024}\.[A-Za-z0-9_-]{2,1024}\.[A-Za-z0-9_-]{2,2048}$/, jwt)) throw failure("github_app_unavailable");

      const installationPath = `/app/installations/${scope.installationId}`;
      const app = await githubRequest(fetcher, "/app", jwt, signal, guard);
      if (app?.id !== scope.appId || !loginMatches(app.slug, scope.appSlug)) throw failure("github_app_identity");
      checkPermissions(app.permissions, installationPermissions);
      const installation = await githubRequest(fetcher, installationPath, jwt, signal, guard);
      verifyInstallation(installation, scope);
      checkPermissions(installation.permissions, installationPermissions);
      const minted = await githubRequest(fetcher, `${installationPath}/access_tokens`, jwt, signal, guard,
        { repository_ids: [scope.repositoryId], permissions: requestedPermissions });
      checkPermissions(minted?.permissions, requestedPermissions);
      const { token, expiresAt } = checkedToken(minted, scope, now, denied);
      const repositoryList = await githubRequest(fetcher, "/installation/repositories?per_page=2", token, signal, guard);
      if (repositoryList?.total_count !== 1 || !Array.isArray(repositoryList.repositories) || repositoryList.repositories.length !== 1 ||
          !repositoryMatches(repositoryList.repositories[0], scope) || !(expiresAt - now() >= 60_000)) throw denied();
      guard();
      const actor = Object.freeze({ type: "github-app", appId: scope.appId, appSlug: scope.appSlug, installationId: scope.installationId });
      const credential = { scope, actor, expiresAt, permissions };
      Object.defineProperty(credential, "token", { value: token });
      return Object.freeze(credential);
    },
  });
}

// signJwt is a trusted App signer. The brokers never load a private key or store a minted token.
export function createGitHubAppCredentialBroker(options) {
  return credentialBroker(options, branchGrantKind, { contents: "write" });
}

export function createGitHubIssueAppCredentialBroker(options) {
  return credentialBroker(options, issueGrantKind, { issues: "write" },
    "GitHub did not confirm an Issues write token limited to the approved repository.");
}

export function createGitHubPullRequestAppCredentialBroker(options) {
  return credentialBroker(options, pullRequestGrantKind, { pull_requests: "write", contents: "read", metadata: "read" },
    "GitHub did not confirm Pull requests write, Contents read, and Metadata read for the approved repository.");
}

export function createGitHubChecksAppCredentialBroker(options) {
  return credentialBroker(options, checksGrantKind, { checks: "read", statuses: "read", pull_requests: "read", metadata: "read" },
    "GitHub did not confirm Checks, Commit statuses, Pull requests, and Metadata read access for the approved repository.");
}

export function createGitHubMergeAppCredentialBroker(options) {
  return credentialBroker(options, mergeGrantKind, { contents: "read", pull_requests: "read", metadata: "read" },
    "GitHub did not confirm read-only Contents and Pull requests access for the approved repository.");
}

export function createGitHubReleaseAppCredentialBroker(options, readOnly = false) {
  const installed = { contents: "write", metadata: "read" };
  return credentialBroker(options, releaseGrantKind, readOnly ? { ...installed, contents: "read" } : installed,
    "GitHub did not confirm the exact release App or the requested repository-scoped token permissions.", installed);
}

export function createGitHubDescriptionAppCredentialBroker(options, readOnly = false) {
  const installed = { administration: "write", metadata: "read" };
  return credentialBroker(options, descriptionGrantKind, readOnly ? { metadata: "read" } : installed,
    "GitHub did not confirm the exact repository description App or the requested repository-scoped token permissions.", installed);
}
