import { randomBytes } from "node:crypto";
import { createGitHubIssuesAccess, githubBrowserUrlMatches, githubCommentBodyDigest, githubCommentBodyValid, githubConversationCommentReceipt,
  githubIssueAppScope, githubIssueApprovalAccepted, githubIssueNumberValid, githubNodeIdValid, githubRepositoryIdentityMatches } from "./github-issue-comment.js";
import { safeText } from "./workspace.js";

export const githubPrCommentOperation = "github.createPullRequestComment";
const repositoryFields = "fullDatabaseId nameWithOwner visibility isArchived";
const pullFields = `id number url state locked repository { ${repositoryFields} }`;
const commentFields = `__typename id fullDatabaseId body url author { __typename login ... on Bot { databaseId } }
  pullRequest { __typename ${pullFields} }
  repository { ${repositoryFields} }`;
const previewQuery = `query PersonalAgentPrCommentPreview($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { ${repositoryFields} pullRequest(number: $number) { __typename ${pullFields} title } }
}`;
const targetQuery = `query PersonalAgentPrCommentTarget($id: ID!) {
  node(id: $id) { __typename ... on PullRequest { ${pullFields} } }
}`;
const addComment = `mutation PersonalAgentAddPrComment($input: AddCommentInput!) {
  addComment(input: $input) { clientMutationId subject { __typename id } commentEdge { node { ${commentFields} } } }
}`;
const receiptQuery = `query PersonalAgentPrCommentReceipt($id: ID!) {
  node(id: $id) { ... on IssueComment { ${commentFields} } }
}`;

const messages = {
  github_pr_comment_setup: "Link the repository's GitHub App with Issues write access before reviewing a pull request comment.",
  github_pr_comment_scope: "Approve the exact open pull request, repository, App bot and conversation comment before posting.",
  github_pr_comment_identity: "GitHub did not confirm the approved repository and GitHub App bot.",
  github_pr_comment_target: "GitHub did not confirm the exact open, unlocked pull request in the approved repository.",
  github_pr_comment_unavailable: "GitHub did not return usable pull request comment verification for this App.",
  github_pr_comment_cancelled: "The pull request conversation comment stopped before dispatch.",
  github_pr_comment_unknown: "GitHub may have posted the comment. Check the approved pull request before authorizing another post.",
};

export class GitHubPrCommentError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GitHubPrCommentError";
    this.code = code;
  }
}

const failure = code => new GitHubPrCommentError(code);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const pullUrl = scope => `https://github.com/${scope.owner}/${scope.repo}/pull/${scope.pullNumber}`;

function translate(error) {
  if (error instanceof GitHubPrCommentError) return error;
  const code = typeof error?.code === "string" ? error.code.replace(/^github_comment_/, "github_pr_comment_") : null;
  return failure(Object.hasOwn(messages, code) ? code : "github_pr_comment_unavailable");
}

export function githubPrCommentAction(value) {
  const app = githubIssueAppScope(value);
  if (!app || value.operation !== githubPrCommentOperation || !githubIssueNumberValid(value.pullNumber) ||
      !githubNodeIdValid(value.pullRequestId) || value.botLogin !== `${app.appSlug}[bot]` || !Number.isSafeInteger(value.botUserId) || value.botUserId < 1 ||
      !githubCommentBodyValid(value.body) || value.bodySha256 !== githubCommentBodyDigest(value.body)) return null;
  const { pullNumber, pullRequestId, botLogin, botUserId, body, bodySha256 } = value;
  const action = { operation: githubPrCommentOperation, ...app, pullNumber, pullRequestId, botLogin, botUserId, body, bodySha256 };
  const keys = Object.keys(action);
  if (Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) return null;
  return Object.freeze(action);
}

function pullMatches(pull, scope) {
  return pull?.__typename === "PullRequest" && githubNodeIdValid(pull.id) && (scope.pullRequestId === undefined || scope.pullRequestId === pull.id) &&
    pull.number === scope.pullNumber && pull.state === "OPEN" && pull.locked === false && githubBrowserUrlMatches(pull.url, pullUrl(scope)) &&
    githubRepositoryIdentityMatches(pull.repository, scope);
}

function confirmedComment(comment, action) {
  const receipt = githubConversationCommentReceipt(comment, action, pullUrl(action));
  if (!receipt || !pullMatches(comment.pullRequest, action) || !githubRepositoryIdentityMatches(comment.repository, action)) {
    throw failure("github_pr_comment_unknown");
  }
  return receipt;
}

export function createGitHubPrComment(options) {
  const { currentApp, client } = createGitHubIssuesAccess(options);

  async function prepare(input, { signal, authorize } = {}) {
    try {
      if (signal?.aborted) throw failure("github_pr_comment_cancelled");
      const app = currentApp();
      if (!app) throw failure("github_pr_comment_setup");
      if (!object(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, "pullNumber") || !Object.hasOwn(input, "body") ||
          !githubIssueNumberValid(input.pullNumber) || !githubCommentBodyValid(input.body) || typeof authorize !== "function") {
        throw failure("github_pr_comment_scope");
      }
      const { pullNumber, body } = input;
      const proposal = Object.freeze({ operation: githubPrCommentOperation, ...app, pullNumber, body, bodySha256: githubCommentBodyDigest(body) });
      const provider = await client(app, () => githubIssueApprovalAccepted(authorize, proposal), signal);
      const bot = await provider.bot();
      const { repository } = await provider.graphql(previewQuery, { owner: app.owner, repo: app.repo, number: pullNumber });
      if (!githubRepositoryIdentityMatches(repository, app)) throw failure("github_pr_comment_identity");
      const pull = repository.pullRequest;
      if (!pullMatches(pull, proposal) || !safeText(pull.title, 600) || !pull.title.trim() || /[\p{Cc}\p{Cf}]/u.test(pull.title)) {
        throw failure("github_pr_comment_target");
      }
      const action = githubPrCommentAction({ ...proposal, pullRequestId: pull.id, ...bot });
      if (!action) throw failure("github_pr_comment_target");
      return Object.freeze({ action, pullRequest: Object.freeze({ url: pullUrl(action), title: pull.title }) });
    } catch (error) { throw translate(error); }
  }

  async function execute(input, { signal, authorize, begin } = {}) {
    try {
      if (signal?.aborted) throw failure("github_pr_comment_cancelled");
      const action = githubPrCommentAction(input);
      if (!action || typeof authorize !== "function" || typeof begin !== "function") throw failure("github_pr_comment_scope");
      const provider = await client(action, () => githubIssueApprovalAccepted(authorize, action), signal);
      const bot = await provider.bot();
      if (bot.botUserId !== action.botUserId || bot.botLogin !== action.botLogin) throw failure("github_pr_comment_identity");
      const { pullRequestId, pullNumber, repositoryId, body, bodySha256, appId, appSlug, installationId } = action;
      const { node } = await provider.graphql(targetQuery, { id: pullRequestId });
      if (!pullMatches(node, action)) throw failure("github_pr_comment_target");

      const clientMutationId = randomBytes(24).toString("hex");
      const intent = Object.freeze({ operation: githubPrCommentOperation, bindingId: action.bindingId, repositoryId, pullRequestId, pullNumber,
        bodySha256, clientMutationId });
      provider.check();
      if (!githubIssueApprovalAccepted(begin, intent)) throw failure("github_pr_comment_scope");
      try {
        const result = await provider.graphql(addComment, { input: { clientMutationId, subjectId: pullRequestId, body } });
        const created = result.addComment;
        if (created?.clientMutationId !== clientMutationId || created.subject?.__typename !== "PullRequest" || created.subject.id !== pullRequestId) {
          throw failure("github_pr_comment_unknown");
        }
        const initial = confirmedComment(created.commentEdge?.node, action);
        const saved = await provider.graphql(receiptQuery, { id: initial.commentNodeId });
        const receipt = confirmedComment(saved.node, action);
        if (receipt.commentNodeId !== initial.commentNodeId || receipt.commentId !== initial.commentId) throw failure("github_pr_comment_unknown");
        return Object.freeze({ repositoryId, pullNumber, pullRequestId, bodySha256, ...receipt,
          actor: Object.freeze({ type: "github-app", appId, appSlug, installationId, ...bot }) });
      } catch { throw failure("github_pr_comment_unknown"); }
    } catch (error) { throw translate(error); }
  }

  return Object.freeze({ prepare, execute });
}
