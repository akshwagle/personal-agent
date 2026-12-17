import { isDeepStrictEqual } from "node:util";
import { githubRepositoryRequest } from "./github-connection.js";
import { githubIssueApprovalAccepted } from "./github-issue-comment.js";
import { githubPrBodyValid, githubPrTitleValid } from "./github-pr-writer.js";

export const githubDraftReleaseOperation = "github.createDraftRelease";
const appKind = "github-app-draft-release";
const origin = "https://api.github.com";
const scopeFields = ["kind", "bindingId", "appId", "appSlug", "installationId", "accountId", "accountType", "owner", "repo", "repositoryId", "visibility"];
const proposalFields = ["operation", "tag", "title", "body", "prerelease", "acceptTagRace"];
const actionFields = [...scopeFields, ...proposalFields, "draft", "tagObjectSha", "commitSha", "botUserId"];
const denied = new Set([403, 404, 422]);
const shaPattern = /^[a-f0-9]{40}$/;
const maxBytes = 600_000;
const messages = {
  github_release_setup: "Link the GitHub draft-release App for the exact repository on this Mac.",
  github_release_scope: "Review the exact tag, title, notes, and draft option, and acknowledge that the tag can change concurrently.",
  github_release_drift: "GitHub could not confirm the exact repository and tagged commit. Review the current tag again.",
  github_release_unavailable: "GitHub could not verify the approved App or return a usable release response.",
  github_release_denied: "GitHub rejected draft release creation. Check the tag, releases, and repository rules before preparing a fresh review.",
  github_release_unknown: "GitHub may have created a draft release. Check the repository’s releases before starting another task.",
};

export class GitHubDraftReleaseError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GitHubDraftReleaseError";
    this.code = code;
  }
}

const fail = code => { throw new GitHubDraftReleaseError(`github_release_${code}`); };
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const caseMatches = (value, expected) => typeof value === "string" && value.toLowerCase() === expected;
const pick = (value, fields) => Object.fromEntries(fields.map(key => [key, value[key]]));
const equalFields = (value, expected, fields) => !!value && fields.every(key => value[key] === expected[key]);
const exactFields = (value, fields) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
const actorFor = ({ appId, appSlug, installationId }) => ({ type: "github-app", appId, appSlug, installationId });

export function githubDraftReleaseView(action) {
  const { operation, owner, repo, repositoryId, visibility, tag, tagObjectSha, commitSha, title, body, prerelease, draft, acceptTagRace } = action;
  return { operation, owner, repo, repositoryId, visibility, actor: actorFor(action), tag, tagObjectSha, commitSha, title,
    body, prerelease, draft, acceptTagRace };
}

function appScope(value) {
  const repo = githubRepositoryRequest(value);
  return repo && !repo.allRepositories && value.kind === appKind && repo.owner === value.owner && repo.repo === value.repo &&
    !value.repo.endsWith(".git") && matches(/^[a-f0-9]{48}$/, value.bindingId) &&
    matches(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/, value.appSlug) && [value.appId, value.installationId, value.accountId].every(positive) &&
    ["User", "Organization"].includes(value.accountType) && ["private", "public", "internal"].includes(value.visibility) ? pick(value, scopeFields) : null;
}

function validProposal(value) {
  const { tag, title, body, operation, prerelease, acceptTagRace } = value;
  return operation === githubDraftReleaseOperation && matches(/^[A-Za-z0-9_.+-]+(?:\/[A-Za-z0-9_.+-]+)*$/, tag) && tag.length <= 200 &&
    !tag.startsWith("-") && !tag.endsWith(".") && !tag.includes("..") && tag.split("/").every(part => !part.startsWith(".") && !part.endsWith(".lock")) &&
    githubPrTitleValid(title) && githubPrBodyValid(body) && !/[\x7f-\x9f\p{Bidi_Control}]/u.test(body) && typeof prerelease === "boolean" && acceptTagRace === true;
}

export function githubDraftReleaseProposal(value) {
  return exactFields(value, proposalFields) && validProposal(value) ? Object.freeze(pick(value, proposalFields)) : null;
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

export function createGitHubDraftRelease({ account, fetcher = fetch, now = Date.now } = {}) {
  function currentScope() {
    const link = account?.status();
    return link?.status === "connected" && typeof account.mintRead === "function" && typeof account.mint === "function" ? appScope(link) : null;
  }

  function status() {
    const link = currentScope();
    return link ? { status: "connected", ...pick(link, ["owner", "repo", "repositoryId", "visibility"]), actor: actorFor(link) } : { status: "setup" };
  }

  function mobileStatus() {
    const link = currentScope();
    return link ? { status: "connected", ...pick(link, ["bindingId", "owner", "repo", "repositoryId", "visibility"]), actor: actorFor(link) } : { status: "setup" };
  }

  const isCurrent = action => !!appScope(action) && isDeepStrictEqual(currentScope(), appScope(action));

  async function provider(scope, { signal, authorize, write = false }) {
    function guard() {
      if (signal?.aborted || !isDeepStrictEqual(currentScope(), scope) || authorize() !== true) fail("scope");
    }
    guard();
    let credential;
    try {
      credential = await account[write ? "mint" : "mintRead"](scope.bindingId, { signal, authorize(candidate) {
        guard();
        return equalFields(candidate, scope, scopeFields);
      } });
    } catch {
      guard();
      fail("unavailable");
    }
    const permissions = { contents: write ? "write" : "read", metadata: "read" };
    if (!equalFields(credential?.scope, scope, scopeFields) || !isDeepStrictEqual(credential?.permissions, permissions) ||
        !isDeepStrictEqual(credential?.actor, actorFor(scope)) || !matches(/^ghs_[A-Za-z0-9_.-]{16,4096}$/, credential?.token) ||
        typeof credential?.isCurrent !== "function" || !Number.isSafeInteger(credential.expiresAt)) fail("unavailable");
    function current() {
      guard();
      if (credential.expiresAt <= now() || credential.isCurrent() !== true) fail("scope");
    }

    const repoPath = `/repos/${scope.owner}/${scope.repo}`;
    async function request(path, { mutation, absoluteUser } = {}) {
      current();
      const url = new URL(absoluteUser ? path : repoPath + path, origin);
      const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${credential.token}`, "X-GitHub-Api-Version": "2026-03-10" };
      const timeout = AbortSignal.timeout(8_000);
      const options = { method: "GET", headers, cache: "no-store", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
      if (mutation) {
        if (!write) fail("scope");
        options.method = "POST";
        headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(mutation.payload);
        if (!githubIssueApprovalAccepted(mutation.begin, mutation.action)) fail("scope");
        mutation.dispatched = true;
        current();
      }
      try {
        const response = await fetcher(url, options);
        const validTarget = !response.redirected && (!response.url || response.url === url.href);
        if (!validTarget || response.status !== (mutation ? 201 : 200)) {
          await response.body?.cancel().catch(() => {});
          current();
          fail(mutation && validTarget && denied.has(response.status) ? "denied" : "unavailable");
        }
        const data = await readJson(response);
        current();
        return data;
      } catch (error) {
        current();
        if (error instanceof GitHubDraftReleaseError) throw error;
        fail("unavailable");
      }
    }

    async function verifyRepository() {
      const repo = await request("");
      if (repo?.id !== scope.repositoryId || !caseMatches(repo.full_name, `${scope.owner}/${scope.repo}`) || repo.owner?.id !== scope.accountId ||
          !caseMatches(repo.owner.login, scope.owner) || repo.visibility !== scope.visibility || repo.archived !== false || repo.disabled !== false) fail("drift");
    }

    function botMatches(user, botUserId) {
      return positive(user?.id) && caseMatches(user.login, `${scope.appSlug}[bot]`) && user.type === "Bot" &&
        (botUserId === undefined || user.id === botUserId);
    }

    async function bot() {
      const user = await request(`/users/${encodeURIComponent(scope.appSlug + "[bot]")}`, { absoluteUser: true });
      if (!botMatches(user)) fail("drift");
      return user.id;
    }

    async function resolveTag(tag) {
      const refPath = `/git/ref/tags/${tag.split("/").map(encodeURIComponent).join("/")}`;
      const ref = await request(refPath);
      if (ref?.ref !== `refs/tags/${tag}` || !matches(shaPattern, ref.object?.sha)) fail("drift");
      const tagObjectSha = ref.object.sha;
      const seen = new Set();
      let object = ref.object;
      while (object.type === "tag") {
        if (seen.has(object.sha) || seen.size >= 4) fail("drift");
        seen.add(object.sha);
        const annotation = await request(`/git/tags/${object.sha}`);
        if (annotation?.sha !== object.sha || (seen.size === 1 && annotation.tag !== tag) || !matches(shaPattern, annotation.object?.sha)) fail("drift");
        object = annotation.object;
      }
      if (object.type !== "commit" || !matches(shaPattern, object.sha)) fail("drift");
      const commit = await request(`/git/commits/${object.sha}`);
      if (commit?.sha !== object.sha) fail("drift");
      const latest = await request(refPath);
      if (latest?.ref !== ref.ref || latest.object?.sha !== tagObjectSha || latest.object.type !== ref.object.type) fail("drift");
      return { tagObjectSha, commitSha: object.sha };
    }

    function releaseMatches(value, action, releaseId) {
      return positive(value?.id) && (releaseId === undefined || value.id === releaseId) &&
        caseMatches(value.url, origin + `${repoPath}/releases/${value.id}`) && value.tag_name === action.tag &&
        value.name === action.title && (value.body === null ? "" : value.body) === action.body && value.draft === true && value.prerelease === action.prerelease &&
        value.published_at === null && value.discussion_url == null && Array.isArray(value.assets) && value.assets.length === 0 &&
        botMatches(value.author, action.botUserId);
    }

    return { request, current, verifyRepository, bot, resolveTag, releaseMatches };
  }

  async function review(proposed, { signal, authorize = () => true } = {}) {
    const scope = currentScope();
    if (!scope) fail("setup");
    const selection = githubDraftReleaseProposal(proposed);
    if (!selection || typeof authorize !== "function") fail("scope");
    const api = await provider(scope, { signal, authorize: () => githubIssueApprovalAccepted(authorize, selection) });
    await api.verifyRepository();
    const botUserId = await api.bot();
    const tag = await api.resolveTag(selection.tag);
    await api.verifyRepository();
    api.current();
    return Object.freeze({ ...scope, ...selection, draft: true, ...tag, botUserId });
  }

  async function create(input, { signal, authorize, begin } = {}) {
    const scope = appScope(input);
    if (!scope || !exactFields(input, actionFields) || !validProposal(input) || input.draft !== true || !positive(input.botUserId) ||
        ![input.tagObjectSha, input.commitSha].every(value => matches(shaPattern, value)) || typeof authorize !== "function" || typeof begin !== "function") fail("scope");
    const action = Object.freeze({ ...input });
    const api = await provider(scope, { signal, write: true, authorize: () => githubIssueApprovalAccepted(authorize, action) });
    await api.verifyRepository();
    if (await api.bot() !== action.botUserId) fail("drift");
    const tagFields = ["tagObjectSha", "commitSha"];
    if (!equalFields(await api.resolveTag(action.tag), action, tagFields)) fail("drift");
    const mutation = { begin, action, dispatched: false, payload: { tag_name: action.tag, target_commitish: action.commitSha,
      name: action.title, body: action.body, draft: true, prerelease: action.prerelease, generate_release_notes: false, make_latest: "false" } };
    try {
      const created = await api.request("/releases", { mutation });
      if (!api.releaseMatches(created, action)) fail("unknown");
      const saved = await api.request(`/releases/${created.id}`);
      if (!api.releaseMatches(saved, action, created.id) || !equalFields(await api.resolveTag(action.tag), action, tagFields)) fail("unknown");
      await api.verifyRepository();
      api.current();
      const { owner, repo, repositoryId, tag, tagObjectSha, commitSha, title, prerelease } = action;
      return Object.freeze({ owner, repo, repositoryId, releaseId: created.id, url: `https://github.com/${owner}/${repo}/releases`, tag, tagObjectSha,
        commitSha, title, prerelease, draft: true, actor: actorFor(scope) });
    } catch (error) {
      if (mutation.dispatched && error.code !== "github_release_denied") fail("unknown");
      throw error;
    }
  }

  return Object.freeze({ status, mobileStatus, isCurrent, review, create });
}
