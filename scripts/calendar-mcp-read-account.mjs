import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { CalendarError, loadCalendarClient } from "../src/calendar.js";
import { createCalendarMcpReadAccount } from "../src/calendar-mcp-account.js";

const exec = promisify(execFile);
const account = createCalendarMcpReadAccount();
const [command = "status", ...extra] = process.argv.slice(2);

async function run() {
  if (extra.length || !["status", "login", "disconnect"].includes(command) || (command !== "status" && !stdin.isTTY)) {
    console.error("Use npm run calendar:mcp-read-account -- status|login|disconnect. Login and disconnect require an interactive Mac terminal.");
    process.exitCode = 2;
    return;
  }
  const { status } = account.status();
  if (command === "status") {
    if (status !== "connected") throw new CalendarError(status);
    console.log("Calendar MCP read authorization is saved locally. Google verifies it during an approved read.");
    return;
  }
  if (command === "login" && status !== "calendar_setup") throw new CalendarError(status === "connected" ? "calendar_connected" : status);
  const terminal = createInterface({ input: stdin, output: stdout });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    if (command === "disconnect") {
      const confirm = await terminal.question("Remove the saved Calendar MCP read authorization from this Mac? [y/N] ", { signal: controller.signal });
      if (confirm.trim().toLowerCase() === "y") {
        account.disconnect();
        console.log("Local Calendar MCP read authorization removed. Manage provider access in your Google Account.");
      }
      return;
    }
    const signal = controller.signal;
    const path = (await terminal.question("Path to the private Google Desktop OAuth client JSON file: ", { signal })).trim();
    const agent = await terminal.question("Is this client enabled for AI agents with Calendar and Calendar MCP APIs at Standard Tier? [y/N] ", { signal });
    if (agent.trim().toLowerCase() !== "y") throw new CalendarError("calendar_policy");
    const client = loadCalendarClient(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
    await account.login({ ...client, signal, agentEnabled: true, standardTier: true, async openBrowser(url) {
      await exec("/usr/bin/open", [url], { timeout: 10_000, signal });
      console.log("Review read-only permission for Calendar events and calendar-list metadata in Google.");
    } });
    console.log("Saved Calendar MCP read authorization for the verified primary calendar.");
  } finally {
    terminal.close();
    process.off("SIGINT", cancel);
  }
}

try { await run(); }
catch (error) {
  console.error(error instanceof CalendarError && error.code !== "calendar_setup" ? error.message
    : error.code === "calendar_setup" ? "Link Calendar MCP reads with npm run calendar:mcp-read-account -- login."
      : "The local Calendar MCP account operation did not finish.");
  process.exitCode = 1;
}
