import { execFile } from "node:child_process";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { CalendarError, createCalendarReader, loadCalendarClient, readGoogleDesignation } from "../src/calendar.js";

const exec = promisify(execFile);
const reader = createCalendarReader();
const command = process.argv[2] ?? "status";

try {
  if (command === "status") {
    const { status } = reader.status();
    if (status !== "connected") throw new CalendarError(status);
    console.log("The local Calendar reader has a configured read-only connection.");
  } else if (command === "disconnect" && stdin.isTTY) {
    const input = createInterface({ input: stdin, output: stdout });
    let confirmed;
    try {
      confirmed = (await input.question("Remove the Personal Agent’s saved Google Calendar authorization? [y/N] ")).trim().toLowerCase() === "y";
    } finally { input.close(); }
    if (confirmed) {
      reader.disconnect();
      console.log("Removed the local Calendar connection. Manage the Google-side authorization in your Google Account.");
    }
  } else if (command === "login" && stdin.isTTY) {
    if (!readGoogleDesignation()) throw new CalendarError("calendar_designation");
    const input = createInterface({ input: stdin, output: stdout });
    let path;
    let calendarId;
    let standardTier;
    try {
      path = (await input.question("Path to the private Google Desktop OAuth client JSON file: ")).trim();
      calendarId = (await input.question("Exact owned calendar ID or primary: ")).trim();
      standardTier = (await input.question("Does the Google Cloud project use Google Workspace API Standard Tier? [y/N] ")).trim().toLowerCase() === "y";
    } finally { input.close(); }
    const client = loadCalendarClient(path);
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.once("SIGINT", cancel);
    try {
      await reader.login({
        ...client, calendarId, standardTier, requireDesignation: true, signal: stop.signal,
        async openBrowser(url) {
          await exec("/usr/bin/open", [url], { timeout: 10_000 });
          console.log("Choose the Google account that owns this calendar and review the read-only scope.");
        },
      });
      console.log("Saved a local read-only Google Calendar connection.");
    } finally { process.off("SIGINT", cancel); }
  } else {
    console.error("Use calendar-account.mjs status, or run login or disconnect in a Mac terminal.");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof CalendarError ? error.message : "The local Calendar connection operation did not finish.");
  process.exitCode = 1;
}
