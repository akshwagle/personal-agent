import { createPrivateKey, sign } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readPrivateJson } from "./calendar.js";

const tokenEndpoint = "https://oauth2.googleapis.com/token";
const messagingScope = "https://www.googleapis.com/auth/firebase.messaging";
const fcmError = "type.googleapis.com/google.firebase.fcm.v1.FcmError";
const projectPattern = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const packagePattern = /^(?:[A-Za-z][A-Za-z0-9_]*\.)+[A-Za-z][A-Za-z0-9_]*$/;
const eventPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const transportLimit = 16_384;
const defaultDelay = 60_000;
const longestDelay = 86_400_000;
const maximumTtlSeconds = 3600;
const invalid = () => Object.assign(new Error("Use an owner-private FCM service account key for the configured Firebase project."),
  { code: "FCM_AUTH" });
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const encode = object => Buffer.from(JSON.stringify(object)).toString("base64url");

export function validateFcmSubscription(value) {
  return value?.kind === "fcm" && Object.keys(value).length === 2 && Object.hasOwn(value, "kind") && Object.hasOwn(value, "token") &&
    matches(/^[A-Za-z0-9_:-]{20,1024}$/, value.token) ? { kind: "fcm", token: value.token } : null;
}

function serviceAccount(keyPath, projectId) {
  try {
    if (typeof keyPath !== "string" || !isAbsolute(keyPath) || realpathSync(keyPath) !== keyPath) throw invalid();
    const stat = lstatSync(keyPath);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) throw invalid();
    const config = readPrivateJson(keyPath, transportLimit);
    if (config.type !== "service_account" || !matches(projectPattern, config.project_id) || (projectId !== undefined && config.project_id !== projectId) ||
        config.token_uri !== tokenEndpoint ||
        !matches(/^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/, config.client_email) ||
        !config.client_email.endsWith(`@${config.project_id}.iam.gserviceaccount.com`) || !matches(/^[a-f0-9]{40}$/, config.private_key_id) ||
        !matches(/^-----BEGIN PRIVATE KEY-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END PRIVATE KEY-----(?:\r?\n)?$/, config.private_key)) throw invalid();
    const key = createPrivateKey(config.private_key);
    const { modulusLength, publicExponent } = key.asymmetricKeyDetails ?? {};
    if (key.asymmetricKeyType !== "rsa" || modulusLength < 2048 || modulusLength > 4096 || publicExponent !== 65537n) throw invalid();
    return { key, email: config.client_email, kid: config.private_key_id, projectId: config.project_id };
  } catch { throw invalid(); }
}

async function readJson(response) {
  if (!response.body || Number(response.headers.get("content-length")) > transportLimit ||
      response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > transportLimit) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch { return null; }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

function retry(now, attempt, header) {
  const exponent = Number.isSafeInteger(attempt) ? Math.min(5, Math.max(attempt - 1, 0)) : 0;
  const advertised = /^\d+$/.test(header ?? "") ? now + Number(header) * 1000 : Date.parse(header ?? "");
  const retryAt = Math.max(now + defaultDelay * 2 ** exponent, advertised || 0);
  return retryAt - now > longestDelay ? { success: false, permanent: true } : { success: false, permanent: false, retryAt };
}

export function createFcmPush({ keyPath, projectId, packageName, transport = fetch, now = Date.now } = {}) {
  if ((projectId !== undefined && !matches(projectPattern, projectId)) || (packageName !== undefined && !matches(packagePattern, packageName)) ||
      typeof transport !== "function" || typeof now !== "function") throw invalid();
  const account = serviceAccount(keyPath, projectId);
  const sendEndpoint = `https://fcm.googleapis.com/v1/projects/${account.projectId}/messages:send`;
  const receiptName = new RegExp(`^projects/${account.projectId}/messages/[A-Za-z0-9_:%.-]{1,300}$`);
  let cached;

  async function post(url, { body, headers }, signal) {
    const timeout = AbortSignal.timeout(8000);
    const response = await transport(url, { method: "POST", redirect: "error", cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { Accept: "application/json", ...headers }, body });
    if (response.redirected || (response.url && response.url !== url)) {
      await response.body?.cancel().catch(() => {});
      throw invalid();
    }
    return response;
  }

  async function accessToken(signal, current) {
    if (!current()) return null;
    const started = now();
    if (cached?.expiresAt > started) return cached.token;
    const issued = Math.floor(started / 1000);
    const jwt = `${encode({ alg: "RS256", typ: "JWT", kid: account.kid })}.${encode({ iss: account.email, scope: messagingScope,
      aud: tokenEndpoint, iat: issued, exp: issued + 300 })}`;
    const signature = sign("RSA-SHA256", Buffer.from(jwt), account.key).toString("base64url");
    const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${jwt}.${signature}` });
    if (!current()) return null;
    const response = await post(tokenEndpoint, { body, headers: { "Content-Type": "application/x-www-form-urlencoded" } }, signal);
    const token = await readJson(response);
    if (!current()) return null;
    if (response.status === 429 || response.status >= 500) throw new Error("FCM authorization is temporarily unavailable.");
    if (response.status !== 200 || !matches(/^[A-Za-z0-9._~+/=-]{16,4096}$/, token?.access_token) || token.token_type !== "Bearer" ||
        (token.scope !== undefined && token.scope !== messagingScope) || !Number.isSafeInteger(token.expires_in) ||
        token.expires_in < 60 || token.expires_in > 3600) throw invalid();
    cached = { token: token.access_token, expiresAt: started + token.expires_in * 1000 - 30_000 };
    return cached.token;
  }

  async function verifySender() {
    let token;
    try { token = await accessToken(undefined, () => true); }
    catch (error) { return { verified: false, reason: error?.code === "FCM_AUTH" ? "authorization" : "unavailable" }; }
    try {
      // This never takes a registration token or content from the phone.
      const body = JSON.stringify({ validate_only: true, message: { topic: "personal-agent-setup-check",
        data: { setup: "check" }, android: { ttl: "0s", ...(packageName ? { restricted_package_name: packageName } : {}) } } });
      const response = await post(sendEndpoint, { body, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
      const reply = await readJson(response);
      if (response.status === 200 && matches(receiptName, reply?.name)) return { verified: true };
      if (response.status === 401) {
        if (cached?.token === token) cached = undefined;
        return { verified: false, reason: "authorization" };
      }
      if (response.status === 403) return { verified: false, reason: "permission" };
      return { verified: false, reason: response.status === 429 || response.status >= 500 ? "unavailable" : "rejected" };
    } catch { return { verified: false, reason: "unavailable" }; }
  }

  async function deliver(subscription, { id, expiresAt } = {}, { signal, isCurrent = () => true, attempt } = {}) {
    const valid = validateFcmSubscription(subscription);
    const undeliverable = { success: false, permanent: true };
    const interrupted = { success: false, permanent: false };
    if (!valid || !matches(eventPattern, id) || (expiresAt !== undefined && !Number.isSafeInteger(expiresAt))) return undeliverable;
    const ttlAt = time => expiresAt === undefined ? maximumTtlSeconds : Math.min(maximumTtlSeconds, Math.floor((expiresAt - time) / 1000));
    const authorized = () => !signal?.aborted && isCurrent() === true;
    const current = () => authorized() && ttlAt(now()) > 0;
    function nextAttempt(header) {
      if (!authorized()) return ttlAt(now()) < 1 ? undeliverable : interrupted;
      const time = now();
      if (ttlAt(time) < 1) return undeliverable;
      const result = retry(time, attempt, header);
      return !result.permanent && ttlAt(result.retryAt) < 1 ? undeliverable : result;
    }
    try {
      const token = await accessToken(signal, current);
      if (!token || !authorized()) return ttlAt(now()) < 1 ? undeliverable : interrupted;
      const ttl = ttlAt(now());
      if (ttl < 1) return undeliverable;
      const body = JSON.stringify({ message: { token: valid.token, data: { eventId: id },
        android: { ttl: `${ttl}s`, priority: "HIGH", ...(packageName ? { restricted_package_name: packageName } : {}) } } });
      const response = await post(sendEndpoint, { body, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }, signal);
      const reply = await readJson(response);
      if (response.status === 200 && matches(receiptName, reply?.name)) return { success: true, permanent: false };
      if (response.status === 401 && cached?.token === token) cached = undefined;
      const error = reply?.error;
      if (response.status === 404 && error?.code === 404 && error.status === "NOT_FOUND" && Array.isArray(error.details) &&
          error.details.some(detail => detail?.["@type"] === fcmError && detail.errorCode === "UNREGISTERED")) {
        return { success: false, permanent: true, expired: true };
      }
      if ([400, 403, 404, 413].includes(response.status)) return { success: false, permanent: true };
      return nextAttempt(response.headers.get("retry-after"));
    } catch {
      return nextAttempt();
    }
  }

  return Object.freeze({ validate: validateFcmSubscription, verifySender, deliver });
}
