import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import { createRoom, parseRequest } from "../relay/worker/src/room.js";
import { startSignalDev } from "../scripts/signal-dev.mjs";
import { createServiceOAuth } from "../src/service-oauth.js";
import { startFixtureMcp } from "./fixtures/mcp-server.js";

const TOKEN = "t".repeat(32);
const OTHER = "x".repeat(32);
const PAIR = "p".repeat(22);
const STATE = "s".repeat(24);
const CODE = "code-1";
const CLAIM = { claim: true };
const clock = (start = 1_000_000) => { let t = start; const now = () => t; now.add = ms => { t += ms; }; return now; };
const claimed = options => { const room = createRoom(options); room.join("mac", TOKEN, () => {}, CLAIM); return room; };

test("a deposited code is handed to the Mac once and never again", () => {
  const room = claimed();
  assert.equal(room.oauthExpect(TOKEN, STATE), true);
  assert.equal(room.oauthDeposit(STATE, CODE), true);
  assert.equal(room.oauthTake(OTHER, STATE), null, "a wrong room token gets nothing");
  assert.equal(room.oauthTake(TOKEN, "z".repeat(24)), null, "a wrong state gets nothing");
  assert.equal(room.oauthTake(TOKEN, STATE), CODE);
  assert.equal(room.oauthTake(TOKEN, STATE), null, "single use");
});

test("a code expires after 60 seconds", () => {
  const now = clock();
  const room = claimed({ now });
  room.oauthExpect(TOKEN, STATE);
  room.oauthDeposit(STATE, CODE);
  now.add(61_000);
  assert.equal(room.oauthTake(TOKEN, STATE), null);
});

test("a room nobody has claimed takes no code, and only five sign-ins wait at once", () => {
  assert.equal(createRoom().oauthDeposit(STATE, CODE), false);
  const room = claimed();
  for (let i = 0; i < 5; i += 1) assert.equal(room.oauthExpect(TOKEN, `${i}`.repeat(24)), true);
  assert.equal(room.oauthExpect(TOKEN, "q".repeat(24)), false);
});

test("spam: a code for a state the Mac never announced is refused and fills no slot", () => {
  const room = claimed();
  for (let i = 0; i < 20; i += 1) assert.equal(room.oauthDeposit(`${i}`.repeat(24), CODE), false);
  assert.equal(room.oauthExpect(OTHER, STATE), false, "only the room token may announce a state");
  assert.equal(room.oauthExpect(TOKEN, STATE), true, "the real sign-in still has a free slot");
  assert.equal(room.oauthDeposit(STATE, CODE), true);
  assert.equal(room.oauthDeposit(STATE, "second"), false, "one code per announced state");
  assert.equal(room.oauthTake(TOKEN, STATE), CODE);
});

test("the callback and take routes are parsed and bad values refused", () => {
  const url = path => `https://s.example${path}`;
  const header = auth => name => (name === "authorization" ? auth : null);
  assert.deepEqual(parseRequest({ method: "GET", url: url(`/v1/o/${PAIR}/callback?state=${STATE}&code=${CODE}`), header: header(null) }), { route: "oauth-in", pairId: PAIR, state: STATE, code: CODE });
  assert.deepEqual(parseRequest({ method: "GET", url: url(`/v1/o/${PAIR}/take?state=${STATE}`), header: header(`Bearer ${TOKEN}`) }), { route: "oauth-out", pairId: PAIR, state: STATE, token: TOKEN });
  assert.equal(parseRequest({ method: "GET", url: url(`/v1/o/${PAIR}/take?state=${STATE}`), header: header(null) }).error, 401);
  assert.equal(parseRequest({ method: "GET", url: url(`/v1/o/${PAIR}/callback?state=short&code=${CODE}`), header: header(null) }).error, 400);
  assert.equal(parseRequest({ method: "GET", url: url(`/v1/o/${PAIR}/callback?state=${STATE}&code=${"c".repeat(3000)}`), header: header(null) }).error, 400);
  assert.equal(parseRequest({ method: "POST", url: url(`/v1/o/${PAIR}/callback?state=${STATE}&code=${CODE}`), header: header(null) }).error, 405);
});

async function withSignal(t) {
  const server = await startSignalDev({ port: 0 });
  t.after(() => server.close());
  const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/v1/room/${PAIR}?side=mac`, { headers: { authorization: `Bearer ${TOKEN}` } });
  await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
  t.after(() => ws.close());
  return server;
}

test("over HTTP the phone's browser deposits and the Mac takes the code, once", async t => {
  const server = await withSignal(t);
  const early = await fetch(`${server.url}/v1/o/${PAIR}/callback?state=${STATE}&code=${CODE}`);
  assert.equal(early.status, 404, "a return for a state nobody announced is refused");
  assert.equal((await fetch(`${server.url}/v1/o/${PAIR}/expect?state=${STATE}`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
  const back = await fetch(`${server.url}/v1/o/${PAIR}/callback?state=${STATE}&code=${CODE}`);
  assert.equal(back.status, 200);
  assert.match(await back.text(), /go back to the agent/i);
  const take = path => fetch(`${server.url}/v1/o/${PAIR}/take?state=${path}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal((await take("z".repeat(24))).status, 404);
  const got = await take(STATE);
  assert.equal(got.status, 200);
  assert.deepEqual(await got.json(), { code: CODE });
  assert.equal((await take(STATE)).status, 404);
  assert.equal((await fetch(`${server.url}/v1/o/${PAIR}/take?state=${STATE}`, { headers: { authorization: `Bearer ${OTHER}` } })).status, 401);
});

test("a phone-started sign-in finishes on the Mac and the code never reaches a log", async t => {
  const fixture = await startFixtureMcp(); t.after(() => fixture.close());
  const server = await withSignal(t);
  const logged = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  for (const name of Object.keys(original)) console[name] = (...args) => logged.push(args.join(" "));
  t.after(() => Object.assign(console, original));
  const secrets = new Map();
  const remote = {
    redirectUri: `${server.url}/v1/o/${PAIR}/callback`,
    async expect(state) { return (await fetch(`${server.url}/v1/o/${PAIR}/expect?state=${state}`, { headers: { authorization: `Bearer ${TOKEN}` } })).ok; },
    async takeCode(state) { const r = await fetch(`${server.url}/v1/o/${PAIR}/take?state=${state}`, { headers: { authorization: `Bearer ${TOKEN}` } }); return r.ok ? (await r.json()).code : null; },
    pollMs: 10,
  };
  // The phone's browser: follow the service's authorize page, which lands on the Worker's callback address.
  const phoneBrowser = async url => { const step = await fetch(url, { redirect: "manual" }); await fetch(step.headers.get("location")); };
  const oauth = createServiceOAuth({ fetch, loopbackHttp: true, openUrl: phoneBrowser, secrets: { get: async n => secrets.get(n) ?? null, set: async (n, v) => { secrets.set(n, v); }, remove: async n => { secrets.delete(n); } } });
  const begun = await oauth.begin(fixture.url, { remote });
  assert.equal(begun.state, "waiting");
  assert.match(begun.url, new RegExp(`^${fixture.origin}/authorize\\?`), "a phone-started sign-in returns the page for the phone to open and opens nothing on the Mac");
  await phoneBrowser(begun.url);
  for (let i = 0; i < 100 && (await oauth.status(fixture.url)).state !== "connected"; i += 1) await new Promise(r => setTimeout(r, 20));
  assert.equal((await oauth.status(fixture.url)).state, "connected");
  assert.equal(await oauth.token(fixture.url), "good");
  assert.deepEqual(fixture.seen.redirects, [`${server.url}/v1/o/${PAIR}/callback`], "the service was given the Worker's return address, not a loopback one");
  assert.equal(logged.some(line => line.includes(CODE) || line.includes("code-1") || line.includes("good")), false);
});
