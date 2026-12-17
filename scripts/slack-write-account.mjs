import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createSlackWriter, SlackWriteError } from "../src/slack-writer.js";

const slack = createSlackWriter();
const [action = "status", bindingId, ...extra] = process.argv.slice(2);
const target = row => `${row.workspaceLabel} · ${row.userId} · ${row.bindingId}`;
const capability = row => ["Slack replies", ...(row.channelPost ? ["public-channel posts"] : []), ...(row.dm ? ["existing direct messages"] : [])].join(" · ");
const connectModes = {
  connect: {},
  "connect-channel-post": { channelPost: true },
  "connect-dm": { dm: true },
  "connect-channel-post-and-dm": { channelPost: true, dm: true },
};

async function ask(prompt, hidden = false) {
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const input = createInterface({ input: stdin, output: hidden ? muted : stdout, terminal: true, historySize: 0 });
  input.on("SIGINT", () => { input.close(); process.kill(process.pid, "SIGINT"); });
  try {
    if (hidden) stdout.write(prompt);
    return (await input.question(hidden ? "" : prompt)).trim();
  } finally {
    if (hidden) stdout.write("\n");
    input.close();
  }
}

try {
  if ((action === "status" || action === "list") && !bindingId) {
    const rows = slack.list();
    if (!rows.length) {
      console.log("No Slack reply connection is configured.");
      process.exitCode = 1;
    }
    for (const row of rows) console.log(`${capability(row)}: ${target(row)}`);
  } else if (Object.hasOwn(connectModes, action) && !bindingId && stdin.isTTY) {
    const mode = connectModes[action];
    const scopes = ["chat:write", ...(mode.channelPost ? ["channels:read"] : []), ...(mode.dm ? ["im:read"] : [])];
    console.log(`Install a separate Slack app in the intended workspace. Grant only these User Token Scopes: ${scopes.join(", ")}.`);
    const workspaceLabel = (await ask("Approved Slack workspace hostname: ")).toLowerCase();
    const token = await ask("User OAuth token (hidden): ", true);
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.once("SIGINT", cancel);
    try {
      const row = await slack.connect({ token, workspaceLabel, ...mode, signal: stop.signal });
      console.log(`Connected ${capability(row)} for ${target(row)}.`);
    } finally {
      process.off("SIGINT", cancel);
    }
  } else if (action === "disconnect" && bindingId && !extra.length && stdin.isTTY) {
    const row = slack.list().find(item => item.bindingId === bindingId);
    if (!row) throw new SlackWriteError("slack_write_scope");
    if ((await ask(`Remove the local connection for ${capability(row)} for ${target(row)}? [y/N] `)).toLowerCase() === "y") {
      if (!slack.disconnect(bindingId)) throw new SlackWriteError("slack_write_scope");
      console.log("Removed the local Slack write connection. You can revoke the app's grant in Slack.");
    }
  } else {
    console.error("Use slack-write-account.mjs status. In a Mac terminal use connect, connect-channel-post, connect-dm, connect-channel-post-and-dm, or disconnect <binding-id>.");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof SlackWriteError ? error.message : "The Slack reply connection operation did not finish.");
  process.exitCode = 1;
}
