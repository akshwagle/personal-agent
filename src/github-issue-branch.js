import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { githubRepositoryRequest } from "./github-connection.js";
import { stageGitHubReachableCommit } from "./github-isolated-transfer.js";
import { GitReviewError, pinGitReviewRepository, prepareGitHubPrReview } from "./github-pr-review.js";
import { githubPrBodyValid, githubPrBranchName, githubPrTitleValid } from "./github-pr-writer.js";
import { runAsync } from "./run-async.js";
import { projectScope, reserveFilePaths, safeText, validateOperation, verifyContent } from "./workspace.js";

const git = "/usr/bin/git";
const emptySha = "0".repeat(40);
const shaPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const issueFields = ["owner", "repo", "repositoryId", "number", "issueId", "bodySha256", "updatedAt", "url"];
const pathFields = ["dev", "ino"];
const gitPathFields = [...pathFields, "gitDev", "gitIno", "objectDev", "objectIno"];
const actor = Object.freeze({ name: "Personal Agent", email: "personal-agent@local.invalid" });
const textControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u;
export const githubIssueBranchMaxChanges = 8;
const maxBatchBytes = 160_000;
const maxBaseBytes = 240_000;
const env = { LANG: "C", PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_ATTR_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: actor.name, GIT_AUTHOR_EMAIL: actor.email, GIT_COMMITTER_NAME: actor.name, GIT_COMMITTER_EMAIL: actor.email };
const messages = {
  github_issue_branch_scope: "Approve the exact GitHub issue, local author, source base, destination, and file changes.",
  github_issue_branch_destination: "Choose a private owner-only output folder outside the approved checkout and agent data.",
  github_issue_branch_drift: "The approved source checkout, base or origin, or the output folder changed. Review it again.",
  github_issue_branch_file: "The reviewed file or its prior committed bytes did not match the approved change.",
  github_issue_branch_git: "Git could not prepare a checked local commit within the supported limits.",
  github_issue_branch_cancelled: "Local issue branch preparation stopped.",
  github_issue_branch_unknown: "The prepared checkout could not be verified or safely removed. Inspect the approved output folder before reviewing a new change.",
};

export class GitHubIssueBranchError extends Error {
  constructor(code) { super(messages[code]); this.code = code; this.name = "GitHubIssueBranchError"; }
}

const fail = code => { throw new GitHubIssueBranchError(code); };
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const object = value => value && typeof value === "object" && !Array.isArray(value);
const line = bytes => bytes.toString("utf8").trimEnd();
const validPin = (value, fields) => object(value) && typeof value.path === "string" && isAbsolute(value.path) &&
  Object.keys(value).length === fields.length + 1 && fields.every(key => matches(/^\d+$/, value[key]));

function privateDirectory(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o7777n) !== 0o700n || realpathSync(path) !== path) {
    fail("github_issue_branch_destination");
  }
  return { path, dev: String(stat.dev), ino: String(stat.ino) };
}

const dataPath = value => resolve(value || process.env.AGENT_DATA_DIR || join(homedir(), ".personal-agent"));

export function pinGitHubIssueBranchOutput({ path, dataDir } = {}) {
  try {
    projectScope(path, dataPath(dataDir));
    return Object.freeze(privateDirectory(path));
  } catch { fail("github_issue_branch_destination"); }
}

function inside(parent, child) {
  const delta = relative(parent, child);
  return !isAbsolute(delta) && delta !== ".." && !delta.startsWith(`..${sep}`);
}

function normalizeIssue(value) {
  const selected = githubRepositoryRequest(value);
  if (!object(value) || Object.keys(value).length !== issueFields.length || !issueFields.every(field => Object.hasOwn(value, field)) ||
      !selected || selected.owner !== value.owner || selected.repo !== value.repo || selected.repo.endsWith(".git") ||
      !positive(value.number) || !positive(value.issueId) || !matches(digestPattern, value.bodySha256) ||
      !matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, value.updatedAt) || !Number.isFinite(Date.parse(value.updatedAt)) ||
      new Date(value.updatedAt).toISOString() !== value.updatedAt.replace(/Z$/, ".000Z") ||
      value.url !== `https://github.com/${selected.owner}/${selected.repo}/issues/${value.number}`) fail("github_issue_branch_scope");
  return Object.freeze(Object.fromEntries(issueFields.map(field => [field, value[field]])));
}

function normalizeChange(value) {
  if (!object(value) || Object.keys(value).length !== 4 || !["path", "content", "check", "previousSha256"].every(key => Object.hasOwn(value, key))) {
    fail("github_issue_branch_scope");
  }
  const { previousSha256, ...operation } = value;
  const checked = validateOperation(operation, { allowFolders: true });
  if (!checked || !/\.(?:txt|md|csv|json|js|mjs|cjs)$/i.test(checked.path) ||
      !checked.content.isWellFormed() || textControls.test(checked.content) ||
      (previousSha256 !== null && !matches(digestPattern, previousSha256))) fail("github_issue_branch_scope");
  return Object.freeze({ ...checked, previousSha256 });
}

function normalizeChanges(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > githubIssueBranchMaxChanges) fail("github_issue_branch_scope");
  const changes = Array.from(value, normalizeChange);
  const bytes = changes.reduce((total, change) => total + Buffer.byteLength(change.content), 0);
  if (bytes > maxBatchBytes || !reserveFilePaths(changes)) fail("github_issue_branch_scope");
  return Object.freeze(changes);
}

async function gitCommand(path, args, { input, maxBuffer = 16_000, code = "github_issue_branch_git" } = {}) {
  const result = await runAsync(git, ["--no-pager", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "gc.auto=0", "-c", "maintenance.auto=false", `--git-dir=${join(path, ".git")}`, `--work-tree=${path}`, ...args], {
    cwd: path, env, input, maxBuffer, timeoutMs: 6000,
  });
  if (result.code !== 0) fail(code);
  return result.stdout;
}

function sourceGitMetadata(path, baseRef) {
  const gitDir = join(path, ".git");
  const inspect = (file, directory, required = false) => {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat && !required) return false;
    if (!stat || stat.uid !== BigInt(process.getuid()) || stat.mode & 0o022n || realpathSync(file) !== file ||
        (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) fail("github_issue_branch_drift");
    return true;
  };
  if (lstatSync(join(gitDir, "commondir"), { throwIfNoEntry: false })) fail("github_issue_branch_drift");
  inspect(join(gitDir, "config"), false, true);
  inspect(join(gitDir, "packed-refs"), false);
  const parts = baseRef.split("/");
  let ref = gitDir;
  for (const [index, name] of parts.entries()) {
    ref = join(ref, name);
    if (!inspect(ref, index < parts.length - 1)) break;
  }
}

async function findFile(local, baseSha, path, code) {
  let tree = baseSha;
  const parts = path.split("/");
  for (const [index, name] of parts.entries()) {
    const listed = (await local(["ls-tree", "-z", tree], { maxBuffer: 480_000, code })).toString("utf8");
    const comparable = value => value.normalize("NFC").toLowerCase();
    const matches = listed.split("\0").filter(entry => comparable(entry.slice(entry.indexOf("\t") + 1)) === comparable(name));
    if (!matches.length) return null;
    const entry = /^([0-7]{6}) (tree|blob|commit) ([a-f0-9]{40})\t(.+)$/su.exec(matches[0]);
    if (matches.length !== 1 || !entry || entry[4] !== name) fail(code);
    const [, mode, kind, sha] = entry;
    if (index === parts.length - 1) return { mode, kind, sha };
    if (kind !== "tree") fail(code);
    tree = sha;
  }
  return null;
}

export function normalizeGitHubIssueBranchPlan({ repository, output, issue: requestedIssue, base, baseSha, head, title, body,
  change: requestedChange, changes: requestedChanges, acceptLocalAuthor } = {}) {
  if (acceptLocalAuthor !== true || !validPin(repository, gitPathFields) || !validPin(output, pathFields) ||
      !matches(shaPattern, baseSha) || !githubPrBranchName(base) || !githubPrBranchName(head) ||
      base === head || base.startsWith(head + "/") || head.startsWith(base + "/") || !githubPrTitleValid(title) || !githubPrBodyValid(body)) {
    fail("github_issue_branch_scope");
  }
  if (inside(repository.path, output.path) || inside(output.path, repository.path)) fail("github_issue_branch_destination");
  const issue = normalizeIssue(requestedIssue);
  if (requestedChange !== undefined && requestedChanges !== undefined) fail("github_issue_branch_scope");
  const files = requestedChanges === undefined ? { change: normalizeChange(requestedChange) } : { changes: normalizeChanges(requestedChanges) };
  const source = Object.freeze({ ...repository });
  const destination = Object.freeze({ ...output });
  return Object.freeze({ repository: source, output: destination, issue, base, baseSha, head, title, body, ...files, actor, acceptLocalAuthor: true });
}

export async function prepareGitHubIssueBranch({ dataDir, signal, authorize, ...input } = {}) {
  if (typeof authorize !== "function") fail("github_issue_branch_scope");
  const scope = normalizeGitHubIssueBranchPlan(input);
  const { repository: source, output: destination, issue, base, baseSha, head, title, body } = scope;
  const changes = scope.changes ?? [scope.change];
  const { owner, repo, number: issueNumber } = issue;
  const remote = `https://github.com/${owner}/${repo}.git`;
  const baseRef = `refs/heads/${base}`;
  const headRef = `refs/heads/${head}`;
  const data = dataPath(dataDir);

  function guard() {
    if (signal?.aborted) fail("github_issue_branch_cancelled");
    let allowed;
    try { allowed = authorize(scope); } catch { /* Authorization errors deny work. */ }
    if (allowed instanceof Promise) void allowed.catch(() => {});
    if (allowed !== true) fail("github_issue_branch_scope");
    if (signal?.aborted) fail("github_issue_branch_cancelled");
    try {
      if (isDeepStrictEqual(pinGitReviewRepository({ path: source.path, dataDir: data }), source) &&
          isDeepStrictEqual(pinGitHubIssueBranchOutput({ path: destination.path, dataDir: data }), destination)) return;
    } catch { /* Unavailable identity is drift. */ }
    fail("github_issue_branch_drift");
  }

  async function verifySource() {
    guard();
    const code = "github_issue_branch_drift";
    try { sourceGitMetadata(source.path, baseRef); } catch { fail(code); }
    const saved = await gitCommand(source.path, ["config", "--local", "--no-includes", "--null", "--get-all", "remote.origin.url"], { maxBuffer: 1024, code });
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?\0$/.exec(saved.toString("utf8"));
    if (match?.[1].toLowerCase() !== owner || match?.[2].toLowerCase() !== repo ||
        line(await gitCommand(source.path, ["show-ref", "--hash", "--verify", baseRef], { maxBuffer: 128, code })) !== baseSha) fail(code);
  }

  await verifySource();
  for (const change of changes) {
    guard();
    try { await verifyContent(change); } catch { fail("github_issue_branch_file"); }
  }
  guard();
  const scratch = mkdtempSync(join(destination.path, "github-issue-"));
  const identity = privateDirectory(scratch);
  const local = async (args, options) => {
    guard();
    if (!isDeepStrictEqual(privateDirectory(scratch), identity)) fail("github_issue_branch_drift");
    return gitCommand(scratch, args, options);
  };
  let prepared = false;
  try {
    const staged = await stageGitHubReachableCommit(scratch, source, baseSha, guard);
    try { renameSync(staged.staging, join(scratch, ".git")); }
    finally { staged.remove(); }
    await verifySource();
    await local(["config", "--local", "core.bare", "false"]);
    await local(["config", "--local", "remote.origin.url", remote]);
    await local(["read-tree", baseSha]);
    const code = "github_issue_branch_file";
    let baseBytes = 0;
    const files = [];
    for (const change of changes) {
      const existing = await findFile(local, baseSha, change.path, code);
      const content = Buffer.from(change.content, "utf8");
      if (change.previousSha256 === null) {
        if (existing) fail(code);
      } else {
        if (existing?.mode !== "100644" || existing.kind !== "blob") fail(code);
        const previous = await local(["cat-file", "blob", existing.sha], { maxBuffer: 100_001, code });
        baseBytes += previous.length;
        if (baseBytes > maxBaseBytes || sha256(previous) !== change.previousSha256 || previous.equals(content)) fail(code);
        let text;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(previous); } catch { fail(code); }
        if (!safeText(text) || textControls.test(text)) fail(code);
      }
      files.push({ path: change.path, kind: change.check, content });
    }
    const expected = new Map();
    for (const { path, kind, content } of files) {
      const blob = line(await local(["hash-object", "-w", "--no-filters", "--stdin"], { input: content }));
      if (!matches(shaPattern, blob)) fail("github_issue_branch_git");
      await local(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
      expected.set(path, { kind, blob, sha256: sha256(content) });
    }
    const tree = line(await local(["write-tree"]));
    if (!matches(shaPattern, tree)) fail("github_issue_branch_git");
    const headSha = line(await local(["commit-tree", tree, "-p", baseSha, "--no-gpg-sign", "-m", `Prepare change for issue #${issueNumber}`]));
    if (!matches(shaPattern, headSha)) fail("github_issue_branch_git");
    await local(["update-ref", baseRef, baseSha, emptySha]);
    await local(["update-ref", headRef, headSha, emptySha]);
    await local(["symbolic-ref", "HEAD", headRef]);

    const checks = Object.freeze(files.map(({ path, kind }) => Object.freeze({ path, kind })));
    const reviewRequest = Object.freeze({ repository: Object.freeze(pinGitReviewRepository({ path: scratch, dataDir: data })), owner, repo,
      issueNumber, base, baseSha, head, headSha, title, body, checks });
    const review = await prepareGitHubPrReview({ ...reviewRequest, dataDir: data, signal, requireSingleCommit: true, authorize() { guard(); return true; } });
    if (review.files.length !== expected.size || new Set(review.files).size !== expected.size || review.files.some(path => !expected.has(path)) ||
        review.tests.length !== checks.length || review.tests.some(({ path, kind, blob, sha256, passed, commit }, index) =>
          path !== checks[index].path || passed !== true || commit !== headSha || !isDeepStrictEqual({ kind, blob, sha256 }, expected.get(path)))) fail(code);
    await verifySource();
    guard();
    prepared = true;
    return { issue, actor, reviewRequest, review };
  } catch (error) {
    if (error instanceof GitHubIssueBranchError) throw error;
    guard();
    if (error instanceof GitReviewError && error.code === "github_review_check") fail("github_issue_branch_file");
    fail("github_issue_branch_git");
  } finally {
    if (!prepared) {
      try {
        if (lstatSync(scratch, { throwIfNoEntry: false })) {
          if (!isDeepStrictEqual(privateDirectory(scratch), identity)) fail("github_issue_branch_unknown");
          rmSync(scratch, { recursive: true, force: true });
        }
      } catch { fail("github_issue_branch_unknown"); }
    }
  }
}
