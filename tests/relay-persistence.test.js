import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { connectLink } from "../public/mobile/relay.js";
import { seal } from "../src/e2e.js";

test("the self-hosted mailbox recovers both directions, bindings and acknowledgments after process loss", { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "private-mailbox-"));
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const ended = once(child, "exit");
    child.kill("SIGKILL");
    await ended;
  }
  t.after(async () => { await stop(); await rm(directory, { recursive: true, force: true }); });
  async function start() {
    child = spawn(process.execPath, ["scripts/relay.mjs", "--port", "0", "--host", "127.0.0.1", "--data-dir", directory],
      { cwd: new URL("..", import.meta.url), stdio: ["ignore", "pipe", "pipe"] });
    for await (const line of createInterface({ input: child.stdout })) {
      const port = /Relay listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1];
      if (port) return "http://127.0.0.1:" + port;
    }
    throw new Error("The fixture mailbox did not start.");
  }
  let relayUrl = await start();
  const pairId = randomBytes(20).toString("base64url");
  const token = randomBytes(32).toString("base64url");
  const key = randomBytes(32);
  const call = (method, direction, payload, bearer = token) => fetch(`${relayUrl}/v1/m/${pairId}/${direction}`,
    { method, headers: { authorization: "Bearer " + bearer, "content-type": "application/json" }, body: payload && JSON.stringify(payload) });
  const send = async (direction, counter, text) => {
    const sealed = seal(key, { text }, { pairId, direction, counter });
    const response = await call("POST", direction, { sealed, counter });
    assert.equal(response.status, 201);
    return (await response.json()).seq;
  };
  const read = async direction => (await (await call("GET", direction)).json()).messages;
  assert.equal(await send("to-laptop", 1, "private pending command"), 1);
  assert.equal(await send("to-phone", 15, "private pending reply"), 1);
  await stop();
  const file = join(directory, "mailbox.sqlite");
  assert.equal((await stat(file)).mode & 0o077, 0);
  const database = await readFile(file);
  for (const secret of [token, "private pending command", "private pending reply"]) assert.equal(database.includes(secret), false);
  relayUrl = await start();
  assert.equal((await call("GET", "to-phone", null, randomBytes(32).toString("base64url"))).status, 401);
  assert.deepEqual((await read("to-laptop")).map(message => message.counter), [1]);
  const state = new Map([["lastSeq", 92], ["recvCounter", 14]]);
  const phone = await connectLink({ pairId, relayUrl, token, key: key.toString("base64url") }, { store: state });
  assert.deepEqual(await phone.replies(), [{ text: "private pending reply" }]);
  assert.deepEqual(await phone.replies(), []);
  assert.equal((await call("DELETE", "to-laptop?upto=broken")).status, 400);
  assert.equal((await read("to-laptop")).length, 1);
  assert.equal((await call("DELETE", "to-laptop?upto=1")).status, 200);
  await stop();
  relayUrl = await start();
  assert.deepEqual(await read("to-laptop"), []);
  assert.equal((await read("to-phone")).length, 1);
  assert.equal(await send("to-laptop", 2, "next private command"), 2);
  assert.equal(await send("to-phone", 16, "next private reply"), 2);
});
