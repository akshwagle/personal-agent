import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateDataDir } from "./data-dir.js";

const filename = ".dashboard-owner-session.json";
const context = "personal-agent-dashboard-owner-v1";
const credentialFields = ["version", "generation", "key"];
const ticketFields = ["version", "generation", "audience", "origin", "issuedAt", "expiresAt", "nonce", "mac"];
const maxLifetime = 60_000;
const maxUsedNonces = 4096;
const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const milliseconds = value => Number.isSafeInteger(value) && value >= 0;
const exactFields = (value, fields) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const invalidCredentials = () => new Error("The private dashboard owner credential is unavailable or invalid.");
const invalidTicket = () => new Error("The dashboard owner ticket destination or lifetime is invalid.");

function validDestination(audience, origin) {
  if (typeof origin !== "string") return false;
  const match = /^(https?):\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(origin);
  if (!match || match[0] !== origin || Number(match[2]) < 1024 || Number(match[2]) > 65535) return false;
  return audience === "browser" && match[1] === "http" || audience === "native" && match[1] === "https";
}

function validCredentials(value) {
  return exactFields(value, credentialFields) && value.version === 1 && hex(value.generation) && hex(value.key);
}

function load(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw invalidCredentials();
  }
  try {
    const info = fstatSync(fd);
    const limit = 512;
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o600 || info.nlink !== 1 || info.size > limit) {
      throw invalidCredentials();
    }
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > limit) throw invalidCredentials();
    const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
    if (!validCredentials(record)) throw invalidCredentials();
    return Object.freeze(record);
  } catch {
    throw invalidCredentials();
  } finally {
    closeSync(fd);
  }
}

function publish(path, record) {
  const temporary = path + "." + randomBytes(12).toString("hex");
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(record) + "\n", { flush: true }); }
    finally { closeSync(fd); }
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

// Sign exact UTF-8 lines with decimal millisecond times and no final newline.
function signature(key, { generation, audience, origin, issuedAt, expiresAt, nonce }) {
  const payload = [context, generation, audience, origin, issuedAt, expiresAt, nonce].join("\n");
  return createHmac("sha256", key).update(payload, "utf8").digest();
}

export function readDashboardOwnerCredentials({ dataDir } = {}) {
  const record = load(join(privateDataDir(dataDir), filename));
  if (!record) throw invalidCredentials();
  return record;
}

export function issueDashboardOwnerTicket({ credentials, audience, origin, now = Date.now(), ttlMs = 30_000 } = {}) {
  if (!validCredentials(credentials)) throw invalidCredentials();
  if (!validDestination(audience, origin) || !milliseconds(now) || !milliseconds(ttlMs) || ttlMs === 0 || ttlMs > maxLifetime) {
    throw invalidTicket();
  }
  const expiresAt = now + ttlMs;
  if (!milliseconds(expiresAt)) throw invalidTicket();
  const ticket = { version: 1, generation: credentials.generation, audience, origin, issuedAt: now, expiresAt, nonce: randomBytes(32).toString("hex") };
  const mac = signature(Buffer.from(credentials.key, "hex"), ticket).toString("hex");
  return Object.freeze({ ...ticket, mac });
}

export function createDashboardOwnerSession({ dataDir, now = Date.now } = {}) {
  if (typeof now !== "function") throw invalidCredentials();
  const path = join(privateDataDir(dataDir), filename);
  // Preserve an unsafe or malformed existing path and fail without publishing a key to it.
  load(path);
  const generation = randomBytes(32).toString("hex");
  const key = randomBytes(32);
  publish(path, { version: 1, generation, key: key.toString("hex") });
  const used = new Map();
  let nextExpiry = Infinity;
  let lastTime = -1;
  let closed = false;

  function isCurrent() {
    if (closed) return false;
    try {
      const current = load(path);
      if (current?.generation === generation && timingSafeEqual(Buffer.from(current.key, "hex"), key)) return true;
      close();
    } catch { close(); }
    return false;
  }

  function consume(ticket, destination) {
    const { audience, origin } = destination ?? {};
    if (closed || !validDestination(audience, origin) || !exactFields(ticket, ticketFields) || ticket.version !== 1 ||
        ticket.generation !== generation || ticket.audience !== audience || ticket.origin !== origin || !hex(ticket.nonce) ||
        !hex(ticket.mac) || !milliseconds(ticket.issuedAt) || !milliseconds(ticket.expiresAt) ||
        ticket.expiresAt <= ticket.issuedAt || ticket.expiresAt - ticket.issuedAt > maxLifetime) return false;
    const time = now();
    // A clock rollback must not make a pruned ticket valid again.
    if (!milliseconds(time) || time < lastTime) return false;
    lastTime = time;
    if (ticket.issuedAt > time || ticket.expiresAt <= time || used.has(ticket.nonce)) return false;
    if (!timingSafeEqual(Buffer.from(ticket.mac, "hex"), signature(key, ticket)) || !isCurrent()) return false;

    if (time >= nextExpiry) {
      nextExpiry = Infinity;
      for (const [nonce, expiresAt] of used) {
        if (expiresAt <= time) used.delete(nonce);
        else nextExpiry = Math.min(nextExpiry, expiresAt);
      }
    }
    // Refuse new tickets at capacity instead of evicting a still-valid nonce.
    if (used.size >= maxUsedNonces) return false;
    used.set(ticket.nonce, ticket.expiresAt);
    nextExpiry = Math.min(nextExpiry, ticket.expiresAt);
    return true;
  }

  function close() {
    if (closed) return false;
    closed = true;
    key.fill(0);
    used.clear();
    return true;
  }

  return Object.freeze({ generation, isCurrent, consume, close });
}
