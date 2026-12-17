import { createActionReview, actionReviewPin } from "./action-review.js";
import { createGitHubRepositoryDescription, githubRepositoryDescriptionOperation, githubRepositoryDescriptionView,
  GitHubRepositoryDescriptionError } from "./github-repository-description.js";

export const githubRepositoryDescriptionPin = value => actionReviewPin(githubRepositoryDescriptionOperation, value);

export function createGitHubRepositoryDescriptionApproval({ account, fetcher = fetch, now = Date.now } = {}) {
  const writer = createGitHubRepositoryDescription({ account, fetcher, now });
  const { review, prepare, approvedAction } = createActionReview({ operation: githubRepositoryDescriptionOperation,
    view: githubRepositoryDescriptionView, inspect: (input, signal) => writer.review(input, { signal }), isCurrent: writer.isCurrent, now,
    reject() { throw new GitHubRepositoryDescriptionError("github_description_scope"); } });

  function result(receipt) {
    return { text: receipt.observed ? "GitHub shows the approved repository description." : "GitHub confirmed the approved repository description was saved.",
      verified: true, receipt: { provider: "github", operation: githubRepositoryDescriptionOperation, ...receipt },
      checks: [{ name: "Verified the exact repository identity and description", passed: true }] };
  }

  async function execute(action, options) {
    const change = result(await writer.update(approvedAction(action), options));
    options.recordReceipt?.(change);
    return change;
  }

  async function reconcile(action, options) {
    const { status, receipt } = await writer.reconcile(approvedAction(action), options);
    return { status, ...(receipt ? { result: result(receipt) } : {}) };
  }

  return { status: writer.status, review, prepare, execute, reconcile };
}
