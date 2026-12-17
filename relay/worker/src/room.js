// Signaling room for the direct phone-Mac link. Pure logic shared by the Cloudflare Worker (src/index.js) and the
// local test server (scripts/signal-dev.mjs). It only ever carries sealed connection details: {"c":<counter>,"s":"<base64url>"}.
// It cannot read them, and it keeps only a SHA-256 hash of the room token, never the token.
import { createHash, timingSafeEqual } from "node:crypto";

export const SIDES = Object.freeze(["mac", "phone"]);
export const PROTOCOL = "pa.v1";
export const PAIR_ID = /^[A-Za-z0-9_-]{22,64}$/;
export const TOKEN = /^[A-Za-z0-9_-]{22,128}$/;
const SEALED = /^\{"c":(?:0|[1-9][0-9]{0,15}),"s":"[A-Za-z0-9_-]{39,}"\}$/;
const HASH = /^[0-9a-f]{64}$/;
const other = side => (side === "mac" ? "phone" : "mac");
const isSide = side => side === "mac" || side === "phone";
const OAUTH_STATE = /^[A-Za-z0-9_-]{16,128}$/;
const OAUTH_TTL_MS = 60_000;
const OAUTH_MAX = 5;
const digest = token => createHash("sha256").update(token, "utf8").digest();

// Constant-time comparison of two secrets of any length (both are hashed first). Empty or oversized values never match.
export function secretMatches(given, expected) {
  if (typeof given !== "string" || typeof expected !== "string" || !given || !expected || given.length > 512 || expected.length > 512) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

export const isSealedMessage = (msg, maxBytes = 8192) => typeof msg === "string" && msg.length <= maxBytes && SEALED.test(msg);

// state: a value from snapshot(), restored after a Durable Object wakes. save(state) is called after every change to it.
export function createRoom({ now = Date.now, ttlMs = 600_000, maxQueued = 64, maxBytes = 8192, state = null, save = () => {} } = {}) {
  // undefined = never claimed; null = stored hash unusable (locked, cannot be claimed again).
  let tokenHash = state == null ? undefined : HASH.test(state.tokenHash ?? "") ? Buffer.from(state.tokenHash, "hex") : state.tokenHash == null ? undefined : null;
  const queues = { mac: [], phone: [] };
  for (const side of SIDES) {
    const list = Array.isArray(state?.queues?.[side]) ? state.queues[side] : [];
    queues[side] = list.filter(item => Number.isFinite(item?.at) && typeof item?.msg === "string").slice(-maxQueued).map(({ at, msg }) => ({ at, msg }));
  }
  const peers = { mac: null, phone: null };
  // Sign-in codes handed over by a phone browser, waiting for the Mac: sha256(state) -> { code, at }. The Mac registers the state first
  // (code null); a deposit for any other state is refused, so a stranger who knows the pair id cannot fill the slots. Single use, 60 seconds.
  const codes = new Map((Array.isArray(state?.oauth) ? state.oauth : []).filter(item => HASH.test(item?.h ?? "") && (typeof item?.code === "string" || item?.code === null) && Number.isFinite(item?.at)).map(item => [item.h, { code: item.code, at: item.at }]));
  const stateHash = value => createHash("sha256").update(value, "utf8").digest("hex");
  const dropOldCodes = () => { let changed = false; for (const [key, item] of codes) if (item.at <= now() - OAUTH_TTL_MS) { codes.delete(key); changed = true; } return changed; };

  const snapshot = () => ({ v: 1, oauth: [...codes].map(([h, item]) => ({ h, ...item })), tokenHash: tokenHash ? tokenHash.toString("hex") : tokenHash === null ? "locked" : null,
    queues: { mac: queues.mac.map(item => ({ ...item })), phone: queues.phone.map(item => ({ ...item })) } });
  const persist = () => save(snapshot());

  const check = token => {
    if (!tokenHash || typeof token !== "string" || !TOKEN.test(token)) return false;
    return timingSafeEqual(tokenHash, digest(token));
  };
  // An unclaimed room is claimed only when the adapter says this caller may claim it (the owner's Mac);
  // afterwards only that token passes. Claiming is never the default.
  const authorize = (token, { claim = false } = {}) => {
    if (typeof token !== "string" || !TOKEN.test(token)) return false;
    if (tokenHash === undefined) {
      if (claim !== true) return false;
      tokenHash = digest(token);
      persist();
      return true;
    }
    return check(token);
  };

  const prune = side => {
    const cutoff = now() - ttlMs;
    const kept = queues[side].filter(item => item.at > cutoff);
    if (kept.length === queues[side].length) return false;
    queues[side] = kept;
    return true;
  };

  // Drops expired entries from both queues (an alarm calls this for rooms nobody visits). The claim is never touched.
  const pruneAll = () => {
    const changed = [prune("mac"), prune("phone"), dropOldCodes()].some(Boolean);
    if (changed) persist();
    return changed;
  };
  const nextExpiry = () => {
    let first = null;
    for (const side of SIDES) for (const item of queues[side]) if (first === null || item.at + ttlMs < first) first = item.at + ttlMs;
    for (const item of codes.values()) if (first === null || item.at + OAUTH_TTL_MS < first) first = item.at + OAUTH_TTL_MS;
    return first;
  };

  const flush = side => {
    let changed = prune(side);
    while (queues[side].length && peers[side]) {
      try { peers[side].send(queues[side][0].msg); } catch { peers[side] = null; break; }
      queues[side].shift();
      changed = true;
    }
    if (changed) persist();
  };

  // Attach an already authenticated connection for `side`, replacing any older one, and hand it what was queued.
  const resume = (side, send) => {
    if (!isSide(side) || typeof send !== "function") throw new Error("rejected");
    const peer = { send };
    peers[side] = peer;
    flush(side);
    return () => { if (peers[side] === peer) peers[side] = null; };
  };

  // Pass a message from an authenticated connection on `from` to the other side, or queue it for up to ttlMs.
  const forward = (from, msg) => {
    if (!isSide(from) || !isSealedMessage(msg, maxBytes)) return "rejected";
    const to = other(from);
    if (peers[to]) {
      try { peers[to].send(msg); return "sent"; } catch { peers[to] = null; }
    }
    prune(to);
    queues[to].push({ at: now(), msg });
    if (queues[to].length > maxQueued) queues[to].splice(0, queues[to].length - maxQueued);
    persist();
    return "queued";
  };

  return {
    join(side, token, send, { claim = false } = {}) {
      if (!isSide(side) || typeof send !== "function" || !authorize(token, { claim })) throw new Error("rejected");
      return resume(side, send);
    },
    deliver(from, token, msg) {
      if (!isSide(from) || !check(token)) return "rejected";
      return forward(from, msg);
    },
    /** The Mac announces the state of a sign-in it just started. Only the room's token may do this; at most five wait at once. */
    oauthExpect(token, stateValue) {
      if (!check(token) || !OAUTH_STATE.test(stateValue ?? "")) return false;
      dropOldCodes();
      if (codes.size >= OAUTH_MAX) return false;
      codes.set(stateHash(stateValue), { code: null, at: now() });
      persist();
      return true;
    },
    /** A phone browser's sign-in return. Only a state the Mac announced is taken, once, and none is kept past 60 seconds. */
    oauthDeposit(stateValue, code) {
      if (!tokenHash || !OAUTH_STATE.test(stateValue ?? "") || typeof code !== "string" || !code || code.length > 2048) return false;
      dropOldCodes();
      const item = codes.get(stateHash(stateValue));
      if (!item || item.code !== null) return false;
      item.code = code;
      persist();
      return true;
    },
    /** The Mac collects the code for a state it started. The code is deleted as it is read. */
    oauthTake(token, stateValue) {
      if (!check(token) || !OAUTH_STATE.test(stateValue ?? "")) return null;
      dropOldCodes();
      const key = stateHash(stateValue);
      const item = codes.get(key);
      if (!item || item.code === null) { persist(); return null; }
      codes.delete(key);
      persist();
      return item.code;
    },
    check,
    authorize,
    resume,
    forward,
    snapshot,
    prune: pruneAll,
    nextExpiry,
  };
}

// Parses a request for either route. header(name) returns a header value or null. Returns { error: status } on refusal.
//   GET  /v1/room/:pairId?side=mac|phone  (WebSocket upgrade)
//   POST /v1/turn/:pairId
// The token comes from "Authorization: Bearer <token>", or, for the room only (browsers cannot set headers on a
// WebSocket), from the subprotocol list "pa.v1, bearer.<token>"; the server then answers with subprotocol "pa.v1".
export function parseRequest({ method, url, header }) {
  let parsed;
  try { parsed = new URL(url); } catch { return { error: 404 }; }
  const oauth = /^\/v1\/o\/([^/]+)\/(callback|take|expect)$/.exec(parsed.pathname);
  if (oauth) {
    if (!PAIR_ID.test(oauth[1])) return { error: 404 };
    if (method !== "GET") return { error: 405 };
    const state = parsed.searchParams.get("state") ?? "";
    if (!OAUTH_STATE.test(state)) return { error: 400 };
    if (oauth[2] === "callback") {
      const code = parsed.searchParams.get("code") ?? "";
      return code && code.length <= 2048 ? { route: "oauth-in", pairId: oauth[1], state, code } : { error: 400 };
    }
    const token = /^Bearer ([A-Za-z0-9_-]{22,128})$/.exec(header("authorization") ?? "")?.[1] ?? null;
    if (oauth[2] === "expect") return token ? { route: "oauth-expect", pairId: oauth[1], state, token } : { error: 401 };
    return token ? { route: "oauth-out", pairId: oauth[1], state, token } : { error: 401 };
  }
  const match = /^\/v1\/(room|turn)\/([^/]+)$/.exec(parsed.pathname);
  if (!match || !PAIR_ID.test(match[2])) return { error: 404 };
  const [, route, pairId] = match;
  const bearer = /^Bearer ([A-Za-z0-9_-]{22,128})$/.exec(header("authorization") ?? "")?.[1] ?? null;
  if (route === "turn") {
    if (method !== "POST") return { error: 405 };
    return bearer ? { route, pairId, token: bearer } : { error: 401 };
  }
  if (method !== "GET") return { error: 405 };
  const side = parsed.searchParams.get("side");
  if (!isSide(side)) return { error: 400 };
  const offered = (header("sec-websocket-protocol") ?? "").split(",").map(item => item.trim()).filter(Boolean);
  const protocol = offered.includes(PROTOCOL) ? PROTOCOL : null;
  const fromProtocol = offered.map(item => /^bearer\.([A-Za-z0-9_-]{22,128})$/.exec(item)?.[1]).find(Boolean) ?? null;
  const token = bearer ?? (protocol ? fromProtocol : null);
  if (!token) return { error: 401 };
  const upgrade = (header("upgrade") ?? "").toLowerCase() === "websocket";
  // x-pa-owner: the Worker's OWNER_KEY, sent by the Mac on every join; it lets the owner's Mac claim a new room.
  const owner = header("x-pa-owner");
  return { route, pairId, side, token, protocol, upgrade, owner: owner == null ? null : String(owner) };
}

// Checks Cloudflare's generate-ice-servers answer and drops port-53 URLs, which browsers block (they only time out).
export function pickIceServers(answer) {
  const list = answer?.iceServers;
  const bad = () => new Error("The TURN service returned no usable iceServers.");
  if (!Array.isArray(list) || list.length === 0 || list.length > 8) throw bad();
  const servers = [];
  for (const server of list) {
    const urls = (Array.isArray(server?.urls) ? server.urls : [server?.urls]).filter(u => typeof u === "string");
    if (!urls.length || urls.some(u => !/^(stun|turns?):[A-Za-z0-9.-]+(:\d{1,5})?(\?transport=(udp|tcp))?$/.test(u))) throw bad();
    const kept = urls.filter(u => !/:53(\?|$)/.test(u));
    if (!kept.length) continue;
    const out = { urls: kept };
    if (server.username !== undefined || server.credential !== undefined) {
      if (typeof server.username !== "string" || typeof server.credential !== "string") throw bad();
      out.username = server.username;
      out.credential = server.credential;
    }
    servers.push(out);
  }
  if (!servers.length) throw bad();
  return servers;
}

export const CORS = Object.freeze({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "600",
});
