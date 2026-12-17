// Pairing the phone with this laptop through a relay. The laptop shows a code (QR); the phone scans it, derives the shared key,
// and sends its public key as a plain "hello". Only someone who scanned the code knows the token, and the code expires in ten minutes.
import { createPairingOffer } from "./pairing.js";
import { deriveKey, generateIdentity } from "./e2e.js";

const spkiX25519 = Buffer.from("302a300506032b656e032100", "hex");

export function createRelayPairing({ settings, secrets, fetchFn = fetch, now = Date.now, audit }) {
  const note = (action, detail = {}) => { try { audit?.append({ actor: "owner", action, detail }); } catch { /* best effort */ } };
  let edits = Promise.resolve();
  function edit(work) {
    const next = edits.then(work);
    edits = next.catch(() => {});
    return next;
  }

  async function linkSecrets() { const raw = await secrets.get("relay-link"); return raw ? JSON.parse(raw) : null; }

  return {
    begin(relayUrl) {
      return edit(async () => {
        const identity = generateIdentity();
        const offer = createPairingOffer({ relayUrl, publicKey: identity.publicKey, now });
        await secrets.set("relay-pending", JSON.stringify({ privateKey: identity.privateKey, token: offer.token }));
        settings.set("relayPending", { relayUrl: offer.uri.includes("r=") ? new URL(offer.uri).searchParams.get("r") : relayUrl, pairId: offer.pairId, expiresAt: offer.expiresAt });
        note("relay_pair_started");
        return { uri: offer.uri, expiresAt: offer.expiresAt };
      });
    },
    // Looks for the phone's hello in the mailbox. Returns true once paired.
    async check({ current = () => true } = {}) {
      const prepared = await edit(async () => {
        const pending = settings.get("relayPending");
        if (!pending || !current()) return null;
        if (pending.expiresAt <= now()) {
          settings.set("relayPending", null);
          await secrets.remove("relay-pending");
          return null;
        }
        const secret = JSON.parse((await secrets.get("relay-pending")) ?? "null");
        return secret ? { pending, secret } : null;
      });
      if (!prepared || !current()) return false;
      const { pending, secret } = prepared;
      const base = `${pending.relayUrl}/v1/m/${pending.pairId}/to-laptop`;
      const headers = { authorization: `Bearer ${secret.token}` };
      const response = await fetchFn(base + "?after=0", { headers, signal: AbortSignal.timeout(10_000), redirect: "error" });
      if (!response.ok) return false;
      const { messages } = await response.json();
      const hello = messages.find(message => message.counter === 0 && /^[A-Za-z0-9_-]{59}$/.test(message.sealed) && Buffer.from(message.sealed, "base64url").subarray(0, 12).equals(spkiX25519));
      if (!hello) return false;
      const key = deriveKey(secret.privateKey, hello.sealed, pending.pairId);
      const accepted = await edit(async () => {
        if (!current() || settings.get("relayPending")?.pairId !== pending.pairId || pending.expiresAt <= now()) return false;
        await secrets.set("relay-link", JSON.stringify({ relayUrl: pending.relayUrl, pairId: pending.pairId, token: secret.token, key: key.toString("base64url") }));
        settings.set("relayPending", null);
        settings.set("relayPaired", { relayUrl: pending.relayUrl, pairedAt: now() });
        await secrets.remove("relay-pending").catch(() => {});
        note("relay_paired");
        return true;
      });
      if (accepted && current()) {
        void fetchFn(base + `?upto=${hello.seq}`, { method: "DELETE", headers, signal: AbortSignal.timeout(10_000), redirect: "error" }).catch(() => {});
      }
      return accepted;
    },
    status: () => ({ paired: !!settings.get("relayPaired"), relayUrl: settings.get("relayPaired")?.relayUrl ?? null, pairing: !!settings.get("relayPending") }),
    async link() {
      const stored = await linkSecrets();
      return stored ? { ...stored, key: Buffer.from(stored.key, "base64url") } : null;
    },
    unpair() {
      return edit(async () => {
        await secrets.remove("relay-link"); await secrets.remove("relay-pending");
        settings.set("relayPaired", null); settings.set("relayPending", null);
        note("relay_unpaired");
      });
    },
  };
}

// The phone's part of pairing, shared with the web page and tests.
export function phoneJoin(scanned) {
  const identity = generateIdentity();
  const key = deriveKey(identity.privateKey, scanned.publicKey, scanned.pairId);
  return { key, hello: identity.publicKey };
}
