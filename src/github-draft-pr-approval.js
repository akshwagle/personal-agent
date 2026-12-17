import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { githubPublicationOperation } from "./github-publication.js";
import { createGitHubPrAppWriter, GitHubPrError, githubDraftPrOperation } from "./github-pr-writer.js";
import { externalActionScope } from "./external-actions.js";

const lifetime = 15 * 60_000;
const maxPreviews = 16;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

export function githubDraftPrPin(value) {
  if (value?.operation !== githubDraftPrOperation || Object.keys(value).length !== 3 ||
      !matches(/^[a-f0-9]{48}$/, value.approvalId) || !matches(/^[a-f0-9]{64}$/, value.reviewSha256)) return null;
  const { operation, approvalId, reviewSha256 } = value;
  return { operation, approvalId, reviewSha256 };
}

export function githubDraftPrView({ operation, publicationTaskId, owner, repo, repositoryId, visibility, base, baseSha, head, headSha,
  compareUrl, title, body, botLogin, botUserId, acceptMutableRefs }) {
  return { operation, publicationTaskId, owner, repo, repositoryId, visibility, base, baseSha, head, headSha,
    compareUrl, title, body, botLogin, botUserId, acceptMutableRefs };
}

function source(task, durableResult) {
  if (task?.state !== "completed" || task.action?.operation !== githubPublicationOperation || task.result?.verified !== true ||
      task.actionDispatched !== true || task.grant?.kind !== "external-action" || task.grant.revoked_at !== null ||
      task.grant.scope !== externalActionScope(task.action) || durableResult?.verified !== true ||
      !isDeepStrictEqual(durableResult.receipt, task.result.receipt)) return null;
  const { owner, repo, repositoryId, visibility, branch: head, reviewRequest, app } = task.action.scope;
  const { base, baseSha, headSha, title, body } = reviewRequest;
  const receipt = task.result.receipt;
  const compareUrl = `https://github.com/${owner}/${repo}/compare/${baseSha}...${headSha}`;
  if (receipt?.provider !== "github" || receipt.owner !== owner || receipt.repo !== repo || receipt.repositoryId !== repositoryId ||
      receipt.ref !== `refs/heads/${head}` || receipt.sha !== headSha || receipt.reviewedCompareUrl !== compareUrl ||
      receipt.actor?.type !== "github-app" || !["appId", "appSlug", "installationId"].every(key => receipt.actor[key] === app[key])) return null;
  return { owner, repo, repositoryId, visibility, base, baseSha, head, headSha, title, body, compareUrl };
}

export function createGitHubDraftPrApproval({ account, publicationTask, publicationReceipt, fetcher = fetch, now = Date.now } = {}) {
  const writer = createGitHubPrAppWriter({ account, fetcher, now });
  const previews = new Map();
  const reviewedSource = taskId => source(publicationTask(taskId), publicationReceipt(taskId));

  function status() {
    const link = account?.status();
    if (link?.status !== "connected") return { status: "setup" };
    const { owner, repo, repositoryId } = link;
    return { status: "connected", owner, repo, repositoryId };
  }

  function isCurrent(link, publicationTaskId, previous) {
    const current = account?.status();
    const fields = ["kind", "bindingId", "appId", "appSlug", "installationId", "accountId", "accountType", "owner", "repo", "repositoryId", "visibility"];
    return current?.status === "connected" && fields.every(key => current[key] === link[key]) &&
      isDeepStrictEqual(reviewedSource(publicationTaskId), previous);
  }

  async function review(publicationTaskId, input, signal) {
    const link = account?.status();
    if (link?.status !== "connected") throw new GitHubPrError("github_pr_setup");
    const previous = reviewedSource(publicationTaskId);
    if (!previous || input?.review !== true || input?.acceptMutableRefs !== true || Object.keys(input).length !== 2 ||
        !["owner", "repo", "repositoryId", "visibility"].every(key => previous[key] === link[key])) throw new GitHubPrError("github_pr_scope");
    const { compareUrl, ...values } = previous;
    const inspected = await writer.inspect({ operation: githubDraftPrOperation, bindingId: link.bindingId, ...values, acceptMutableRefs: true },
      { signal, authorize: () => !signal?.aborted && isCurrent(link, publicationTaskId, previous) });
    const target = { ...inspected, compareUrl, publicationTaskId };
    const review = githubDraftPrView(target);
    const reviewSha256 = digest(review);
    const approvalId = randomBytes(24).toString("hex");
    const time = now();
    for (const [id, item] of previews) if (item.expiresAt <= time) previews.delete(id);
    if (previews.size >= maxPreviews) previews.delete(previews.keys().next().value);
    previews.set(approvalId, { previous, approval: { ...target, approvalId, reviewSha256 }, expiresAt: time + lifetime });
    return { action: { operation: githubDraftPrOperation, approvalId, reviewSha256 }, review };
  }

  function prepare(value) {
    const pin = githubDraftPrPin(value);
    if (!pin) throw new GitHubPrError("github_pr_scope");
    const item = previews.get(pin.approvalId);
    if (!item || item.expiresAt <= now() || item.approval.reviewSha256 !== pin.reviewSha256 ||
        !isCurrent(item.approval, item.approval.publicationTaskId, item.previous)) throw new GitHubPrError("github_pr_drift");
    return item.approval;
  }

  async function execute(action, { signal, authorize, begin, recordReceipt }) {
    const { publicationTaskId, compareUrl, approvalId, reviewSha256, ...reviewed } = action;
    const fields = ["owner", "repo", "repositoryId", "visibility", "base", "baseSha", "head", "headSha", "title", "body", "compareUrl"];
    const previous = Object.fromEntries(fields.map(key => [key, action[key]]));
    const approved = () => authorize() === true && isCurrent(reviewed, publicationTaskId, previous);
    if (digest(githubDraftPrView(action)) !== reviewSha256 || !approved()) throw new GitHubPrError("github_pr_scope");
    const receipt = await writer.open(reviewed, { signal, authorize: approved, begin });
    const result = { text: "GitHub confirmed the reviewed draft pull request.", verified: true,
      receipt: { provider: "github", operation: githubDraftPrOperation, ...receipt },
      checks: [{ name: "Draft state, repository, App bot, reviewed commits, title, and body matched", passed: true }] };
    recordReceipt?.(result);
    return result;
  }

  return { status, review, prepare, execute };
}
