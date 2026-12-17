import { createHash, randomBytes } from "node:crypto";
import { basename, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { githubBranchReviewDigest } from "./github-branch-publisher.js";
import { githubScope } from "./github-connection.js";
import { GitHubIssueBranchError, githubIssueBranchMaxChanges, normalizeGitHubIssueBranchPlan, pinGitHubIssueBranchOutput, prepareGitHubIssueBranch } from "./github-issue-branch.js";
import { pinGitReviewRepository } from "./github-pr-review.js";
import { safeText } from "./workspace.js";

export const githubIssueBranchMode = "github-issue-branch";
export function githubIssueBranchUnknown(target) {
  return { text: "The local branch could not be confirmed. Inspect the approved output folder before reviewing a new change.", workspace: target.plan.output.path };
}
const issueFields = ["owner", "repo", "repositoryId", "number", "issueId", "bodySha256", "updatedAt", "url"];
const fields = ["repositoryPath", "outputPath", "base", "baseSha", "head", "title", "body", "acceptLocalAuthor", "review"];
const reviewTtl = 15 * 60_000;
const hash = value => createHash("sha256").update(value).digest("hex");
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const exactFields = (obj, names) => obj && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).length === names.length && names.every(name => Object.hasOwn(obj, name));
const deny = () => { throw new GitHubIssueBranchError("github_issue_branch_scope"); };

export const githubIssueBranchScope = target => hash(JSON.stringify(target));

export function githubIssueBranchPin(input) {
  const { sourceTaskId, approvalId, reviewSha256 } = input;
  return matches(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, sourceTaskId) && matches(/^[a-f0-9]{48}$/, approvalId) &&
    matches(/^[a-f0-9]{64}$/, reviewSha256) ? { sourceTaskId, approvalId, reviewSha256 } : null;
}

export function createGitHubIssueBranchApproval({ store, connections, dataDir, now = Date.now }) {
  const reviews = new Map();

  function fromIssue(sourceTaskId) {
    const task = store.detail(sourceTaskId);
    const input = store.githubIssueReadInput(sourceTaskId);
    const receipt = task?.result?.githubIssue;
    const scope = input && githubScope(input);
    if (task?.source !== "direct" || task.mode !== "connection" || task.state !== "completed" || task.result?.verified !== true ||
        task.grant?.kind !== "connection-read" || task.grant.revoked_at !== null || !scope || task.grant.scope !== scope ||
        !receipt || receipt.owner !== input.owner || receipt.repo !== input.repo || receipt.number !== input.issueNumber ||
        (input.repositoryId !== undefined && receipt.repositoryId !== input.repositoryId) ||
        !safeText(receipt.body, 12_000) || receipt.bodySha256 !== hash(receipt.body) ||
        !connections?.githubIssueBindingCurrent(input.bindingId)) return null;
    return { sourceTaskId, sourceBindingId: input.bindingId, issue: Object.fromEntries(issueFields.map(key => [key, receipt[key]])) };
  }

  function requireCurrent(target) {
    if (!isDeepStrictEqual(fromIssue(target.basis.sourceTaskId), target.basis)) deny();
  }

  function review(sourceTaskId, input) {
    const multiple = input && Object.hasOwn(input, "changes");
    if (!exactFields(input, [...fields, multiple ? "changes" : "change"]) || input.review !== true || input.acceptLocalAuthor !== true ||
        !safeText(input.title, 240) || !safeText(input.body, 12_288) ||
        (multiple ? !Array.isArray(input.changes) || input.changes.length > githubIssueBranchMaxChanges || input.changes.some(change => !safeText(change?.content, 16_384)) :
          !safeText(input.change?.content, 16_384))) deny();
    const basis = fromIssue(sourceTaskId);
    if (!basis) deny();
    const { repositoryPath, outputPath, base, baseSha, head, title, body, change, changes } = input;
    let repository;
    try { repository = pinGitReviewRepository({ path: repositoryPath, dataDir }); }
    catch { throw new GitHubIssueBranchError("github_issue_branch_drift"); }
    const output = pinGitHubIssueBranchOutput({ path: outputPath, dataDir });
    const plan = normalizeGitHubIssueBranchPlan({ repository, output, issue: basis.issue, base, baseSha, head, title, body, change, changes, acceptLocalAuthor: true });
    const time = now();
    for (const [key, saved] of reviews) if (saved.expiresAt <= time) reviews.delete(key);
    if (reviews.size >= 16) reviews.delete(reviews.keys().next().value);
    const approvalId = randomBytes(24).toString("hex");
    const reviewSha256 = githubIssueBranchScope({ approvalId, basis, plan });
    const target = { basis, plan, approvalId, reviewSha256 };
    reviews.set(approvalId, { target, expiresAt: time + reviewTtl });
    return { action: { approvalId, reviewSha256 }, preview: { sourceTaskId, issue: basis.issue, repositoryPath, outputPath,
      base, baseSha, head, title, body, ...(multiple ? { changes: plan.changes } : { change: plan.change }), actor: plan.actor } };
  }

  function prepare({ sourceTaskId, approvalId, reviewSha256 }) {
    const saved = reviews.get(approvalId);
    if (!saved || saved.expiresAt <= now() || saved.target.basis.sourceTaskId !== sourceTaskId || saved.target.reviewSha256 !== reviewSha256) deny();
    requireCurrent(saved.target);
    return saved.target;
  }

  async function run(target, { signal, authorize }) {
    const { plan } = target;
    const { reviewRequest, review } = await prepareGitHubIssueBranch({ ...plan, dataDir, signal, authorize(current) {
      requireCurrent(target);
      return authorize() === true && isDeepStrictEqual(current, plan);
    } });
    const changes = plan.changes ? review.tests.map(({ path, kind, sha256 }) => ({ path, check: kind, fileSha256: sha256 })) : null;
    return { text: `Prepared ${reviewRequest.head} for ${plan.issue.owner}/${plan.issue.repo} issue #${plan.issue.number}. Open the branch review to inspect the diff before publication.`,
      workspace: reviewRequest.repository.path, verified: true,
      checks: [{ name: "Verified one commit on the approved base", passed: true },
        ...(changes ? changes.map(({ path, check }) => ({ name: `Verified exact bytes and ${check} check for ${path}`, passed: true })) :
          [{ name: `Verified exact file bytes and ${plan.change.check} check`, passed: true }])],
      localBranch: { reviewRequest, reviewSha256: githubBranchReviewDigest(review), patchSha256: review.patchSha256, ...(changes ? { changes } : {}) },
      artifacts: [{ name: "github-branch-review.json", text: JSON.stringify({ ...reviewRequest, approved: true }, null, 2) + "\n" },
        { name: "github-branch.patch", text: review.patch }] };
  }

  function publicationSource(localTaskId) {
    const task = store.detail(localTaskId);
    if (task?.source !== "direct" || task.mode !== githubIssueBranchMode || task.state !== "completed" || !task.issueBranchDispatched ||
        task.grant?.kind !== githubIssueBranchMode || task.grant.revoked_at !== null || task.result?.verified !== true) return null;
    const target = store.githubIssueBranchInput(localTaskId);
    if (!target || task.grant.scope !== githubIssueBranchScope(target) ||
        !isDeepStrictEqual(fromIssue(target.basis.sourceTaskId), target.basis)) return null;
    const { plan, basis } = target;
    const { owner, repo, repositoryId, number: issueNumber, issueId, url: issueUrl, bodySha256: issueBodySha256 } = plan.issue;
    const { reviewRequest, reviewSha256: localReviewSha256, patchSha256, changes: checkedChanges } = task.result.localBranch ?? {};
    const scratch = reviewRequest?.repository?.path;
    const reviewedChanges = (plan.changes ?? [plan.change]).map(({ path, check, content }) => ({ path, check, fileSha256: hash(content) }));
    const checks = reviewedChanges.map(({ path, check }) => ({ path, kind: check }));
    if (typeof scratch !== "string" || scratch !== task.result.workspace || dirname(scratch) !== plan.output.path ||
        !basename(scratch).startsWith("github-issue-") || reviewRequest.owner !== owner || reviewRequest.repo !== repo ||
        reviewRequest.issueNumber !== issueNumber || !["base", "baseSha", "head", "title", "body"].every(key => reviewRequest[key] === plan[key]) ||
        !isDeepStrictEqual(reviewRequest.checks, checks) || (plan.changes ? !isDeepStrictEqual(checkedChanges, reviewedChanges) : checkedChanges !== undefined) ||
        !matches(/^[a-f0-9]{40}$/, reviewRequest.headSha) ||
        !matches(/^[a-f0-9]{64}$/, localReviewSha256) || !matches(/^[a-f0-9]{64}$/, patchSha256)) return null;
    const provenance = { localTaskId, issueTaskId: basis.sourceTaskId, issueId, issueNumber, issueUrl, issueBodySha256, repositoryId,
      readBindingId: basis.sourceBindingId };
    const { head, headSha, base, baseSha, title, body } = reviewRequest;
    const view = { owner, repo, repositoryId, issueNumber, issueId, issueUrl, issueBodySha256, head, headSha, base, baseSha, title, body,
      ...(plan.changes ? { changes: reviewedChanges } : reviewedChanges[0]), patchSha256, sourceIssueTaskId: basis.sourceTaskId };
    return { reviewRequest, localReviewSha256, provenance, view };
  }

  return { review, prepare, requireCurrent, run, publicationSource, consume: id => reviews.delete(id),
    publicationSourceCurrent: provenance => isDeepStrictEqual(publicationSource(provenance.localTaskId)?.provenance, provenance) };
}
