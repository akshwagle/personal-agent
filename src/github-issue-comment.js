import { createHash, randomBytes } from "node:crypto";
import { githubRepositoryRequest } from "./github-connection.js";
import { safeText } from "./workspace.js";

export const githubIssueCommentOperation = "github.createIssueComment";
const appKind = "github-app-issue-comment";
const apiOrigin = "https://api.github.com";
const browserOrigin = "https://github.com";
const apiVersion = "2026-03-10";
const maxResponseBytes = 65_536;
const actionKeys = ["operation", "bindingId", "owner", "repo", "repositoryId", "visibility", "appId", "appSlug", "installationId",
  "issueNumber", "issueId", "botLogin", "botUserId", "body", "bodySha256"];
const appKeys = ["bindingId", "owner", "repo", "repositoryId", "visibility", "appId", "appSlug", "installationId"];
const repositoryFields = "fullDatabaseId nameWithOwner visibility isArchived hasIssuesEnabled";
const issueFields = "id number url closed locked";
const commentFields = `__typename id fullDatabaseId url body
  author { __typename login ... on Bot { databaseId } }
  issue { __typename ${issueFields} }
  pullRequest { id }
  repository { ${repositoryFields} }`;
const previewQuery = `query PersonalAgentIssueCommentPreview($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { ${repositoryFields} issue(number: $number) { __typename ${issueFields} title } }
}`;
const issueQuery = `query PersonalAgentIssueCommentTarget($id: ID!) {
  node(id: $id) { __typename ... on Issue { ${issueFields} repository { ${repositoryFields} } } }
}`;
const addComment = `mutation PersonalAgentAddIssueComment($input: AddCommentInput!) {
  addComment(input: $input) {
    clientMutationId
    subject { __typename id }
    commentEdge { node { ${commentFields} } }
  }
}`;
const commentQuery = `query PersonalAgentIssueCommentReceipt($id: ID!) {
  node(id: $id) { ... on IssueComment { ${commentFields} } }
}`;

const messages = {
  github_comment_setup: "Link a separate GitHub App with Issues write access for the approved repository.",
  github_comment_scope: "Approve the exact issue, repository, App actor and comment before posting.",
  github_comment_identity: "GitHub did not confirm the linked App bot or approved repository.",
  github_comment_target: "GitHub did not confirm the exact open, unlocked issue in the approved repository.",
  github_comment_unavailable: "GitHub did not return usable issue comment verification.",
  github_comment_cancelled: "The GitHub issue comment stopped before dispatch.",
  github_comment_unknown: "GitHub may have posted the comment. Check the exact issue before authorizing another post.",
};

export class GitHubIssueCommentError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GitHubIssueCommentError";
    this.code = code;
  }
}

const failure = code => new GitHubIssueCommentError(code);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const nodeId = value => matches(/^[A-Za-z0-9_+/-]{1,254}={0,2}$/, value);
const issueNumberValid = value => positive(value) && value <= 2_147_483_647;
const commentBodyValid = value => safeText(value, 8_000) && value.trim().length > 0 && value.isWellFormed() &&
  !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Bidi_Control}]/u.test(value);
const digest = value => createHash("sha256").update(value, "utf8").digest("hex");
const pick = (value, keys) => Object.fromEntries(keys.map(key => [key, value[key]]));
const equals = (value, expected) => object(value) && Object.keys(expected).every(key => Object.hasOwn(value, key) && value[key] === expected[key]);

function appScope(value) {
  const repository = githubRepositoryRequest(value);
  if (!object(value) || !repository || repository.allRepositories || repository.owner !== value.owner || repository.repo !== value.repo ||
      repository.repo.endsWith(".git") || !matches(/^[a-f0-9]{48}$/, value.bindingId) ||
      !matches(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/, value.appSlug) ||
      !positive(value.appId) || !positive(value.installationId) || !["public", "private", "internal"].includes(value.visibility)) return null;
  return pick(value, appKeys);
}

export function githubIssueCommentAction(value) {
  if (!object(value) || Object.keys(value).length !== actionKeys.length || !actionKeys.every(key => Object.hasOwn(value, key)) ||
      value.operation !== githubIssueCommentOperation || !appScope(value) || !issueNumberValid(value.issueNumber) || !nodeId(value.issueId) ||
      value.botLogin !== `${value.appSlug}[bot]` || !positive(value.botUserId) || !commentBodyValid(value.body) ||
      value.bodySha256 !== digest(value.body)) return null;
  return Object.freeze(pick(value, actionKeys));
}

function stop(signal) {
  if (signal?.aborted) throw failure("github_comment_cancelled");
}

function accepted(callback, value) {
  try {
    const result = callback(value);
    if (result === true) return true;
    if (result instanceof Promise) void result.catch(() => {});
  } catch { /* A failed approval check denies this step. */ }
  return false;
}

async function jsonRequest(fetcher, path, token, signal, payload) {
  stop(signal);
  const url = new URL(path, apiOrigin);
  const headers = { Authorization: `Bearer ${token}`, ...(payload
    ? { Accept: "application/json", "Content-Type": "application/json", "X-Github-Next-Global-ID": "1" }
    : { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": apiVersion }) };
  try {
    const timeout = AbortSignal.timeout(8_000);
    const response = await fetcher(url, { method: payload ? "POST" : "GET", headers,
      ...(payload ? { body: JSON.stringify(payload) } : {}), redirect: "error", cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href) || !response.body ||
        response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
        Number(response.headers.get("content-length")) > maxResponseBytes) {
      await response.body?.cancel().catch(() => {});
      throw failure("github_comment_unavailable");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let result = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        stop(signal);
        if (done) return JSON.parse(result + decoder.decode());
        size += value.byteLength;
        if (size > maxResponseBytes) throw failure("github_comment_unavailable");
        result += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } catch {
    stop(signal);
    throw failure("github_comment_unavailable");
  }
}

export function githubRepositoryIdentityMatches(repository, scope) {
  return (repository?.fullDatabaseId === String(scope.repositoryId) || repository?.fullDatabaseId === scope.repositoryId) &&
    typeof repository.nameWithOwner === "string" && repository.nameWithOwner.toLowerCase() === `${scope.owner}/${scope.repo}` &&
    repository.visibility === scope.visibility.toUpperCase() && repository.isArchived === false;
}

const repositoryMatches = (repository, scope) => githubRepositoryIdentityMatches(repository, scope) && repository.hasIssuesEnabled === true;
const issueUrl = scope => `${browserOrigin}/${scope.owner}/${scope.repo}/issues/${scope.issueNumber}`;
const urlMatches = (value, expected) => typeof value === "string" && value.startsWith(`${browserOrigin}/`) && value.toLowerCase() === expected;

export function githubOpenIssueMatches(issue, scope) {
  return issue?.__typename === "Issue" && nodeId(issue.id) && (scope.issueId === undefined || issue.id === scope.issueId) &&
    issue.number === scope.issueNumber && issue.closed === false && urlMatches(issue.url, issueUrl(scope));
}

const issueMatches = (issue, scope) => githubOpenIssueMatches(issue, scope) && issue.locked === false;

export function githubConversationCommentReceipt(value, action, targetUrl) {
  const commentId = positive(value?.fullDatabaseId) ? String(value.fullDatabaseId) : value?.fullDatabaseId;
  const url = `${targetUrl}#issuecomment-${commentId}`;
  if (value?.__typename !== "IssueComment" || !nodeId(value.id) || !matches(/^[1-9][0-9]{0,19}$/, commentId) ||
      value.body !== action.body || value.author?.__typename !== "Bot" || value.author.login !== action.botLogin ||
      value.author.databaseId !== action.botUserId || !urlMatches(value.url, url)) return null;
  return { commentId, commentNodeId: value.id, url };
}

function confirmedComment(value, action) {
  const receipt = githubConversationCommentReceipt(value, action, issueUrl(action));
  if (!receipt || value.pullRequest !== null || !issueMatches(value.issue, action) || !repositoryMatches(value.repository, action)) {
    throw failure("github_comment_unknown");
  }
  return receipt;
}

export { appScope as githubIssueAppScope, accepted as githubIssueApprovalAccepted, commentBodyValid as githubCommentBodyValid,
  digest as githubCommentBodyDigest, issueNumberValid as githubIssueNumberValid, issueUrl as githubIssueUrl, nodeId as githubNodeIdValid,
  repositoryMatches as githubIssueRepositoryMatches, urlMatches as githubBrowserUrlMatches };

export function createGitHubIssuesAccess({ fetcher, appAccount, now = Date.now } = {}) {
  function currentApp() {
    if (typeof fetcher !== "function" || typeof appAccount?.status !== "function" || typeof appAccount?.mint !== "function") return null;
    try {
      const status = appAccount.status();
      return status?.status === "connected" && status.kind === appKind ? appScope(status) : null;
    } catch { return null; }
  }

  async function client(scope, approved, signal) {
    const app = Object.freeze(pick(scope, appKeys));
    function grantCurrent() {
      return !signal?.aborted && equals(currentApp(), app) && approved();
    }
    stop(signal);
    if (!grantCurrent()) throw failure("github_comment_scope");
    let credential;
    try {
      credential = await appAccount.mint(scope.bindingId, { signal, authorize: value => value?.kind === appKind && equals(value, app) && grantCurrent() });
    } catch {
      stop(signal);
      if (!grantCurrent()) throw failure("github_comment_scope");
      throw failure("github_comment_unavailable");
    }
    const actor = { type: "github-app", ...pick(scope, ["appId", "appSlug", "installationId"]) };
    const permissions = credential?.permissions;
    if (credential?.scope?.kind !== appKind || !equals(credential.scope, app) || !equals(credential.actor, actor) ||
        !object(permissions) || Object.keys(permissions).length !== 2 || !equals(permissions, { issues: "write", metadata: "read" }) ||
        !matches(/^ghs_[A-Za-z0-9_.-]{16,4096}$/, credential.token) || !Number.isSafeInteger(credential.expiresAt) ||
        typeof credential.isCurrent !== "function") throw failure("github_comment_identity");
    function check() {
      stop(signal);
      if (!grantCurrent() || !accepted(() => credential.isCurrent()) || credential.expiresAt <= now()) throw failure("github_comment_scope");
    }
    async function request(path, payload) {
      check();
      const result = await jsonRequest(fetcher, path, credential.token, signal, payload);
      check();
      return result;
    }
    return { check,
      async bot() {
        const botLogin = `${scope.appSlug}[bot]`;
        const account = await request(`/users/${encodeURIComponent(botLogin)}`);
        if (account?.type !== "Bot" || account.login !== botLogin || !positive(account.id)) throw failure("github_comment_identity");
        return { botLogin, botUserId: account.id };
      },
      async graphql(query, variables) {
        const response = await request("/graphql", { query, variables });
        if (!object(response?.data) || Object.hasOwn(response, "errors")) throw failure("github_comment_unavailable");
        return response.data;
      },
    };
  }

  return { currentApp, client };
}

export function createGitHubIssueComment(options) {
  const { currentApp, client } = createGitHubIssuesAccess(options);

  async function prepare(input, { signal, authorize } = {}) {
    stop(signal);
    const app = currentApp();
    if (!app) throw failure("github_comment_setup");
    if (!object(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, "issueNumber") || !Object.hasOwn(input, "body") ||
        !issueNumberValid(input.issueNumber) || !commentBodyValid(input.body) || typeof authorize !== "function") throw failure("github_comment_scope");
    const { issueNumber, body } = input;
    const proposal = Object.freeze({ operation: githubIssueCommentOperation, ...app, issueNumber, body, bodySha256: digest(body) });
    const provider = await client(app, () => accepted(authorize, proposal), signal);
    const bot = await provider.bot();
    const { repository } = await provider.graphql(previewQuery, { owner: app.owner, repo: app.repo, number: issueNumber });
    if (!repositoryMatches(repository, app)) throw failure("github_comment_identity");
    const issue = repository.issue;
    if (!issueMatches(issue, proposal) || !safeText(issue.title, 600) || !issue.title.trim() || /[\p{Cc}\p{Cf}]/u.test(issue.title)) {
      throw failure("github_comment_target");
    }
    const action = githubIssueCommentAction({ ...proposal, issueId: issue.id, ...bot });
    return Object.freeze({ action, issue: Object.freeze({ url: issueUrl(action), title: issue.title }) });
  }

  async function execute(input, { signal, authorize, begin } = {}) {
    stop(signal);
    const action = githubIssueCommentAction(input);
    if (!action || typeof authorize !== "function" || typeof begin !== "function") throw failure("github_comment_scope");
    const provider = await client(action, () => accepted(authorize, action), signal);
    const bot = await provider.bot();
    if (!equals(action, bot)) throw failure("github_comment_identity");
    const { node } = await provider.graphql(issueQuery, { id: action.issueId });
    if (!issueMatches(node, action) || !repositoryMatches(node.repository, action)) throw failure("github_comment_target");

    const clientMutationId = randomBytes(24).toString("hex");
    const intent = Object.freeze({ ...pick(action, ["operation", "bindingId", "repositoryId", "issueId", "issueNumber", "bodySha256"]), clientMutationId });
    provider.check();
    if (!accepted(begin, intent)) throw failure("github_comment_scope");
    try {
      const result = await provider.graphql(addComment, { input: { clientMutationId, subjectId: action.issueId, body: action.body } });
      const created = result.addComment;
      if (created?.clientMutationId !== clientMutationId || created.subject?.__typename !== "Issue" || created.subject.id !== action.issueId) {
        throw failure("github_comment_unknown");
      }
      const initial = confirmedComment(created.commentEdge?.node, action);
      const saved = await provider.graphql(commentQuery, { id: initial.commentNodeId });
      const receipt = confirmedComment(saved.node, action);
      if (!equals(receipt, initial)) throw failure("github_comment_unknown");
      return Object.freeze({ ...pick(action, ["repositoryId", "issueId", "issueNumber", "bodySha256"]), ...receipt,
        actor: Object.freeze({ type: "github-app", ...pick(action, ["appId", "appSlug", "installationId", "botLogin", "botUserId"]) }) });
    } catch { throw failure("github_comment_unknown"); }
  }

  return Object.freeze({ prepare, execute });
}
