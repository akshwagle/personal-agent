import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createGitHubBranchPublisher, GitHubBranchPublishError, githubBranchReviewDigest } from "./github-branch-publisher.js";
import { GitReviewError, prepareGitHubPrReview } from "./github-pr-review.js";
import { githubPrBranchName } from "./github-pr-writer.js";

export const githubPublicationOperation = "github.publishBranch";
const reviewLifetime = 15 * 60_000;
const reviewLimit = 16;
const idPattern = /^[a-f0-9]{48}$/;
const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const readKeys = ["bindingId", "owner", "repo", "repositoryId", "visibility", "login", "userId"];
const appKeys = ["bindingId", "appId", "appSlug", "installationId"];
const projectKeys = ["path", "dev", "ino", "gitDev", "gitIno", "objectDev", "objectIno"];
const reviewKeys = ["owner", "repo", "issueNumber", "base", "baseSha", "head", "headSha", "title", "body"];
const sourceKeys = ["localTaskId", "issueTaskId", "issueId", "issueNumber", "issueUrl", "issueBodySha256", "repositoryId"];
const provenanceKeys = [...sourceKeys, "readBindingId"];
const object = value => value && typeof value === "object" && !Array.isArray(value);
const select = (value, fields) => Object.fromEntries(fields.map(field => [field, value[field]]));
const actor = ({ appId, appSlug, installationId }) => ({ type: "github-app", appId, appSlug, installationId });
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

function provenanceMatches(provenance, link, request) {
  return object(provenance) && Object.keys(provenance).length === provenanceKeys.length && provenanceKeys.every(key => Object.hasOwn(provenance, key)) &&
    matches(taskIdPattern, provenance.localTaskId) && matches(taskIdPattern, provenance.issueTaskId) && provenance.localTaskId !== provenance.issueTaskId &&
    positive(provenance.issueId) && positive(provenance.issueNumber) && provenance.issueNumber === request.issueNumber &&
    provenance.issueUrl === `https://github.com/${link.owner}/${link.repo}/issues/${provenance.issueNumber}` &&
    matches(hashPattern, provenance.issueBodySha256) && positive(provenance.repositoryId) && provenance.repositoryId === link.repositoryId &&
    matches(idPattern, provenance.readBindingId) && provenance.readBindingId === link.bindingId;
}

export class GitHubPublicationError extends Error {
  constructor(message, status = 409, code = "github_publication_review") {
    super(message);
    this.name = "GitHubPublicationError";
    this.status = status;
    this.code = code;
  }
}

export function githubPublicationPin(value) {
  if (object(value) && value.operation === githubPublicationOperation && Object.keys(value).length === 3 &&
      typeof value.approvalId === "string" && idPattern.test(value.approvalId) &&
      typeof value.reviewSha256 === "string" && hashPattern.test(value.reviewSha256)) {
    return select(value, ["operation", "approvalId", "reviewSha256"]);
  }
  return null;
}

export function githubPublicationView({ operation, scope }) {
  const { owner, repo, repositoryId, visibility, app, branch, reviewRequest, reviewSha256, provenance } = scope;
  return { operation, owner, repo, repositoryId, visibility, actor: actor(app),
    base: reviewRequest.base, baseSha: reviewRequest.baseSha, branch, headSha: reviewRequest.headSha, reviewSha256,
    ...(provenance ? { source: select(provenance, sourceKeys) } : {}) };
}

export function createGitHubPublication({ dataDir, reader, appAccount, transport, sourceCurrent, now = Date.now } = {}) {
  const previews = new Map();
  const setup = () => new GitHubPublicationError("Link the GitHub read account and a GitHub App for the same approved repository.", 409, "github_publication_setup");
  const changed = () => new GitHubPublicationError("The review expired or its GitHub account changed. Review the exact branch again.");
  const sourceChanged = () => new GitHubPublicationError("The verified local branch or its exact issue approval changed. Review the source task again.", 409,
    "github_publication_source");

  function current() {
    const app = appAccount.status();
    if (app.status !== "connected" || transport.writeAvailable !== true) return null;
    const read = reader.publicationBinding(app);
    return read ? { ...select(read, readKeys), app: select(app, appKeys) } : null;
  }

  function status() {
    const link = current();
    return link ? { status: "connected", owner: link.owner, repo: link.repo } : { status: "setup" };
  }

  function sourceMatches(scope) {
    const { provenance, reviewRequest } = scope;
    if (provenance === undefined) return true;
    if (!provenanceMatches(provenance, scope, reviewRequest) || scope.branch !== reviewRequest.head) return false;
    try {
      const allowed = sourceCurrent?.(provenance);
      if (allowed === true) return true;
      if (allowed instanceof Promise) void allowed.catch(() => {});
    } catch { /* Missing or unavailable source evidence denies publication. */ }
    return false;
  }

  async function review({ reviewRequest: request, branch } = {}, { provenance, localReviewSha256 } = {}) {
    const link = current();
    if (!link) throw setup();
    if (!object(request) || !object(request.repository) || !githubPrBranchName(branch) || branch === request.base ||
        request.owner !== link.owner || request.repo !== link.repo || !Array.isArray(request.checks)) {
      throw new GitHubPublicationError("Choose the exact linked repository, local review request, and a new branch name.", 400);
    }
    const reviewRequest = { ...select(request, reviewKeys), repository: select(request.repository, projectKeys), checks: request.checks };
    let source;
    if (provenance !== undefined || localReviewSha256 !== undefined) {
      if (!provenanceMatches(provenance, link, reviewRequest) || !matches(hashPattern, localReviewSha256)) throw sourceChanged();
      source = Object.freeze(select(provenance, provenanceKeys));
    }
    const sourceScope = { ...link, branch, reviewRequest, provenance: source };
    function checkSource() {
      if (source && (!matchesCurrent(sourceScope) || !sourceMatches(sourceScope))) throw sourceChanged();
      return true;
    }
    checkSource();
    let inspected;
    try {
      inspected = await prepareGitHubPrReview({ ...reviewRequest, dataDir, requireSingleCommit: true, authorize: checkSource });
    } catch (error) {
      checkSource();
      if (error instanceof GitReviewError) throw new GitHubPublicationError(error.message, 400, error.code);
      throw error;
    }
    const reviewSha256 = githubBranchReviewDigest(inspected);
    if (source && reviewSha256 !== localReviewSha256) throw sourceChanged();
    checkSource();
    const approvalId = randomBytes(24).toString("hex");
    const scope = { ...link, kind: "github-branch-publish", approvalId, branch, reviewSha256, reviewRequest, ...(source ? { provenance: source } : {}) };
    const time = now();
    for (const [id, preview] of previews) if (preview.expiresAt <= time) previews.delete(id);
    if (previews.size >= reviewLimit) previews.delete(previews.keys().next().value);
    previews.set(approvalId, { scope, expiresAt: time + reviewLifetime });
    const action = { operation: githubPublicationOperation, approvalId, reviewSha256 };
    const { owner, repo, repositoryId, visibility, app } = link;
    return { action, review: { owner, repo, repositoryId, visibility, actor: actor(app), branch,
      ...select(inspected, ["issueNumber", "base", "baseSha", "head", "headSha", "title", "body", "patch", "patchSha256", "files"]),
      checks: inspected.tests, ...(source ? { source: select(source, sourceKeys) } : {}) } };
  }

  function matchesCurrent(scope) {
    return isDeepStrictEqual(current(), { ...select(scope, readKeys), app: scope.app });
  }

  function prepare(value) {
    const pin = githubPublicationPin(value);
    if (!pin) throw new GitHubPublicationError("Approve the exact GitHub branch review before sending it.", 400);
    const preview = previews.get(pin.approvalId);
    if (!preview || preview.expiresAt <= now() || preview.scope.reviewSha256 !== pin.reviewSha256 ||
        !matchesCurrent(preview.scope)) throw changed();
    if (!sourceMatches(preview.scope)) throw sourceChanged();
    return { operation: githubPublicationOperation, scope: preview.scope };
  }

  function publisherFor(action, authorize, publishing) {
    const { scope } = action;
    return createGitHubBranchPublisher({ dataDir, transport, readGrant(id) {
      return id === scope.approvalId && authorize() === true && matchesCurrent(scope) && (!publishing || sourceMatches(scope)) ? scope : null;
    } });
  }

  async function run(action, { signal, authorize, begin }, method) {
    try {
      return await publisherFor(action, authorize, method === "publish")[method]({ approvalId: action.scope.approvalId, signal, begin });
    } catch (error) {
      if (error instanceof GitHubBranchPublishError) throw new GitHubPublicationError(error.message, 409, error.code);
      throw error;
    }
  }

  async function execute(action, options) {
    const published = await run(action, options, "publish");
    const { status, ...receipt } = published;
    const result = { text: "GitHub confirmed the approved commit on the new branch.", verified: true,
      receipt: { provider: "github", ...receipt },
      checks: [{ name: "Reviewed commit, destination branch, repository, and GitHub App matched", passed: true }] };
    options.recordReceipt?.(result);
    return result;
  }

  async function reconcile(action, options) {
    const { status, observedSha, ...receipt } = await run(action, options, "reconcile");
    if (status !== "observed") return { status };
    return { status, result: { text: "GitHub shows the approved commit on the branch. The original push acknowledgment is unavailable.",
      verified: true, receipt: { provider: "github", ...receipt, observed: true },
      checks: [{ name: "Current GitHub branch points to the approved commit", passed: true }] } };
  }

  return { status, review, prepare, execute, reconcile };
}
