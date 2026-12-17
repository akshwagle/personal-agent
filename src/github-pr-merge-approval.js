import { createActionReview, actionReviewPin } from "./action-review.js";
import { createGitHubPrMerge, githubPrMergeOperation, githubPrMergeView, GitHubPrMergeError } from "./github-pr-merge.js";

export const githubPrMergePin = value => actionReviewPin(githubPrMergeOperation, value);

export function createGitHubPrMergeApproval({ account, fetcher = fetch, now = Date.now } = {}) {
  const writer = createGitHubPrMerge({ account, fetcher, now });
  const { review, prepare, approvedAction } = createActionReview({ operation: githubPrMergeOperation, view: githubPrMergeView,
    inspect: writer.review, isCurrent: writer.isCurrent, now, reject() { throw new GitHubPrMergeError("github_merge_scope"); } });

  async function execute(action, options) {
    const checked = await writer.verify(approvedAction(action), options);
    return { text: "GitHub shows the reviewed head merged into the approved base branch.", verified: true,
      receipt: { provider: "github", operation: githubPrMergeOperation, ...checked },
      checks: [{ name: "Verified repository, pull request, merge commit, and both commit parents", passed: true }] };
  }

  return { status: writer.status, review, prepare, execute };
}
