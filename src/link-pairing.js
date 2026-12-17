// Pairing the phone for the direct link, and the Mac's one live link. The dashboard shows a QR code holding the
// signaling address, a new room (id and token) and this Mac's one-time public key. The Mac claims the room before
// the code is shown, the phone answers with its public key, and both derive the same key. The pairing is kept only
// in the Keychain (entry "direct-link"); settings hold the signaling address, a pairing time and the send counter.
import { randomBytes } from "node:crypto";
import { createDirectLink, loadLinkRecord, turnIceServers } from "./direct-link.js";
import { deriveKey, generateIdentity } from "./e2e.js";
export { parseLinkUri, phoneJoinV2 } from "../public/mobile/direct-link.js";

const TTL_MS = 10 * 60_000;
const JOIN_MS = 10_000;
const MAX_QR_BYTES = 271; // public/qr.js
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");

// https, or http on loopback for tests.
export function signalAddress(value) {
  let url;
  try { url = new URL(String(value).trim()); } catch { throw new TypeError("Enter the connection server address, starting with https://."); }
  const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((url.protocol !== "https:" && !loopback) || url.username || url.password || url.search || url.hash) {
    throw new TypeError("Enter the connection server address, starting with https://.");
  }
  return url.href.replace(/\/$/, "");
}

export function createLinkOffer({ signalUrl, now = Date.now, ttlMs = TTL_MS }) {
  const server = signalAddress(signalUrl);
  const identity = generateIdentity();
  const pairId = randomBytes(16).toString("base64url");
  const token = randomBytes(24).toString("base64url");
  const expiresAt = now() + ttlMs;
  const uri = "pa2://pair?" + new URLSearchParams({ s: server, p: pairId, t: token, k: identity.publicKey, e: String(expiresAt) });
  if (Buffer.byteLength(uri) > MAX_QR_BYTES) throw new RangeError("That connection server address is too long for a pairing code.");
  return { uri, pairId, token, privateKey: identity.privateKey, expiresAt };
}

const missingAddress = "Add the connection server address.";
const missingKey = "Add this Mac's owner key: run node scripts/relay-owner-key.mjs once.";
const missingGateway = "Turn on the phone gateway: start the agent with AGENT_MOBILE_PORT set.";
const unsaved = "Could not save the pairing in the Keychain. Show a new pairing code and try again.";

// `gateway()` is { port, origin } while the loopback mobile server listens. `deviceCode()` makes the one-time code
// that the phone uses to get its device token; it goes to the phone sealed. One link serves one phone: the device
// paired over it is remembered (settings "deviceId") and revoked when the link is removed or replaced.
export function createLinkPairing({ secrets, settings, gateway, deviceCode, revokeDevice = () => {}, createLink = createDirectLink,
  iceServers = turnIceServers, audit, log, now = Date.now, ttl = TTL_MS, joinTimeout = JOIN_MS }) {
  let active = null;
  let pending = null;
  let stopped = false;
  let used = false; // A link was made, so node-datachannel may be loaded.
  let stored = Promise.resolve(); // Keychain writes, in order.
  let problem = null; // Why the last scanned pairing was not kept.
  let turn = Promise.resolve(); // begin, unpair and start, one at a time.
  const serial = work => {
    const next = turn.then(work);
    turn = next.catch(() => {});
    return next;
  };
  const note = action => { try { audit?.append({ actor: "owner", action, detail: {} }); } catch { /* best effort */ } };
  const counter = { get: () => settings.get("counter"), set: value => settings.set("counter", value) };
  const ownerKey = async () => {
    const value = await secrets.get("relay-owner-key").catch(() => null);
    return typeof value === "string" && /^[\x21-\x7e]{1,512}$/.test(value) ? value : null;
  };
  const make = (record, extra) => {
    used = true;
    return createLink({ ...record, mobilePort: gateway().port, origin: gateway().origin,
      counter, log, iceServers: () => iceServers(record), ...extra });
  };

  function dropDevice() {
    const id = settings.get("deviceId");
    if (!id) return;
    revokeDevice(id);
    settings.set("deviceId", null);
  }

  function cancelPending() {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.link.stop();
    pending = null;
  }

  // Called by the pending link with the phone's public key. The first valid one wins and that link becomes the live one.
  function accept(attempt, publicKey) {
    const { offer, signalUrl } = attempt;
    const bytes = Buffer.from(publicKey, "base64url");
    if (pending !== attempt || now() >= offer.expiresAt || bytes.length !== 44 || !bytes.subarray(0, 12).equals(SPKI_X25519)) return null;
    let key;
    try { key = deriveKey(offer.privateKey, publicKey, offer.pairId); } catch { return null; }
    clearTimeout(attempt.timer);
    pending = null;
    const record = { signalUrl, pairId: offer.pairId, token: offer.token, key: key.toString("base64url") };
    // The old pairing stays until the new one is saved, and the phone gets its device code only after that.
    // The Keychain helper refuses quotes, so the record is stored as base64url JSON.
    const welcome = stored.then(() => secrets.set("direct-link", Buffer.from(JSON.stringify(record)).toString("base64url")))
      .then(() => {
        active?.stop();
        active = attempt.link;
        // Revoked first, so that its place is free for the new device.
        try { dropDevice(); } catch { log?.("could not revoke the previous phone; revoke it under Paired devices"); }
        settings.set("pairedAt", now());
        note("link_paired");
        let code = null;
        try { code = deviceCode(); } catch { code = null; }
        return code ? { type: "pair", code } : null;
      })
      .catch(() => {
        attempt.link.stop();
        problem = unsaved;
        log?.("could not save the pairing in the Keychain");
        return null;
      });
    stored = welcome;
    return { key, welcome };
  }

  return {
    begin(address) {
      return serial(async () => {
        if (address !== undefined) settings.set("signalUrl", signalAddress(address));
        const signalUrl = settings.get("signalUrl");
        if (!signalUrl) throw new RangeError(missingAddress);
        if (!gateway()) throw new RangeError(missingGateway);
        const owner = await ownerKey();
        if (!owner) throw new RangeError(missingKey);
        cancelPending();
        problem = null;
        const offer = createLinkOffer({ signalUrl, now, ttlMs: ttl });
        const attempt = { offer, signalUrl, link: null, timer: null };
        let joined;
        const claimed = new Promise(resolve => { joined = resolve; });
        attempt.link = make({ signalUrl, pairId: offer.pairId, token: offer.token },
          { key: null, ownerKey: owner, onJoined: () => joined(true), onHello: publicKey => accept(attempt, publicKey) });
        pending = attempt;
        let timer;
        try {
          await attempt.link.start();
          // The Mac must hold the room before anyone can see the code.
          if (!await Promise.race([claimed, new Promise(resolve => { timer = setTimeout(resolve, joinTimeout, false); })])) {
            throw new RangeError("Could not reach the connection server. Check the address, and run node scripts/relay-owner-key.mjs again.");
          }
        } catch (error) {
          cancelPending();
          throw error;
        } finally { clearTimeout(timer); }
        if (pending === attempt) {
          attempt.timer = setTimeout(cancelPending, ttl);
          attempt.timer.unref?.();
        }
        note("link_pair_started");
        return { uri: offer.uri, expiresAt: offer.expiresAt };
      });
    },
    // Starts the saved pairing, if there is one (worker start).
    start() {
      return serial(async () => {
        const record = await loadLinkRecord(secrets);
        if (!record || stopped || active || !gateway()) return;
        const link = make(record);
        await link.start();
        if (stopped) return link.stop();
        active = link;
      });
    },
    async status() {
      const missing = [];
      if (!gateway()) missing.push(missingGateway);
      if (!settings.get("signalUrl")) missing.push(missingAddress);
      if (!await ownerKey()) missing.push(missingKey);
      await stored;
      if (problem) missing.push(problem);
      return { signalUrl: settings.get("signalUrl") ?? null, paired: !!settings.get("pairedAt"), pairing: !!pending,
        expiresAt: pending?.offer.expiresAt ?? null, missing, ...this.summary() };
    },
    // Connection state for status files and the dashboard; no secrets and no Keychain access.
    summary: () => ({ state: active?.state() ?? "idle", path: active?.stats().path ?? null }),
    // The mobile gateway calls this for each new device. Only the live link reaches the gateway.
    devicePaired(id) {
      if (!active) return;
      if (settings.get("deviceId") !== id) dropDevice();
      settings.set("deviceId", id);
    },
    // A refused Keychain removal throws before anything changes, so the phone is never reported as unpaired.
    unpair() {
      return serial(async () => {
        cancelPending();
        await stored;
        await secrets.remove("direct-link");
        active?.stop();
        active = null;
        problem = null;
        dropDevice();
        settings.set("pairedAt", null);
        note("link_unpaired");
      });
    },
    async stop() {
      stopped = true;
      cancelPending();
      await stored;
      active?.stop();
      active = null;
      return used;
    },
  };
}
