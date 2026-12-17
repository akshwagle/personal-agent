import test from "node:test";
import assert from "node:assert/strict";
import { STATUSES, ADAPTERS, makeRecord, validateRecord, appKeyFor, scanForSecrets } from "../src/connection-record.js";

test("makeRecord gives an id per app and device, starting empty", () => {
  const record = makeRecord({ appKey: "swiggy", device: "mac", now: () => "2026-12-14T00:00:00.000Z" });
  assert.equal(record.id, "swiggy@mac");
  assert.equal(record.status, "none");
  assert.equal(record.generation, 0);
  assert.equal(record.revoked, false);
  assert.equal(record.tokenRef, null);
  assert.equal(record.updatedBy, "mac");
  assert.ok(STATUSES.includes(record.status));
  assert.deepEqual(ADAPTERS, ["official-mcp", "discovered-mcp", "mac-native", "android-native", "website"]);
});

test("validateRecord accepts a clean record and refuses bad ones", () => {
  const good = { ...makeRecord({ appKey: "swiggy", device: "phone", now: () => "2026-12-14T00:00:00.000Z" }), status: "connected", adapter: "official-mcp", tokenRef: "mcp-mcp-swiggy-com", answers: { use: "Compare biryani" } };
  assert.equal(validateRecord(good).ok, true);
  for (const bad of [
    { ...good, tokenRef: "has space" },
    { ...good, answers: { use: "x".repeat(301) } },
    { ...good, status: "bogus" },
    { ...good, adapter: "magic" },
    { ...good, device: "tablet" },
    { ...good, answers: { use: "sk-abcdefghijklmnopqrstuvwxyz" } },
    { ...good, token: "abc" },
    { ...good, id: "other@mac" },
    null,
  ]) assert.equal(validateRecord(bad).ok, false);
});

test("validateRecord drops nothing silently: an unknown key makes the record invalid", () => {
  const record = makeRecord({ appKey: "notes", device: "mac" });
  assert.equal(validateRecord({ ...record, password: "x" }).ok, false);
});

test("the same app on both devices gets one app key", () => {
  assert.equal(appKeyFor("Swiggy"), "swiggy");
  assert.equal(appKeyFor("com.swiggy.android"), "swiggy");
  assert.equal(appKeyFor("com.apple.Notes"), "notes");
  assert.equal(appKeyFor("Notes"), "notes");
  assert.equal(appKeyFor("Some App Name!"), "some-app-name");
});

test("scanForSecrets flags token-like text and passes a normal record", () => {
  assert.ok(scanForSecrets("Bearer abc.def.ghi").length > 0);
  assert.ok(scanForSecrets("x".repeat(10) + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0").length > 0);
  assert.ok(scanForSecrets("ghp_" + "a".repeat(30)).length > 0);
  assert.ok(scanForSecrets("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij").length > 0);
  assert.deepEqual(scanForSecrets(JSON.stringify(makeRecord({ appKey: "swiggy", device: "mac" }))), []);
});

test("a loopback http sign-in link is refused unless the test flag is set", () => {
  const record = { ...makeRecord({ appKey: "demo", device: "mac" }), requirements: [{ key: "s", kind: "sign-in", label: "Sign in", done: false, url: "http://127.0.0.1:5000/x" }] };
  delete process.env.AGENT_ALLOW_LOOPBACK_SIGNIN;
  assert.equal(validateRecord(record).ok, false);
  process.env.AGENT_ALLOW_LOOPBACK_SIGNIN = "1";
  try { assert.equal(validateRecord(record).ok, true); } finally { delete process.env.AGENT_ALLOW_LOOPBACK_SIGNIN; }
});
