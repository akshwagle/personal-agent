import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { createGoogleConnections, GoogleConnectionError, googleServices, loadGoogleClient } from "../src/google-connections.js";
import { CalendarError, createCalendarReader, readGoogleDesignation } from "../src/calendar.js";

const exec = promisify(execFile);
const [service, action = "status"] = process.argv.slice(2);
const google = createGoogleConnections();

async function questions(prompts) {
  const input = createInterface({ input: stdin, output: stdout });
  try {
    const values = [];
    for (const prompt of prompts) values.push((await input.question(prompt)).trim());
    return values;
  } finally { input.close(); }
}

const names = { gmail: "Gmail", contacts: "Google Contacts", calendar: "Google Calendar", drive: "Google Drive" };

async function linkServices(requested) {
  if (!readGoogleDesignation()) throw new CalendarError("calendar_designation");
  const calendar = createCalendarReader();
  const required = requested.filter(id => (id === "calendar" ? calendar.status() : google.status(id)).status !== "connected");
  if (!required.length) {
    console.log("The requested Google services are already linked on this Mac.");
    return;
  }
  const [path, tier, calendarChoice] = await questions([
    "Path to the private Google Desktop OAuth client JSON file: ",
    "Does this project use Google Workspace API Standard Tier? [y/N] ",
    ...(required.includes("calendar") ? ["Owned calendar ID [primary]: "] : []),
  ]);
  if (tier.toLowerCase() !== "y") throw new GoogleConnectionError("google_policy");
  const client = loadGoogleClient(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.once("SIGINT", cancel);
  try {
    for (const id of required) {
      const config = { ...client, standardTier: true, signal: stop.signal,
        async openBrowser(url) {
          await exec("/usr/bin/open", [url], { timeout: 10_000 });
          console.log(`Review the ${names[id]} read permission in your browser.`);
        } };
      if (id === "calendar") {
        await calendar.login({ ...config, calendarId: calendarChoice || "primary", requireDesignation: true });
      } else {
        await google.login({ ...config, service: id });
      }
      console.log(`Linked ${names[id]} on this Mac.`);
    }
  } finally { process.off("SIGINT", cancel); }
}

try {
  if (service === "designate" && stdin.isTTY) {
    const [email] = await questions(["Google account email to bind to these services: "]);
    google.designate(email);
    console.log("Saved the designated Google account locally.");
  } else if (service === "link-all" && stdin.isTTY) {
    await linkServices(["gmail", "contacts", "calendar", "drive"]);
  } else if (googleServices.includes(service) && action === "status") {
    const { status } = google.status(service);
    if (status !== "connected") throw new GoogleConnectionError(status);
    console.log("A local read-only Google connection is configured for this service.");
  } else if (googleServices.includes(service) && stdin.isTTY && action === "login") {
    await linkServices([service]);
  } else if (googleServices.includes(service) && stdin.isTTY && action === "disconnect") {
    const [confirmed] = await questions(["Remove this saved Google service authorization from the Personal Agent? [y/N] "]);
    if (confirmed.toLowerCase() === "y") {
      google.disconnect(service);
      console.log("Removed the local connection. Manage the Google-side authorization in your Google Account.");
    }
  } else {
    console.error("Use google-account.mjs designate, link-all, or gmail|contacts|drive status|login|disconnect.");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof GoogleConnectionError || error instanceof CalendarError ? error.message : "The local Google account operation did not finish.");
  process.exitCode = 1;
}
