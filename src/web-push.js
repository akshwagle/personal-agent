import {
  createCipheriv, createECDH, createHash, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign,
} from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";

function decode(value, size) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > 90) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === size && bytes.toString("base64url") === value ? bytes : null;
}

export function validateSubscription(value) {
  try {
    if (typeof value?.endpoint !== "string" || value.endpoint.length > 2048) return null;
    const url = new URL(value.endpoint);
    const trusted = url.hostname === "fcm.googleapis.com" || url.hostname === "updates.push.services.mozilla.com" ||
      url.hostname === "web.push.apple.com" || url.hostname.endsWith(".web.push.apple.com");
    if (url.protocol !== "https:" || !trusted || url.port || url.username || url.password || url.hash || url.pathname === "/") return null;
    const { p256dh, auth } = value.keys ?? {};
    const point = decode(p256dh, 65);
    if (!point || point[0] !== 4 || !decode(auth, 16)) return null;
    const verifier = createECDH("prime256v1");
    verifier.generateKeys();
    verifier.computeSecret(point);
    return { endpoint: url.href, keys: { p256dh, auth } };
  } catch {
    return null;
  }
}

function keyMaterial(path) {
  try {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    writeFileSync(path, JSON.stringify(privateKey.export({ format: "jwk" })), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077) throw new Error("Use a private Web Push key file.");
  const jwk = JSON.parse(readFileSync(path, "utf8"));
  const x = decode(jwk.x, 32);
  const y = decode(jwk.y, 32);
  if (!x || !y || !decode(jwk.d, 32) || jwk.crv !== "P-256" || jwk.kty !== "EC") throw new Error("Invalid Web Push key file.");
  return { key: createPrivateKey({ key: jwk, format: "jwk" }), publicKey: Buffer.concat([Buffer.from([4]), x, y]).toString("base64url") };
}

const derive = (secret, salt, info, size) => Buffer.from(hkdfSync("sha256", secret, salt, info, size));

// RFC 8291, a single RFC 8188 aes128gcm record with the final-record delimiter.
export function encryptPush(subscription, message, { salt = randomBytes(16), senderPrivateKey } = {}) {
  const payload = Buffer.from(message);
  if (payload.length > 3993 || salt.length !== 16) throw new Error("Web Push payload exceeds one record.");
  const sender = createECDH("prime256v1");
  if (senderPrivateKey) sender.setPrivateKey(senderPrivateKey);
  else sender.generateKeys();
  const publicKey = sender.getPublicKey();
  const receiver = decode(subscription.keys.p256dh, 65);
  const shared = sender.computeSecret(receiver);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), receiver, publicKey]);
  const ikm = derive(shared, decode(subscription.keys.auth, 16), info, 32);
  const key = derive(ikm, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = derive(ikm, salt, "Content-Encoding: nonce\0", 12);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const header = Buffer.alloc(21);
  salt.copy(header);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(publicKey.length, 20);
  return Buffer.concat([header, publicKey, cipher.update(payload), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
}

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const eventPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maximumTtlSeconds = 3600;
const retryDelay = 60_000;

export function createWebPush({ keyPath, origin, now = Date.now, transport = fetch }) {
  const { key, publicKey } = keyMaterial(keyPath);
  return {
    publicKey,
    validate: validateSubscription,
    async deliver(subscription, { id, title, body, tag, expiresAt } = {}, { signal, isCurrent = () => true } = {}) {
      const valid = validateSubscription(subscription);
      const bounded = expiresAt !== undefined;
      const undeliverable = { success: false, permanent: true };
      const interrupted = { success: false, permanent: false };
      if (!valid || (bounded && (!Number.isSafeInteger(expiresAt) || typeof id !== "string" || !eventPattern.test(id)))) return undeliverable;
      const authorized = () => !signal?.aborted && isCurrent() === true;
      const ttlAt = time => bounded ? Math.min(maximumTtlSeconds, Math.floor((expiresAt - time) / 1000)) : maximumTtlSeconds;
      function nextAttempt(result) {
        if (!authorized()) return ttlAt(now()) < 1 ? undeliverable : interrupted;
        const retryAt = now() + retryDelay;
        return ttlAt(retryAt) < 1 ? undeliverable : { ...result, retryAt };
      }
      const started = now();
      if (ttlAt(started) < 1) return undeliverable;
      if (!authorized()) return interrupted;
      const audience = new URL(valid.endpoint).origin;
      const claims = { aud: audience, exp: Math.floor(started / 1000) + 12 * 3600, sub: origin };
      const token = encode({ typ: "JWT", alg: "ES256" }) + "." + encode(claims);
      const signature = sign("sha256", Buffer.from(token), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
      const url = `/?event=${encodeURIComponent(id)}`;
      const payload = encryptPush(valid, JSON.stringify(bounded ? { id, url } : { id, title, body, tag, url }));
      const topic = createHash("sha256").update(id).digest("base64url").slice(0, 32);
      if (!authorized()) return ttlAt(now()) < 1 ? undeliverable : interrupted;
      const ttl = ttlAt(now());
      if (ttl < 1) return undeliverable;
      try {
        const timeout = AbortSignal.timeout(8000);
        const response = await transport(valid.endpoint, {
          method: "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: {
            Authorization: `vapid t=${token}.${signature}, k=${publicKey}`,
            "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl),
            Topic: topic, Urgency: "normal",
          },
          body: payload,
        });
        await response.body?.cancel().catch(() => {});
        const result = { success: response.ok, permanent: [400, 404, 410, 413].includes(response.status), expired: [404, 410].includes(response.status) };
        return bounded && !result.success && !result.permanent ? nextAttempt(result) : result;
      } catch (error) {
        if (!bounded) throw error;
        return nextAttempt(interrupted);
      }
    },
  };
}
