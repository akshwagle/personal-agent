import assert from "node:assert/strict";
import test from "node:test";
import { seal } from "../src/e2e.js";
import { scanForSecrets } from "../src/connection-record.js";
import { setup, FIXTURE_TOKEN } from "./fixtures/two-devices.js";

test("a change on either device shows on the other after one round trip", async t => {
  const s = await setup(t);
  await s.mac.begin({ name: "Swiggy", answers: { use: "Compare biryani" } });
  await s.phoneBroker.begin({ name: "Notes" });
  await s.phoneSync.sync();
  assert.deepEqual(s.phoneBroker.records().map(item => item.id).sort(), ["notes@phone", "swiggy@mac"]);
  assert.deepEqual(s.mac.records().map(item => item.id).sort(), ["notes@phone", "swiggy@mac"]);
  assert.equal(s.phoneBroker.records().find(item => item.id === "swiggy@mac").answers.use, "Compare biryani");
});

test("a revoke on the Mac reaches the phone even if the phone still holds an older connected copy", async t => {
  const s = await setup(t);
  await s.mac.begin({ name: "Swiggy" });
  await s.phoneSync.sync();
  await s.mac.revoke("swiggy");
  await s.phoneSync.sync();
  assert.equal(s.phoneBroker.records().find(item => item.id === "swiggy@mac").revoked, true);
});

test("unknown message types and records with a secret field are ignored", async t => {
  const s = await setup(t);
  const key = s.phoneKey; const counter = 1; s.phoneState.set("sendCounter", 1);
  const post = async payload => fetch(`${s.common.relayUrl}/v1/m/${s.common.pairId}/to-laptop`, { method: "POST", headers: { authorization: `Bearer ${s.common.token}`, "content-type": "application/json" },
    body: JSON.stringify({ sealed: seal(key, payload, { pairId: s.common.pairId, direction: "to-laptop", counter }), counter }) });
  assert.equal((await post({ type: "mystery", id: "x", records: [] })).status, 201);
  await s.link.poll();
  assert.deepEqual(s.mac.records(), []);
  await s.end.sendConnections("bad-1", [{ id: "swiggy@mac", appKey: "swiggy", device: "mac", token: FIXTURE_TOKEN }]);
  await s.link.poll();
  assert.deepEqual(s.mac.records(), []);
});

test("a full round trip carries no secret: not in any message, row or audit line", async t => {
  const s = await setup(t);
  await s.mac.begin({ name: "Swiggy", answers: { use: "Compare biryani" } });
  await s.phoneSync.sync();
  const plain = JSON.stringify([...s.seen, ...s.mac.records(), ...s.phoneBroker.records()]);
  assert.deepEqual(scanForSecrets(plain), []);
  const wire = JSON.stringify([...(await s.raw("to-laptop")), ...(await s.raw("to-phone"))]);
  assert.equal(wire.includes(FIXTURE_TOKEN), false);
  for (const db of [s.macDb, s.phoneDb]) assert.equal(JSON.stringify(db.prepare("SELECT body FROM connections").all()).includes(FIXTURE_TOKEN), false);
  assert.equal(JSON.stringify(s.audit.lines).includes(FIXTURE_TOKEN), false);
  assert.ok(s.mac.records()[0].tokenRef === "mcp-mcp-fixture-com", "only the keychain name travels");
});
