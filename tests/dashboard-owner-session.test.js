import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDashboardOwnerSession, issueDashboardOwnerTicket, readDashboardOwnerCredentials } from "../src/dashboard-owner-session.js";

const browser = { audience: "browser", origin: "http://127.0.0.1:4100" };
const native = { audience: "native", origin: "https://127.0.0.1:50123" };
const epoch = 1_800_000_000_000;
const ownerPath = dataDir => join(dataDir, ".dashboard-owner-session.json");

function directory(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "personal-agent-owner-session-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

function fixture(t) {
  const dataDir = directory(t);
  let time = epoch;
  const start = () => createDashboardOwnerSession({ dataDir, now: () => time });
  const session = start();
  const credentials = readDashboardOwnerCredentials({ dataDir });
  return { dataDir, session, credentials, start,
    ticket: (destination = browser, options) => issueDashboardOwnerTicket({ credentials, ...destination, now: time, ...options }),
    setTime(next) { time = next; } };
}

test("issues a versioned cross-language signature and accepts it once for the exact audience and origin", t => {
  const f = fixture(t);
  const { session, credentials } = f;
  const ticket = f.ticket();
  assert.deepEqual(Object.keys(session), ["generation", "isCurrent", "consume", "close"]);
  assert.equal(session.isCurrent(), true);
  assert.deepEqual(Object.keys(credentials), ["version", "generation", "key"]);
  for (const value of [credentials.generation, credentials.key, ticket.nonce, ticket.mac]) assert.match(value, /^[a-f0-9]{64}$/);
  assert.equal(session.generation, credentials.generation);
  const witness = `personal-agent-dashboard-owner-v1\n${session.generation}\nbrowser\nhttp://127.0.0.1:4100\n1800000000000\n1800000030000\n${ticket.nonce}`;
  assert.equal(ticket.mac, createHmac("sha256", Buffer.from(credentials.key, "hex")).update(witness, "utf8").digest("hex"));
  assert.equal(session.consume(ticket, { ...browser, origin: "http://127.0.0.1:4101" }), false);
  assert.equal(session.consume(ticket, native), false);
  assert.equal(session.consume(ticket, browser), true);
  assert.equal(session.consume(ticket, browser), false);
  const paired = f.ticket(native);
  assert.equal(session.consume(paired, browser), false);
  assert.equal(session.consume(paired, native), true);
  assert.equal(session.consume(paired, native), false);
});

test("rejects malformed, tampered, expired and future tickets or incorrect destination forms", t => {
  const f = fixture(t);
  const { session } = f;
  const ticket = f.ticket(browser, { ttlMs: 1000 });
  const tamperedMac = (ticket.mac[0] === "a" ? "b" : "a") + ticket.mac.slice(1);
  for (const changed of [null, [], {}, { ...ticket, version: 2 }, { ...ticket, generation: "2".repeat(64) }, { ...ticket, mac: tamperedMac },
    { ...ticket, expiresAt: ticket.expiresAt + 1 }, { ...ticket, expiresAt: ticket.issuedAt + 60_001 },
    { ...ticket, extra: true }, { ...ticket, nonce: "short" }]) assert.equal(session.consume(changed, browser), false);
  const future = f.ticket(browser, { now: epoch + 20_000 });
  assert.equal(session.consume(future, browser), false);
  assert.equal(session.consume(ticket, null), false);
  f.setTime(epoch + 1000);
  assert.equal(session.consume(ticket, browser), false);
  for (const origin of ["https://127.0.0.1:4100", "http://localhost:4100", "http://127.0.0.1:0400", "http://127.0.0.1:4100/", "http://127.0.0.1:65536",
    "http://127.0.0.1:900", "http://127.0.0.1:4100?query=value", "http://127.0.0.1:4100\n"]) {
    assert.throws(() => f.ticket({ ...browser, origin }), /destination or lifetime is invalid/);
  }
  for (const ttlMs of [-1, 0, 60_001, 1000.5, Number.POSITIVE_INFINITY, 100n]) {
    assert.throws(() => f.ticket(browser, { ttlMs }), /destination or lifetime is invalid/);
  }
  assert.throws(() => f.ticket(browser, { now: Number.MAX_SAFE_INTEGER, ttlMs: 1 }), /destination or lifetime is invalid/);
});

test("rotates the published key and generation while a stopped worker cannot retire the new credential", t => {
  const f = fixture(t);
  const oldTicket = f.ticket();
  const oldStored = readFileSync(ownerPath(f.dataDir));
  const next = f.start();
  const credentials = readDashboardOwnerCredentials({ dataDir: f.dataDir });
  assert.notEqual(credentials.generation, f.credentials.generation);
  assert.notEqual(credentials.key, f.credentials.key);
  assert.equal(f.session.isCurrent(), false);
  assert.equal(next.isCurrent(), true);
  assert.equal(next.consume(oldTicket, browser), false);
  assert.equal(f.session.consume(oldTicket, browser), false);
  assert.equal(f.session.close(), false);
  assert.deepEqual(readDashboardOwnerCredentials({ dataDir: f.dataDir }), credentials);
  const ticket = f.ticket(native, { credentials });
  assert.equal(next.consume(ticket, native), true);
  assert.equal(next.close(), true);
  assert.equal(next.isCurrent(), false);
  assert.equal(next.generation, credentials.generation);
  assert.equal(next.consume(f.ticket(native, { credentials }), native), false);
  assert.deepEqual(readDashboardOwnerCredentials({ dataDir: f.dataDir }), credentials);

  // Restoring an older file cannot reactivate a worker that observed rotation.
  writeFileSync(ownerPath(f.dataDir), oldStored, { mode: 0o600 });
  assert.equal(f.session.consume(oldTicket, browser), false);
  const third = f.start();
  assert.notEqual(third.generation, credentials.generation);
  assert.notEqual(third.generation, f.credentials.generation);
});

test("keeps credential files private, bounded, and closed to symbolic and hard links", t => {
  const f = fixture(t);
  const filename = ownerPath(f.dataDir);
  const tkt = f.ticket();
  const credentialFile = readFileSync(filename);
  assert.equal(statSync(filename).mode & 0o777, 0o600);
  assert.equal(statSync(filename).uid, process.getuid());
  assert.equal(statSync(filename).nlink, 1);
  const read = () => readDashboardOwnerCredentials({ dataDir: f.dataDir });
  const rejected = () => {
    assert.throws(read, /private dashboard owner credential/);
    assert.throws(f.start, /private dashboard owner credential/);
    assert.equal(f.session.isCurrent(), false);
    assert.equal(f.session.consume(tkt, browser), false);
  };
  chmodSync(filename, 0o644);
  rejected();
  assert.deepEqual(readFileSync(filename), credentialFile);
  rmSync(filename);
  const unrelated = join(f.dataDir, "unrelated.json");
  writeFileSync(unrelated, credentialFile, { mode: 0o600 });
  symlinkSync(unrelated, filename);
  rejected();
  assert.deepEqual(readFileSync(unrelated), credentialFile);
  rmSync(filename);
  linkSync(unrelated, filename);
  rejected();
  rmSync(filename);
  writeFileSync(filename, " ".repeat(513), { mode: 0o600 });
  rejected();
  assert.equal(statSync(filename).size, 513);
  rmSync(filename);
  assert.equal(f.session.consume(tkt, browser), false);
  assert.throws(read, /private dashboard owner credential/);
});

test("keeps every live used nonce at capacity and admits new tickets after expiration", t => {
  const f = fixture(t);
  const first = f.ticket(browser, { ttlMs: 10 });
  assert.equal(f.session.consume(first, browser), true);
  for (let index = 1; index < 4096; index++) assert.equal(f.session.consume(f.ticket(browser, { ttlMs: 10 }), browser), true);
  const next = f.ticket(native, { ttlMs: 60_000 });
  assert.equal(f.session.consume(next, native), false);
  assert.equal(f.session.consume(first, browser), false);
  f.setTime(epoch + 10);
  assert.equal(f.session.consume(next, native), true);
  f.setTime(epoch + 9);
  assert.equal(f.session.consume(first, browser), false);
  f.setTime(epoch + 11);
  assert.equal(f.session.consume(next, native), false);
  assert.equal(f.session.consume(f.ticket(), browser), true);
});
