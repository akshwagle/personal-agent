import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createGitHubReader, GitHubError } from "../src/github-connection.js";

const github = createGitHubReader();
const [action = "status", ...extra] = process.argv.slice(2);

async function questions(prompts) {
  const input = createInterface({ input: stdin, output: stdout });
  try {
    const values = [];
    for (const prompt of prompts) values.push((await input.question(prompt)).trim());
    return values;
  } finally { input.close(); }
}

async function askToken(signal) {
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const hidden = createInterface({ input: stdin, output: muted, terminal: true, historySize: 0 });
  hidden.on("SIGINT", () => { hidden.close(); process.kill(process.pid, "SIGINT"); });
  try {
    stdout.write("Fine-grained GitHub token (hidden): ");
    return (await hidden.question("", { signal })).trim();
  } finally {
    stdout.write("\n");
    hidden.close();
  }
}

try {
  if (extra.length || !["connect", "connect-all", "connect-reviews", "connect-all-reviews", "status", "disconnect"].includes(action)) {
    console.error("Use github-account.mjs connect, connect-all, connect-reviews, connect-all-reviews, status, or disconnect. Enter credentials only at the hidden prompt.");
    process.exitCode = 2;
  } else if (action === "status") {
    const saved = github.status();
    if (saved.status !== "connected") throw new GitHubError(saved.status);
    const scope = saved.allRepositories ? `repositories owned by ${saved.owner}` : `${saved.owner}/${saved.repo}`;
    console.log(`GitHub reader configured for ${saved.login} and ${scope}.`);
    if (saved.reviewsEnabled) console.log("Direct pull request review reads were authorized for this link.");
  } else if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error("Use an interactive Mac terminal to connect or disconnect GitHub.");
  } else if (action === "disconnect") {
    const [confirmed] = await questions(["Remove the saved GitHub authorization from Personal Agent? [y/N] "]);
    if (confirmed.toLowerCase() === "y") {
      github.disconnect();
      console.log("Removed the local GitHub token. Manage the token itself in GitHub settings.");
    }
  } else {
    const allRepositories = action === "connect-all" || action === "connect-all-reviews";
    const includeReviews = action === "connect-reviews" || action === "connect-all-reviews";
    const target = allRepositories ? "this resource owner and All repositories" : "only the selected repository";
    const permissions = includeReviews ? "Metadata, Issues, and Pull requests" : "Metadata and Issues";
    const [login, owner, ...scope] = await questions([
      "GitHub username for this connection: ", "Approved repository owner or organization: ",
      ...(allRepositories ? [] : ["Approved repository name: "]),
      `Confirm the ${includeReviews ? "new " : ""}GitHub token shows ${target} with only read access for ${permissions}. [y/N] `,
    ]);
    if (scope.at(-1).toLowerCase() !== "y") throw new GitHubError("github_scope");
    const repo = allRepositories ? undefined : scope[0];
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.once("SIGINT", cancel);
    try {
      await github.connect({ token: await askToken(stop.signal), login, owner, repo, allRepositories, includeReviews,
        reviewPermissionAttested: includeReviews, signal: stop.signal });
      console.log(`Saved the GitHub username and ${allRepositories ? "resource owner" : "repository"} binding locally.`);
    } finally { process.off("SIGINT", cancel); }
  }
} catch (error) {
  console.error(error instanceof GitHubError ? error.message : "The local GitHub account operation did not finish.");
  process.exitCode = 1;
}
