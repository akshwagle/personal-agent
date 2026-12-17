import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createSlackReader, SlackError } from "../src/slack-connection.js";

const slack = createSlackReader();
const action = process.argv[2] ?? "status";
const requestedBinding = process.argv[3];

function target({ workspaceLabel, teamId, channelName, channelId, allChannels }) {
  return allChannels ? `${workspaceLabel} / public and accessible private channels (${teamId})`
    : `${workspaceLabel ?? teamId} / #${channelName} (${teamId}, ${channelId})`;
}

async function askToken(signal, workspace) {
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const hidden = createInterface({ input: stdin, output: muted, terminal: true, historySize: 0 });
  hidden.on("SIGINT", () => { hidden.close(); process.kill(process.pid, "SIGINT"); });
  try {
    stdout.write((workspace ? "User OAuth Token" : "Bot User OAuth Token") + " (hidden): ");
    return (await hidden.question("", { signal })).trim();
  } finally {
    stdout.write("\n");
    hidden.close();
  }
}

try {
  if (action === "status" || action === "list") {
    const rows = requestedBinding ? [slack.status(requestedBinding)] : slack.list();
    if (!rows.length || rows[0].status !== "connected") throw new SlackError(rows[0]?.status ?? slack.status().status);
    for (const row of rows) console.log(`Slack read-only link: ${target(row)} · ${row.bindingId}`);
  } else if (action === "disconnect" && stdin.isTTY) {
    const input = createInterface({ input: stdin, output: stdout });
    try {
      const rows = slack.list();
      let selected = requestedBinding ? rows.find(({ bindingId }) => bindingId === requestedBinding) : rows[0];
      if (!requestedBinding && rows.length > 1) {
        for (const [index, row] of rows.entries()) console.log(`${index + 1}. ${target(row)}`);
        const choice = (await input.question("Choose the Slack connection number to remove: ")).trim();
        selected = /^[1-9]\d*$/.test(choice) ? rows[Number(choice) - 1] : null;
      }
      if (!selected) throw new SlackError("slack_select");
      const reply = await input.question(`Remove the local authorization for ${target(selected)}? [y/N] `);
      if (reply.trim().toLowerCase() === "y") {
        if (!slack.disconnect(selected.bindingId)) throw new SlackError("slack_select");
        console.log("Removed the local Slack token. Manage the Slack app’s installation and access in Slack.");
      }
    } finally {
      input.close();
    }
  } else if (["connect", "connect-workspace"].includes(action) && stdin.isTTY) {
    const workspace = action === "connect-workspace";
    const input = createInterface({ input: stdin, output: stdout });
    let teamId;
    let channelId;
    let workspaceLabel;
    try {
      if (!workspace) teamId = (await input.question("Approved Slack workspace ID: ")).trim();
      workspaceLabel = (await input.question(workspace ? "Approved Slack workspace hostname: " : "Expected Slack workspace hostname (optional): ")).trim().toLowerCase();
      if (!workspace) channelId = (await input.question("Approved public channel ID: ")).trim();
    } finally {
      input.close();
    }
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.once("SIGINT", cancel);
    try {
      const token = await askToken(stop.signal, workspace);
      const authorized = { token, teamId, workspaceLabel: workspaceLabel || undefined, signal: stop.signal };
      const connected = workspace ? await slack.connectWorkspace(authorized) : await slack.connect({ ...authorized, channelId });
      console.log(`Saved the local read-only Slack link for ${target(connected)}.`);
    } finally {
      process.off("SIGINT", cancel);
    }
  } else {
    console.error("Use slack-account.mjs status [binding ID]. In an interactive Mac terminal use connect-workspace, connect, or disconnect [binding ID].");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof SlackError ? error.message : "The local Slack connection operation did not finish.");
  process.exitCode = 1;
}
