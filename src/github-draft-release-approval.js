import { createHash, createHmac, randomBytes } from "node:crypto";
import { createActionReview, actionReviewPin } from "./action-review.js";
import { createGitHubDraftRelease, githubDraftReleaseOperation, githubDraftReleaseView, GitHubDraftReleaseError } from "./github-draft-release.js";

export const githubDraftReleasePin = value => actionReviewPin(githubDraftReleaseOperation, value);

export function createGitHubDraftReleaseApproval({ account, fetcher = fetch, now = Date.now } = {}) {
  const writer = createGitHubDraftRelease({ account, fetcher, now });
  const mobileReviewKey = randomBytes(32);
  const { review, prepare, approvedAction } = createActionReview({ operation: githubDraftReleaseOperation, view: githubDraftReleaseView,
    inspect: (input, signal) => writer.review(input, { signal }), isCurrent: writer.isCurrent, now,
    reject() { throw new GitHubDraftReleaseError("github_release_scope"); } });

  async function reviewMobile(input, { signal, bindingId, deviceId, requestId, authorize } = {}) {
    const current = () => !signal?.aborted && writer.mobileStatus().bindingId === bindingId && authorize() === true;
    if ([bindingId, deviceId, requestId].some(value => typeof value !== "string" || !value) || typeof authorize !== "function" || !current()) {
      throw new GitHubDraftReleaseError("github_release_scope");
    }
    const approved = await writer.review(input, { signal, authorize: current });
    if (approved.bindingId !== bindingId || !writer.isCurrent(approved) || !current()) throw new GitHubDraftReleaseError("github_release_scope");
    const view = githubDraftReleaseView(approved);
    const reviewSha256 = createHash("sha256").update(JSON.stringify(view)).digest("hex");
    const approvalId = createHmac("sha256", mobileReviewKey).update(JSON.stringify([deviceId, requestId, approved, reviewSha256])).digest("hex").slice(0, 48);
    return { action: Object.freeze({ ...approved, approvalId, reviewSha256 }), review: view };
  }

  async function execute(action, options) {
    const receipt = await writer.create(approvedAction(action), options);
    const result = { text: "GitHub confirmed the unpublished draft release on the reviewed tag.", verified: true,
      receipt: { provider: "github", operation: githubDraftReleaseOperation, ...receipt },
      checks: [{ name: "Verified the release ID, App actor, exact notes, tag object and commit", passed: true }] };
    options.recordReceipt?.(result);
    return result;
  }

  return { status: writer.status, mobileStatus: writer.mobileStatus, review, reviewMobile, prepare, execute };
}
