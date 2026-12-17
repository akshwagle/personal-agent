// The phone's side of "command the Mac from anywhere", using only WebCrypto so it runs in the Android WebView and any browser.
// Wire format matches src/e2e.js: X25519 keys as base64url DER, HKDF-SHA256 (salt = pair id, info "personal-agent/v1"),
// AES-256-GCM with the tag placed before the ciphertext and "pairId|direction|counter" as associated data.
const enc = new TextEncoder();
const dec = new TextDecoder();
const spkiPrefix = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00]);

export const toB64 = bytes => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
export const fromB64 = text => {
  const pad = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  return Uint8Array.from(atob(pad), c => c.charCodeAt(0));
};

export async function generateIdentity() {
  const pair = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  return { publicKey: toB64(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey))), privateKey: pair.privateKey };
}

export async function deriveKey(privateKey, theirPublic, pairId) {
  const pub = await crypto.subtle.importKey("spki", fromB64(theirPublic), { name: "X25519" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "X25519", public: pub }, privateKey, 256);
  const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode(pairId), info: enc.encode("personal-agent/v1") },
    base, { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}

const aad = ({ pairId, direction, counter }) => enc.encode(`${pairId}|${direction}|${counter}`);

export async function seal(key, payload, context) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(context), tagLength: 128 }, key, enc.encode(JSON.stringify(payload))));
  const body = out.subarray(0, out.length - 16); const tag = out.subarray(out.length - 16);
  const joined = new Uint8Array(12 + 16 + body.length);
  joined.set(iv, 0); joined.set(tag, 12); joined.set(body, 28);
  return toB64(joined);
}

export async function open(key, sealed, context) {
  const raw = fromB64(sealed);
  if (raw.length < 29) throw new Error("Message is too short.");
  const joined = new Uint8Array(raw.length - 12);
  joined.set(raw.subarray(28), 0); joined.set(raw.subarray(12, 28), raw.length - 28);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: aad(context), tagLength: 128 }, key, joined);
  return JSON.parse(dec.decode(plain));
}

export function parsePairingUri(uri, now = Date.now()) {
  let url;
  try { url = new URL(uri.trim()); } catch { throw new Error("This is not a pairing code."); }
  if (url.protocol !== "personalagent:" || url.hostname !== "pair") throw new Error("This is not a pairing code.");
  const get = name => url.searchParams.get(name) ?? "";
  if (get("v") !== "1") throw new Error("This pairing code is from a different version.");
  let relay;
  try { relay = new URL(get("r")); } catch { throw new Error("The pairing code is damaged."); }
  if (relay.protocol !== "https:" && relay.protocol !== "http:") throw new Error("The pairing code is damaged.");
  const relayUrl = relay.origin + relay.pathname.replace(/\/$/, "");
  const pairId = get("p"); const publicKey = get("k"); const token = get("t"); const expiresAt = Number(get("e"));
  if (!/^[A-Za-z0-9_-]{22,64}$/.test(pairId) || !/^[A-Za-z0-9_-]{22,128}$/.test(token) || !/^[A-Za-z0-9_-]{40,}$/.test(publicKey)) throw new Error("The pairing code is damaged.");
  if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new Error("This pairing code has expired. Show a new one on the Mac.");
  return { relayUrl, pairId, publicKey, token };
}

// Pairs with the Mac: derives the shared key, sends the public key as a plain hello, and returns what to keep on this phone.
export async function joinFromCode(uri, { fetchFn = fetch.bind(globalThis), now = Date.now() } = {}) {
  const scanned = parsePairingUri(uri, now);
  const identity = await generateIdentity();
  const key = await deriveKey(identity.privateKey, scanned.publicKey, scanned.pairId);
  const response = await fetchFn(`${scanned.relayUrl}/v1/m/${scanned.pairId}/to-laptop`, {
    method: "POST", headers: { authorization: `Bearer ${scanned.token}`, "content-type": "application/json" },
    body: JSON.stringify({ sealed: identity.publicKey, counter: 0 }) });
  if (!response.ok) throw new Error("The relay did not accept this pairing. Show a new code on the Mac.");
  return { relayUrl: scanned.relayUrl, pairId: scanned.pairId, token: scanned.token, key: toB64(new Uint8Array(await crypto.subtle.exportKey("raw", key))) };
}

// A paired phone: send commands and read the Mac's replies. `store` holds counters ({get,set}) so a reload never reuses one.
export async function connectLink(link, { fetchFn = fetch.bind(globalThis), store, now = Date.now } = {}) {
  const key = await crypto.subtle.importKey("raw", fromB64(link.key), "AES-GCM", false, ["encrypt", "decrypt"]);
  const base = `${link.relayUrl}/v1/m/${link.pairId}`;
  const headers = { authorization: `Bearer ${link.token}`, "content-type": "application/json" };
  const read = (name, fallback) => store.get(name) ?? fallback;
  return {
    async send(id, text) {
      const counter = read("sendCounter", 0) + 1;
      store.set("sendCounter", counter);
      const sealed = await seal(key, { type: "command", id, text, sentAt: now() }, { pairId: link.pairId, direction: "to-laptop", counter });
      const response = await fetchFn(`${base}/to-laptop`, { method: "POST", headers, body: JSON.stringify({ sealed, counter }) });
      if (!response.ok) throw new Error("The relay did not accept the command.");
    },
    async replies() {
      // A migrated legacy mailbox can restart its sequence below this phone's old cursor.
      const response = await fetchFn(`${base}/to-phone?after=0&afterCounter=${read("recvCounter", -1)}`, { headers });
      if (!response.ok) throw new Error("The relay could not be reached.");
      const { messages } = await response.json();
      const out = [];
      for (const message of messages) {
        const last = read("recvCounter", -1);
        if (!Number.isInteger(message.counter) || message.counter <= last) continue;
        try { out.push(await open(key, message.sealed, { pairId: link.pairId, direction: "to-phone", counter: message.counter })); store.set("recvCounter", message.counter); }
        catch { /* not ours, or tampered: ignore */ }
      }
      return out;
    },
  };
}
