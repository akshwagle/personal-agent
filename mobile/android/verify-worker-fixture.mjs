// Isolated Mac side for a fixture Android build: a synthetic store and worker, the loopback mobile gateway, the
// development signal server behind TLS on localhost, and the real pairing service and direct link. Nothing real is
// read: secrets stay in memory. Run with NODE_EXTRA_CA_CERTS=<fixture>/ca.pem so the Mac side trusts the proxy.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect } from "node:net";
import { isAbsolute, join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { startSignalDev } from "../../scripts/signal-dev.mjs";
import { createLinkPairing } from "../../src/link-pairing.js";
import { createMobileServer } from "../../src/mobile-server.js";
import { createAgentServer } from "../../src/server.js";
import { createStore } from "../../src/store.js";
import { createWorker } from "../../src/worker.js";

const [, , requestedDirectory, requestedPort = "19443"] = process.argv;
const port = Number(requestedPort);
if (!requestedDirectory || !isAbsolute(requestedDirectory) || !Number.isSafeInteger(port) || port < 1024 || port > 65_535) {
  throw new Error("Use a private absolute fixture directory and an unprivileged TLS port.");
}
const directory = realpathSync(requestedDirectory);
const info = statSync(directory);
if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) throw new Error("Use an owner-only fixture directory.");
if (["agent.sqlite", "pair-uri", "desktop"].some(name => existsSync(join(directory, name)))) throw new Error("Use a fresh fixture directory.");
const origin = "https://appassets.androidplatform.net";
const store = createStore(join(directory, "agent.sqlite"));
const worker = createWorker(store, async () => "Synthetic draft for the Android fixture.", { dataDir: directory });

let handle;
const gateway = createHttpServer((request, response) => handle(request, response));
gateway.listen(0, "127.0.0.1");
await once(gateway, "listening");
const mobilePort = gateway.address().port;
[handle] = createMobileServer({ store, worker, origin, port: mobilePort }).listeners("request");
const desktop = createAgentServer({ store, worker, dataDir: directory });
desktop.listen(0, "127.0.0.1");
await once(desktop, "listening");

const ownerKey = randomBytes(32).toString("base64url");
const signal = await startSignalDev({ port: 0, ownerKey });
const proxy = createTlsServer({ key: readFileSync(join(directory, "server.key")), cert: readFileSync(join(directory, "server.pem")) }, socket => {
  const upstream = connect(signal.port, "127.0.0.1");
  socket.on("error", () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
  socket.pipe(upstream).pipe(socket);
});
proxy.listen(port, "127.0.0.1");
await once(proxy, "listening");

const secrets = new Map([["relay-owner-key", ownerKey]]);
const settings = new Map();
const pairing = createLinkPairing({
  secrets: { get: async name => secrets.get(name) ?? null, set: async (name, value) => void secrets.set(name, value), remove: async name => void secrets.delete(name) },
  settings: { get: name => settings.get(name) ?? null, set: (name, value) => void settings.set(name, value) },
  gateway: () => ({ port: mobilePort, origin }), deviceCode: () => store.mobile.createPairing().code, iceServers: async () => [],
  log: line => console.log("link: " + line),
});
const { uri } = await pairing.begin(`https://localhost:${port}`);
writeFileSync(join(directory, "pair-uri"), uri, { mode: 0o600, flag: "wx" });
writeFileSync(join(directory, "desktop"), String(desktop.address().port), { mode: 0o600, flag: "wx" });
console.log("Isolated Android link worker ready.");

const timer = setInterval(() => { void worker.tick(); }, 250);
process.on("SIGUSR1", () => {
  for (const device of store.mobile.devices().filter(item => !item.revoked)) store.mobile.revoke(device.id);
});
for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => {
  clearInterval(timer);
  for (const server of [proxy, gateway, desktop]) server.close();
  void pairing.stop().then(() => signal.close()).finally(async () => {
    (await import("node-datachannel")).default.cleanup();
    process.exit(0);
  });
});
