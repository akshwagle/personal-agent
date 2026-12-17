import test from "node:test";
import assert from "node:assert/strict";
import { diagnose, retryDelay } from "../src/reach.js";

const now = 1_000_000_000;
const base = { relayPresent: true, relayObservedAt: now - 1000, linkState: "connected", workerOk: true, lastHeartbeatAt: now - 1000, now };

test("everything answering is ok and needs no retry", () => {
  const result = diagnose(base);
  assert.deepEqual([result.code, result.retryInMs], ["ok", 0]);
});

test("no pairing is reported first", () => {
  assert.equal(diagnose({ ...base, linkState: "none", relayPresent: null }).code, "no_pairing");
});

test("an absent peer and stale heartbeat cannot distinguish sleep, shutdown, or disconnection", () => {
  const result = diagnose({ ...base, relayPresent: false, linkState: "failed", lastHeartbeatAt: now - 10 * 60_000 });
  assert.equal(result.code, "unreachable");
  assert.match(result.line, /not answering/i);
});

test("a fresh authenticated peer response distinguishes signal reachability from the data path", () => {
  const result = diagnose({ ...base, linkState: "failed" });
  assert.equal(result.code, "link_pending");
  assert.match(result.line, /answered.*connection/i);
  assert.doesNotMatch(result.line, /block|Wi-Fi/i);
});

test("only a current paired connection with explicit unhealthy response reports the worker down", () => {
  assert.equal(diagnose({ ...base, workerOk: false }).code, "worker_down");
  assert.equal(diagnose({ ...base, workerOk: false, linkState: "offline", relayPresent: false }).code, "recent_contact");
  assert.equal(diagnose({ ...base, workerOk: false, lastHeartbeatAt: now - 300_000 }).code, "connecting");
});

test("a recent authenticated heartbeat does not prove the Mac is still awake", () => {
  const result = diagnose({ ...base, relayPresent: false, linkState: "failed", lastHeartbeatAt: now - 30_000 });
  assert.equal(result.code, "recent_contact");
  assert.match(result.line, /recently.*reconnect/i);
});

test("a connecting link or a connected link without worker health reports connecting", () => {
  const result = diagnose({ ...base, relayPresent: null, linkState: "connecting", lastHeartbeatAt: undefined });
  assert.equal(result.code, "connecting");
  assert.equal(result.retryInMs, 2000);
  assert.equal(diagnose({ ...base, workerOk: null }).code, "connecting");
  assert.equal(diagnose({ ...base, workerOk: true, lastHeartbeatAt: undefined }).code, "connecting");
});

test("an unobserved or stale relay response and an unknown link wait without assigning a cause", () => {
  const offline = { now, linkState: "offline", relayPresent: true };
  for (const relayObservedAt of [null, undefined, now + 1000, now - 300_000]) {
    assert.equal(diagnose({ ...offline, relayObservedAt }).code, "unreachable");
  }
  assert.equal(diagnose({ ...offline, relayPresent: null, lastHeartbeatAt: now + 1000 }).code, "unreachable");
});

test("retries back off 2 s, 5 s, 15 s, then 60 s and stay there", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 20].map(retryDelay), [2000, 5000, 15_000, 60_000, 60_000, 60_000]);
  assert.equal(diagnose({ linkState: "offline", now, attempt: 2 }).retryInMs, 15_000);
});
