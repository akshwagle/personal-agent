import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import { startSignalDev } from "../scripts/signal-dev.mjs";
import { createServiceOAuth } from "../src/service-oauth.js";
import { createMcpClient } from "../src/mcp-client.js";
import { createOfficialMcp } from "../src/adapters/official-mcp.js";
import { createRemoteReturn } from "../src/oauth-remote.js";
import { connectionLabel } from "../src/connection-record.js";
import { startFixtureMcp } from "./fixtures/mcp-server.js";
import { setup } from "./fixtures/two-devices.js";

process.env.AGENT_ALLOW_LOOPBACK_SIGNIN = "1"; // the fixture service listens on loopback http
const PAIR = "p".repeat(22);
const TOKEN = "t".repeat(32);
const waitFor = async (check, tries = 100) => { for (let i = 0; i < tries; i += 1) { if (await check()) return true; await new Promise(r => setTimeout(r, 20)); } return false; };
const follow = async url => { const step = await fetch(url, { redirect: "manual" }); await fetch(step.headers.get("location")); };

async function world(t) {
  const fixture = await startFixtureMcp(); t.after(() => fixture.close());
  const signal = await startSignalDev({ port: 0 }); t.after(() => signal.close());
  const room = new WebSocket(`${signal.url.replace(/^http/, "ws")}/v1/room/${PAIR}?side=mac`, { headers: { authorization: `Bearer ${TOKEN}` } });
  await new Promise((resolve, reject) => { room.on("open", resolve); room.on("error", reject); }); t.after(() => room.close());
  const map = new Map();
  const secrets = { get: async n => map.get(n) ?? null, set: async (n, v) => { map.set(n, v); }, remove: async n => { map.delete(n); } };
  const oauth = createServiceOAuth({ fetch, loopbackHttp: true, openUrl: follow, secrets });
  const client = createMcpClient({ fetch, getToken: endpoint => oauth.token(endpoint) });
  const directory = { entries: [{ key: "fixture", names: ["fixture"], title: "Fixture", publisher: "Fixture Inc", endpoint: fixture.url, sourceUrl: "https://example.test/docs" }] };
  const devices = await setup(t, { macAdapters: [createOfficialMcp({ oauth, client, directory })] });
  const remote = createRemoteReturn({ credentials: () => ({ signalUrl: signal.url, pairId: PAIR, token: TOKEN }), fetch, pollMs: 10 });
  return { ...devices, fixture, signal, oauth, remote };
}

test("connect pressed on the Mac: the phone shows it as connected through the Mac", async t => {
  const w = await world(t);
  const started = await w.mac.begin({ name: "Fixture" });
  assert.ok(["connecting", "connected"].includes(started.status), "the sign-in may already be done when begin returns");
  assert.equal(await waitFor(async () => (await w.oauth.status(w.fixture.url)).state === "connected"), true);
  await w.mac.settle({});
  assert.equal(w.mac.records()[0].status, "connected");
  await w.phoneSync.sync();
  const onPhone = w.phoneBroker.records().find(item => item.id === "fixture@mac");
  assert.equal(onPhone.status, "connected");
  assert.equal(connectionLabel(onPhone, "phone"), "Connected through your Mac");
});

test("connect pressed on the phone: the phone signs in, the Mac finishes it, and both show it", async t => {
  const w = await world(t);
  w.phoneBroker.request({ name: "Fixture" });
  await w.phoneSync.sync();
  assert.equal(w.mac.records().find(item => item.id === "fixture@mac").status, "connecting", "the Mac received the request");
  await w.mac.settle({ remote: await w.remote() });
  await w.phoneSync.sync();
  const waiting = w.phoneBroker.records().find(item => item.id === "fixture@mac");
  const step = waiting.requirements.find(item => item.kind === "sign-in");
  assert.match(step.url, new RegExp(`^${w.fixture.origin}/authorize\\?`));
  assert.equal(connectionLabel(waiting, "phone"), "Finish signing in on this phone");
  await follow(step.url);
  assert.deepEqual(w.fixture.seen.redirects, [`${w.signal.url}/v1/o/${PAIR}/callback`], "the sign-in returned through the Worker address");
  assert.equal(await waitFor(async () => (await w.oauth.status(w.fixture.url)).state === "connected"), true);
  await w.mac.settle({ remote: await w.remote() });
  await w.phoneSync.sync();
  const done = w.phoneBroker.records().find(item => item.id === "fixture@mac");
  assert.equal(done.status, "connected");
  assert.equal(connectionLabel(done, "phone"), "Connected through your Mac");
  assert.equal(w.mac.records().find(item => item.id === "fixture@mac").status, "connected");
  assert.equal(JSON.stringify(w.phoneBroker.records()).includes('"good"'), false, "no token on the phone");
});

test("a sign-in step on a record cannot carry a link that is not https", async t => {
  const w = await world(t);
  assert.equal(w.phoneBroker.apply([{ id: "x@mac", appKey: "x", device: "mac", adapter: null, status: "connecting", requirements: [{ key: "sign-in", kind: "sign-in", label: "Sign in", done: false, url: "javascript:alert(1)" }], answers: {}, tokenRef: null, updatedAt: "2026-12-14T00:00:01.000Z", updatedBy: "mac", generation: 0, revoked: false }]).length, 0);
});
