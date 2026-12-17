import { homedir } from "node:os";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createGitHubAppAccount, createGitHubChecksAppAccount, createGitHubDescriptionAppAccount, createGitHubIssueAppAccount, createGitHubMergeAppAccount, createGitHubPullRequestAppAccount,
  createGitHubReleaseAppAccount, GitHubAppAccountError } from "../src/github-app-account.js";
import { GitHubAppCredentialError } from "../src/github-app-credential.js";

const args = process.argv.slice(2);
const profiles = new Map([
  ["--issues", { create: createGitHubIssueAppAccount, name: "GitHub issue-comment App", scope: "Issues write and Metadata read",
    installation: "this issue-comment installation and save its App key", remove: "revoke" }],
  ["--pull-requests", { create: createGitHubPullRequestAppAccount, name: "GitHub pull request App",
    scope: "Pull requests write, Contents read, and Metadata read",
    installation: "this pull request installation and save its App key", remove: "disconnect" }],
  ["--pr-checks", { create: createGitHubChecksAppAccount, name: "GitHub PR checks App",
    scope: "Checks, Commit statuses, Pull requests, and Metadata read",
    installation: "this read-only PR checks installation and save its App key", remove: "disconnect" }],
  ["--pr-merge-check", { create: createGitHubMergeAppAccount, name: "GitHub PR merge-check App",
    scope: "Contents, Pull requests, and Metadata read",
    installation: "this read-only merge-check installation and save its App key", remove: "disconnect" }],
  ["--draft-release", { create: createGitHubReleaseAppAccount, name: "GitHub Draft Release App", scope: "Contents write and Metadata read",
    installation: "this draft-release installation and save its App key", remove: "disconnect" }],
  ["--repository-description", { create: createGitHubDescriptionAppAccount, name: "GitHub Repository Description App",
    scope: "Administration write and Metadata read. The worker sends only the reviewed description field",
    installation: "this repository settings installation and save its App key", remove: "disconnect" }],
]);
const selected = profiles.get(args[0]);
const profile = selected ?? { create: createGitHubAppAccount, name: "GitHub App", scope: "Contents write and Metadata read",
  installation: "this installation and save the App key", remove: "revoke" };
const account = profile.create();
const [action = "status", ...extra] = selected ? args.slice(1) : args;

async function questions(prompts, signal, stop, output = stdout) {
  const terminal = createInterface({ input: stdin, output, terminal: true, historySize: 0 });
  terminal.on("SIGINT", stop);
  try {
    const answers = [];
    for (const prompt of prompts) answers.push((await terminal.question(prompt, { signal })).trim());
    return answers;
  } finally { terminal.close(); }
}

async function askPemPath(signal, stop) {
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  stdout.write("Absolute path to the downloaded 0600 App key file (hidden input): ");
  try {
    const [path] = await questions([""], signal, stop, muted);
    return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  } finally { stdout.write("\n"); }
}

function numericId(value) {
  if (!/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) throw new GitHubAppAccountError("github_app_account_scope");
  return Number(value);
}

function describe({ appId, appSlug, installationId, owner, repo, repositoryId, accountId, accountType, visibility }) {
  console.log(`GitHub App ${appSlug} (App ID ${appId}, installation ID ${installationId})`);
  console.log(`${accountType} ${owner} (account ID ${accountId}) · ${repo} (repository ID ${repositoryId}, ${visibility})`);
  console.log(`Actor: GitHub App installation. Scope: ${profile.scope} for this repository.`);
}

async function connect(signal, stop) {
  const { status } = account.status();
  if (status !== "github_app_account_setup") throw new GitHubAppAccountError(status === "connected" ? "github_app_account_connected" : status);
  const [appId, appSlug, installationId, accountId, accountType, owner, repo, repositoryId, visibility] = await questions([
    "GitHub App numeric ID: ", "GitHub App slug: ", "GitHub App installation numeric ID: ", "Installation account numeric ID: ",
    "Installation account type [User/Organization]: ", "Repository owner login: ", "Repository name: ",
    "Repository numeric ID: ", "Repository visibility [public/private/internal]: ",
  ], signal, stop);
  const type = ["User", "Organization"].find(value => value.toLowerCase() === accountType.toLowerCase());
  const scope = { appId: numericId(appId), appSlug: appSlug.toLowerCase(), installationId: numericId(installationId),
    accountId: numericId(accountId), accountType: type, owner: owner.toLowerCase(), repo: repo.toLowerCase(),
    repositoryId: numericId(repositoryId), visibility: visibility.toLowerCase() };
  if (!type || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(scope.appSlug) || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(scope.owner) ||
      !/^[a-z0-9._-]{1,100}$/.test(scope.repo) || [".", ".."].includes(scope.repo) || scope.repo.endsWith(".git") ||
      !["public", "private", "internal"].includes(scope.visibility)) throw new GitHubAppAccountError("github_app_account_scope");
  const pemPath = await askPemPath(signal, stop);
  describe(scope);
  const [confirm] = await questions([
    `Authorize Personal Agent on this Mac to verify ${profile.installation} for this repository? [y/N] `,
  ], signal, stop);
  if (confirm.toLowerCase() !== "y") {
    console.log(`${profile.name} binding cancelled.`);
    return;
  }
  await account.connect({ ...scope, pemPath, approved: true, signal });
  console.log(`Saved the verified repository-scoped ${profile.name} binding on this Mac.`);
}

async function revoke(signal, stop) {
  const saved = account.status();
  if (saved.status !== "connected") throw new GitHubAppAccountError(saved.status);
  describe(saved);
  const [confirm] = await questions([`Remove this exact ${profile.name} binding from Personal Agent on this Mac? [y/N] `], signal, stop);
  if (confirm.toLowerCase() !== "y") return;
  if (!account.revoke(saved.bindingId)) throw new GitHubAppAccountError("github_app_account_scope");
  console.log(`Removed the local ${profile.name} binding. Manage the App installation and key in GitHub settings.`);
}

try {
  if (extra.length || !["status", "connect", profile.remove].includes(action) || (action !== "status" && (!stdin.isTTY || !stdout.isTTY))) {
    console.error("Use npm run github:app -- status|connect|revoke for branch publication, --issues status|connect|revoke for issue comments, " +
      "--pull-requests, --pr-checks, --pr-merge-check, --draft-release and --repository-description support status|connect|disconnect. " +
      "Account changes require an interactive Mac terminal.");
    process.exitCode = 2;
  } else if (action === "status") {
    const saved = account.status();
    if (saved.status !== "connected") throw new GitHubAppAccountError(saved.status);
    console.log(`A local ${profile.name} binding is saved.`);
    describe(saved);
  } else {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on("SIGINT", stop);
    try { await (action === "connect" ? connect : revoke)(controller.signal, stop); }
    finally { process.off("SIGINT", stop); }
  }
} catch (error) {
  if (error?.name === "AbortError") console.error("The GitHub App account operation stopped.");
  else console.error(error instanceof GitHubAppAccountError || error instanceof GitHubAppCredentialError ? error.message
    : "The local GitHub App account operation did not finish.");
  process.exitCode = 1;
}
