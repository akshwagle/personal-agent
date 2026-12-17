import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnectOffers, createOfferDesk } from "../src/connect-offers.js";
import { createConnections } from "../src/connections.js";
import { createOfferNotice } from "../src/mac-notify.js";
import { createMobileServer } from "../src/mobile-server.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";

const secretWords = /token|secret|refresh/i;
const email = "owner@example.test";
const memory = () => {
  const values = new Map();
  return { setting: (name, fallback = null) => values.has(name) ? structuredClone(values.get(name)) : fallback,
    saveSetting: (name, value) => values.set(name, structuredClone(value)) };
};

// Fake readers only: no script, OAuth flow or Keychain is touched.
function fakeConnections() {
  let linked = false;
  const connections = createConnections({ google: { hasDesignation: () => true, designatedEmail: () => email,
    status: () => linked ? { status: "connected", bindingId: "a".repeat(48) } : { status: "google_setup" } } });
  return { connections, link: () => { linked = true; } };
}

async function listen(server) {
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  return server.address().port;
}

// A real store and both real servers on loopback.
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "connect-offers-"));
  const store = createStore(join(directory, "tasks.sqlite"));
  const { connections, link } = fakeConnections();
  const signIns = [];
  const start = connections.startConnect;
  connections.startConnect = (id, options) => { signIns.push([id, options]); return start(id, options); };
  const asked = [];
  const worker = { runOnce: async () => {} };
  const phoneOrigin = "https://phone.example.test";
  let handler;
  const phoneServer = createServer((request, response) => handler(request, response));
  const port = await listen(phoneServer);
  [handler] = createMobileServer({ store, worker, connections, origin: phoneOrigin, port, onOffer: offer => asked.push(offer) }).listeners("request");
  const macServer = createAgentServer({ store, worker, connections, token: "fixture", dataDir: directory });
  const macOrigin = "http://127.0.0.1:" + await listen(macServer);
  t.after(() => { phoneServer.close(); macServer.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });

  const paired = store.mobile.pair(store.mobile.createPairing().code, "Fixture phone");
  const bodies = [];
  const call = async (url, options) => {
    const response = await fetch(url, options);
    const text = await response.text();
    bodies.push(text);
    let json = null;
    try { json = JSON.parse(text); } catch { /* The dashboard page. */ }
    return { status: response.status, json, headers: response.headers };
  };
  const phone = (path, body, headers = {}) => call(`http://127.0.0.1:${port}${path}`, { method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + paired.token, ...(body ? { Origin: phoneOrigin, "Content-Type": "application/json" } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  const page = await fetch(macOrigin + "/");
  const cookie = page.headers.get("set-cookie").split(";")[0];
  const mac = (path, body, headers = {}) => call(macOrigin + path, { method: body ? "POST" : "GET",
    headers: { Cookie: cookie, ...(body ? { Origin: macOrigin, "Content-Type": "application/json" } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  return { store, phone, mac, link, signIns, asked, bodies };
}

const gmail = json => json.plugins.find(item => item.id === "gmail");

test("connecting on the phone creates one offer for the Mac", async t => {
  const { phone, mac, asked, signIns } = await fixture(t);
  const connected = await phone("/api/plugins/gmail/connect", { account: "someone-else@example.test" });
  assert.equal(connected.status, 202);
  assert.deepEqual(connected.json, { id: "gmail", waiting: true });
  const { offers } = (await mac("/api/connect-offers")).json;
  assert.equal(offers.length, 1);
  assert.deepEqual([offers[0].pluginId, offers[0].account, offers[0].from, offers[0].to, offers[0].state, offers[0].label],
    ["gmail", email, "phone", "mac", "asked", "Gmail"], "the account comes from the Mac, never from the phone's request");
  assert.deepEqual((await phone("/api/connect-offers")).json, { offers: [] });
  assert.equal(gmail((await phone("/api/plugins")).json).waiting, true);
  assert.equal(asked.length, 1);
  assert.deepEqual(signIns, [], "asking starts nothing");
  assert.equal((await phone("/api/plugins/instagram/connect", {})).status, 404);
  assert.equal((await phone("/api/plugins/gmail/connect", {}, { Authorization: "Bearer " + "0".repeat(64) })).status, 401);
  assert.equal((await phone("/api/plugins/gmail/connect", {}, { Origin: "https://elsewhere.example.test" })).status, 403);
});

test("yes starts the Mac sign-in with the same account hint", async t => {
  const { phone, mac, link, signIns } = await fixture(t);
  await phone("/api/plugins/gmail/connect", {});
  const [offer] = (await mac("/api/connect-offers")).json.offers;
  const path = `/api/connect-offers/${offer.id}/answer`;
  assert.equal((await phone(path, { answer: "yes" })).status, 404, "a phone cannot answer for the Mac");
  assert.equal((await mac(path, { answer: "yes" }, { Origin: "https://elsewhere.example.test" })).status, 403);
  assert.equal((await mac(path, { answer: "maybe" })).status, 400);
  assert.deepEqual(signIns, []);
  const answered = await mac(path, { answer: "yes" });
  assert.equal(answered.status, 200);
  assert.equal(answered.json.offer.state, "accepted");
  assert.deepEqual(signIns, [["gmail", { accountHint: email }]]);
  assert.deepEqual(answered.json.offer.signIn.commands, ["npm run google:account -- gmail login"]);
  assert.equal(answered.json.offer.signIn.accountHint, email);
  // The steps stay until the Mac's own check shows the app linked.
  assert.deepEqual((await mac("/api/connect-offers")).json.offers[0].signIn.commands, ["npm run google:account -- gmail login"]);
  link();
  assert.deepEqual((await mac("/api/connect-offers")).json, { offers: [] });
  const row = gmail((await phone("/api/plugins")).json);
  assert.deepEqual([row.connected, row.waiting], [true, undefined]);
  assert.equal((await phone("/api/plugins/gmail/connect", {})).status, 409);
});

test("no closes the offer and nothing is connected on the other device", async t => {
  const { phone, mac, signIns, store } = await fixture(t);
  await phone("/api/plugins/gmail/connect", {});
  const [offer] = (await mac("/api/connect-offers")).json.offers;
  const answered = await mac(`/api/connect-offers/${offer.id}/answer`, { answer: "no" });
  assert.equal(answered.json.offer.state, "declined");
  assert.equal(answered.json.offer.signIn, undefined);
  assert.deepEqual((await mac("/api/connect-offers")).json, { offers: [] });
  assert.doesNotMatch(JSON.stringify(store.setting("connectOffers")), /example\.test/, "no account name is saved");
  const row = gmail((await phone("/api/plugins")).json);
  assert.deepEqual([row.connected, row.waiting], [false, undefined]);
  assert.deepEqual(signIns, []);
  const late = await mac(`/api/connect-offers/${offer.id}/answer`, { answer: "yes" });
  assert.equal(late.json.offer.state, "declined", "a closed offer stays closed");
  assert.deepEqual(signIns, []);
});

test("a second connect replaces the open offer", async t => {
  const { phone, mac, asked } = await fixture(t);
  await phone("/api/plugins/gmail/connect", {});
  const [first] = (await mac("/api/connect-offers")).json.offers;
  await phone("/api/plugins/gmail/connect", {});
  const { offers } = (await mac("/api/connect-offers")).json;
  assert.equal(offers.length, 1);
  assert.notEqual(offers[0].id, first.id);
  assert.equal((await mac(`/api/connect-offers/${first.id}/answer`, { answer: "yes" })).status, 404);
  assert.equal(asked.length, 1, "pressing again does not notify again");
});

test("offers expire after 7 days", () => {
  let time = 1_000;
  const offers = createConnectOffers({ store: memory(), now: () => time });
  const offer = offers.create({ pluginId: "gmail", from: "phone" });
  time += 7 * 86_400_000;
  assert.equal(offers.list("mac").length, 1);
  time += 1;
  assert.deepEqual(offers.list("mac"), []);
  assert.equal(offers.answer(offer.id, "yes").state, "expired");
  assert.equal(offers.complete(offer.id).state, "expired");
});

test("an offer is made only for a known app and device", () => {
  const offers = createConnectOffers({ store: memory() });
  assert.equal(offers.create({ pluginId: "instagram", from: "phone" }), null);
  assert.equal(offers.create({ pluginId: "gmail", from: "tablet" }), null);
  offers.create({ pluginId: "slack", from: "mac" });
  assert.equal(offers.list("phone")[0].to, "phone");
  assert.equal(offers.answer("unknown", "yes"), null);
});

test("the account name is looked up when shown, and only a display identity is shown", () => {
  const store = memory();
  const offers = createConnectOffers({ store });
  let hint = email;
  const desk = createOfferDesk({ offers, connections: { accountHint: () => hint } });
  offers.create({ pluginId: "slack", account: email, from: "phone" });
  for (const value of [email, "acme.slack.com", "fixture-owner"]) {
    hint = value;
    assert.equal(desk.list("mac").offers[0].account, value);
  }
  for (const value of ["ghp_0123456789abcdef0123456789abcdef0123", "github_pat_11ABCDE_abc", "xox" + "p-1111111111-2222222222-3333333333-abcdef",
    "ya29.a0AfH6SMB", "1//0gAbCdEf", "two\nlines", 7, undefined]) {
    hint = value;
    assert.equal(desk.list("mac").offers[0].account, null, String(value));
  }
  assert.doesNotMatch(JSON.stringify(store.setting("connectOffers")), /account|example\.test/);
});

test("an account name saved by an earlier version is removed", () => {
  const store = memory();
  store.saveSetting("connectOffers", [{ id: "1", pluginId: "gmail", account: email, from: "phone", to: "mac", state: "declined", createdAt: Date.now() }]);
  createConnectOffers({ store });
  assert.deepEqual(Object.keys(store.setting("connectOffers")[0]).includes("account"), false);
});

test("no token ever appears in an offer or an API response", async t => {
  const { phone, mac, bodies, store } = await fixture(t);
  for (const id of ["gmail", "calendar", "drive", "slack", "github"]) await phone(`/api/plugins/${id}/connect`, {});
  for (const offer of (await mac("/api/connect-offers")).json.offers) await mac(`/api/connect-offers/${offer.id}/answer`, { answer: "yes" });
  bodies.length = 0;
  await phone("/api/plugins/gmail/connect", {});
  await mac("/api/connect-offers");
  await phone("/api/connect-offers");
  await phone("/api/plugins");
  await mac("/api/plugins");
  assert.equal(bodies.length, 5);
  for (const body of bodies) assert.doesNotMatch(body, secretWords);
  assert.doesNotMatch(JSON.stringify(store.setting("connectOffers")), secretWords);
  assert.deepEqual((await phone("/api/connect-offers")).json, { offers: [] });
});

test("the Mac is told about a new offer, unless that app's notices are off", async () => {
  const runs = [];
  const settings = memory();
  const notice = createOfferNotice({ settings, run: async (command, args) => { runs.push([command, args]); return { code: 0 }; } });
  await notice({ pluginId: "gmail", to: "mac" });
  assert.deepEqual(runs, [["osascript", ["-e", 'display notification "Your phone asked to connect Gmail on this Mac" with title "Personal Agent"']]]);
  settings.saveSetting("macPluginNotifications", { gmail: false });
  await notice({ pluginId: "gmail", to: "mac" });
  await notice({ pluginId: "gmail", to: "phone" });
  assert.equal(runs.length, 1);
});
