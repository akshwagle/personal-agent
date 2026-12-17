import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { externalActionScope } from "./external-actions.js";
import { githubRepositoryRequest } from "./github-connection.js";
import { githubDraftPrOperation, githubPrBranchName } from "./github-pr-writer.js";
import { safeText } from "./workspace.js";

export const githubPrChecksMode = "github-pr-checks";
const appKind = "github-app-pr-checks-read";
const endpoint = "https://api.github.com";
const combinedStates = ["pending", "success", "failure"];
const statusStates = [...combinedStates, "error"];
const runStates = ["queued", "in_progress", "completed", "waiting", "requested", "pending"];
const conclusions = ["action_required", "cancelled", "failure", "neutral", "success", "skipped", "stale", "timed_out", "startup_failure"];
const appPermissions = { checks: "read", statuses: "read", pull_requests: "read", metadata: "read" };
const appFields = ["kind", "bindingId", "appId", "appSlug", "installationId", "accountId", "accountType", "owner", "repo", "repositoryId", "visibility"];
const linkFields = ["owner", "repo", "repositoryId", "visibility"];
const maxRows = 40;
const maxBytes = 600_000;
const tooLarge = Symbol("GitHub checks response exceeds the read cap");
const sha = /^[a-f0-9]{40}$/;
const same = (value, expected, fields) => !!value && fields.every(key => value[key] === expected[key]);
const positive = value => Number.isSafeInteger(value) && value > 0;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const messages = {
  github_checks_setup: "Link a read-only GitHub Checks App to this exact repository on the Mac.",
  github_checks_scope: "Approve a GitHub checks read from the verified draft pull request task.",
  github_checks_changed: "The pull request or approved commit changed. Check the current pull request on GitHub.",
  github_checks_unavailable: "GitHub did not return a usable check-run and commit-status snapshot. Check access and retry the read.",
};

export class GitHubPrChecksError extends Error {
  constructor(code) {
    super(messages[code]);
    this.code = code;
  }
}

export function githubPrChecksScope(target) {
  return createHash("sha256").update(JSON.stringify(target)).digest("hex");
}

export function githubPrChecksView({ sourceTaskId, owner, repo, repositoryId, number, headSha, url }) {
  return { sourceTaskId, owner, repo, repositoryId, number, headSha, url };
}

function fromDraft(task, durable) {
  if (task?.state !== "completed" || task.actionDispatched !== true || task.action?.operation !== githubDraftPrOperation ||
      task.grant?.kind !== "external-action" || task.grant.revoked_at !== null || task.grant.scope !== externalActionScope(task.action) ||
      task.result?.verified !== true || durable?.verified !== true || !isDeepStrictEqual(task.result.receipt, durable.receipt)) return null;
  const action = task.action;
  const receipt = durable.receipt;
  const { owner, repo, repositoryId, visibility } = action;
  const url = `https://github.com/${owner}/${repo}/pull/${receipt?.number}`;
  if (receipt?.provider !== "github" || receipt.draft !== true || !positive(receipt.id) || !positive(receipt.number) ||
      !same(receipt, action, ["operation", "repositoryId", "head", "headSha", "base", "baseSha", "botLogin", "botUserId"]) ||
      typeof receipt.url !== "string" || receipt.url.toLowerCase() !== url || !matches(sha, action.headSha) ||
      !githubPrBranchName(action.head) || !githubPrBranchName(action.base)) return null;
  return { sourceTaskId: task.id, owner, repo, repositoryId, visibility, pullId: receipt.id, number: receipt.number,
    head: action.head, headSha: action.headSha, base: action.base, url };
}

async function body(response, check) {
  if (!response.body) throw new GitHubPrChecksError("github_checks_unavailable");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, content = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      check();
      if (done) return JSON.parse(content + decoder.decode());
      size += value.byteLength;
      if (size > maxBytes) throw tooLarge;
      content += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function rows(response, list) {
  const { value, more } = response;
  const records = value?.[list];
  if (!Array.isArray(records) || records.length > maxRows || !Number.isSafeInteger(value.total_count) || value.total_count < records.length ||
      (value.total_count > records.length && !records.length)) throw new GitHubPrChecksError("github_checks_unavailable");
  return { records, limited: more || value.total_count > records.length };
}

function label(value) {
  return safeText(value, 600) && !!value.trim() && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);
}

export function createGitHubPrChecks({ account, sourceTask, durableReceipt, fetcher = fetch, now = Date.now } = {}) {
  function accountScope() {
    const link = account?.status();
    const repository = githubRepositoryRequest(link);
    return link?.status === "connected" && link.kind === appKind && repository && !repository.allRepositories &&
      same(repository, link, ["owner", "repo", "repositoryId"]) && matches(/^[a-f0-9]{48}$/, link.bindingId) &&
      matches(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/, link.appSlug) && [link.appId, link.installationId, link.accountId].every(positive) &&
      ["User", "Organization"].includes(link.accountType) && ["private", "internal", "public"].includes(link.visibility) ? link : null;
  }

  const source = id => fromDraft(sourceTask(id), durableReceipt(id));

  function status() {
    const link = accountScope();
    return link ? { status: "connected", owner: link.owner, repo: link.repo, repositoryId: link.repositoryId } : { status: "setup" };
  }

  function prepare(sourceTaskId) {
    const app = accountScope();
    if (!app) throw new GitHubPrChecksError("github_checks_setup");
    const target = source(sourceTaskId);
    if (!target || !same(app, target, linkFields)) throw new GitHubPrChecksError("github_checks_scope");
    return { ...target, bindingId: app.bindingId };
  }

  function requireCurrent(target) {
    if (!isDeepStrictEqual(prepare(target.sourceTaskId), target)) throw new GitHubPrChecksError("github_checks_changed");
  }

  async function run(target, { signal, authorize }) {
    const initial = accountScope();
    const { bindingId, ...basis } = target;
    function gate() {
      if (signal?.aborted || authorize() !== true || !same(accountScope(), initial, appFields)) throw new GitHubPrChecksError("github_checks_scope");
      if (!isDeepStrictEqual(source(target.sourceTaskId), basis)) throw new GitHubPrChecksError("github_checks_changed");
    }
    if (!initial || initial.bindingId !== bindingId || !same(initial, target, linkFields)) throw new GitHubPrChecksError("github_checks_setup");
    gate();
    let token;
    try {
      token = await account.mint(bindingId, { signal, authorize: candidate => {
        gate();
        return same(candidate, initial, appFields);
      } });
    } catch { gate(); throw new GitHubPrChecksError("github_checks_unavailable"); }
    if (!token?.permissions || !isDeepStrictEqual(token.permissions, appPermissions) || !same(token.scope, initial, appFields) ||
        !matches(/^ghs_[A-Za-z0-9_.-]{16,4096}$/, token.token) || typeof token.isCurrent !== "function") throw new GitHubPrChecksError("github_checks_scope");
    function check() {
      gate();
      if (!Number.isSafeInteger(token.expiresAt) || token.expiresAt <= now() || token.isCurrent() !== true) throw new GitHubPrChecksError("github_checks_scope");
    }
    async function get(path) {
      check();
      const url = new URL(path, endpoint);
      try {
        const timeout = AbortSignal.timeout(8_000);
        const response = await fetcher(url, { method: "GET", redirect: "error", cache: "no-store",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: { Authorization: `Bearer ${token.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10" } });
        if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href) ||
            response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
          await response.body?.cancel().catch(() => {});
          throw new GitHubPrChecksError("github_checks_unavailable");
        }
        if (Number(response.headers.get("content-length")) > maxBytes) {
          await response.body?.cancel().catch(() => {});
          throw tooLarge;
        }
        const value = await body(response, check);
        return { value, more: /\brel\s*=\s*"next"/.test(response.headers.get("link") ?? "") };
      } catch (error) {
        check();
        if (error === tooLarge && path.startsWith(`${commit}/check-runs?`)) throw error;
        throw new GitHubPrChecksError("github_checks_unavailable");
      }
    }
    const path = `/repos/${target.owner}/${target.repo}`;
    const commit = `${path}/commits/${target.headSha}`;
    function repoMatches(repo) {
      return repo?.id === target.repositoryId && typeof repo.full_name === "string" && repo.full_name.toLowerCase() === `${target.owner}/${target.repo}` &&
        repo.owner?.id === initial.accountId && typeof repo.owner.login === "string" && repo.owner.login.toLowerCase() === target.owner &&
        (repo.visibility === undefined || repo.visibility === target.visibility);
    }
    async function verifyRepository() {
      const { value } = await get(path);
      if (!repoMatches(value) || value.visibility !== target.visibility || value.archived !== false || value.disabled !== false) {
        throw new GitHubPrChecksError("github_checks_changed");
      }
    }
    async function pull() {
      const { value } = await get(`${path}/pulls/${target.number}`);
      if (value?.id !== target.pullId || value.number !== target.number || typeof value.html_url !== "string" || value.html_url.toLowerCase() !== target.url ||
          value.head?.ref !== target.head || value.head.sha !== target.headSha || value.base?.ref !== target.base || !matches(sha, value.base.sha) ||
          !repoMatches(value.head.repo) || !repoMatches(value.base.repo) || !["open", "closed"].includes(value.state) || typeof value.draft !== "boolean" ||
          (value.merged !== undefined && typeof value.merged !== "boolean") || (value.merged === true && value.state !== "closed")) {
        throw new GitHubPrChecksError("github_checks_changed");
      }
      return { baseSha: value.base.sha, draft: value.draft, state: value.state, ...(value.merged === true ? { merged: true } : {}) };
    }
    async function readCheckRuns() {
      for (const limit of [maxRows, 5, 1]) {
        try { return rows(await get(`${commit}/check-runs?filter=latest&per_page=${limit}`), "check_runs"); }
        catch (error) { if (error !== tooLarge) throw error; }
      }
      throw new GitHubPrChecksError("github_checks_unavailable");
    }
    await verifyRepository();
    const before = await pull();
    const checkResponse = await readCheckRuns();
    const statusResponse = await get(`${commit}/status?per_page=${maxRows}`);
    const statusesResponse = rows(statusResponse, "statuses");
    if (!combinedStates.includes(statusResponse.value.state) || statusResponse.value.sha !== target.headSha ||
        !repoMatches(statusResponse.value.repository)) throw new GitHubPrChecksError("github_checks_unavailable");
    const checkRuns = checkResponse.records.map(row => {
      if (!positive(row?.id) || row.head_sha !== target.headSha || !label(row.name) || !runStates.includes(row.status) ||
          (row.status === "completed" ? !conclusions.includes(row.conclusion) : row.conclusion != null)) throw new GitHubPrChecksError("github_checks_unavailable");
      return { name: row.name, status: row.status, conclusion: row.conclusion ?? null, ...(positive(row.app?.id) ? { appId: row.app.id } : {}) };
    });
    const statuses = statusesResponse.records.map(row => {
      if (!positive(row?.id) || !label(row.context) || !statusStates.includes(row.state)) throw new GitHubPrChecksError("github_checks_unavailable");
      return { context: row.context, state: row.state };
    });
    if (new Set(checkResponse.records.map(row => row.id)).size !== checkRuns.length || new Set(statuses.map(row => row.context)).size !== statuses.length ||
        !isDeepStrictEqual(before, await pull())) throw new GitHubPrChecksError("github_checks_changed");
    await verifyRepository();
    check();
    const limited = checkResponse.limited || statusesResponse.limited;
    const githubChecks = { headSha: target.headSha, head: target.head, base: target.base, ...before, checkRuns, statuses, limited };
    const text = limited ? "GitHub returned a limited view of checks for the approved commit." : "Read the observed GitHub checks for the approved commit.";
    return { text, verified: true, githubChecks, checks: [{ name: "Pull request, repository and check-run commit matched the approved read", passed: true }] };
  }

  return { status, prepare, run, requireCurrent };
}
