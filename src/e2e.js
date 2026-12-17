// End-to-end encryption between paired devices. The relay only ever carries the output of seal().
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";

export function generateIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url"),
  };
}

export function deriveKey(myPrivate, theirPublic, pairId) {
  const shared = diffieHellman({
    privateKey: createPrivateKey({ key: Buffer.from(myPrivate, "base64url"), format: "der", type: "pkcs8" }),
    publicKey: createPublicKey({ key: Buffer.from(theirPublic, "base64url"), format: "der", type: "spki" }),
  });
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(pairId), "personal-agent/v1", 32));
}

// `direction` is bound into the tag, so a message cannot be replayed back the other way.
export function seal(key, payload, { pairId, direction, counter }) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${pairId}|${direction}|${counter}`));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function open(key, sealed, { pairId, direction, counter }) {
  const raw = Buffer.from(sealed, "base64url");
  if (raw.length < 29) throw new Error("Message is too short.");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${pairId}|${direction}|${counter}`));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8"));
}

// Tracks the highest counter seen so a captured message cannot be replayed.
export function createReceiver(key, { pairId, direction }) {
  let last = -1;
  return {
    accept(sealed, counter) {
      if (!Number.isInteger(counter) || counter <= last) throw new Error("Replay or out-of-order message.");
      const payload = open(key, sealed, { pairId, direction, counter });
      last = counter;
      return payload;
    },
  };
}
