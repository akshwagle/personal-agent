// Two simulated devices (Mac and phone) joined by a real relay with real sealing, for the connection tests.
import { DatabaseSync } from "node:sqlite";
import { createPairingOffer, parsePairingUri } from "../../src/pairing.js";
import { deriveKey, generateIdentity } from "../../src/e2e.js";
import { createRelay } from "../../src/relay.js";
import { createPhoneEnd, createRelayLink } from "../../src/relay-client.js";
import { createKillSwitch } from "../../src/permissions.js";
import { createBroker } from "../../src/connection-broker.js";
import { createConnectionStore } from "../../src/connection-store.js";
import { createConnectionSync } from "../../src/connection-sync.js";

export const memory = () => { const map = new Map(); return { get: name => map.get(name), set: (name, value) => map.set(name, value) }; };
export const FIXTURE_TOKEN = "sk-FIXTURETOKEN0123456789abcdefXYZ";
let tick = 0;
const clock = () => `2026-12-14T00:${String(Math.floor(tick / 60)).padStart(2, "0")}:${String(tick++ % 60).padStart(2, "0")}.000Z`;
export const adapter = (id, home) => ({ id, home, available: () => true,
  secretInMemory: FIXTURE_TOKEN,
  async connect() { return { status: "connected", tokenRef: "mcp-mcp-fixture-com" }; },
  async listTools() { return []; }, async call() { return { ok: true, text: "" }; } });

export async function setup(t, { macAdapters = null, phoneAdapters = null, allowed = [] } = {}) {
  const server = await createRelay().listen(0);
  t.after(() => server.close());
  const relayUrl = `http://127.0.0.1:${server.address().port}`;
  const laptop = generateIdentity(); const phone = generateIdentity();
  const scanned = parsePairingUri(createPairingOffer({ relayUrl, publicKey: laptop.publicKey }).uri);
  const laptopKey = deriveKey(laptop.privateKey, phone.publicKey, scanned.pairId);
  const phoneKey = deriveKey(phone.privateKey, scanned.publicKey, scanned.pairId);
  const common = { relayUrl: scanned.relayUrl, pairId: scanned.pairId, token: scanned.token };
  const macDb = new DatabaseSync(":memory:"); const phoneDb = new DatabaseSync(":memory:");
  const audit = { lines: [], append(entry) { this.lines.push(entry); } };
  const mac = createBroker({ store: createConnectionStore(macDb), device: "mac", adapters: macAdapters ?? [adapter("official-mcp", "mac")], allowed: () => allowed, now: clock, audit });
  const phoneBroker = createBroker({ store: createConnectionStore(phoneDb), device: "phone", adapters: phoneAdapters ?? [adapter("android-native", "phone")], allowed: () => allowed, now: clock });
  const macSync = createConnectionSync({ broker: mac, device: "mac" });
  const link = createRelayLink({ ...common, key: laptopKey, state: memory(), kill: createKillSwitch(), audit,
    handleCommand: async () => ({ state: "completed", text: "" }), handleConnections: records => macSync.receive(records) });
  const phoneState = memory();
  const end = createPhoneEnd({ ...common, key: phoneKey, state: phoneState });
  const seen = [];
  const phoneSync = createConnectionSync({ broker: phoneBroker, device: "phone", send: async records => {
    await end.sendConnections(`sync-${seen.length + 1}`, records);
    await link.poll();
    const replies = await end.replies();
    seen.push(...replies);
    return replies.find(item => item.type === "result")?.records ?? [];
  } });
  const raw = async direction => (await (await fetch(`${relayUrl}/v1/m/${scanned.pairId}/${direction}?after=0`, { headers: { authorization: `Bearer ${scanned.token}` } })).json()).messages;
  return { mac, phoneBroker, phoneSync, macSync, link, end, seen, raw, macDb, phoneDb, audit, common, laptopKey, phoneKey, phoneState };
}

