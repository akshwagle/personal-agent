import { homedir } from "node:os";
import { join } from "node:path";
import { issueDashboardOwnerTicket, readDashboardOwnerCredentials } from "../src/dashboard-owner-session.js";
import { privateDataDir } from "../src/data-dir.js";
import { readInstalled } from "./agent-service.mjs";

try {
  if (process.argv.length !== 2 || !process.stdout.isTTY) throw new Error("interactive-terminal");
  const { AGENT_PORT, AGENT_DATA_DIR } = process.env;
  if (Boolean(AGENT_PORT) !== Boolean(AGENT_DATA_DIR)) throw new Error("mismatched-target");
  const installed = !AGENT_DATA_DIR && process.platform === "darwin" ?
    readInstalled(join(homedir(), "Library", "LaunchAgents", "local.personal-agent.worker.plist"))?.EnvironmentVariables : null;
  const port = Number(AGENT_PORT || installed?.AGENT_PORT || 4100);
  const dataDir = privateDataDir(AGENT_DATA_DIR || installed?.AGENT_DATA_DIR);
  const credentials = readDashboardOwnerCredentials({ dataDir });
  const origin = `http://127.0.0.1:${port}`;
  const ticket = issueDashboardOwnerTicket({ credentials, audience: "browser", origin, ttlMs: 60_000 });
  if (!ticket) throw new Error("ticket-unavailable");
  console.info(`Open ${origin}/ on this Mac and paste the following one-time ticket within 60 seconds.`);
  console.info(JSON.stringify(ticket));
} catch (error) {
  console.error(error.message === "interactive-terminal" ? "Run npm run dashboard:ticket in a local interactive terminal."
    : "Start the local Personal Agent worker with the matching browser port and data directory first.");
  process.exitCode = 1;
}
