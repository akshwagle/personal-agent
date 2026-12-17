import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { githubRepositoryRequest } from "./github-connection.js";
import { prepareGitHubPrReview } from "./github-pr-review.js";
import { githubPrBranchName } from "./github-pr-writer.js";

const idPattern = /^[a-f0-9]{48}$/;
const shaPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const loginPattern = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const identityKeys = ["bindingId", "owner", "repo", "repositoryId", "login", "userId", "visibility"];
const appKeys = ["bindingId", "appId", "appSlug", "installationId"];
const proposalKeys = ["base", "baseSha", "head", "headSha", "title", "body"];
const reviewKeys = ["owner", "repo", "issueNumber", ...proposalKeys];
const messages = {
  github_publish_scope: "Approve the exact reviewed commit, new branch and repository write grant.",
  github_publish_drift: "The approved local checkout or review changed. Prepare a fresh review.",
  github_publish_base: "Publish one reviewed commit directly on the confirmed remote base.",
  github_publish_conflict: "The remote branch already exists. Choose and approve a new branch name.",
  github_publish_unavailable: "The approved repository and branch could not be verified.",
  github_publish_write_unavailable: "Link a supported repository-scoped GitHub App before publishing an approved branch.",
  github_publish_cancelled: "Branch publication stopped before dispatch.",
  github_publish_unknown: "Branch creation may have taken effect. Check the exact remote branch before another task.",
};

export class GitHubBranchPublishError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GitHubBranchPublishError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const hash = value => createHash("sha256").update(value).digest("hex");
const select = (source, keys) => Object.fromEntries(keys.map(key => [key, source?.[key]]));
const scopeError = () => new GitHubBranchPublishError("github_publish_scope");

// Seal the reviewed patch and its evidence for a separate publication approval.
export function githubBranchReviewDigest(review) {
  if (review?.schema !== "personal-agent.github-pr-review/v1" || review.status !== "review-ready" ||
      typeof review.patch !== "string" || !review.patch || review.patch.length > 480_000 || hash(review.patch) !== review.patchSha256 ||
      !Array.isArray(review.files) || !review.files.length || review.files.length > 100 ||
      !Array.isArray(review.tests) || !review.tests.length || review.tests.length > 20) throw scopeError();
  const proposal = select(review, proposalKeys);
  const { owner, repo } = review.proposal ?? {};
  if (typeof owner !== "string" || typeof repo !== "string" || review.repository !== `${owner}/${repo}` ||
      !isDeepStrictEqual(proposal, select(review.proposal, proposalKeys))) throw scopeError();
  const tests = review.tests.map(test => {
    if (test?.passed !== true || test.commit !== review.headSha || !matches(shaPattern, test.blob) ||
        !matches(digestPattern, test.sha256)) throw scopeError();
    return select(test, ["path", "kind", "name", "passed", "commit", "blob", "sha256"]);
  });
  return hash(JSON.stringify({ repository: review.repository, issueNumber: review.issueNumber,
    ...proposal, files: review.files, patchSha256: review.patchSha256, tests }));
}

function approvedGrant(value, approvalId) {
  const identity = select(value, identityKeys);
  const target = githubRepositoryRequest(identity);
  const request = value?.reviewRequest;
  const branch = value?.branch;
  if (value?.kind !== "github-branch-publish" || value.approvalId !== approvalId || !target || target.owner !== identity.owner ||
      target.repo !== identity.repo || !matches(idPattern, identity.bindingId) || !matches(loginPattern, identity.login) ||
      !Number.isSafeInteger(identity.userId) || identity.userId < 1 || !["public", "private", "internal"].includes(identity.visibility) ||
      !githubPrBranchName(branch) || branch === request?.base || !matches(digestPattern, value.reviewSha256) ||
      !request || request.owner !== identity.owner || request.repo !== identity.repo || !request.repository ||
      typeof request.repository.path !== "string" || !githubPrBranchName(request.base) || !githubPrBranchName(request.head) ||
      !matches(shaPattern, request.baseSha) || !matches(shaPattern, request.headSha) || request.headSha === request.baseSha ||
      !Array.isArray(request.checks) || !request.checks.length || request.checks.length > 20) throw scopeError();
  const app = value.app === undefined ? undefined : select(value.app, appKeys);
  if (app && (!matches(idPattern, app.bindingId) || !matches(/^[a-z0-9][a-z0-9-]{0,79}$/, app.appSlug) ||
      ![app.appId, app.installationId].every(id => Number.isSafeInteger(id) && id > 0))) throw scopeError();
  return { identity, ...(app ? { app } : {}), branch, reviewSha256: value.reviewSha256, request: { ...select(request, reviewKeys),
    repository: select(request.repository, ["path", "dev", "ino", "gitDev", "gitIno", "objectDev", "objectIno"]),
    checks: structuredClone(request.checks) } };
}

function verifiedSha(value, destination) {
  if (!isDeepStrictEqual(select(value, identityKeys), select(destination, identityKeys)) || value?.ref !== destination.ref ||
      (value.sha !== null && !matches(shaPattern, value.sha))) throw new GitHubBranchPublishError("github_publish_unavailable");
  return value.sha;
}

function receipt(scope) {
  const { owner, repo, repositoryId, ref, sha, baseSha } = scope;
  const branch = ref.slice("refs/heads/".length).split("/").map(encodeURIComponent).join("/");
  const url = "https://github.com/" + owner + "/" + repo;
  return { owner, repo, repositoryId, ref, sha, url: url + "/tree/" + branch, commitUrl: url + "/commit/" + sha,
    reviewedCompareUrl: url + "/compare/" + baseSha + "..." + sha,
    ...(scope.app ? { actor: { type: "github-app", appId: scope.app.appId, appSlug: scope.app.appSlug, installationId: scope.app.installationId } } : {}) };
}

// The injected transport must independently verify the bound repository/account for each call.
// create must use one absent-only change to the exact ref, with no redirects or automatic retries.
export function createGitHubBranchPublisher({ dataDir, transport, readGrant } = {}) {
  if (typeof readGrant !== "function" || typeof transport?.lookup !== "function" || typeof transport?.create !== "function") throw scopeError();

  function target({ approvalId, signal }) {
    if (!matches(idPattern, approvalId)) throw scopeError();
    function stop() {
      if (signal?.aborted) throw new GitHubBranchPublishError("github_publish_cancelled");
    }
    function current() {
      stop();
      try { return approvedGrant(readGrant(approvalId), approvalId); } catch { throw scopeError(); }
    }
    const grant = current();
    const destination = Object.freeze({ ...grant.identity, ref: `refs/heads/${grant.branch}` });
    const repository = Object.freeze({ ...grant.request.repository });
    const plan = Object.freeze({ kind: "github-branch-publish", approvalId, ...destination, repository, ...(grant.app ? { app: Object.freeze(grant.app) } : {}), base: grant.request.base,
      baseSha: grant.request.baseSha, sha: grant.request.headSha, reviewSha256: grant.reviewSha256 });
    function guard() {
      if (!isDeepStrictEqual(current(), grant)) throw scopeError();
    }
    async function lookup(ref = destination.ref) {
      guard();
      const targetRef = { ...destination, ref };
      let value;
      try { value = await transport.lookup({ ...targetRef, signal }); } catch {
        stop();
        throw new GitHubBranchPublishError("github_publish_unavailable");
      }
      guard();
      return verifiedSha(value, targetRef);
    }
    return { grant, destination, plan, guard, lookup };
  }

  return {
    async publish({ approvalId, signal, begin } = {}) {
      if (typeof begin !== "function") throw scopeError();
      const { grant, destination, plan, guard, lookup } = target({ approvalId, signal });
      if (transport.writeAvailable === false) throw new GitHubBranchPublishError("github_publish_write_unavailable");
      if (await lookup() !== null) throw new GitHubBranchPublishError("github_publish_conflict");
      const baseRef = `refs/heads/${plan.base}`;
      if (await lookup(baseRef) !== plan.baseSha) throw new GitHubBranchPublishError("github_publish_base");
      let review;
      try {
        review = await prepareGitHubPrReview({ ...grant.request, dataDir, signal, requireSingleCommit: true, authorize() { guard(); return true; } });
      } catch (error) {
        guard();
        if (error.code === "github_review_history") throw new GitHubBranchPublishError("github_publish_base");
        throw new GitHubBranchPublishError("github_publish_drift");
      }
      if (githubBranchReviewDigest(review) !== grant.reviewSha256) throw new GitHubBranchPublishError("github_publish_drift");
      if (await lookup(baseRef) !== plan.baseSha) throw new GitHubBranchPublishError("github_publish_base");
      let begun = false;
      function dispatch() {
        guard();
        if (begun) return false;
        const recorded = begin(plan);
        if (recorded instanceof Promise) void recorded.catch(() => {});
        begun = recorded === true;
        return begun;
      }
      try {
        const result = await transport.create({ ...destination, repository: plan.repository, app: plan.app, sha: plan.sha, expectedSha: null,
          baseRef, baseSha: plan.baseSha, signal, authorize() { guard(); return true; }, begin: dispatch });
        if (!begun || result?.created !== true || verifiedSha(result, destination) !== plan.sha || await lookup() !== plan.sha) {
          throw new GitHubBranchPublishError("github_publish_unknown");
        }
        return { status: "published", ...receipt(plan) };
      } catch (error) {
        if (begun) throw new GitHubBranchPublishError("github_publish_unknown");
        guard();
        if (error?.code === "github_git_base") throw new GitHubBranchPublishError("github_publish_base");
        if (error?.code === "github_transfer_scope" || error?.code === "github_git_scope") throw scopeError();
        throw new GitHubBranchPublishError("github_publish_unavailable");
      }
    },

    async reconcile({ approvalId, signal } = {}) {
      const { plan, lookup } = target({ approvalId, signal });
      const sha = await lookup();
      const status = sha === plan.sha ? "observed" : sha === null ? "unknown" : "conflict";
      return { status, ...receipt(plan), observedSha: sha };
    },
  };
}
