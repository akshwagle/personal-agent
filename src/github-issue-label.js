import { randomBytes } from "node:crypto";
import { createGitHubIssuesAccess, githubIssueAppScope, githubIssueApprovalAccepted, githubIssueNumberValid,
  githubIssueRepositoryMatches, githubIssueUrl, githubNodeIdValid, githubOpenIssueMatches } from "./github-issue-comment.js";
import { safeText } from "./workspace.js";

export const githubIssueLabelOperation = "github.addIssueLabel";
const maxIssueLabels = 50;
const labelFields = "__typename id name";
const repositoryFields = "fullDatabaseId nameWithOwner visibility isArchived hasIssuesEnabled";
const issueFields = `id number url closed viewerCanLabel
  labels(first: ${maxIssueLabels}) { totalCount pageInfo { hasNextPage } nodes { id name } }`;
const previewQuery = `query PersonalAgentIssueLabelPreview($owner: String!, $repo: String!, $number: Int!, $name: String!) {
  repository(owner: $owner, name: $repo) {
    ${repositoryFields}
    issue(number: $number) { __typename ${issueFields} title }
    label(name: $name) { ${labelFields} repository { ${repositoryFields} } }
  }
}`;
const targetQuery = `query PersonalAgentIssueLabelTarget($issue: ID!, $label: ID!) {
  issue: node(id: $issue) { __typename ... on Issue { ${issueFields} repository { ${repositoryFields} } } }
  label: node(id: $label) { __typename ... on Label { id name repository { ${repositoryFields} } } }
}`;
const addLabel = `mutation PersonalAgentAddIssueLabel($input: AddLabelsToLabelableInput!) {
  addLabelsToLabelable(input: $input) { clientMutationId labelable { __typename ... on Issue { id } } }
}`;

const messages = {
  github_label_setup: "Link the repository-scoped GitHub App with Issues write access before adding a label.",
  github_label_scope: "Approve the exact GitHub App, repository, open issue and existing label.",
  github_label_identity: "GitHub did not confirm the linked App bot or approved repository.",
  github_label_target: "GitHub did not confirm the exact open issue and existing label in the approved repository.",
  github_label_membership: "GitHub did not return enough label information to verify this issue's current labels.",
  github_label_unavailable: "GitHub did not return usable issue label verification.",
  github_label_cancelled: "The GitHub issue label action stopped before dispatch.",
  github_label_unknown: "GitHub may have added the label. Check the approved issue before authorizing another change.",
};

export class GitHubIssueLabelError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GitHubIssueLabelError";
    this.code = code;
  }
}

const failure = code => new GitHubIssueLabelError(code);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const textValid = (value, limit) => safeText(value, limit) && value.trim().length > 0 && value.isWellFormed() && !/[\p{Cc}\p{Bidi_Control}]/u.test(value);
const labelNameValid = value => textValid(value, 256) && value === value.trim();

function translate(error) {
  if (error instanceof GitHubIssueLabelError) return error;
  const code = typeof error?.code === "string" ? error.code.replace(/^github_comment_/, "github_label_") : null;
  return failure(Object.hasOwn(messages, code) ? code : "github_label_unavailable");
}

export function githubIssueLabelAction(value) {
  const app = githubIssueAppScope(value);
  if (!app || value.operation !== githubIssueLabelOperation || !githubIssueNumberValid(value.issueNumber) || !githubNodeIdValid(value.issueId) ||
      !githubNodeIdValid(value.labelId) || value.issueId === value.labelId || !labelNameValid(value.labelName) ||
      value.botLogin !== `${app.appSlug}[bot]` || !Number.isSafeInteger(value.botUserId) || value.botUserId < 1) return null;
  const { issueNumber, issueId, labelId, labelName, botLogin, botUserId } = value;
  const action = { operation: githubIssueLabelOperation, ...app, issueNumber, issueId, labelId, labelName, botLogin, botUserId };
  if (Object.keys(value).length !== Object.keys(action).length || !Object.keys(action).every(key => Object.hasOwn(value, key))) return null;
  return Object.freeze(action);
}

function checkIssueLabel(issue, label, scope) {
  if (!githubOpenIssueMatches(issue, scope) || label?.__typename !== "Label" || !githubNodeIdValid(label.id) || label.id === issue.id ||
      label.name !== scope.labelName || (scope.labelId !== undefined && scope.labelId !== label.id) ||
      !githubIssueRepositoryMatches(label.repository, scope)) throw failure("github_label_target");
  const { nodes, totalCount, pageInfo } = issue.labels ?? {};
  if (!Array.isArray(nodes) || nodes.length > maxIssueLabels || !Number.isSafeInteger(totalCount) || totalCount < nodes.length ||
      pageInfo?.hasNextPage !== (totalCount > nodes.length)) throw failure("github_label_membership");

  let found = false;
  const seen = new Set();
  for (const row of nodes) {
    if (!githubNodeIdValid(row?.id) || typeof row.name !== "string" || seen.has(row.id)) throw failure("github_label_membership");
    if (row.id === label.id || row.name === label.name) {
      if (row.id !== label.id || row.name !== label.name) throw failure("github_label_target");
      found = true;
    }
    seen.add(row.id);
  }
  if (!found && totalCount > nodes.length) throw failure("github_label_membership");
  return found;
}

export function createGitHubIssueLabel(options) {
  const { currentApp, client } = createGitHubIssuesAccess(options);

  async function prepare(input, { signal, authorize } = {}) {
    try {
      if (signal?.aborted) throw failure("github_label_cancelled");
      const app = currentApp();
      if (!app) throw failure("github_label_setup");
      if (!object(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, "issueNumber") || !Object.hasOwn(input, "labelName") ||
          !githubIssueNumberValid(input.issueNumber) || !labelNameValid(input.labelName) || typeof authorize !== "function") {
        throw failure("github_label_scope");
      }
      const { issueNumber, labelName } = input;
      const proposal = Object.freeze({ operation: githubIssueLabelOperation, ...app, issueNumber, labelName });
      const provider = await client(app, () => githubIssueApprovalAccepted(authorize, proposal), signal);
      const bot = await provider.bot();
      const { repository } = await provider.graphql(previewQuery, { owner: app.owner, repo: app.repo, number: issueNumber, name: labelName });
      if (!githubIssueRepositoryMatches(repository, app)) throw failure("github_label_identity");
      const { issue, label } = repository;
      const alreadyPresent = checkIssueLabel(issue, label, proposal);
      if ((!alreadyPresent && issue.viewerCanLabel !== true) || !textValid(issue.title, 600)) throw failure("github_label_target");
      const action = githubIssueLabelAction({ ...proposal, issueId: issue.id, labelId: label.id, ...bot });
      if (!action) throw failure("github_label_target");
      return Object.freeze({ action, issue: Object.freeze({ url: githubIssueUrl(action), title: issue.title }), alreadyPresent });
    } catch (error) { throw translate(error); }
  }

  async function execute(input, { signal, authorize, begin } = {}) {
    try {
      if (signal?.aborted) throw failure("github_label_cancelled");
      const action = githubIssueLabelAction(input);
      if (!action || typeof authorize !== "function" || typeof begin !== "function") throw failure("github_label_scope");
      const provider = await client(action, () => githubIssueApprovalAccepted(authorize, action), signal);
      const bot = await provider.bot();
      if (bot.botUserId !== action.botUserId || bot.botLogin !== action.botLogin) throw failure("github_label_identity");
      const { issueId, issueNumber, labelId, labelName, repositoryId, appId, appSlug, installationId } = action;
      const target = { issue: issueId, label: labelId };

      async function readTarget() {
        const { issue, label } = await provider.graphql(targetQuery, target);
        if (!githubIssueRepositoryMatches(issue?.repository, action)) throw failure("github_label_target");
        return { present: checkIssueLabel(issue, label, action), canLabel: issue.viewerCanLabel === true };
      }

      function receipt(outcome) {
        return Object.freeze({ outcome, repositoryId, issueId, issueNumber, labelId, labelName, url: githubIssueUrl(action),
          actor: Object.freeze({ type: "github-app", appId, appSlug, installationId, ...bot }) });
      }

      const current = await readTarget();
      if (current.present) return receipt("already_present");
      if (!current.canLabel) throw failure("github_label_target");
      const clientMutationId = randomBytes(24).toString("hex");
      provider.check();
      if (!githubIssueApprovalAccepted(begin, Object.freeze({ operation: githubIssueLabelOperation, bindingId: action.bindingId,
        repositoryId, issueId, issueNumber, labelId, labelName, clientMutationId }))) throw failure("github_label_scope");
      try {
        const result = await provider.graphql(addLabel, { input: { labelableId: issueId, labelIds: [labelId], clientMutationId } });
        const added = result.addLabelsToLabelable;
        if (added?.clientMutationId !== clientMutationId || added.labelable?.__typename !== "Issue" || added.labelable.id !== issueId ||
            !(await readTarget()).present) throw failure("github_label_unknown");
        return receipt("added");
      } catch { throw failure("github_label_unknown"); }
    } catch (error) { throw translate(error); }
  }

  return Object.freeze({ prepare, execute });
}
