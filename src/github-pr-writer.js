import { githubRepositoryRequest } from "./github-connection.js";
import { githubIssueApprovalAccepted } from "./github-issue-comment.js";
import { safeText } from "./workspace.js";

const apiOrigin = "https://api.github.com";
const browserOrigin = "https://github.com";
const apiVersion = "2026-03-10";
const maxBytes = 600_000;
const loginPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const bindingPattern = /^[a-f0-9]{48}$/;
const tokenPattern = /^github_pat_[A-Za-z0-9_]{30,240}$/;
const shaPattern = /^[a-f0-9]{40}$/;
const grantKeys = ["bindingId", "owner", "repo", "repositoryId", "login", "userId", "visibility"];
const visibilityOptions = ["public", "private", "internal"];
const pullRequestAppKind = "github-app-pull-request-create";
const appScopeKeys = ["kind", "bindingId", "appId", "appSlug", "installationId", "accountId", "accountType", "owner", "repo", "repositoryId", "visibility"];
const prDestinationKeys = ["bindingId", "owner", "repo", "repositoryId", "visibility"];
const prReviewKeys = [...prDestinationKeys, "operation", "head", "headSha", "base", "baseSha", "title", "body", "acceptMutableRefs"];
const requiredAppPermissions = { pull_requests: "write", contents: "read", metadata: "read" };
export const githubDraftPrOperation = "github.createDraftPullRequest";

const messages = {
  github_pr_scope: "Approve the exact GitHub write grant, repository, branches, commit IDs, title and body.",
  github_pr_identity: "GitHub did not confirm the approved account or repository.",
  github_pr_drift: "Review the current GitHub branch commits and approve a new attempt.",
  github_pr_setup: "Link the GitHub App for draft pull requests to the reviewed repository on the Mac.",
  github_pr_unavailable: "GitHub did not return usable verification. Check the write connection before trying again.",
  github_pr_cancelled: "The GitHub pull request stopped before dispatch.",
  github_pr_unknown: "GitHub may have created a pull request. Check the approved repository and branches before starting another task.",
};

export class GitHubPrError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GitHubPrError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const positiveId = value => Number.isSafeInteger(value) && value > 0;

export function githubPrBranchName(value) {
  return matches(/^[A-Za-z0-9_.-]{1,200}(?:\/[A-Za-z0-9_.-]{1,200})*$/, value) && value.length <= 200 &&
    !value.startsWith("-") && !value.endsWith(".") && !value.includes("..") &&
    value.split("/").every(part => !part.startsWith(".") && !part.endsWith(".lock"));
}

export function githubPrTitleValid(value) {
  return safeText(value, 1_000) && value.length <= 256 && !!value.trim() && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);
}

export function githubPrBodyValid(value) {
  return safeText(value, 16_000) && value.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

function approvedBranches(input) {
  const repo = githubRepositoryRequest(input);
  if (!repo || repo.allRepositories || repo.owner !== input.owner || repo.repo !== input.repo || !matches(bindingPattern, input.bindingId) ||
      !visibilityOptions.includes(input.visibility) || !githubPrBranchName(input.head) || !githubPrBranchName(input.base) || input.head === input.base ||
      !matches(shaPattern, input.headSha) || !matches(shaPattern, input.baseSha) || input.headSha === input.baseSha ||
      typeof input.title !== "string" || !input.title.trim() || input.title.length > 256 || !input.title.isWellFormed() || /[\x00-\x1f\x7f]/.test(input.title) ||
      typeof input.body !== "string" || input.body.length > 16_000 || !input.body.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(input.body)) {
    throw new GitHubPrError("github_pr_scope");
  }
  const { bindingId, owner, repositoryId, visibility, head, headSha, base, baseSha, title, body } = input;
  return { bindingId, owner, repo: repo.repo, repositoryId, visibility, head, headSha, base, baseSha, title, body };
}

function approvedAction(input) {
  const branches = approvedBranches(input);
  const { login, userId } = input;
  if (!matches(loginPattern, login) || login.toLowerCase() !== login || !positiveId(userId)) throw new GitHubPrError("github_pr_scope");
  return { ...branches, login, userId };
}

function stop(signal) {
  if (signal?.aborted) throw new GitHubPrError("github_pr_cancelled");
}

async function readJson(response) {
  if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      Number(response.headers.get("content-length")) > maxBytes || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new GitHubPrError("github_pr_unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > maxBytes) throw new GitHubPrError("github_pr_unavailable");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function call(fetcher, path, token, signal, payload, beforePost) {
  stop(signal);
  const url = new URL(path, apiOrigin);
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": apiVersion, Authorization: `Bearer ${token}` };
  const request = { method: payload ? "POST" : "GET", headers, redirect: "error", cache: "no-store",
    signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]) };
  if (payload) {
    headers["Content-Type"] = "application/json";
    request.body = JSON.stringify(payload);
  }
  beforePost?.();
  try {
    const response = await fetcher(url, request);
    if (response.status !== (payload ? 201 : 200) || response.redirected || (response.url && response.url !== url.href)) {
      await response.body?.cancel().catch(() => {});
      throw new GitHubPrError("github_pr_unavailable");
    }
    const data = await readJson(response);
    stop(signal);
    return data;
  } catch (error) {
    stop(signal);
    throw error instanceof GitHubPrError ? error : new GitHubPrError("github_pr_unavailable");
  }
}

function authMatches(user, action) {
  return user?.id === action.userId && typeof user.login === "string" && user.login.toLowerCase() === action.login;
}

function repoMatches(repository, action) {
  return repository?.id === action.repositoryId &&
    typeof repository.full_name === "string" && repository.full_name.toLowerCase() === `${action.owner}/${action.repo}`;
}

function repoIsCurrent(repository, action) {
  return repoMatches(repository, action) && repository.visibility === action.visibility && repository.archived === false && repository.disabled === false;
}

function verifyRef(value, ref, sha) {
  if (value?.ref !== `refs/heads/${ref}` || value.object?.type !== "commit" || value.object.sha !== sha) {
    throw new GitHubPrError("github_pr_drift");
  }
}

function verifyPr(value, action, { draft = false, actorMatches = authMatches } = {}) {
  const path = `/${action.owner}/${action.repo}/pull/${value?.number}`;
  if (!positiveId(value?.number) || !positiveId(value.id) || value.state !== "open" || value.draft !== draft ||
      !actorMatches(value.user, action) || value.title !== action.title ||
      (value.body !== action.body && !(action.body === "" && value.body === null)) ||
      !repoMatches(value.head?.repo, action) || !repoMatches(value.base?.repo, action) ||
      value.head.ref !== action.head || value.head.sha !== action.headSha || value.base.ref !== action.base || value.base.sha !== action.baseSha ||
      typeof value.html_url !== "string" || value.html_url.toLowerCase() !== browserOrigin + path) {
    throw new GitHubPrError("github_pr_unknown");
  }
  return { repositoryId: action.repositoryId, id: value.id, number: value.number, url: value.html_url,
    head: action.head, headSha: action.headSha, base: action.base, baseSha: action.baseSha };
}

function appScope(link) {
  const repository = githubRepositoryRequest(link);
  if (!repository || repository.allRepositories || repository.owner !== link.owner || repository.repo !== link.repo ||
      link.kind !== pullRequestAppKind || !matches(bindingPattern, link.bindingId) ||
      !matches(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/, link.appSlug) || !positiveId(link.appId) || !positiveId(link.installationId) ||
      !positiveId(link.accountId) || !["User", "Organization"].includes(link.accountType) || !visibilityOptions.includes(link.visibility)) return null;
  return Object.fromEntries(appScopeKeys.map(key => [key, link[key]]));
}

function exactFields(left, right, keys) {
  return keys.every(key => left?.[key] === right[key]);
}

function scopedAppToken(credential, scope) {
  return exactFields(credential?.scope, scope, appScopeKeys) && credential?.permissions && Object.keys(credential.permissions).length === 3 &&
    exactFields(credential.permissions, requiredAppPermissions, Object.keys(requiredAppPermissions)) &&
    credential.actor?.type === "github-app" && exactFields(credential.actor, scope, ["appId", "appSlug", "installationId"]) &&
    matches(/^ghs_[A-Za-z0-9_.-]{16,4096}$/, credential.token) && typeof credential.isCurrent === "function";
}

function botMatches(user, action) {
  return user?.type === "Bot" && user.id === action.botUserId && typeof user.login === "string" && user.login.toLowerCase() === action.botLogin;
}

// A draft PR uses mutable branch names at GitHub. The owner agrees to that
// boundary, and the receipt is issued only if both commits match on readback.
export function createGitHubPrAppWriter({ account, fetcher = fetch, now = Date.now } = {}) {
  function currentScope() {
    const link = account?.status?.();
    return link?.status === "connected" ? appScope(link) : null;
  }

  function proposal(input) {
    const scope = appScope(input);
    if (!scope || input.operation !== githubDraftPrOperation || input.acceptMutableRefs !== true ||
        !githubPrTitleValid(input.title) || !githubPrBodyValid(input.body)) throw new GitHubPrError("github_pr_scope");
    const action = { ...approvedBranches(input), ...scope, operation: githubDraftPrOperation, acceptMutableRefs: true };
    return action;
  }

  async function provider(action, { signal, authorize }) {
    const scope = appScope(action);
    function check() {
      stop(signal);
      if (!exactFields(currentScope(), scope, appScopeKeys) || !githubIssueApprovalAccepted(authorize, action)) throw new GitHubPrError("github_pr_scope");
    }
    check();
    let credential;
    try {
      credential = await account.mint(scope.bindingId, { signal, authorize: candidate => {
        check();
        return exactFields(candidate, scope, appScopeKeys);
      } });
    } catch {
      check();
      throw new GitHubPrError("github_pr_identity");
    }
    check();
    if (!scopedAppToken(credential, scope)) throw new GitHubPrError("github_pr_identity");
    function current() {
      check();
      if (!Number.isSafeInteger(credential.expiresAt) || credential.expiresAt <= now() || credential.isCurrent() !== true) {
        throw new GitHubPrError("github_pr_scope");
      }
    }
    const repoPath = `/repos/${scope.owner}/${scope.repo}`;
    async function request(path, payload, beforePost) {
      current();
      const result = await call(fetcher, path, credential.token, signal, payload, beforePost);
      current();
      return result;
    }
    async function verifyRepository() {
      const repository = await request(repoPath);
      if (!repoIsCurrent(repository, action) || repository.owner?.id !== scope.accountId ||
          typeof repository.owner.login !== "string" || repository.owner.login.toLowerCase() !== scope.owner) throw new GitHubPrError("github_pr_identity");
    }
    async function verifyBranches() {
      for (const [name, sha] of [[action.base, action.baseSha], [action.head, action.headSha]]) {
        const ref = await request(`${repoPath}/git/ref/heads/${name.split("/").map(encodeURIComponent).join("/")}`);
        verifyRef(ref, name, sha);
      }
    }
    async function bot() {
      const botLogin = `${scope.appSlug}[bot]`;
      const user = await request(`/users/${encodeURIComponent(botLogin)}`);
      if (!positiveId(user?.id) || !botMatches(user, { botLogin, botUserId: user.id })) throw new GitHubPrError("github_pr_identity");
      return { botLogin, botUserId: user.id };
    }
    return { request, current, verifyBranches, verifyRepository, bot, repoPath };
  }

  async function inspect(input, options = {}) {
    const scope = currentScope();
    if (!scope) throw new GitHubPrError("github_pr_setup");
    if (!input || Object.keys(input).length !== prReviewKeys.length || !prReviewKeys.every(key => Object.hasOwn(input, key)) ||
        !exactFields(input, scope, prDestinationKeys)) throw new GitHubPrError("github_pr_scope");
    const action = Object.freeze(proposal({ ...input, ...scope }));
    const api = await provider(action, options);
    await api.verifyRepository();
    const bot = await api.bot();
    await api.verifyBranches();
    return Object.freeze({ ...action, ...bot });
  }

  async function open(input, { signal, authorize, begin } = {}) {
    const action = Object.freeze({ ...proposal(input), botLogin: input.botLogin, botUserId: input.botUserId });
    if (Object.keys(input).length !== Object.keys(action).length || typeof begin !== "function" ||
        !positiveId(action.botUserId) || action.botLogin !== `${action.appSlug}[bot]`) throw new GitHubPrError("github_pr_scope");
    const api = await provider(action, { signal, authorize });
    await api.verifyRepository();
    if (!exactFields(await api.bot(), action, ["botLogin", "botUserId"])) throw new GitHubPrError("github_pr_identity");
    await api.verifyBranches();
    const { head, base, title, body } = action;
    const path = `${api.repoPath}/pulls`;
    const receipt = value => verifyPr(value, action, { draft: true, actorMatches: botMatches });
    async function readBack(number) {
      const url = `${path}/${number}`;
      try { return await api.request(url); }
      catch (error) {
        if (!(error instanceof GitHubPrError) || error.code !== "github_pr_unavailable") throw error;
        return api.request(url);
      }
    }
    let dispatched = false;
    try {
      const initial = receipt(await api.request(path, { head, base, title, body, draft: true, maintainer_can_modify: false }, () => {
        api.current();
        if (!githubIssueApprovalAccepted(begin, action)) throw new GitHubPrError("github_pr_scope");
        dispatched = true;
      }));
      const confirmed = receipt(await readBack(initial.number));
      if (!exactFields(confirmed, initial, ["id", "number", "url"])) throw new GitHubPrError("github_pr_unknown");
      await api.verifyBranches();
      await api.verifyRepository();
      return { ...confirmed, botLogin: action.botLogin, botUserId: action.botUserId, draft: true };
    } catch (error) {
      if (dispatched) throw new GitHubPrError("github_pr_unknown");
      throw error;
    }
  }

  return Object.freeze({ inspect, open });
}

// The caller supplies the scoped credential broker and transport. Neither is enabled by default.
export function createGitHubPrWriter({ fetcher, readGrant } = {}) {
  async function open(input = {}) {
    if (typeof fetcher !== "function" || typeof readGrant !== "function" || typeof input?.begin !== "function") {
      throw new GitHubPrError("github_pr_scope");
    }
    const action = approvedAction(input);
    const { signal, begin } = input;
    let token;
    function checkGrant() {
      stop(signal);
      let grant;
      try { grant = readGrant(action.bindingId); } catch { throw new GitHubPrError("github_pr_scope"); }
      if (grant?.kind !== "github-pr-write" || !matches(tokenPattern, grant.token) || (token && token !== grant.token) ||
          grantKeys.some(key => !Object.hasOwn(grant, key) || grant[key] !== action[key])) {
        throw new GitHubPrError("github_pr_scope");
      }
      token = grant.token;
    }

    const repoPath = `/repos/${action.owner}/${action.repo}`;
    const refPath = branch => `${repoPath}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
    checkGrant();
    const user = await call(fetcher, "/user", token, signal);
    if (!authMatches(user, action)) throw new GitHubPrError("github_pr_identity");
    checkGrant();
    const repo = await call(fetcher, repoPath, token, signal);
    if (!repoIsCurrent(repo, action)) throw new GitHubPrError("github_pr_identity");
    checkGrant();
    const base = await call(fetcher, refPath(action.base), token, signal);
    verifyRef(base, action.base, action.baseSha);
    checkGrant();
    const head = await call(fetcher, refPath(action.head), token, signal);
    verifyRef(head, action.head, action.headSha);

    let dispatched = false;
    try {
      // GitHub accepts branch names, so the creation receipt must also match the approved commit IDs.
      const created = await call(fetcher, `${repoPath}/pulls`, token, signal, {
        head: action.head, base: action.base, title: action.title, body: action.body, draft: false,
      }, () => {
        checkGrant();
        const accepted = begin();
        if (accepted instanceof Promise) void accepted.catch(() => {});
        if (accepted !== true && accepted !== undefined) throw new GitHubPrError("github_pr_scope");
        dispatched = true;
      });
      const initial = verifyPr(created, action);
      checkGrant();
      const saved = await call(fetcher, `${repoPath}/pulls/${initial.number}`, token, signal);
      const receipt = verifyPr(saved, action);
      if (receipt.id !== initial.id || receipt.number !== initial.number || receipt.url !== initial.url) throw new GitHubPrError("github_pr_unknown");
      checkGrant();
      const currentRepo = await call(fetcher, repoPath, token, signal);
      if (!repoIsCurrent(currentRepo, action)) throw new GitHubPrError("github_pr_unknown");
      return receipt;
    } catch (error) {
      if (dispatched) throw new GitHubPrError("github_pr_unknown");
      throw error;
    }
  }

  return { open };
}
