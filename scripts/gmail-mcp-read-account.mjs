import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { CalendarError, loadCalendarClient } from "../src/calendar.js";
import { createGmailMcpReadAccount, GmailMcpReadAccountError } from "../src/gmail-mcp-read-account.js";

const exec = promisify(execFile);
const account = createGmailMcpReadAccount();
const [command = "status", ...extra] = process.argv.slice(2);

async function run() {
  if (extra.length || !["status", "login", "disconnect"].includes(command) || (command !== "status" && !stdin.isTTY)) {
    console.error("Use npm run gmail:mcp-read-account -- status|login|disconnect. Login and disconnect require an interactive Mac terminal.");
    process.exitCode = 2;
    return;
  }
  if (command !== "disconnect") {
    const { status } = account.status();
    if (command === "status" && status === "connected") {
      console.log("Gmail MCP read authorization is saved locally. Google verifies it during an approved read.");
      return;
    }
    if (command !== "login" || status !== "google_gmail_mcp_setup") {
      throw new GmailMcpReadAccountError(status === "connected" ? "connected" : status.slice("google_gmail_mcp_".length));
    }
  }
  const terminal = createInterface({ input: stdin, output: stdout });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  terminal.once("SIGINT", cancel);
  const signal = controller.signal;
  try {
    if (command === "disconnect") {
      const confirm = await terminal.question("Remove Gmail MCP read authorization from this Mac? [y/N] ", { signal });
      if (confirm.trim().toLowerCase() === "y") {
        account.disconnect();
        console.log("Local Gmail MCP read authorization removed. Manage provider access in your Google Account.");
      }
      return;
    }
    const path = (await terminal.question("Path to the private Google Desktop OAuth client JSON for Gmail MCP reads: ", { signal })).trim();
    const agent = await terminal.question("Is this client enabled for AI agents with Gmail and Gmail MCP APIs at Standard Tier? [y/N] ", { signal });
    if (agent.trim().toLowerCase() !== "y") throw new GmailMcpReadAccountError("policy");
    const client = loadCalendarClient(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
    await account.login({ ...client, signal, agentEnabled: true, standardTier: true, async openBrowser(url) {
      await exec("/usr/bin/open", [url], { timeout: 10_000, signal });
      console.log("Review the read-only Gmail permissions for your designated account in Google.");
    } });
    console.log("Saved Gmail MCP read authorization for the verified account.");
  } finally {
    terminal.close();
    process.off("SIGINT", cancel);
  }
}

try { await run(); }
catch (error) {
  const failure = error instanceof CalendarError ? new GmailMcpReadAccountError("policy") : error;
  console.error(failure instanceof GmailMcpReadAccountError ? failure.message : error?.name === "AbortError"
    ? "The Gmail MCP read operation stopped." : "The local Gmail MCP read account operation did not finish.");
  process.exitCode = 1;
}
