import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { pinGitReviewRepository } from "./github-pr-review.js";
import { githubPrBranchName } from "./github-pr-writer.js";
import { privateDataDir } from "./data-dir.js";
import { gitCredentialArguments, githubCredentialFd } from "./github-git-credential.js";
import { runAsync } from "./run-async.js";

const git = "/usr/bin/git";
const maxObjects = 8_000;
const maxBytes = 16 * 1024 * 1024;
const maxSourceBytes = 32n * 1024n * 1024n;
const smallOutput = 16_000;
const shaPattern = /^[a-f0-9]{40}$/;
const heads = "refs/heads/";
const argumentsForGit = ["--no-pager", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
  "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "credential.helper=", "-c", "push.followTags=false"];
const environment = { LANG: "C", PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "file", GIT_ATTR_NOSYSTEM: "1" };
const messages = {
  github_transfer_scope: "Approve the exact local repository, commit, destination and new branch.",
  github_transfer_source: "The approved commit could not be copied within the local Git object limits.",
  github_transfer_destination: "The destination repository could not be verified.",
  github_transfer_conflict: "The destination branch already exists.",
  github_transfer_cancelled: "The transfer stopped before dispatch.",
  github_transfer_unknown: "The destination may have accepted the branch. Check its exact ref before trying again.",
};

export class GitHubIsolatedTransferError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GitHubIsolatedTransferError";
    this.code = code;
  }
}

const failure = code => new GitHubIsolatedTransferError(code);

function privateDirectory(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.mode & 0o077n || stat.uid !== BigInt(process.getuid()) || realpathSync(path) !== path) throw failure("github_transfer_destination");
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

// The destination is a trusted test fixture, directly inside a private test root.
export function pinGitHubTransferFixture({ root, path } = {}) {
  try {
    if (!isAbsolute(root) || !isAbsolute(path) || dirname(path) !== root || !path.endsWith(".git")) throw failure("github_transfer_destination");
    return Object.freeze({ root, path, ...privateDirectory(path), rootIdentity: Object.freeze(privateDirectory(root)) });
  } catch { throw failure("github_transfer_destination"); }
}

async function run(repository, args, { input, maxBuffer = smallOutput } = {}) {
  const result = await runAsync(git, [...argumentsForGit, `--git-dir=${repository}`, ...args], {
    cwd: repository, env: environment, input, maxBuffer, timeoutMs: 6000,
  });
  if (result.code !== 0) throw failure("github_transfer_source");
  return result.stdout;
}

async function bare(path) {
  mkdirSync(path, { mode: 0o700 });
  await run(path, ["init", "--quiet", "--bare", "--template=", "--object-format=sha1"]);
}

function sourceStat(path, directory) {
  const stat = lstatSync(path, { bigint: true });
  if (!(directory ? stat.isDirectory() : stat.isFile()) || stat.mode & 0o022n || stat.uid !== BigInt(process.getuid()) || realpathSync(path) !== path) {
    throw failure("github_transfer_source");
  }
  return stat;
}

function readSourceFile(path, expected, guard) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    const sameFile = found => found.isFile() && found.dev === expected.dev && found.ino === expected.ino && found.size === expected.size;
    guard();
    if (!sameFile(stat) || !sameFile(sourceStat(path, false))) throw failure("github_transfer_source");
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw failure("github_transfer_source");
      offset += count;
    }
    if (!sameFile(fstatSync(fd, { bigint: true }))) throw failure("github_transfer_source");
    return bytes;
  } finally { closeSync(fd); }
}

function snapshotObjects(source, staging, guard) {
  const sourceObjects = join(source.path, ".git", "objects");
  const outputObjects = join(staging, "objects");
  let total = 0n;
  let count = 0;
  for (const folder of readdirSync(sourceObjects)) {
    if (folder !== "pack" && !/^[a-f0-9]{2}$/.test(folder)) continue;
    const sourceFolder = join(sourceObjects, folder);
    sourceStat(sourceFolder, true);
    const outputFolder = join(outputObjects, folder);
    if (folder !== "pack") mkdirSync(outputFolder, { mode: 0o700 });
    const namePattern = folder === "pack" ? /^pack-[a-f0-9]{40}\.(?:pack|idx)$/ : /^[a-f0-9]{38}$/;
    for (const name of readdirSync(sourceFolder)) {
      if (!namePattern.test(name)) continue;
      const path = join(sourceFolder, name);
      const stat = sourceStat(path, false);
      total += stat.size;
      if (++count > maxObjects || total > maxSourceBytes) throw failure("github_transfer_source");
      const bytes = readSourceFile(path, stat, guard);
      writeFileSync(join(outputFolder, name), bytes, { mode: 0o600, flag: "wx" });
    }
  }
  guard();
}

async function reachablePack(staging, sha) {
  if ((await run(staging, ["cat-file", "-t", sha])).toString() !== "commit\n") throw failure("github_transfer_source");
  const objects = await run(staging, ["rev-list", "--objects", "--no-object-names", sha], { maxBuffer: maxObjects * 41 });
  const lines = objects.toString().trimEnd().split("\n");
  if (!lines.length || lines.length > maxObjects || lines.some(line => !shaPattern.test(line))) throw failure("github_transfer_source");

  const metadata = await run(staging, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: objects, maxBuffer: maxObjects * 80 });
  const details = metadata.toString().trimEnd().split("\n");
  let bytes = 0;
  if (details.length !== lines.length) throw failure("github_transfer_source");
  for (const [index, line] of details.entries()) {
    const match = /^([a-f0-9]{40}) (?:commit|tree|blob) (\d+)$/.exec(line);
    if (match?.[1] !== lines[index] || (bytes += Number(match[2])) > maxBytes) throw failure("github_transfer_source");
  }
  return run(staging, ["pack-objects", "--stdout", "--quiet", "--window=0", "--no-reuse-object", "--threads=1"], { input: objects, maxBuffer: maxBytes });
}

async function lookup(staging, remote, ref) {
  const output = (await run(staging, ["ls-remote", "--refs", "--", remote, ref])).toString();
  if (!output) return null;
  const matched = /^([a-f0-9]{40})\t([^\n]+)\n$/.exec(output);
  if (matched?.[2] !== ref) throw failure("github_transfer_destination");
  return matched[1];
}

async function stageCommit(root, repository, sha, guard) {
  const scratch = mkdtempSync(join(root, "agent-git-transfer-"));
  const remove = () => rmSync(scratch, { recursive: true, force: true });
  try {
    const snapshot = join(scratch, "source.git");
    const staging = join(scratch, "transfer.git");
    await bare(snapshot);
    snapshotObjects(repository, snapshot, guard);
    const pack = await reachablePack(snapshot, sha);
    await bare(staging);
    await run(staging, ["index-pack", "--strict", "--stdin", "--max-input-size=" + maxBytes], { input: pack });
    if ((await run(staging, ["cat-file", "-t", sha])).toString() !== "commit\n") throw failure("github_transfer_source");
    return { staging, remove };
  } catch (error) {
    remove();
    throw error;
  }
}

export { stageCommit as stageGitHubReachableCommit };

function pinnedSource(repository, dataDir) {
  try {
    if (isDeepStrictEqual(pinGitReviewRepository({ path: repository.path, dataDir }), repository)) return;
  } catch { /* A changed local identity cannot supply approved objects. */ }
  throw failure("github_transfer_source");
}

function pushArgs(sha, ref, remote) {
  return ["push", "--porcelain", "--no-verify", "--no-follow-tags", "--no-signed", "--recurse-submodules=no",
    "--atomic", "--force-with-lease=" + ref + ":", "--", remote, sha + ":" + ref];
}

function acknowledged(output, sha, ref) {
  return output.toString().split("\n").some(line => line.startsWith("*\t" + sha + ":" + ref + "\t"));
}

export function createGitHubIsolatedTransfer({ dataDir, destination } = {}) {
  const fixture = pinGitHubTransferFixture(destination);
  if (!isDeepStrictEqual(fixture, destination)) throw failure("github_transfer_destination");
  const remote = pathToFileURL(fixture.path).href;
  function currentDestination() {
    const pin = pinGitHubTransferFixture(fixture);
    if (!isDeepStrictEqual(pin, fixture)) throw failure("github_transfer_destination");
  }

  async function transfer({ repository, sha, ref, expectedSha, authorize, signal } = {}) {
    if (!repository || typeof repository.path !== "string" || typeof sha !== "string" || !shaPattern.test(sha) ||
        typeof ref !== "string" || !ref.startsWith(heads) || !githubPrBranchName(ref.slice(heads.length)) || expectedSha !== null ||
        typeof authorize !== "function" || (signal !== undefined && !(signal instanceof AbortSignal))) throw failure("github_transfer_scope");
    const scope = Object.freeze({ repository: Object.freeze({ ...repository }), destination: fixture, sha, ref, expectedSha });
    const currentSource = () => pinnedSource(scope.repository, dataDir);
    function guard() {
      if (signal?.aborted) throw failure("github_transfer_cancelled");
      let approved;
      try { approved = authorize(scope); } catch { throw failure("github_transfer_scope"); }
      if (approved instanceof Promise) void approved.catch(() => {});
      if (approved !== true) throw failure("github_transfer_scope");
      if (signal?.aborted) throw failure("github_transfer_cancelled");
      currentDestination();
    }

    guard();
    currentSource();
    if (fixture.root === scope.repository.path || fixture.root.startsWith(scope.repository.path + sep) ||
        scope.repository.path === fixture.path || scope.repository.path.startsWith(fixture.path + sep)) throw failure("github_transfer_scope");
    let prepared;
    let dispatched = false;
    try {
      prepared = await stageCommit(fixture.root, scope.repository, sha, currentSource);
      const { staging } = prepared;

      guard();
      let existing;
      try {
        if ((await run(fixture.path, ["rev-parse", "--is-bare-repository"])).toString() !== "true\n") throw failure("github_transfer_destination");
        currentDestination();
        existing = await lookup(staging, remote, ref);
      } catch { throw failure("github_transfer_destination"); }
      if (existing !== null) throw failure("github_transfer_conflict");
      guard();
      dispatched = true;
      const pushed = await run(staging, pushArgs(sha, ref, remote));
      currentDestination();
      if (!acknowledged(pushed, sha, ref) || await lookup(staging, remote, ref) !== sha) {
        throw failure("github_transfer_unknown");
      }
      guard();
      return { created: true, ref, sha };
    } catch (error) {
      if (dispatched) throw failure("github_transfer_unknown");
      if (error instanceof GitHubIsolatedTransferError) throw error;
      throw failure("github_transfer_source");
    } finally {
      prepared?.remove();
    }
  }

  return { transfer };
}

function runHttpsPush(launch, staging, args, credential, signal, guard) {
  return new Promise((resolve, reject) => {
    const child = launch(git, [...argumentsForGit, "--git-dir=" + staging, ...args], {
      cwd: staging, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"],
      env: { ...environment, GIT_ALLOW_PROTOCOL: "https", GIT_ASKPASS: "/usr/bin/false", SSH_ASKPASS: "/usr/bin/false", NETRC: "/dev/null" },
    });
    let failed = false;
    let force;
    let outputLength = 0;
    const output = [];
    function stop() {
      if (failed) return;
      failed = true;
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* Git already exited. */ }
      force = setTimeout(() => {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* The process group already exited. */ }
      }, 1000);
      force.unref();
    }
    const timeout = setTimeout(stop, 30_000);
    timeout.unref();
    const heartbeat = setInterval(() => {
      try { guard(); } catch { stop(); }
    }, 500);
    heartbeat.unref();
    const secret = Buffer.from(credential);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("error", stop);
    child.stdout.on("data", data => {
      outputLength += data.length;
      if (outputLength > smallOutput) stop();
      else output.push(data);
    });
    child.stderr.resume();
    child.on("close", code => {
      clearTimeout(timeout);
      clearTimeout(force);
      clearInterval(heartbeat);
      signal?.removeEventListener("abort", stop);
      secret.fill(0);
      if (code === 0 && !failed) resolve(Buffer.concat(output));
      else reject(failure("github_transfer_unknown"));
    });
    const channel = child.stdio[githubCredentialFd];
    channel.on("error", () => { secret.fill(0); stop(); });
    if (signal?.aborted) {
      secret.fill(0);
      channel.end();
      stop();
    } else channel.end(secret, () => secret.fill(0));
  });
}

// Use with the verified, single-repository installation credential from the App broker.
export function createGitHubHttpsTransfer({ dataDir, launch = spawn, now = Date.now } = {}) {
  return async function transfer({ owner, repo, repository, repositoryId, sha, ref, credential, authorize, verifyBeforePush, begin, signal } = {}) {
    if (!repository || typeof repository.path !== "string" || !Number.isSafeInteger(repositoryId) || repositoryId < 1 ||
        typeof sha !== "string" || !shaPattern.test(sha) || typeof ref !== "string" || !ref.startsWith(heads) ||
        !githubPrBranchName(ref.slice(heads.length)) || typeof authorize !== "function" || typeof verifyBeforePush !== "function" || typeof begin !== "function" ||
        (signal !== undefined && !(signal instanceof AbortSignal)) || credential?.scope?.owner !== owner ||
        credential.scope.repo !== repo || credential.scope.repositoryId !== repositoryId ||
        credential.permissions?.contents !== "write" || credential.actor?.type !== "github-app" ||
        typeof credential.token !== "string" || !/^ghs_[A-Za-z0-9_.-]{16,4096}$/.test(credential.token)) throw failure("github_transfer_scope");
    let credentialArgs;
    try { credentialArgs = gitCredentialArguments(owner, repo); } catch { throw failure("github_transfer_scope"); }

    function guard() {
      if (signal?.aborted) throw failure("github_transfer_cancelled");
      let allowed;
      try { allowed = authorize(); } catch { throw failure("github_transfer_scope"); }
      if (allowed instanceof Promise) void allowed.catch(() => {});
      if (allowed !== true || !Number.isSafeInteger(credential.expiresAt) || credential.expiresAt - now() < 60_000 ||
          (credential.isCurrent && credential.isCurrent() !== true)) throw failure("github_transfer_scope");
    }

    guard();
    const privateRoot = privateDataDir(dataDir);
    const currentSource = () => pinnedSource(repository, privateRoot);
    if (privateRoot === repository.path || privateRoot.startsWith(repository.path + sep)) throw failure("github_transfer_scope");
    currentSource();
    const prepared = await stageCommit(privateRoot, repository, sha, currentSource);
    try {
      const options = (await run(prepared.staging, ["help", "--config"], { maxBuffer: 100_000 })).toString().split("\n");
      if (!options.includes("http.proactiveAuth") || !options.includes("http.maxRetries")) throw failure("github_transfer_destination");
      const remote = "https://x-access-token@github.com/" + owner + "/" + repo + ".git";
      const args = [...credentialArgs, "-c", "http.emptyAuth=false", "-c", "http.proactiveAuth=basic", "-c", "http.maxRetries=0", ...pushArgs(sha, ref, remote)];
      if (await verifyBeforePush() !== true) throw failure("github_transfer_destination");
      currentSource();
      guard();
      const dispatched = begin();
      if (dispatched instanceof Promise) void dispatched.catch(() => {});
      if (dispatched !== true) throw failure("github_transfer_scope");
      try {
        guard();
        const output = await runHttpsPush(launch, prepared.staging, args, credential.token, signal, guard);
        if (!acknowledged(output, sha, ref)) throw failure("github_transfer_unknown");
        guard();
        return { created: true, sha, ref };
      } catch { throw failure("github_transfer_unknown"); }
    } finally {
      prepared.remove();
    }
  };
}
