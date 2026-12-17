// For a hosted mailbox, point --data-dir at a persistent owner-only volume.
import { homedir } from "node:os";
import { join } from "node:path";
import { privateDataDir } from "../src/data-dir.js";
import { createRelay } from "../src/relay.js";

const arg = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? process.argv[index + 1] : fallback; };
process.umask(0o077);
const directory = privateDataDir(arg("data-dir", process.env.AGENT_RELAY_DATA_DIR || join(homedir(), ".personal-agent-relay")));
const server = await createRelay({ filename: join(directory, "mailbox.sqlite") })
  .listen(Number(arg("port", process.env.PORT ?? 8787)), arg("host", process.env.HOST ?? "127.0.0.1"));
console.log(`Relay listening on ${server.address().address}:${server.address().port}. It stores encrypted messages only.`);
