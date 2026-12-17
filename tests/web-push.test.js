import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createPrivateKey, createPublicKey, hkdfSync, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebPush, encryptPush, validateSubscription } from "../src/web-push.js";

const subscription = {
  endpoint: "https://web.push.apple.com/fixture",
  keys: { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
};

function decryptPush(receiver, registration, record) {
  const salt = record.subarray(0, 16);
  const contentOffset = 21 + record[20];
  const sender = record.subarray(21, contentOffset);
  const auth = Buffer.from(registration.keys.auth, "base64url");
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), receiver.getPublicKey(), sender]);
  const intermediate = hkdfSync("sha256", receiver.computeSecret(sender), auth, info, 32);
  const key = hkdfSync("sha256", intermediate, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = hkdfSync("sha256", intermediate, salt, "Content-Encoding: nonce\0", 12);
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(record.subarray(-16));
  const payload = Buffer.concat([decipher.update(record.subarray(contentOffset, -16)), decipher.final()]);
  assert.equal(payload.at(-1), 2);
  return JSON.parse(payload.subarray(0, -1));
}

test("Web Push encryption matches the published RFC 8291 test vector", () => {
  const vector = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";
  const salt = Buffer.from(vector, "base64url").subarray(0, 16);
  const senderPrivateKey = Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url");
  const encrypted = encryptPush(subscription, "When I grow up, I want to be a watermelon", { salt, senderPrivateKey });
  assert.equal(encrypted.toString("base64url"), vector);
});

test("VAPID is scoped to the provider, survives restart and reports expired subscriptions", async t => {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyPath = join(dir, "vapid.json");
  const origin = "https://agent.example.ts.net";
  const now = () => 1_800_000_000_000;
  const calls = [];
  const transport = async (url, options) => {
    calls.push({ url, ...options });
    return new Response(null, { status: calls.length === 1 ? 201 : 410 });
  };
  const push = createWebPush({ keyPath, origin, now, transport });
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);
  assert.equal(createWebPush({ keyPath, origin }).publicKey, push.publicKey);
  assert.equal(validateSubscription({ ...subscription, endpoint: "https://web.push.apple.com.fixture.invalid/push" }), null);
  assert.equal(validateSubscription({ ...subscription, endpoint: "https://127.0.0.1/push" }), null);
  assert.equal(validateSubscription({ ...subscription, keys: { ...subscription.keys, p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString("base64url") } }), null);
  const notification = { id: "event-id", title: "Personal Agent", body: "A task completed.", tag: "personal-agent-event-id" };
  assert.equal((await push.deliver(subscription, notification)).success, true);
  assert.equal((await push.deliver(subscription, notification)).expired, true);
  assert.equal(calls[0].headers.Topic, calls[1].headers.Topic);
  assert.notDeepEqual(calls[0].body, calls[1].body);
  assert.equal(calls[0].redirect, "error");
  assert.equal(calls[0].headers.TTL, "3600");
  const [, jwt] = /^vapid t=([^,]+), k=/.exec(calls[0].headers.Authorization);
  const [head, payload, signature] = jwt.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url"));
  assert.deepEqual(claims, { aud: "https://web.push.apple.com", exp: now() / 1000 + 12 * 3600, sub: origin });
  const jwk = JSON.parse(readFileSync(keyPath, "utf8"));
  const key = createPublicKey(createPrivateKey({ key: jwk, format: "jwk" }));
  assert.equal(verify("sha256", Buffer.from(`${head}.${payload}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")), true);
});

test("staged review Web Push stores an encrypted opaque Inbox link for only its remaining whole seconds", async t => {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-review-push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receiver = createECDH("prime256v1");
  receiver.generateKeys();
  const registration = { ...subscription, keys: { ...subscription.keys, p256dh: receiver.getPublicKey().toString("base64url") } };
  let time = 1_800_000_000_000;
  const calls = [];
  const push = createWebPush({ keyPath: join(dir, "vapid.json"), origin: "https://agent.example.ts.net", now: () => time,
    async transport(_url, options) { calls.push(options); return new Response(null, { status: 201 }); } });
  const id = "5e3794e0-7168-4848-b882-b3b5a957773c";
  const review = { id, expiresAt: time + 94_999, title: "Private title", body: "Private reply", slackReplyHandoffId: "Private request" };
  let checks = 0;
  assert.equal((await push.deliver(registration, review, { isCurrent: () => {
    if (++checks === 2) time += 3750;
    return true;
  } })).success, true);
  assert.equal(calls[0].headers.TTL, "91");
  assert.deepEqual(decryptPush(receiver, registration, calls[0].body), { id, url: `/?event=${id}` });
  assert.equal((await push.deliver(registration, { ...review, expiresAt: time + 1_000 })).success, true);
  assert.equal(calls.at(-1).headers.TTL, "1");
  assert.equal((await push.deliver(registration, { ...review, expiresAt: time + 9_000_000 })).success, true);
  assert.equal(calls.at(-1).headers.TTL, "3600");
});

test("staged review Web Push stops before I/O or retry when the review window or grant ends", async t => {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-review-push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let time = 1_800_000_000_000;
  let calls = 0;
  let respond = () => new Response(null, { status: 503 });
  const push = createWebPush({ keyPath: join(dir, "vapid.json"), origin: "https://agent.example.ts.net", now: () => time,
    async transport() { calls++; return respond(); } });
  const id = "5e3794e0-7168-4848-b882-b3b5a957773c";
  const stopped = { success: false, permanent: true };
  const interrupted = { success: false, permanent: false };
  for (const expiresAt of [time - 1, time, time + 999, String(time + 2000), Infinity, null]) {
    assert.deepEqual(await push.deliver(subscription, { id, expiresAt }), stopped);
  }
  assert.deepEqual(await push.deliver(subscription, { id: "private-context", expiresAt: time + 60_000 }), stopped);
  let checks = 0;
  assert.deepEqual(await push.deliver(subscription, { id, expiresAt: time + 30_000 }, { isCurrent: () => ++checks < 2 }), interrupted);
  assert.equal(calls, 0);
  assert.deepEqual(await push.deliver(subscription, { id, expiresAt: time + 60_999 }), stopped);
  assert.deepEqual(await push.deliver(subscription, { id, expiresAt: time + 61_000 }), { ...interrupted, expired: false, retryAt: time + 60_000 });
  let current = true;
  respond = () => { current = false; return new Response(null, { status: 503 }); };
  assert.deepEqual(await push.deliver(subscription, { id, expiresAt: time + 120_000 }, { isCurrent: () => current }), interrupted);
  const cutoff = time + 120_000;
  respond = () => { time = cutoff; throw new Error("uncertain dispatch"); };
  assert.deepEqual(await push.deliver(subscription, { id, expiresAt: cutoff }), stopped);
  assert.equal(calls, 4);
});
