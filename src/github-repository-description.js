import { isDeepStrictEqual } from "node:util";
import { githubRepositoryRequest } from "./github-connection.js";
import { githubIssueApprovalAccepted } from "./github-issue-comment.js";
import { safeText } from "./workspace.js";

export const githubRepositoryDescriptionOperation = "github.updateRepositoryDescription";
const appKind = "github-app-repository-description";
const scopeFields = ["kind", "bindingId", "appId", "appSlug", "installationId", "accountId", "accountType", "owner", "repo", "repositoryId", "visibility"];
const proposalFields = ["operation", "description", "acceptConcurrentEdit"];
const actionFields = [...scopeFields, ...proposalFields, "previousDescription"];
const metadataPermission = { metadata: "read" };
const updatePermission = { administration: "write", metadata: "read" };
const deniedStatuses = new Set([403, 404, 422]);
const maxResponseBytes = 600_000;
const messages = {
  github_description_setup: "Link the GitHub repository description App for the exact repository on this Mac.",
  github_description_scope: "Review a different one-line description or choose to clear it, and acknowledge that the description can change concurrently.",
  github_description_drift: "GitHub could not confirm the reviewed repository and current description. Review the current description again.",
  github_description_unavailable: "GitHub could not verify the approved App or return usable repository metadata.",
  github_description_denied: "GitHub rejected the repository description update. Check the repository rules before preparing a fresh review.",
  github_description_unknown: "GitHub may have updated the repository description. Check the current description before starting another task.",
};

export class GitHubRepositoryDescriptionError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GitHubRepositoryDescriptionError";
    this.code = code;
  }
}

const fail = code => { throw new GitHubRepositoryDescriptionError(`github_description_${code}`); };
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const caseMatches = (value, expected) => typeof value === "string" && value.toLowerCase() === expected;
const positive = value => Number.isSafeInteger(value) && value > 0;
const pick = (value, fields) => Object.fromEntries(fields.map(key => [key, value[key]]));
const sameFields = (value, expected, fields) => !!value && fields.every(key => value[key] === expected[key]);
const exactFields = (value, fields) => !!value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
const actorFor = ({ appId, appSlug, installationId }) => ({ type: "github-app", appId, appSlug, installationId });

function appScope(value) {
  const repository = githubRepositoryRequest(value);
  if (!repository || repository.allRepositories || repository.owner !== value.owner || repository.repo !== value.repo ||
      value.repo.endsWith(".git") || value.kind !== appKind || !matches(/^[a-f0-9]{48}$/, value.bindingId) ||
      !matches(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/, value.appSlug) || ![value.appId, value.installationId, value.accountId].every(positive) ||
      !["User", "Organization"].includes(value.accountType) || !["public", "private", "internal"].includes(value.visibility)) return null;
  return pick(value, scopeFields);
}

function descriptionText(value, maxBytes) {
  return safeText(value, maxBytes) && value.isWellFormed() && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value);
}

function validProposal({ operation, description, acceptConcurrentEdit }) {
  return operation === githubRepositoryDescriptionOperation && acceptConcurrentEdit === true && descriptionText(description, 1400) &&
    [...description].length <= 350 && description.trim() === description;
}

const unchanged = (previous, proposed) => (previous ?? "") === proposed;

function approvedAction(input) {
  if (!appScope(input) || !exactFields(input, actionFields) || !validProposal(input) ||
      (input.previousDescription !== null && !descriptionText(input.previousDescription, 4096)) || unchanged(input.previousDescription, input.description)) fail("scope");
  return Object.freeze({ ...input });
}

function receiptFields({ owner, repo, repositoryId, visibility, description }) {
  return { owner, repo, repositoryId, visibility, url: `https://github.com/${owner}/${repo}`, description };
}

export function githubRepositoryDescriptionView(action) {
  const { operation, owner, repo, repositoryId, visibility, previousDescription, description, acceptConcurrentEdit } = action;
  return { operation, owner, repo, repositoryId, visibility, actor: actorFor(action), previousDescription, description, acceptConcurrentEdit };
}

async function readJson(response) {
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!["application/json", "application/vnd.github+json"].includes(contentType) || !response.body ||
      Number(response.headers.get("content-length")) > maxResponseBytes) {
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
      if (bytes > maxResponseBytes) fail("unavailable");
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createGitHubRepositoryDescription({ account, fetcher = fetch, now = Date.now } = {}) {
  function currentScope() {
    const link = account?.status();
    return link?.status === "connected" && typeof account.mintRead === "function" && typeof account.mint === "function" ? appScope(link) : null;
  }

  function status() {
    const scope = currentScope();
    return scope ? { status: "connected", ...pick(scope, ["owner", "repo", "repositoryId", "visibility"]), actor: actorFor(scope) } : { status: "setup" };
  }

  function isCurrent(input) {
    const scope = appScope(input);
    return !!scope && isDeepStrictEqual(currentScope(), scope);
  }

  function repositoryApi(scope, { signal, authorize }) {
    function guard() {
      if (signal?.aborted || !isDeepStrictEqual(currentScope(), scope) || authorize() !== true) fail("scope");
    }

    async function mint(write) {
      guard();
      let credential;
      try {
        credential = await account[write ? "mint" : "mintRead"](scope.bindingId, { signal, authorize(candidate) {
          guard();
          return sameFields(candidate, scope, scopeFields);
        } });
      } catch {
        guard();
        fail("unavailable");
      }
      const permissions = write ? updatePermission : metadataPermission;
      if (!sameFields(credential?.scope, scope, scopeFields) || !isDeepStrictEqual(credential?.permissions, permissions) ||
          !isDeepStrictEqual(credential?.actor, actorFor(scope)) || !matches(/^ghs_[A-Za-z0-9_.-]{16,4096}$/, credential?.token) ||
          typeof credential?.isCurrent !== "function" || !Number.isSafeInteger(credential.expiresAt)) fail("unavailable");
      return credential;
    }

    function current(credential) {
      guard();
      if (credential.expiresAt <= now() || credential.isCurrent() !== true) fail("scope");
    }

    async function request(credential, mutation) {
      current(credential);
      const url = new URL(`https://api.github.com/repos/${scope.owner}/${scope.repo}`);
      const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${credential.token}`, "X-GitHub-Api-Version": "2026-03-10" };
      const timeout = AbortSignal.timeout(8_000);
      const options = { method: mutation ? "PATCH" : "GET", headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        cache: "no-store", redirect: "error" };
      if (mutation) {
        if (!isDeepStrictEqual(credential.permissions, updatePermission)) fail("scope");
        headers["Content-Type"] = "application/json";
        options.body = JSON.stringify({ description: mutation.action.description });
        if (!githubIssueApprovalAccepted(mutation.begin, mutation.action)) fail("scope");
        mutation.dispatched = true;
        current(credential);
      } else if (!isDeepStrictEqual(credential.permissions, metadataPermission)) fail("scope");

      try {
        const response = await fetcher(url, options);
        const validTarget = !response.redirected && (!response.url || response.url === url.href);
        if (!validTarget || response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          current(credential);
          fail(mutation && validTarget && deniedStatuses.has(response.status) ? "denied" : "unavailable");
        }
        const data = await readJson(response);
        current(credential);
        if (data?.id !== scope.repositoryId || !caseMatches(data.full_name, `${scope.owner}/${scope.repo}`) || data.owner?.id !== scope.accountId ||
            !caseMatches(data.owner.login, scope.owner) || data.visibility !== scope.visibility || data.archived !== false || data.disabled !== false ||
            (data.description !== null && !descriptionText(data.description, 4096))) fail("drift");
        return data.description;
      } catch (error) {
        current(credential);
        if (error instanceof GitHubRepositoryDescriptionError) throw error;
        fail("unavailable");
      }
    }

    return { mint, request, current };
  }

  async function review(proposed, { signal, authorize = () => true } = {}) {
    const scope = currentScope();
    if (!scope) fail("setup");
    if (!exactFields(proposed, proposalFields) || !validProposal(proposed) || typeof authorize !== "function") fail("scope");
    const selection = Object.freeze(pick(proposed, proposalFields));
    const api = repositoryApi(scope, { signal, authorize: () => githubIssueApprovalAccepted(authorize, selection) });
    const read = await api.mint(false);
    const previousDescription = await api.request(read);
    if (unchanged(previousDescription, selection.description)) fail("scope");
    return Object.freeze({ ...scope, ...selection, previousDescription });
  }

  async function update(input, { signal, authorize, begin } = {}) {
    if (typeof authorize !== "function" || typeof begin !== "function") fail("scope");
    const action = approvedAction(input);
    const scope = appScope(action);
    const api = repositoryApi(scope, { signal, authorize: () => githubIssueApprovalAccepted(authorize, action) });
    const read = await api.mint(false);
    const write = await api.mint(true);
    if (await api.request(read) !== action.previousDescription) fail("drift");
    const mutation = { action, begin, dispatched: false };
    try {
      if (!unchanged(await api.request(write, mutation), action.description) || !unchanged(await api.request(read), action.description)) fail("unknown");
      api.current(write);
      return Object.freeze({ ...receiptFields(action), actor: actorFor(scope) });
    } catch (error) {
      if (mutation.dispatched && error.code !== "github_description_denied") fail("unknown");
      throw error;
    }
  }

  async function reconcile(input, { signal, authorize } = {}) {
    try {
      if (typeof authorize !== "function") fail("scope");
      const action = approvedAction(input);
      const api = repositoryApi(appScope(action), { signal, authorize: () => githubIssueApprovalAccepted(authorize, action) });
      const read = await api.mint(false);
      const description = await api.request(read);
      if (unchanged(description, action.description)) return { status: "observed", receipt: { ...receiptFields(action), observed: true } };
      return { status: unchanged(description, action.previousDescription ?? "") ? "unknown" : "conflict" };
    } catch {
      return { status: "unknown" };
    }
  }

  return Object.freeze({ status, isCurrent, review, update, reconcile });
}
