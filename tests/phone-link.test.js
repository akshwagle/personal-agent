import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import test, { after } from "node:test";
import nodeDatachannel from "node-datachannel";
import { RTCPeerConnection } from "node-datachannel/polyfill";
import { createDirectLink } from "../src/direct-link.js";
import { startSignalDev } from "../scripts/signal-dev.mjs";
import { createPhoneLink, readLinkRecord } from "../public/mobile/direct-link.js";

const ORIGIN = "https://appassets.androidplatform.net";
after(() => nodeDatachannel.cleanup());

function memoryStorage() {
  const map = new Map();
  return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), removeItem: key => map.delete(key), map };
}

// Records the largest bufferedAmount seen before each send on the phone's channel.
function spyingPeer(seen) {
  return class extends RTCPeerConnection {
    createDataChannel(...args) {
      const channel = super.createDataChannel(...args);
      const send = channel.send.bind(channel);
      channel.send = frame => {
        seen.max = Math.max(seen.max, channel.bufferedAmount);
        seen.frames += 1;
        if (typeof frame === "string" && frame.startsWith('{"t":"req"')) seen.requests += 1;
        return send(frame);
      };
      return channel;
    }
  };
}

async function setup(t, { mac = true } = {}) {
  const seen = [];
  const hung = [];
  const server = createServer((req, res) => {
    let bytes = 0;
    req.on("data", chunk => { bytes += chunk.length; });
    req.on("end", () => {
      seen.push({ url: req.url, bytes });
      if (req.url === "/api/hang") return hung.push(res);
      if (req.url === "/api/trickle" || req.url === "/api/stall") {
        // 8 pieces, one every 400 ms; "stall" stops half way and never finishes.
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": 8 * 16384 });
        let pieces = 0;
        const timer = setInterval(() => {
          res.write(Buffer.alloc(16384, 1));
          pieces += 1;
          if (pieces === (req.url === "/api/stall" ? 4 : 8)) { clearInterval(timer); if (pieces === 8) res.end(); else hung.push(res); }
        }, 400);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bytes, url: req.url }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const signal = await startSignalDev({ port: 0 });
  const record = { signalUrl: signal.url, pairId: randomBytes(18).toString("base64url"), token: randomBytes(24).toString("base64url"), key: randomBytes(32) };
  const macLink = createDirectLink({ ...record, mobilePort: server.address().port, origin: ORIGIN });
  if (mac) await macLink.start();
  const links = [];
  t.after(async () => {
    for (const link of links) link.close();
    macLink.stop();
    for (const res of hung) res.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await signal.close();
  });
  const phone = (options = {}) => {
    const link = createPhoneLink({ ...record, key: record.key.toString("base64url"), storage: memoryStorage(), RTCPeerConnection, WebSocket, events: null, ...options });
    links.push(link);
    return link;
  };
  return { record, seen, hung, macLink, phone };
}

test("a link record is read only when it is whole", () => {
  const storage = memoryStorage();
  assert.equal(readLinkRecord(storage), null);
  const good = { signalUrl: "https://signal.example.workers.dev/", pairId: "a".repeat(24), token: "b".repeat(32), key: "c".repeat(43) };
  storage.setItem("pa.link", JSON.stringify(good));
  assert.deepEqual(readLinkRecord(storage), { ...good, signalUrl: "https://signal.example.workers.dev" });
  for (const bad of [{ signalUrl: "http://signal.example" }, { key: "short" }, { token: "x" }, { signalUrl: "https://u:p@signal.example" }]) {
    storage.setItem("pa.link", JSON.stringify({ ...good, ...bad }));
    assert.equal(readLinkRecord(storage), null);
  }
});

test("requests go over the channel and a large upload waits for the channel to drain", async t => {
  const { seen, phone } = await setup(t);
  const sends = { max: 0, frames: 0, requests: 0 };
  const link = phone({ RTCPeerConnection: spyingPeer(sends) });
  const began = Date.now();
  assert.equal(link.peerSeenAt(), null);
  const states = [];
  link.onState(state => states.push(state));
  const small = await link.request("GET", "/api/sync?have=today:1", undefined, { headers: { Authorization: "Bearer x" } });
  assert.equal(small.status, 200);
  assert.equal(JSON.parse(new TextDecoder().decode(small.body)).url, "/api/sync?have=today:1");
  assert.equal(link.state(), "connected");
  assert.ok(link.peerSeenAt() >= began && link.peerSeenAt() <= Date.now());
  const body = randomBytes(6 * 1024 * 1024);
  const big = await link.request("POST", "/api/upload", body);
  assert.equal(JSON.parse(new TextDecoder().decode(big.body)).bytes, body.length);
  assert.ok(sends.frames > 380, "the body went out in 16 KiB chunks");
  assert.ok(sends.max <= 1024 * 1024, `bufferedAmount stayed at or under 1 MiB before each send (max ${sends.max})`);
  assert.deepEqual(seen.map(item => item.url), ["/api/sync?have=today:1", "/api/upload"]);
  assert.deepEqual(states, ["connected"]);
});

test("without the Mac a request fails with status 0 within about 5 s", async t => {
  const { phone } = await setup(t, { mac: false });
  const link = phone();
  const started = Date.now();
  await assert.rejects(link.request("GET", "/api/sync"), error => error.status === 0);
  const waited = Date.now() - started;
  assert.ok(waited >= 4_500 && waited < 7_000, `waited ${waited} ms`);
  assert.notEqual(link.state(), "connected");
  assert.equal(link.peerSeenAt(), null, "joining the signaling room is not evidence of the Mac");
});

test("closing the channel fails waiting requests with status 0 and the phone connects again", async t => {
  const { hung, macLink, phone } = await setup(t);
  const link = phone();
  assert.equal((await link.request("GET", "/api/first")).status, 200);
  const waiting = link.request("GET", "/api/hang");
  while (!hung.length) await new Promise(resolve => setTimeout(resolve, 20));
  const states = [];
  link.onState(state => states.push(state));
  macLink.stop();
  const bounded = Promise.race([waiting, new Promise((_, reject) => setTimeout(() => reject(new Error("still waiting")), 10_000))]);
  await assert.rejects(bounded, error => error.status === 0);
  await macLink.start();
  assert.equal((await link.request("GET", "/api/again")).status, 200);
  assert.equal(states[0], "offline");
  assert.equal(states.at(-1), "connected");
});

test("no more than 16 requests are outstanding at once; the rest wait their turn", async t => {
  const { hung, phone } = await setup(t);
  const sends = { max: 0, frames: 0, requests: 0 };
  const link = phone({ RTCPeerConnection: spyingPeer(sends) });
  assert.equal((await link.request("GET", "/api/first")).status, 200);
  const waiting = Array.from({ length: 20 }, () => link.request("GET", "/api/hang").then(answer => answer.status, error => error.status));
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(hung.length, 16);
  assert.equal(sends.requests, 1 + 16, "the phone itself sent only 16 of the 20");
  for (const res of hung.splice(0, 4)) { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); }
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(hung.length, 16, "four answers let four more through");
  assert.equal(sends.requests, 1 + 20);
  link.close();
  assert.deepEqual([...new Set(await Promise.all(waiting))].sort(), [0, 200]);
});

// A peer whose path can go silent: nothing leaves or arrives on it, and no close or state event says so.
function silenceablePeer(peers) {
  return class extends RTCPeerConnection {
    constructor(...args) {
      super(...args);
      this.silent = false;
      peers.push(this);
    }
    createDataChannel(...args) {
      const channel = super.createDataChannel(...args);
      const send = channel.send.bind(channel);
      channel.send = frame => { if (!this.silent) send(frame); };
      let handler = null;
      Object.defineProperty(channel, "onmessage", { configurable: true,
        get: () => event => { if (!this.silent) handler?.(event); }, set: value => { handler = value; } });
      return channel;
    }
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, what, ms = 12_000) {
  const end = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < end, "timed out waiting for " + what);
    await sleep(50);
  }
}

async function connected(t, options) {
  const context = await setup(t);
  const peers = [];
  const link = context.phone({ RTCPeerConnection: silenceablePeer(peers), ...options });
  assert.equal((await link.request("GET", "/api/first")).status, 200);
  return { ...context, link, peers };
}

const replaced = async (link, peers) => {
  await until(() => peers.length === 2 && link.state() === "connected", "a new connection");
  assert.equal((await link.request("GET", "/api/again")).status, 200);
};

test("a path that went silent is found on `online` and replaced", async t => {
  const events = new EventTarget();
  const { link, peers } = await connected(t, { events });
  peers[0].silent = true;
  events.dispatchEvent(new Event("online"));
  await replaced(link, peers);
});

test("a path that went silent is found when the page becomes visible and replaced", async t => {
  const before = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  t.after(() => { globalThis.document = before; });
  const { link, peers } = await connected(t);
  peers[0].silent = true;
  globalThis.document.dispatchEvent(new Event("visibilitychange"));
  await replaced(link, peers);
});

test("a request that times out on a silent path replaces the connection", async t => {
  const { link, peers } = await connected(t);
  peers[0].silent = true;
  await assert.rejects(link.request("GET", "/api/lost", undefined, { timeout: 500 }), error => error.status === 0);
  await replaced(link, peers);
});

test("a working link is kept after `online` and after a slow request times out", async t => {
  const events = new EventTarget();
  const { link, peers } = await connected(t, { events });
  events.dispatchEvent(new Event("online"));
  await assert.rejects(link.request("GET", "/api/hang", undefined, { timeout: 500 }), error => error.status === 0);
  await sleep(6_000);
  assert.equal(peers.length, 1);
  assert.equal(link.state(), "connected");
});

test("a disconnected path is given a few seconds, then replaced", async t => {
  const { link, peers } = await connected(t);
  const change = state => {
    Object.defineProperty(peers[0], "connectionState", { configurable: true, get: () => state });
    peers[0].onconnectionstatechange();
  };
  change("disconnected");
  await sleep(1_000);
  change("connected");
  await sleep(5_000);
  assert.equal(peers.length, 1, "a path that came back is kept");
  change("disconnected");
  await sleep(1_000);
  assert.equal(link.state(), "connected", "not dropped at once");
  await replaced(link, peers);
});

test("a request times out on lack of progress, not on total time", async t => {
  const { phone } = await setup(t);
  const link = phone();
  const started = Date.now();
  const slow = await link.request("GET", "/api/trickle", undefined, { timeout: 1_500 });
  assert.equal(slow.body.length, 8 * 16384);
  assert.ok(Date.now() - started > 3_000, "the whole answer took longer than the timeout");
  const stalled = Date.now();
  await assert.rejects(link.request("GET", "/api/stall", undefined, { timeout: 1_500 }), error => error.status === 0);
  assert.ok(Date.now() - stalled < 6_000);
});
