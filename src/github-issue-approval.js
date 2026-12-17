import { createHash, randomBytes } from "node:crypto";
import { GitHubIssueCommentError, githubIssueCommentOperation } from "./github-issue-comment.js";
import { GitHubIssueLabelError, githubIssueLabelOperation } from "./github-issue-label.js";
import { GitHubPrCommentError, githubPrCommentOperation } from "./github-pr-comment.js";

const lifetime = 15 * 60_000;
const maxReviews = 16;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const types = new Map([
  [githubIssueCommentOperation, { writer: "comments", number: "issueNumber", field: "body", digest: "bodySha256",
    target: "issue", title: "Post a GitHub issue comment", view: githubIssueCommentView, ErrorType: GitHubIssueCommentError, code: "github_comment_" }],
  [githubIssueLabelOperation, { writer: "labels", number: "issueNumber", field: "labelName", digest: "labelSha256",
    target: "issue", title: "Add a GitHub issue label", view: githubIssueLabelView, ErrorType: GitHubIssueLabelError, code: "github_label_" }],
  [githubPrCommentOperation, { writer: "prComments", number: "pullNumber", field: "body", digest: "bodySha256",
    target: "pullRequest", title: "Post a GitHub pull request comment", view: githubPrCommentView, ErrorType: GitHubPrCommentError, code: "github_pr_comment_" }],
]);

export const githubIssueActionType = operation => types.get(operation);
export const isGitHubIssueActionError = error => error instanceof GitHubIssueCommentError || error instanceof GitHubIssueLabelError ||
  error instanceof GitHubPrCommentError;

export function githubIssueApprovalPin(value) {
  const type = types.get(value?.operation);
  return type && Object.keys(value).length === 3 && matches(/^[a-f0-9]{48}$/, value.approvalId) &&
    matches(/^[a-f0-9]{64}$/, value[type.digest]) ? value : null;
}

export function githubIssueCommentView({ operation, owner, repo, repositoryId, visibility, issueNumber, botLogin, body, bodySha256 }) {
  return { operation, owner, repo, repositoryId, visibility, issueNumber, botLogin, body, bodySha256 };
}

export function githubIssueLabelView({ operation, owner, repo, repositoryId, visibility, issueNumber, botLogin, labelName, labelSha256 }) {
  return { operation, owner, repo, repositoryId, visibility, issueNumber, botLogin, labelName, labelSha256 };
}

export function githubPrCommentView({ operation, owner, repo, repositoryId, visibility, pullNumber, botLogin, body, bodySha256 }) {
  return { operation, owner, repo, repositoryId, visibility, pullNumber, botLogin, body, bodySha256 };
}

export function createGitHubIssueApproval({ appAccount, comments, labels, prComments, now = Date.now } = {}) {
  const previews = new Map();
  const writers = { comments, labels, prComments };

  function status() {
    const link = appAccount?.status();
    if (link?.status !== "connected" || link.kind !== "github-app-issue-comment") return { status: "setup" };
    const { bindingId, owner, repo, repositoryId, appSlug, visibility } = link;
    return { status: "connected", bindingId, owner, repo, repositoryId, appSlug, visibility, ...(labels ? { labels: true } : {}),
      ...(prComments ? { prComments: true } : {}) };
  }

  async function review(input, signal, operation = githubIssueCommentOperation) {
    const isLabel = operation === githubIssueLabelOperation;
    const type = types.get(operation);
    if (!type) throw new GitHubIssueCommentError("github_comment_scope");
    const { number, field, digest, target, writer, ErrorType, code } = type;
    const adapter = writers[writer];
    const current = status();
    if (current.status !== "connected" || !adapter) throw new ErrorType(code + "setup");
    if (input?.review !== true || !Object.hasOwn(input, number) || !Object.hasOwn(input, field) ||
        input.bindingId !== current.bindingId || Object.keys(input).length !== 4) throw new ErrorType(code + "scope");
    const { [number]: targetNumber, [field]: value } = input;
    const prepared = await adapter.prepare({ [number]: targetNumber, [field]: value }, { signal, authorize(proposal) {
      return status().bindingId === current.bindingId && proposal.bindingId === current.bindingId &&
        proposal.operation === operation && proposal[number] === targetNumber && proposal[field] === value;
    } });
    const { action } = prepared;
    if (signal?.aborted || status().bindingId !== action.bindingId) throw new ErrorType(code + "scope");
    const time = now();
    for (const [id, preview] of previews) if (preview.expiresAt <= time) previews.delete(id);
    if (previews.size >= maxReviews) previews.delete(previews.keys().next().value);
    const approvalId = randomBytes(24).toString("hex");
    const saved = isLabel ? { ...action, labelSha256: createHash("sha256").update(action.labelName).digest("hex") } : action;
    previews.set(approvalId, { action: saved, expiresAt: time + lifetime });
    return { action: { operation, approvalId, [digest]: saved[digest] },
      review: { ...type.view(saved), [target + "Url"]: prepared[target].url, [target + "Title"]: prepared[target].title,
        ...(isLabel ? { alreadyPresent: prepared.alreadyPresent === true } : {}) } };
  }

  function prepare(pin) {
    const { ErrorType, code, digest } = types.get(pin?.operation) ?? types.get(githubIssueCommentOperation);
    const fail = () => new ErrorType(code + "scope");
    if (!githubIssueApprovalPin(pin)) throw fail();
    const preview = previews.get(pin.approvalId);
    if (!preview || preview.expiresAt <= now() || preview.action.operation !== pin.operation || preview.action[digest] !== pin[digest] ||
        status().bindingId !== preview.action.bindingId) throw fail();
    return { ...preview.action, approvalId: pin.approvalId };
  }

  async function execute({ approvalId, labelSha256, ...action }, { signal, authorize, begin, recordReceipt }) {
    const isLabel = action.operation === githubIssueLabelOperation;
    const isPr = action.operation === githubPrCommentOperation;
    const type = types.get(action.operation);
    if (!type) throw new GitHubIssueCommentError("github_comment_scope");
    const { ErrorType, code, writer } = type;
    if (!writers[writer]) throw new ErrorType(code + "setup");
    const receipt = await writers[writer].execute(action, { signal, authorize, begin });
    const target = isPr ? "pull request" : "issue";
    const result = {
      text: isLabel ? receipt.outcome === "already_present" ? "The approved label is already on the issue." : "GitHub confirmed the approved issue label."
        : `GitHub confirmed the approved ${target} comment.`,
      verified: true,
      receipt: { provider: "github", operation: action.operation, ...receipt },
      checks: [{ name: isLabel ? "The repository, issue, exact label and App bot matched the approval"
        : `The repository, ${target}, exact comment and App bot matched the approval`, passed: true }],
    };
    if (!isLabel || receipt.outcome === "added") recordReceipt(result);
    return result;
  }

  return { status, review, prepare, execute };
}
