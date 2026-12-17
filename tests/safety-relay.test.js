import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createAuditLog } from "../src/audit-chain.js";
import { createKillSwitch, decide, hardActions, makeStandingRule, tierFor } from "../src/permissions.js";
import { createReceiver, deriveKey, generateIdentity, open, seal } from "../src/e2e.js";
import { createRelay } from "../src/relay.js";

test("the audit log chains entries, redacts keys and detects tampering", () => {
  const db = new DatabaseSync(":memory:");
  const log = createAuditLog(db, () => 1000);
  log.append({ actor: "owner", action: "approve", detail: { task: "a", note: "AIzaSECRETSECRETSECRET1234" } });
  log.append({ actor: "agent", action: "send", detail: { to: "x" } });
  assert.deepEqual(log.verify(), { ok: true, brokenAt: null, count: 2 });
  assert.ok(!JSON.stringify(log.recent()).includes("SECRET"));
  assert.throws(() => db.exec("UPDATE audit_log SET actor = 'x' WHERE seq = 1"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM audit_log WHERE seq = 2"), /append-only/);
  db.exec("DROP TRIGGER audit_log_no_update");
  db.exec("UPDATE audit_log SET detail = '{}' WHERE seq = 1");
  assert.deepEqual(log.verify(), { ok: false, brokenAt: 1, count: 1 });
  assert.throws(() => log.append({ actor: "", action: "x" }), TypeError);
});

test("hard actions are always asked, safe reads run, and a standing rule never covers a hard action", () => {
  const grants = new Set(["app-read"]);
  assert.equal(decide({ action: "app-read", grants }).result, "auto");
  assert.equal(decide({ action: "app-read" }).result, "approve");
  assert.equal(decide({ action: "draft-message" }).result, "auto");
  for (const action of hardActions) assert.equal(decide({ action, grants, standingRules: [{ action }] }).result, "approve", action);
  assert.throws(() => makeStandingRule({ action: "gmail-send" }), RangeError);
  assert.throws(() => makeStandingRule({ action: "chat" }), RangeError);
  assert.throws(() => makeStandingRule({ action: "app-write", days: 400 }), RangeError);
  const now = 1_000_000;
  const rule = makeStandingRule({ action: "app-write", app: "notes", days: 7, now });
  assert.equal(decide({ action: "app-write", app: "notes", standingRules: [rule], now }).result, "auto");
  assert.equal(decide({ action: "app-write", app: "other", standingRules: [rule], now }).result, "approve");
  assert.equal(decide({ action: "app-write", app: "notes", standingRules: [rule], now: rule.expiresAt + 1 }).result, "approve");
  assert.equal(tierFor("research"), "observe");
});

test("off-limits apps are denied until allowed, and the kill switch stops everything", () => {
  assert.deepEqual(decide({ action: "app-read", app: "banking", grants: new Set(["app-read"]) }), { result: "deny", reason: "off_limits_app" });
  assert.equal(decide({ action: "app-read", app: "banking", grants: new Set(["app-read"]), appAllowed: new Set(["banking"]) }).result, "auto");
  const changes = []; const kill = createKillSwitch({ onChange: value => changes.push(value) });
  kill.assertRunning();
  kill.engage("test");
  assert.throws(() => kill.assertRunning(), error => error.code === "kill_switch");
  assert.equal(decide({ action: "chat", grants: new Set(["chat"]), killed: kill.state() }).reason, "kill_switch");
  kill.release(); kill.assertRunning();
  assert.equal(changes.length, 2);
});

test("paired devices read each other's messages, and tampering, replay and reversal fail", () => {
  const laptop = generateIdentity(); const phone = generateIdentity(); const pairId = "pair-abcdefghijklmnopqrstuv";
  const k1 = deriveKey(laptop.privateKey, phone.publicKey, pairId); const k2 = deriveKey(phone.privateKey, laptop.publicKey, pairId);
  assert.deepEqual(k1, k2);
  const meta = { pairId, direction: "to-laptop", counter: 1 };
  const sealed = seal(k2, { text: "hello" }, meta);
  assert.deepEqual(open(k1, sealed, meta), { text: "hello" });
  assert.throws(() => open(k1, sealed, { ...meta, direction: "to-phone" }));
  assert.throws(() => open(k1, sealed, { ...meta, counter: 2 }));
  assert.throws(() => open(k1, sealed.slice(0, -2) + (sealed.endsWith("AA") ? "BB" : "AA"), meta));
  assert.throws(() => open(deriveKey(generateIdentity().privateKey, phone.publicKey, pairId), sealed, meta));
  const receiver = createReceiver(k1, { pairId, direction: "to-laptop" });
  assert.deepEqual(receiver.accept(sealed, 1), { text: "hello" });
  assert.throws(() => receiver.accept(sealed, 1), /Replay/);
});

test("the relay queues ciphertext, enforces its token, and bounds size, count and expiry", async () => {
  let clock = 1_000_000;
  const relay = createRelay({ now: () => clock, ttlMs: 1000, maxMessages: 2, maxBytes: 100 });
  const server = await relay.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/v1/m/pair-abcdefghijklmnopqrstuv`;
  const auth = { authorization: "Bearer " + "t".repeat(24), "content-type": "application/json" };
  const call = (path, method, headers = auth, body) => fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  try {
    assert.equal((await call("/to-laptop", "POST", auth, { sealed: "abc_DEF-123", counter: 1 })).status, 201);
    assert.equal((await call("/to-laptop", "POST", { ...auth, authorization: "Bearer " + "x".repeat(24) }, { sealed: "abc" })).status, 401);
    assert.equal((await call("/to-laptop", "POST", {}, { sealed: "abc" })).status, 401);
    assert.equal((await call("/to-laptop", "POST", auth, { sealed: "not base64!" })).status, 400);
    assert.equal((await call("/to-laptop", "POST", auth, { sealed: "a".repeat(101) })).status, 400);
    assert.equal((await call("/to-laptop", "POST", auth, { sealed: "second" })).status, 201);
    assert.equal((await call("/to-laptop", "POST", auth, { sealed: "third" })).status, 507);
    assert.equal((await (await call("/to-laptop?after=1", "GET")).json()).messages.length, 1);
    assert.equal((await (await call("/to-phone", "GET")).json()).messages.length, 0);
    assert.equal((await (await call("/to-laptop?upto=1", "DELETE")).json()).remaining, 1);
    clock += 5000;
    assert.equal((await (await call("/to-laptop", "GET")).json()).messages.length, 0);
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/v1/m/short/to-laptop`)).status, 404);
  } finally { server.close(); }
});
