import { isDeepStrictEqual } from "node:util";
import { githubRepositoryRequest } from "./github-connection.js";
import { githubPrBranchName, githubPrTitleValid } from "./github-pr-writer.js";

export const githubPrMergeOperation = "github.verifyPullRequestMerge";
const appKind = "github-app-pr-merge-read";
const origin = "https://api.github.com";
const scopeFields = ["kind", "bindingId", "appId", "appSlug", "installationId", "accountId", "accountType", "owner", "repo", "repositoryId", "visibility"];
const shaPattern = /^[a-f0-9]{40}$/;
const maxBytes = 600_000;
const messages = {
  github_merge_setup: "Link the repository's read-only GitHub merge-check App on this Mac.",
  github_merge_scope: "Review and approve this exact GitHub pull request check.",
  github_merge_unavailable: "GitHub could not verify this repository, pull request, or App authorization.",
  github_merge_drift: "The reviewed pull request or branch has changed. Review the current pull request again.",
  github_merge_not_ready: "GitHub has not confirmed that this pull request is ready for a standard merge. Check the pull request before reviewing again.",
  github_merge_open: "This pull request is still open. After merging on GitHub, retry this check to verify the result.",
};

export class GitHubPrMergeError extends Error {
  constructor(code) {
    super(messages[code]);
    this.code = code;
  }
}

const fail = code => { throw new GitHubPrMergeError(`github_merge_${code}`); };
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const equalFields = (left, right, fields) => !!left && fields.every(key => left[key] === right[key]);
const pick = (value, fields) => Object.fromEntries(fields.map(key => [key, value[key]]));
const positive = value => Number.isSafeInteger(value) && value > 0;
const numberValid = value => positive(value) && value <= 2_147_483_647;
const actorFor = ({ appId, appSlug, installationId }) => ({ type: "github-app", appId, appSlug, installationId });
const pullUrl = ({ owner, repo, pullNumber }) => `https://github.com/${owner}/${repo}/pull/${pullNumber}`;

export function githubPrMergeView(action) {
  const { operation, owner, repo, repositoryId, visibility, pullNumber, pullRequestId, pullRequestUrl, pullRequestTitle,
    base, baseSha, head, headSha, mergeMethod } = action;
  return { operation, owner, repo, repositoryId, visibility, actor: actorFor(action), pullNumber, pullId: pullRequestId,
    url: pullRequestUrl, title: pullRequestTitle, base, baseSha, head, headSha, mergeMethod };
}

function appScope(value) {
  const repository = githubRepositoryRequest(value);
  return repository && !repository.allRepositories && value.kind === appKind && repository.owner === value.owner && repository.repo === value.repo &&
    !value.repo.endsWith(".git") && matches(/^[a-f0-9]{48}$/, value.bindingId) &&
    matches(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/, value.appSlug) && [value.appId, value.installationId, value.accountId].every(positive) &&
    ["User", "Organization"].includes(value.accountType) && ["private", "public", "internal"].includes(value.visibility) ? pick(value, scopeFields) : null;
}

function repositoryMatches(value, target) {
  return value?.id === target.repositoryId && typeof value.full_name === "string" && value.full_name.toLowerCase() === `${target.owner}/${target.repo}`;
}

function readPull(value, target) {
  if (value?.number !== target.pullNumber || !positive(value.id) || value.html_url?.toLowerCase?.() !== pullUrl(target) ||
      !repositoryMatches(value.base?.repo, target) || !repositoryMatches(value.head?.repo, target) ||
      !githubPrBranchName(value.base.ref) || !githubPrBranchName(value.head.ref) || value.base.ref === value.head.ref ||
      !matches(shaPattern, value.base.sha) || !matches(shaPattern, value.head.sha)) fail("drift");
  return { pullRequestId: value.id, pullRequestUrl: pullUrl(target), pullRequestTitle: value.title,
    base: value.base.ref, baseSha: value.base.sha, head: value.head.ref, headSha: value.head.sha };
}

function ready(value, reviewed) {
  if (value.state !== "open" || value.draft !== false || value.merged !== false || value.mergeable !== true ||
      !githubPrTitleValid(reviewed.pullRequestTitle) || reviewed.baseSha === reviewed.headSha) fail("not_ready");
}

async function readJson(response) {
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!["application/json", "application/vnd.github+json"].includes(contentType) || !response.body ||
      Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    fail("unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(text + decoder.decode());
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) fail("unavailable");
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createGitHubPrMerge({ account, fetcher = fetch, now = Date.now } = {}) {
  const currentScope = () => {
    const value = account?.status();
    return value?.status === "connected" ? appScope(value) : null;
  };
  function status() {
    const scope = currentScope();
    return scope ? { status: "connected", ...pick(scope, ["owner", "repo", "repositoryId", "visibility"]), actor: actorFor(scope) } : { status: "setup" };
  }
  const isCurrent = action => !!appScope(action) && isDeepStrictEqual(currentScope(), appScope(action));

  async function provider(scope, { signal, authorize }) {
    function guard() {
      if (signal?.aborted || !isDeepStrictEqual(currentScope(), scope) || authorize() !== true) fail("scope");
    }
    guard();
    let credential;
    try {
      credential = await account.mint(scope.bindingId, { signal, authorize: candidate => {
        guard();
        return equalFields(candidate, scope, scopeFields);
      } });
    } catch {
      guard();
      fail("unavailable");
    }
    const permissions = { contents: "read", pull_requests: "read", metadata: "read" };
    if (!equalFields(credential?.scope, scope, scopeFields) || !isDeepStrictEqual(credential?.permissions, permissions) ||
        !isDeepStrictEqual(credential?.actor, actorFor(scope)) || !matches(/^ghs_[A-Za-z0-9_.-]{16,4096}$/, credential?.token) ||
        typeof credential?.isCurrent !== "function" || !Number.isSafeInteger(credential.expiresAt)) fail("unavailable");
    function current() {
      guard();
      if (credential.expiresAt <= now() || credential.isCurrent() !== true) fail("scope");
    }
    const repoPath = `/repos/${scope.owner}/${scope.repo}`;
    async function request(path) {
      current();
      const url = new URL(repoPath + path, origin);
      const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${credential.token}`, "X-GitHub-Api-Version": "2026-03-10" };
      const timeout = AbortSignal.timeout(8_000);
      const options = { method: "GET", headers, cache: "no-store", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
      try {
        const response = await fetcher(url, options);
        const validTarget = !response.redirected && (!response.url || response.url === url.href);
        if (!validTarget || response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          current();
          fail("unavailable");
        }
        const data = await readJson(response);
        current();
        return data;
      } catch (error) {
        current();
        if (error instanceof GitHubPrMergeError) throw error;
        fail("unavailable");
      }
    }
    async function verifyRepository(needMerge) {
      const value = await request("");
      if (!repositoryMatches(value, scope) || value.owner?.id !== scope.accountId || value.owner.login?.toLowerCase?.() !== scope.owner ||
          value.visibility !== scope.visibility) fail("unavailable");
      if (needMerge && (value.archived !== false || value.disabled !== false || value.allow_merge_commit !== true)) fail("not_ready");
    }
    return { request, verifyRepository };
  }

  async function review(proposal, signal) {
    const scope = currentScope();
    if (!scope) fail("setup");
    const { operation, pullNumber } = proposal ?? {};
    if (Object.keys(proposal ?? {}).length !== 2 || operation !== githubPrMergeOperation || !numberValid(pullNumber)) fail("scope");
    const target = { ...scope, operation, pullNumber, mergeMethod: "merge" };
    const api = await provider(scope, { signal, authorize: () => true });
    await api.verifyRepository(true);
    const data = await api.request(`/pulls/${pullNumber}`);
    const details = readPull(data, target);
    ready(data, details);
    return { ...target, ...details };
  }

  function validate(action) {
    const scope = appScope(action);
    if (!scope || action.operation !== githubPrMergeOperation || !numberValid(action.pullNumber) ||
        action.mergeMethod !== "merge" || !positive(action.pullRequestId) || action.pullRequestUrl !== pullUrl(action) ||
        !githubPrTitleValid(action.pullRequestTitle) || !githubPrBranchName(action.base) || !githubPrBranchName(action.head) ||
        action.base === action.head || ![action.baseSha, action.headSha].every(sha => matches(shaPattern, sha)) || action.baseSha === action.headSha) fail("scope");
    return scope;
  }

  async function verifyMerge(api, action) {
    await api.verifyRepository(false);
    const value = await api.request(`/pulls/${action.pullNumber}`);
    const details = readPull(value, action);
    if (!equalFields(details, action, ["pullRequestId", "pullRequestUrl", "base", "head", "headSha"])) fail("drift");
    if (value.merged === false && value.state === "open") fail("open");
    const mergeSha = value.merge_commit_sha;
    if (value.merged !== true || value.state !== "closed" || !matches(shaPattern, mergeSha)) fail("drift");
    const commit = await api.request(`/git/commits/${mergeSha}`);
    const baseParentSha = commit?.parents?.[0]?.sha;
    if (commit?.sha !== mergeSha || !Array.isArray(commit.parents) || commit.parents.length !== 2 ||
        !matches(shaPattern, baseParentSha) || baseParentSha === action.headSha || commit.parents[1]?.sha !== action.headSha) fail("drift");
    async function requireAncestor(previous, descendant) {
      if (previous === descendant) return;
      const comparison = await api.request(`/compare/${previous}...${descendant}?per_page=1`);
      if (comparison?.status !== "ahead" || comparison.merge_base_commit?.sha !== previous) fail("drift");
    }
    await requireAncestor(action.baseSha, baseParentSha);
    const ref = await api.request(`/git/ref/heads/${action.base.split("/").map(encodeURIComponent).join("/")}`);
    if (ref?.ref !== `refs/heads/${action.base}` || ref.object?.type !== "commit" || !matches(shaPattern, ref.object.sha)) fail("drift");
    await requireAncestor(mergeSha, ref.object.sha);
    await api.verifyRepository(false);
    return { ...pick(action, ["owner", "repo", "repositoryId", "pullNumber", "headSha", "base", "baseSha", "mergeMethod"]),
      pullId: action.pullRequestId, url: action.pullRequestUrl, mergeSha, baseParentSha, merged: true };
  }

  async function verify(action, { signal, authorize } = {}) {
    const scope = validate(action);
    if (typeof authorize !== "function") fail("scope");
    const api = await provider(scope, { signal, authorize });
    return { ...await verifyMerge(api, action), observed: true };
  }

  return { status, isCurrent, review, verify };
}
