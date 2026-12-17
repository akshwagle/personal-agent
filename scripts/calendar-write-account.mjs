import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { CalendarError, loadCalendarClient } from "../src/calendar.js";
import { CalendarMcpAccountError, createCalendarMcpAccount } from "../src/calendar-mcp-account.js";

const exec = promisify(execFile);
const account = createCalendarMcpAccount();
const [action = "status", ...extra] = process.argv.slice(2);

async function questions(prompts) {
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const answers = [];
    for (const prompt of prompts) answers.push((await terminal.question(prompt)).trim());
    return answers;
  } finally {
    terminal.close();
  }
}

async function login() {
  const { status } = account.status();
  if (status !== "calendar_mcp_setup") throw new CalendarMcpAccountError(status === "connected" ? "calendar_mcp_connected" : status);
  const [path, agent, tier] = await questions([
    "Path to the private Google Desktop OAuth client JSON file: ",
    "Is this client marked for AI-powered agents with Calendar API and Calendar MCP API enabled? [y/N] ",
    "Is this Google Workspace API project on the Standard Tier? [y/N] ",
  ]);
  if (agent.toLowerCase() !== "y" || tier.toLowerCase() !== "y") throw new CalendarMcpAccountError("calendar_mcp_policy");
  const client = loadCalendarClient(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    await account.login({ ...client, agentEnabled: true, standardTier: true, signal: controller.signal,
      async openBrowser(url) {
        await exec("/usr/bin/open", [url], { timeout: 10_000 });
        console.log("Review the Calendar event and calendar-list permissions for the designated Google account in your browser.");
      } });
    console.log("Saved the separate Calendar create authorization for the verified primary calendar on this Mac.");
  } finally {
    process.off("SIGINT", cancel);
  }
}

try {
  if (!extra.length && action === "status") {
    const { status } = account.status();
    if (status !== "connected") throw new CalendarMcpAccountError(status);
    console.log("Local Calendar create authorization is saved. Google verifies it when an approved event runs.");
  } else if (!extra.length && stdin.isTTY && action === "login") {
    await login();
  } else if (!extra.length && stdin.isTTY && action === "disconnect") {
    const [confirm] = await questions(["Remove the saved Calendar create authorization from this Mac? [y/N] "]);
    if (confirm.toLowerCase() === "y") {
      account.disconnect();
      console.log("Local Calendar create authorization removed. Manage provider-side access in your Google Account.");
    }
  } else {
    console.error("Use node scripts/calendar-write-account.mjs status|login|disconnect. Login and disconnect require an interactive Mac terminal.");
    process.exitCode = 2;
  }
} catch (error) {
  const failure = error instanceof CalendarError ? new CalendarMcpAccountError("calendar_mcp_policy") : error;
  console.error(failure instanceof CalendarMcpAccountError ? failure.message : "The local Calendar account operation did not finish.");
  process.exitCode = 1;
}
