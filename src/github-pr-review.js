import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { githubPrBodyValid, githubPrBranchName, githubPrTitleValid } from "./github-pr-writer.js";
import { projectScope, safeText, validateOperation, verifyContent } from "./workspace.js";
import { runAsync } from "./run-async.js";

const git = "/usr/bin/git";
const maxOutput = 480_000;
const shaPattern = /^[a-f0-9]{40}$/;
const privatePart = /^(?:\.(?:env|git|npmrc|ssh|aws)(?:\.|$)|.*\.(?:pem|key|p12|pfx)$)|(?:^|[ ._-])(?:auth|credentials?|secrets?|passwords?|tokens?|cookies?|keychain|keyring)(?:[ ._-]|$)/i;
const environment = { LANG: "C", PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_ATTR_NOSYSTEM: "1" };
const encoder = new TextDecoder("utf-8", { fatal: true });
const globalArgs = ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
  "-c", "diff.external=", "-c", "color.ui=never", "-c", "core.quotePath=true"];

export class GitReviewError extends Error {
  constructor(message, code = "github_review_scope") {
    super(message);
    this.name = "GitReviewError";
    this.code = code;
  }
}

const mismatch = () => new GitReviewError("The approved Git checkout or commit changed. Review it and grant a new task.", "github_review_drift");
const gitFailed = () => new GitReviewError("Git could not verify the approved repository and bounded diff.", "github_review_git");
const hash = contents => createHash("sha256").update(contents).digest("hex");

function ownedDirectory(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) || stat.mode & 0o022n || realpathSync(path) !== path) throw mismatch();
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

export function pinGitReviewRepository({ path, dataDir } = {}) {
  try {
    const scope = projectScope(path, resolve(dataDir || process.env.AGENT_DATA_DIR || join(homedir(), ".personal-agent")));
    const root = ownedDirectory(scope.path);
    const metadata = join(scope.path, ".git");
    const gitIdentity = ownedDirectory(metadata);
    const objects = join(metadata, "objects");
    const objectIdentity = ownedDirectory(objects);
    const alternates = lstatSync(join(objects, "info", "alternates"), { throwIfNoEntry: false });
    if (alternates) throw mismatch();
    return { path: scope.path, ...root, gitDev: gitIdentity.dev, gitIno: gitIdentity.ino, objectDev: objectIdentity.dev, objectIno: objectIdentity.ino };
  } catch (error) {
    if (error instanceof GitReviewError) throw error;
    throw new GitReviewError("Choose an owned project checkout with its own local Git object database.");
  }
}

function approvedPath(value) {
  return typeof value === "string" && value.length <= 480 && !/[\x00-\x1f\x7f\\\p{Bidi_Control}]/u.test(value) &&
    value.split("/").every(part => part && ![".", ".."].includes(part) && !privatePart.test(part));
}

function normalizedTarget(owner, repo) {
  if (typeof owner !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner) ||
      typeof repo !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(repo) || [".", ".."].includes(repo) || /\.git$/i.test(repo)) {
    throw new GitReviewError("Choose the exact GitHub repository and real branch names.");
  }
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

function remoteTarget(value) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(value);
  return match ? normalizedTarget(match[1], match[2]) : null;
}

async function localCommand(repository, args, maxBuffer = maxOutput) {
  const result = await runAsync(git, [...globalArgs, `--git-dir=${join(repository.path, ".git")}`, `--work-tree=${repository.path}`, ...args], {
    cwd: repository.path, env: environment, maxBuffer, timeoutMs: 6000,
  });
  if (result.code !== 0) throw gitFailed();
  return result.stdout;
}

function utf8(bytes) {
  try { return encoder.decode(bytes); } catch { throw gitFailed(); }
}

function validateChecks(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 20) throw new GitReviewError("Approve at least one targeted test for the changed files.");
  for (const check of values) {
    if (!check || !approvedPath(check.path) || !["json", "javascript", "text", "contains", "json-value"].includes(check.kind) ||
        Object.keys(check).some(key => !["path", "kind", "expected", "key"].includes(key)) ||
        (check.kind === "contains" ? !safeText(check.expected, 8000) || !check.expected :
          check.kind === "json-value" ? typeof check.key !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(check.key) ||
            !["boolean", "number", "string"].includes(typeof check.expected) ||
            (typeof check.expected === "string" && !safeText(check.expected, 8000)) ||
            (typeof check.expected === "number" && !Number.isFinite(check.expected)) : check.expected !== undefined || check.key !== undefined)) {
      throw new GitReviewError("Choose supported typed checks for the exact changed files.");
    }
  }
}

async function runCheck(run, headSha, check) {
  const { path, kind, key, expected } = check;
  const listed = utf8(await run(["ls-tree", "-z", "--full-tree", headSha, "--", `:(literal)${path}`], 800));
  const entry = /^(100644|100755) blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(listed);
  const failure = () => new GitReviewError("A targeted check did not pass on the approved committed file.", "github_review_check");
  if (!entry || entry[3] !== path) throw failure();
  const bytes = await run(["cat-file", "blob", entry[2]], 100_000);
  const content = utf8(bytes);
  if (!safeText(content)) throw failure();
  let label;
  try {
    switch (kind) {
      case "contains":
        if (!content.includes(expected)) throw failure();
        label = "Exact text is present";
        break;
      case "json-value": {
        const parsed = JSON.parse(content);
        if (!parsed || typeof parsed !== "object" || !Object.hasOwn(parsed, key) || !Object.is(parsed[key], expected)) throw failure();
        label = "Exact JSON field value";
        break;
      }
      default: {
        const operation = validateOperation({ path, content, check: kind }, { allowFolders: true });
        if (!operation) throw failure();
        label = (await verifyContent(operation)).name;
      }
    }
  } catch {
    throw failure();
  }
  return { path, kind, name: label, passed: true, commit: headSha, blob: entry[2], sha256: hash(bytes) };
}

// Takes a trusted caller's authorization over an exact plan. Never checks out or executes project code.
export async function prepareGitHubPrReview({ dataDir, repository, owner, repo, issueNumber, base, baseSha, head, headSha, title, body, checks, signal,
  authorize, requireSingleCommit = false } = {}) {
  const target = normalizedTarget(owner, repo);
  if (typeof authorize !== "function" || !repository || typeof repository.path !== "string" || !Number.isSafeInteger(issueNumber) || issueNumber < 1 ||
      !githubPrBranchName(base) || !githubPrBranchName(head) || head === base || typeof baseSha !== "string" || !shaPattern.test(baseSha) ||
      typeof headSha !== "string" || !shaPattern.test(headSha) ||
      baseSha === headSha || !githubPrTitleValid(title) || !githubPrBodyValid(body)) {
    throw new GitReviewError("Approve the exact issue, checkout, branches, commits and pull request text.");
  }
  validateChecks(checks);
  const scope = Object.freeze({ repository: Object.freeze({ ...repository }), target, issueNumber, base, baseSha, head, headSha, title, body,
    checks: Object.freeze(Array.from(checks, check => Object.freeze({ ...check }))) });
  function guard() {
    if (signal?.aborted) throw new GitReviewError("The local review stopped.", "github_review_cancelled");
    let approved = false;
    try { approved = authorize(scope) === true; } catch { /* A failed grant check denies access. */ }
    if (!approved) throw new GitReviewError("Approve this exact local Git review first.");
    if (!isDeepStrictEqual(pinGitReviewRepository({ path: scope.repository.path, dataDir }), scope.repository)) throw mismatch();
  }
  async function run(args, limit) {
    guard();
    return localCommand(scope.repository, args, limit);
  }
  async function checkRefs() {
    for (const [branch, sha] of [[base, baseSha], [head, headSha]]) {
      const actual = utf8(await run(["show-ref", "--hash", "--verify", `refs/heads/${branch}`], 300)).trim();
      if (actual !== sha || utf8(await run(["cat-file", "-t", sha], 100)).trim() !== "commit") throw mismatch();
    }
  }
  async function checkOrigin() {
    const origin = utf8(await run(["config", "--local", "--no-includes", "--get-all", "remote.origin.url"], 1000));
    if (remoteTarget(origin.trimEnd()) !== target) throw mismatch();
  }
  await checkOrigin();
  await checkRefs();
  await run(["merge-base", "--is-ancestor", baseSha, headSha], 1000);
  if (requireSingleCommit) {
    const commit = await run(["cat-file", "commit", headSha]);
    const headerEnd = commit.indexOf("\n\n");
    const parents = headerEnd > 0 ? commit.subarray(0, headerEnd).toString("latin1").split("\n").filter(line => line.startsWith("parent ")) : [];
    if (parents.length !== 1 || parents[0] !== `parent ${baseSha}`) {
      throw new GitReviewError("Branch publication needs one reviewed commit directly on the approved base.", "github_review_history");
    }
  }
  const delta = [baseSha, headSha, "--"];
  const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-renames", "--submodule=short", "--ignore-submodules=none"];
  await run(["diff", ...diffOptions, "--check", ...delta]);
  const listed = utf8(await run(["diff", ...diffOptions, "--name-only", "-z", ...delta]));
  if (!listed.endsWith("\0")) throw gitFailed();
  const files = listed.slice(0, -1).split("\0");
  if (files.length > 100 || files.some(file => !approvedPath(file)) || scope.checks.some(check => !files.includes(check.path))) {
    throw new GitReviewError("Review only approved, readable project changes and tests on their exact committed paths.");
  }
  const stats = utf8(await run(["diff", ...diffOptions, "--numstat", "-z", ...delta]));
  if (/(?:^|\0)-\t-\t/.test(stats)) throw new GitReviewError("Review binary changes separately before approving this pull request.", "github_review_git");
  const patch = utf8(await run(["diff", ...diffOptions, "--src-prefix=a/", "--dst-prefix=b/", "--patch", ...delta]));
  if (!patch || !safeText(patch, maxOutput) || /[\x1b\p{Bidi_Control}]/u.test(patch)) throw gitFailed();
  const tests = [];
  for (const check of scope.checks) tests.push(await runCheck(run, headSha, check));
  await checkOrigin();
  await checkRefs();
  guard();
  const [repoOwner, repoName] = target.split("/");
  return { schema: "personal-agent.github-pr-review/v1", status: "review-ready", repository: target, issueNumber,
    issueUrl: `https://github.com/${target}/issues/${issueNumber}`, base, baseSha, head, headSha, title, body, files, patch, patchSha256: hash(patch), tests,
    proposal: { owner: repoOwner, repo: repoName, base, baseSha, head, headSha, title, body },
    publication: "pending separate push and GitHub approval" };
}
