// The pairing offer shown as a QR code on the laptop and read by the phone. It carries the relay address, a pair id,
// the laptop's public key and a one-time token, and expires after ten minutes.
import { randomBytes } from "node:crypto";

const base64url = /^[A-Za-z0-9_-]+$/;
const privateHost = /^(?:localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|[a-z0-9-]+\.local)$/i;

export function createPairingOffer({ relayUrl, publicKey, now = Date.now, ttlMs = 10 * 60_000 }) {
  checkRelay(relayUrl);
  if (!base64url.test(publicKey ?? "")) throw new TypeError("publicKey must be base64url");
  const offer = { pairId: randomBytes(16).toString("base64url"), token: randomBytes(24).toString("base64url"), expiresAt: now() + ttlMs };
  const query = new URLSearchParams({ v: "1", r: relayUrl, p: offer.pairId, k: publicKey, t: offer.token, e: String(offer.expiresAt) });
  return { ...offer, uri: `personalagent://pair?${query}` };
}

function checkRelay(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError("The relay address is not a valid URL."); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && privateHost.test(url.hostname))) throw new TypeError("The relay must use https, or http on a private network.");
  if (url.username || url.password || url.search || url.hash) throw new TypeError("The relay address must not carry credentials or a query.");
  return url;
}

export function parsePairingUri(uri, now = Date.now) {
  let url;
  try { url = new URL(uri); } catch { throw new TypeError("This is not a pairing code."); }
  if (url.protocol !== "personalagent:" || url.hostname !== "pair") throw new TypeError("This is not a pairing code.");
  const get = name => url.searchParams.get(name) ?? "";
  if (get("v") !== "1") throw new TypeError("This pairing code is from a different version.");
  const relayUrl = checkRelay(get("r")).origin + checkRelay(get("r")).pathname.replace(/\/$/, "");
  const pairId = get("p"); const publicKey = get("k"); const token = get("t"); const expiresAt = Number(get("e"));
  if (!/^[A-Za-z0-9_-]{22,64}$/.test(pairId) || !/^[A-Za-z0-9_-]{22,128}$/.test(token) || !base64url.test(publicKey) || publicKey.length < 40) throw new TypeError("The pairing code is damaged.");
  if (!Number.isFinite(expiresAt) || expiresAt <= now()) throw new RangeError("This pairing code has expired. Show a new one on the laptop.");
  return { relayUrl, pairId, publicKey, token, expiresAt };
}
