import { createHash, randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { readPrivateJson, saveCredentials } from "./calendar.js";
import { privateDataDir } from "./data-dir.js";
import { safeText } from "./workspace.js";

const filename = ".github-reader-credentials.json";
const origin = "https://api.github.com";
const apiVersion = "2026-03-10";
const tokenPattern = /^github_pat_[A-Za-z0-9_]{30,240}$/;
const slugPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const repoPattern = /^[A-Za-z0-9._-]{1,100}$/;
const bindingPattern = /^[a-f0-9]{48}$/;
const repositoryVisibilities = ["public", "private", "internal"];
const maxIssues = 10;
const maxPulls = 10;
const maxBytes = 600_000;
const diagnosticStages = new Set(["identity", "owner", "repository", "issues", "issue", "repository_recheck", "reviews"]);
const pullRequestUrlFields = ["url", "html_url", "diff_url", "patch_url"];
const messages = {
  github_setup: "Connect a GitHub repository or resource owner from the Mac.",
  github_identity: "The GitHub token does not match the approved GitHub username.",
  github_repository: "GitHub could not confirm the approved repository and issue access.",
  github_issue_unavailable: "GitHub could not verify the exact open issue. Confirm its number, repository, and available safe issue text.",
  github_reviews_setup: "Link a newly authorized GitHub token with read-only Metadata, Issues, and Pull requests permissions to include direct review requests.",
  github_reviews: "GitHub could not confirm pull request review access for the approved repository.",
  github_scope: "Approve the currently linked GitHub repository before reading it.",
  github_connected: "GitHub is already linked. Disconnect it before changing the connection scope.",
  github_unavailable: "GitHub did not return a usable response. Review the connection and retry.",
  github_quota: "GitHub reached its request limit. Try again later.",
  github_cancelled: "The GitHub read stopped.",
};

export class GitHubError extends Error {
  constructor(code, stage, httpStatus) {
    super(messages[code]);
    this.name = "GitHubError";
    this.code = code;
    if (diagnosticStages.has(stage)) {
      this.diagnostic = Object.freeze({ stage,
        ...(Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}) });
    }
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const validId = value => Number.isSafeInteger(value) && value > 0;
const field = (value, limit) => typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, " ")
  .replace(/\b(?:github_pat_[A-Za-z0-9_]{30,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, "[redacted]").trim().slice(0, limit) : "";

function selection(value) {
  const { owner, repo } = value ?? {};
  if (!matches(slugPattern, owner) || !matches(repoPattern, repo) || [".", ".."].includes(repo)) return null;
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase() };
}

function publicationScope(target, connection) {
  const selected = selection(target);
  const { repositoryId, visibility } = target ?? {};
  if (!selected || selected.repo.endsWith(".git") || !validId(repositoryId) || !repositoryVisibilities.includes(visibility) ||
      selected.owner !== connection.owner ||
      (!connection.allRepositories && (selected.repo !== connection.repo || repositoryId !== connection.repositoryId))) return null;
  const { bindingId, login, userId } = connection;
  return { bindingId, ...selected, repositoryId, visibility, login, userId };
}

export function githubRepositoryRequest(account, query, { includeReviews = false, issueNumber } = {}) {
  if (typeof includeReviews !== "boolean" || (includeReviews && account?.reviewsEnabled !== true) ||
      (issueNumber !== undefined && (!validId(issueNumber) || includeReviews))) return null;
  const details = issueNumber !== undefined ? { issueNumber } : includeReviews ? { includeReviews: true } : {};
  if (account?.allRepositories === true) {
    if (typeof query !== "string" || query.length > 140) return null;
    const [owner, repo, ...extra] = query.trim().split("/");
    const selected = extra.length === 0 && selection({ owner, repo });
    return selected && selected.owner === account.owner ? { ...selected, allRepositories: true, ...details } : null;
  }
  const selected = selection(account);
  return selected && validId(account.repositoryId) ? { ...selected, repositoryId: account.repositoryId, ...details } : null;
}

export function githubScope(input) {
  const selected = selection(input);
  const validSelection = selected && (input.allRepositories === true ? input.repositoryId === undefined : validId(input.repositoryId));
  if (!validSelection || (input.includeReviews !== undefined && typeof input.includeReviews !== "boolean")) return null;
  if (input.standingRepositoryId !== undefined && (!validId(input.standingRepositoryId) || input.allRepositories !== true ||
      input.issueNumber !== undefined || input.includeReviews === true)) return null;
  if (input.issueNumber !== undefined) {
    return validId(input.issueNumber) && input.includeReviews !== true
      ? `GitHub · ${selected.owner}/${selected.repo} · Issue #${input.issueNumber} · Title, body, and last update` : null;
  }
  const pin = input.standingRepositoryId === undefined ? "" : ` · Repository ID ${input.standingRepositoryId}`;
  const issues = `GitHub · ${selected.owner}/${selected.repo}${pin} · repository summary and up to ${maxIssues} recent open issue titles`;
  return input.includeReviews === true ? `${issues} · direct review requests for the linked user in up to ${maxPulls} recent open pull requests` : issues;
}

function cancelIfStopped(signal) {
  if (signal?.aborted) throw new GitHubError("github_cancelled");
}

async function readJson(response) {
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!["application/json", "application/vnd.github+json"].includes(contentType) ||
      Number(response.headers.get("content-length")) > maxBytes || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new GitHubError("github_unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new GitHubError("github_unavailable");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function get(fetcher, path, token, signal, stage, forbidden) {
  cancelIfStopped(signal);
  let httpStatus;
  try {
    const timeout = AbortSignal.timeout(8000);
    const url = new URL(path, origin);
    const response = await fetcher(url, {
      method: "GET", redirect: "error", cache: "no-store", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": apiVersion, Authorization: "Bearer " + token },
    });
    if (response.redirected || (response.url && response.url !== url.href)) {
      await response.body?.cancel().catch(() => {});
      throw new GitHubError("github_unavailable");
    }
    httpStatus = response.status;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 429 || (response.status === 403 &&
          (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))) {
        throw new GitHubError("github_quota");
      }
      if ([401, 403, 404, 410].includes(response.status)) throw new GitHubError(forbidden);
      throw new GitHubError("github_unavailable");
    }
    const result = { data: await readJson(response), httpStatus, truncated: /\brel="next"/.test(response.headers.get("link") ?? "") };
    cancelIfStopped(signal);
    return result;
  } catch (error) {
    cancelIfStopped(signal);
    throw new GitHubError(error instanceof GitHubError ? error.code : "github_unavailable", stage, httpStatus);
  }
}

function repoPath({ owner, repo }) {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function identityView(value, login, reason = "github_identity") {
  if (!validId(value?.id) || !matches(slugPattern, value.login) || value.login.toLowerCase() !== login) {
    throw new GitHubError(reason);
  }
  return value.id;
}

function repositoryView(value, selected, expectedId, expectedOwnerId) {
  const actual = selection({ owner: value?.owner?.login, repo: value?.name });
  const { owner, repo } = selected;
  if (actual?.owner !== owner || actual.repo !== repo || typeof value.full_name !== "string" || value.full_name.toLowerCase() !== `${owner}/${repo}` ||
      !validId(value.id) || !validId(value.owner.id) || (expectedId !== undefined && value.id !== expectedId) ||
      (expectedOwnerId !== undefined && value.owner.id !== expectedOwnerId) ||
      !repositoryVisibilities.includes(value.visibility) || typeof value.has_issues !== "boolean") {
    throw new GitHubError("github_repository");
  }
  return { repositoryId: value.id, ownerId: value.owner.id, hasIssues: value.has_issues,
    repository: { owner, repo, description: field(value.description, 300), visibility: value.visibility,
      defaultBranch: field(value.default_branch, 100), updatedAt: field(value.updated_at, 40) } };
}

function hasPullRequest(item) {
  // Older payloads can use null or a record of null defaults for regular issues.
  const marker = item.pull_request;
  if (!Object.hasOwn(item, "pull_request") || marker === null) return false;
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return true;
  return !pullRequestUrlFields.every(key => Object.hasOwn(marker, key) && marker[key] === null) ||
    Object.entries(marker).some(([key, value]) => ![...pullRequestUrlFields, "merged_at"].includes(key) || value !== null);
}

async function limitedIssues(fetcher, selected, repositoryId, token, signal) {
  const path = repoPath(selected);
  const params = new URLSearchParams({ state: "open", sort: "updated", direction: "desc", per_page: String(maxIssues), page: "1" });
  const { data, truncated, httpStatus } = await get(fetcher, `${path}/issues?${params}`, token, signal, "issues", "github_repository");
  if (!Array.isArray(data) || data.length > maxIssues) throw new GitHubError("github_unavailable", "issues", httpStatus);
  const issues = [];
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item) || hasPullRequest(item) ||
        (item.repository !== undefined && item.repository?.id !== repositoryId)) continue;
    const title = field(item.title, 240);
    if (item.state === "open" && validId(item.number) && title && typeof item.repository_url === "string" &&
        item.repository_url.toLowerCase() === origin + path && (item.html_url === undefined ||
          (typeof item.html_url === "string" && item.html_url.toLowerCase() === `https://github.com/${selected.owner}/${selected.repo}/issues/${item.number}`))) {
      issues.push({ number: item.number, title, state: "open", updatedAt: field(item.updated_at, 40) });
    }
  }
  return { issues, truncated };
}

async function exactIssue(fetcher, selected, repositoryId, number, token, signal) {
  const path = repoPath(selected);
  const issuePath = `${path}/issues/${number}`;
  const url = `https://github.com/${selected.owner}/${selected.repo}/issues/${number}`;
  const { data, httpStatus } = await get(fetcher, issuePath, token, signal, "issue", "github_issue_unavailable");
  const failure = () => new GitHubError("github_issue_unavailable", "issue", httpStatus);
  const matchesURL = (value, expected) => typeof value === "string" && value.toLowerCase() === expected;
  if (!data || typeof data !== "object" || Array.isArray(data) || data.number !== number || !validId(data.id) || data.state !== "open" ||
      hasPullRequest(data) || !matchesURL(data.repository_url, origin + path) || !matchesURL(data.html_url, url) ||
      (data.url !== undefined && !matchesURL(data.url, origin + issuePath)) ||
      (data.repository !== undefined && data.repository?.id !== repositoryId)) throw failure();
  const { id: issueId, title, updated_at: updatedAt } = data;
  const body = data.body === null ? "" : data.body;
  if (!safeText(title, 240) || !title.trim() || !title.isWellFormed() || /[\p{C}]/u.test(title) ||
      !safeText(body, 12_000) || !body.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(body) ||
      !matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, updatedAt) || !Number.isFinite(Date.parse(updatedAt))) throw failure();
  return { ...selected, repositoryId, number, issueId, title, body, bodySha256: createHash("sha256").update(body).digest("hex"), updatedAt, url };
}

async function limitedReviews(fetcher, selected, repositoryId, connection, signal, now) {
  const path = repoPath(selected);
  const params = new URLSearchParams({ state: "open", sort: "updated", direction: "desc", per_page: String(maxPulls), page: "1" });
  const { data, truncated, httpStatus } = await get(fetcher, `${path}/pulls?${params}`, connection.token, signal, "reviews", "github_reviews");
  if (!Array.isArray(data) || data.length > maxPulls) throw new GitHubError("github_unavailable", "reviews", httpStatus);
  const reviewer = { login: connection.login, userId: connection.userId };
  const items = [];
  const seen = new Set();
  let checked = 0;
  let partial = truncated;
  for (const pull of data) {
    // The documented PR endpoint uses the slug, so every row must also carry
    // the numeric base repository ID that our earlier metadata check pinned.
    const repo = pull?.base?.repo;
    if (repo?.id !== repositoryId || typeof repo.full_name !== "string" || repo.full_name.toLowerCase() !== `${selected.owner}/${selected.repo}`) {
      throw new GitHubError("github_reviews");
    }
    if (pull.state !== "open" || !validId(pull.number) || seen.has(pull.number) || typeof pull.draft !== "boolean") {
      partial = true;
      continue;
    }
    seen.add(pull.number);
    if (pull.draft) continue;
    const reviewers = pull.requested_reviewers;
    if (!Array.isArray(reviewers) || reviewers.some(user => !validId(user?.id) || !matches(slugPattern, user.login) ||
        (user.id === reviewer.userId) !== (user.login.toLowerCase() === reviewer.login))) {
      partial = true;
      continue;
    }
    checked++;
    if (!reviewers.some(user => user.id === reviewer.userId)) continue;
    const title = field(pull.title, 240);
    const url = `https://github.com/${selected.owner}/${selected.repo}/pull/${pull.number}`;
    if (!title || typeof pull.html_url !== "string" || pull.html_url.toLowerCase() !== url ||
        !matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, pull.updated_at) || !Number.isFinite(Date.parse(pull.updated_at))) {
      partial = true;
      continue;
    }
    items.push({ number: pull.number, title, url, updatedAt: pull.updated_at });
  }
  return { reviewer, items, checked, asOf: now(), truncated: partial };
}

export function createGitHubReader({ dataDir, fetcher = fetch, now = Date.now } = {}) {
  const credentialPath = () => join(privateDataDir(dataDir), filename);

  function credentials() {
    try {
      const saved = readPrivateJson(credentialPath(), 4096);
      if (!matches(tokenPattern, saved?.token) || !matches(bindingPattern, saved.bindingId) ||
          !matches(slugPattern, saved.login) || saved.login !== saved.login.toLowerCase() || !validId(saved.userId) ||
          !matches(slugPattern, saved.owner) || saved.owner !== saved.owner.toLowerCase() ||
          (saved.reviewPermissionAttested !== undefined && saved.reviewPermissionAttested !== true)) throw new GitHubError("github_scope");
      if (saved.version === 1 && saved.allRepositories === undefined && validId(saved.repositoryId) &&
          matches(repoPattern, saved.repo) && selection(saved)?.repo === saved.repo) return saved;
      if (saved.version !== 2 || saved.allRepositories !== true || !validId(saved.ownerId) || saved.repositoryId !== undefined || saved.repo !== undefined) {
        throw new GitHubError("github_scope");
      }
      return saved;
    } catch (error) {
      if (error?.code === "ENOENT") throw new GitHubError("github_setup");
      throw new GitHubError("github_scope");
    }
  }

  function status() {
    try {
      const { bindingId, owner, repo, repositoryId, login, allRepositories, reviewPermissionAttested } = credentials();
      return { status: "connected", bindingId, owner, login, ...(allRepositories ? { allRepositories } : { repo, repositoryId }),
        ...(reviewPermissionAttested ? { reviewsEnabled: true } : {}) };
    } catch (error) { return { status: error.code }; }
  }

  // The verified App link supplies the target. The branch transport confirms it with GitHub before use.
  function publicationBinding(target) {
    try { return publicationScope(target, credentials()); }
    catch { return null; }
  }

  function publicationCredential(binding) {
    try {
      const connection = credentials();
      const current = publicationScope(binding, connection);
      if (!current || Object.keys(current).some(key => !Object.hasOwn(binding, key) || binding[key] !== current[key])) return null;
      return Object.freeze(Object.defineProperty(current, "token", { value: connection.token }));
    } catch { return null; }
  }

  async function connect({ token, owner, repo, login, allRepositories = false, includeReviews = false, reviewPermissionAttested = false, signal } = {}) {
    if (typeof allRepositories !== "boolean" || typeof includeReviews !== "boolean" || includeReviews !== reviewPermissionAttested ||
        !matches(slugPattern, owner) || !matches(tokenPattern, token) ||
        !matches(slugPattern, login) || (allRepositories ? repo !== undefined : !selection({ owner, repo }))) throw new GitHubError("github_scope");
    cancelIfStopped(signal);
    const path = credentialPath();
    const current = status().status;
    if (current !== "github_setup") throw new GitHubError(current === "connected" ? "github_connected" : current);
    login = login.toLowerCase();
    owner = owner.toLowerCase();
    const { data: user } = await get(fetcher, "/user", token, signal, "identity", "github_identity");
    const userId = identityView(user, login);
    const common = { bindingId: randomBytes(24).toString("hex"), token, login, userId, owner,
      ...(includeReviews ? { reviewPermissionAttested: true } : {}) };
    let saved;
    if (allRepositories) {
      let ownerId = userId;
      if (owner !== login) {
        const { data } = await get(fetcher, "/users/" + encodeURIComponent(owner), token, signal, "owner", "github_repository");
        ownerId = identityView(data, owner, "github_repository");
      }
      saved = { version: 2, ...common, ownerId, allRepositories };
    } else {
      const selected = selection({ owner, repo });
      const { data } = await get(fetcher, repoPath(selected), token, signal, "repository", "github_repository");
      const { repositoryId } = repositoryView(data, selected);
      saved = { version: 1, ...common, repo: selected.repo, repositoryId };
    }
    cancelIfStopped(signal);
    try {
      saveCredentials(path, saved);
    } catch (error) { throw new GitHubError(error?.code === "calendar_connected" ? "github_connected" : "github_scope"); }
    return status();
  }

  async function resolveStandingRepository({ owner, repo, bindingId, signal } = {}) {
    const selected = selection({ owner, repo });
    const connection = credentials();
    function check() {
      cancelIfStopped(signal);
      const active = credentials();
      if (!selected || !matches(bindingPattern, bindingId) || active.bindingId !== bindingId || active.owner !== selected.owner ||
          (active.allRepositories !== true && active.repo !== selected.repo) ||
          ["ownerId", "repo", "repositoryId", "allRepositories", "login", "userId", "token"].some(key => active[key] !== connection[key])) {
        throw new GitHubError("github_scope");
      }
    }
    check();
    const { data: user } = await get(fetcher, "/user", connection.token, signal, "identity", "github_identity");
    if (identityView(user, connection.login) !== connection.userId) throw new GitHubError("github_identity");
    check();
    const { data } = await get(fetcher, repoPath(selected), connection.token, signal, "repository", "github_repository");
    const { repositoryId } = repositoryView(data, selected, connection.repositoryId, connection.ownerId);
    check();
    return { ...selected, repositoryId };
  }

  async function read({ owner, repo, repositoryId, standingRepositoryId, bindingId, allRepositories = false, includeReviews = false, issueNumber, signal, authorize } = {}) {
    const selected = selection({ owner, repo });
    if (!selected || typeof allRepositories !== "boolean" || typeof includeReviews !== "boolean" ||
        (allRepositories ? repositoryId !== undefined : !validId(repositoryId)) || (standingRepositoryId !== undefined &&
          (!allRepositories || !validId(standingRepositoryId) || includeReviews || issueNumber !== undefined)) ||
        (issueNumber !== undefined && (!validId(issueNumber) || includeReviews)) || !matches(bindingPattern, bindingId) || typeof authorize !== "function") {
      throw new GitHubError("github_scope");
    }
    cancelIfStopped(signal);
    const approved = { ...selected, ...(allRepositories ? { allRepositories } : { repositoryId }), bindingId,
      ...(standingRepositoryId === undefined ? {} : { standingRepositoryId }),
      ...(includeReviews ? { includeReviews } : {}), ...(issueNumber !== undefined ? { issueNumber } : {}) };
    const connection = credentials();
    function check() {
      cancelIfStopped(signal);
      const active = credentials();
      if (active.owner !== selected.owner || allRepositories !== (active.allRepositories === true) || active.ownerId !== connection.ownerId ||
          (!allRepositories && (active.repo !== selected.repo || active.repositoryId !== repositoryId)) ||
          active.bindingId !== bindingId || active.token !== connection.token || active.login !== connection.login || active.userId !== connection.userId ||
          active.reviewPermissionAttested !== connection.reviewPermissionAttested) {
        throw new GitHubError("github_scope");
      }
      if (includeReviews && active.reviewPermissionAttested !== true) throw new GitHubError("github_reviews_setup");
      const allowed = authorize(approved);
      if (allowed !== undefined && allowed !== true) throw new GitHubError("github_scope");
    }

    check();
    const { data: user } = await get(fetcher, "/user", connection.token, signal, "identity", "github_identity");
    if (identityView(user, connection.login) !== connection.userId) throw new GitHubError("github_identity");
    check();
    const path = repoPath(selected);
    const { data } = await get(fetcher, path, connection.token, signal, "repository", "github_repository");
    const { repository, hasIssues, repositoryId: resolvedId, ownerId } = repositoryView(data, selected, standingRepositoryId ?? repositoryId, connection.ownerId);
    check();
    if (issueNumber !== undefined && !hasIssues) throw new GitHubError("github_issue_unavailable", "issue");
    const result = issueNumber !== undefined ? { issue: await exactIssue(fetcher, selected, resolvedId, issueNumber, connection.token, signal) }
      : hasIssues ? await limitedIssues(fetcher, selected, resolvedId, connection.token, signal) : { issues: [], truncated: false };
    check();
    if (hasIssues) {
      // The documented issues route uses the slug. Verify that its repository
      // and owner still match the numeric identities approved before reading.
      const current = await get(fetcher, path, connection.token, signal, "repository_recheck", "github_repository");
      try {
        const verified = repositoryView(current.data, selected, resolvedId, ownerId);
        if (issueNumber !== undefined && (!verified.hasIssues || repository.visibility !== verified.repository.visibility)) {
          throw new GitHubError("github_repository");
        }
      }
      catch { throw new GitHubError("github_repository", "repository_recheck", current.httpStatus); }
      check();
    }
    if (!includeReviews) return { repository, ...result };
    const reviewEvidence = await limitedReviews(fetcher, selected, resolvedId, connection, signal, now);
    check();
    return { repository, ...result, reviewEvidence };
  }

  function disconnect() {
    try { unlinkSync(credentialPath()); }
    catch (error) { if (error?.code !== "ENOENT") throw new GitHubError("github_scope"); }
  }

  return { status, connect, disconnect, read, resolveStandingRepository, publicationBinding, publicationCredential };
}
