import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { CalendarError, loadCalendarClient } from "../src/calendar.js";
import { createDriveBlobAccount, createDriveMcpAccount, DriveMcpAccountError } from "../src/drive-mcp-account.js";

const exec = promisify(execFile);
const args = process.argv.slice(2);
const textFile = args[0] === "--text";
const account = textFile ? createDriveBlobAccount() : createDriveMcpAccount();
const [action = "status", ...extra] = textFile ? args.slice(1) : args;
const target = textFile ? "text file" : "folder";
const failure = code => new DriveMcpAccountError(code, textFile);

async function questions(prompts) {
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const answers = [];
    for (const prompt of prompts) answers.push((await terminal.question(prompt)).trim());
    return answers;
  } finally { terminal.close(); }
}

async function login() {
  const { status } = account.status();
  if (status !== "drive_mcp_setup") throw failure(status === "connected" ? "drive_mcp_connected" : status);
  const [path, agent, tier] = await questions([
    "Path to the private Google Desktop OAuth client JSON file: ",
    "Is this client marked for AI-powered agents with Drive API, Drive MCP API and Google Picker API enabled? [y/N] ",
    "Is this Google Workspace API project on the Standard Tier? [y/N] ",
  ]);
  if (agent.toLowerCase() !== "y" || tier.toLowerCase() !== "y") throw failure("drive_mcp_policy");
  const client = loadCalendarClient(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    await account.login({ ...client, agentEnabled: true, standardTier: true, signal: controller.signal,
      async openBrowser(url) {
        await exec("/usr/bin/open", [url], { timeout: 10_000 });
        console.log(`Review the Drive file permission in your browser and pick one existing My Drive ${target} you own.`);
      } });
    console.log(`Saved the separate authorization for one selected Drive ${textFile ? "text file" : "parent"} on this Mac.`);
  } finally { process.off("SIGINT", cancel); }
}

try {
  if (!extra.length && action === "status") {
    const { status } = account.status();
    if (status !== "connected") throw failure(status);
    console.log(`Local Drive ${target} authorization is saved. Google verifies it when an approved ${target} request runs.`);
  } else if (!extra.length && stdin.isTTY && action === "login") {
    await login();
  } else if (!extra.length && stdin.isTTY && action === "disconnect") {
    const [confirm] = await questions([`Remove the saved Drive ${target} authorization from this Mac? [y/N] `]);
    if (confirm.toLowerCase() === "y") {
      account.disconnect();
      console.log(`Local Drive ${target} authorization removed. Manage provider-side access in your Google Account.`);
    }
  } else {
    console.error("Use node scripts/drive-write-account.mjs [--text] status|login|disconnect. Login and disconnect require an interactive Mac terminal.");
    process.exitCode = 2;
  }
} catch (error) {
  const reason = error instanceof CalendarError ? failure("drive_mcp_policy") : error;
  console.error(reason instanceof DriveMcpAccountError ? reason.message : `The local Drive ${target} account operation did not finish.`);
  process.exitCode = 1;
}
