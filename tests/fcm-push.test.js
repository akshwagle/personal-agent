import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFcmPush, validateFcmSubscription } from "../src/fcm-push.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const projectId = "personal-agent-fixture";
const packageName = "local.personalagent.android";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const scope = "https://www.googleapis.com/auth/firebase.messaging";
const sendEndpoint = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
const registration = { kind: "fcm", token: "device-registration:synthetic-token-value" };
const id = "be36204c-e843-4b55-88f5-23657926e019";
const accepted = { name: `projects/${projectId}/messages/0:12345%00aa1234` };
const access = { access_token: "fixture-oauth-token-never-returned", token_type: "Bearer", expires_in: 3600 };
const credential = { type: "service_account", project_id: projectId, client_email: `fixture-sender@${projectId}.iam.gserviceaccount.com`,
  private_key_id: "a".repeat(40), private_key: privateKey.export({ type: "pkcs8", format: "pem" }), token_uri: tokenEndpoint };
const fcmError = "type.googleapis.com/google.firebase.fcm.v1.FcmError";

function fixture(t) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-fcm-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const state = { time: Date.parse("2026-12-05T10:00:00Z"), seen: [] };
  const keyPath = join(path, "service-account.json");
  const write = (data = credential, destination = keyPath) => writeFileSync(destination, JSON.stringify(data), { mode: 0o600 });
  write();
  const config = { keyPath, projectId, packageName, now: () => state.time, async transport(endpoint, request) {
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.cache, "no-store");
    assert.ok(request.signal instanceof AbortSignal);
    state.seen.push({ endpoint, request });
    return endpoint === tokenEndpoint ? state.oauth?.(request) ?? Response.json(access) : state.send?.(request) ?? Response.json(accepted);
  } };
  return { config, state, write, path };
}

test("FCM exchanges a signed narrowly scoped assertion and posts only an opaque event to the exact project", async t => {
  const { config, state } = fixture(t);
  const push = createFcmPush(config);
  assert.deepEqual(push.validate(registration), registration);
  assert.deepEqual(await push.deliver(registration, { id, title: "A private title", body: "A private task", url: "https://private.invalid/" }),
    { success: true, permanent: false });
  assert.deepEqual(state.seen.map(call => call.endpoint), [tokenEndpoint, sendEndpoint]);
  const [auth, outbound] = state.seen.map(call => call.request);
  assert.equal(auth.headers.Authorization, undefined);
  assert.equal(auth.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(auth.body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const [header, claims, signature] = auth.body.get("assertion").split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "RS256", typ: "JWT", kid: credential.private_key_id });
  assert.deepEqual(JSON.parse(Buffer.from(claims, "base64url")), { iss: credential.client_email, scope, aud: tokenEndpoint,
    iat: state.time / 1000, exp: state.time / 1000 + 300 });
  assert.equal(verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url")), true);
  assert.equal(outbound.headers.Authorization, `Bearer ${access.access_token}`);
  assert.deepEqual(JSON.parse(outbound.body), { message: { token: registration.token, data: { eventId: id },
    android: { ttl: "3600s", priority: "HIGH", restricted_package_name: packageName } } });
  assert.equal((await push.deliver(registration, { id })).success, true);
  assert.deepEqual(state.seen.map(call => call.endpoint), [tokenEndpoint, sendEndpoint, sendEndpoint]);
  state.time += 3_571_000;
  assert.equal((await push.deliver(registration, { id })).success, true);
  assert.deepEqual(state.seen.slice(-2).map(call => call.endpoint), [tokenEndpoint, sendEndpoint]);
});

test("staged review FCM expiry bounds storage without exposing a deadline or private context", async t => {
  const { config, state } = fixture(t);
  const push = createFcmPush(config);
  const review = { id, expiresAt: state.time + 94_999, title: "Private title", body: "Private reply", slackReplyHandoffId: "Private request" };
  state.oauth = () => { state.time += 3750; return Response.json(access); };
  assert.equal((await push.deliver(registration, review)).success, true);
  assert.deepEqual(JSON.parse(state.seen.at(-1).request.body), { message: { token: registration.token, data: { eventId: id },
    android: { ttl: "91s", priority: "HIGH", restricted_package_name: packageName } } });
  assert.equal((await push.deliver(registration, { ...review, expiresAt: state.time + 9_000_000 })).success, true);
  assert.equal(JSON.parse(state.seen.at(-1).request.body).message.android.ttl, "3600s");
  assert.equal((await push.deliver(registration, { id, expiresAt: state.time + 1000 })).success, true);
  assert.equal(JSON.parse(state.seen.at(-1).request.body).message.android.ttl, "1s");
});

test("staged review FCM never sends or schedules a retry beyond its remaining review window", async t => {
  const { config, state } = fixture(t);
  const push = createFcmPush(config);
  const stopped = { success: false, permanent: true };
  for (const expiresAt of [state.time - 1, state.time, state.time + 999, String(state.time + 2000), Infinity, null]) {
    assert.deepEqual(await push.deliver(registration, { id, expiresAt }), stopped);
  }
  assert.deepEqual(state.seen, []);
  const expiresAt = state.time + 2500;
  state.oauth = () => { state.time = expiresAt - 999; return Response.json(access); };
  assert.deepEqual(await push.deliver(registration, { id, expiresAt }), stopped);
  assert.deepEqual(state.seen.map(call => call.endpoint), [tokenEndpoint]);

  delete state.oauth;
  state.send = () => Response.json({}, { status: 503 });
  assert.deepEqual(await push.deliver(registration, { id, expiresAt: state.time + 61_000 }),
    { success: false, permanent: false, retryAt: state.time + 60_000 });
  assert.deepEqual(await push.deliver(registration, { id, expiresAt: state.time + 60_999 }), stopped);
  state.send = () => Response.json({}, { status: 429, headers: { "Retry-After": "90" } });
  assert.deepEqual(await push.deliver(registration, { id, expiresAt: state.time + 89_999 }), stopped);
  const cutoff = state.time + 180_000;
  state.send = () => { state.time = cutoff; throw new Error("uncertain dispatch"); };
  assert.deepEqual(await push.deliver(registration, { id, expiresAt: cutoff }), stopped);
});

test("private and project-specific service-account validation rejects symlinks, hard links, stale format and broader roots", t => {
  const { config, state, write, path } = fixture(t);
  const message = "Use an owner-private FCM service account key for the configured Firebase project.";
  assert.throws(() => createFcmPush({ ...config, projectId: "https://private.invalid" }), { message });
  assert.throws(() => createFcmPush({ ...config, projectId: "different-pin" }), { message });
  assert.throws(() => createFcmPush({ ...config, keyPath: "relative.json" }), { message });
  for (const update of [{ type: "external_account" }, { project_id: "another-project" }, { token_uri: "https://private.invalid/token" },
    { client_email: "fixture-sender@other-project.iam.gserviceaccount.com" }, { private_key_id: "bad" }, { private_key: "private-value" }]) {
    write({ ...credential, ...update });
    assert.throws(() => createFcmPush(config), { message });
  }
  write();
  chmodSync(config.keyPath, 0o644);
  assert.throws(() => createFcmPush(config), { message });
  chmodSync(config.keyPath, 0o600);
  const linked = join(path, "linked.json");
  symlinkSync(config.keyPath, linked);
  assert.throws(() => createFcmPush({ ...config, keyPath: linked }), { message });
  linkSync(config.keyPath, join(path, "hardlink.json"));
  assert.throws(() => createFcmPush(config), { message });
  assert.equal(state.seen.length, 0);
});

test("an omitted project pin derives the single destination from the explicit service-account file", async t => {
  const { config, state } = fixture(t);
  const push = createFcmPush({ ...config, projectId: undefined });
  assert.equal((await push.deliver(registration, { id })).success, true);
  assert.deepEqual(state.seen.map(call => call.endpoint), [tokenEndpoint, sendEndpoint]);
});

test("sender preflight uses only a fixed validation request and returns redacted setup results", async t => {
  const { config, state } = fixture(t);
  const push = createFcmPush(config);
  assert.deepEqual(await push.verifySender(), { verified: true });
  assert.deepEqual(state.seen.map(call => call.endpoint), [tokenEndpoint, sendEndpoint]);
  assert.deepEqual(JSON.parse(state.seen[1].request.body), { validate_only: true, message: {
    topic: "personal-agent-setup-check", data: { setup: "check" }, android: { ttl: "0s", restricted_package_name: packageName }
  } });
  for (const [status, reason] of [[403, "permission"], [404, "rejected"], [429, "unavailable"], [503, "unavailable"], [401, "authorization"]]) {
    state.send = () => Response.json({ error: { message: "private provider diagnostic" } }, { status });
    assert.deepEqual(await push.verifySender(), { verified: false, reason });
  }
  state.oauth = () => Response.json({}, { status: 400 });
  assert.deepEqual(await push.verifySender(), { verified: false, reason: "authorization" });
  assert.equal(state.seen.at(-1).endpoint, tokenEndpoint);
  state.oauth = () => { throw new Error("network failure"); };
  assert.deepEqual(await push.verifySender(), { verified: false, reason: "unavailable" });
  delete state.oauth;
  state.send = () => Response.json({ name: "projects/foreign-project/messages/id" });
  assert.deepEqual(await push.verifySender(), { verified: false, reason: "rejected" });
  assert.ok(state.seen.filter(call => call.endpoint === sendEndpoint).every(call => JSON.parse(call.request.body).validate_only === true));
});

test("approval is current before OAuth and before dispatch with either a new or cached token", async t => {
  const { config, state } = fixture(t);
  const push = createFcmPush(config);
  const invalid = { success: false, permanent: true };
  const stopped = { success: false, permanent: false };
  assert.equal(validateFcmSubscription({ ...registration, endpoint: "https://other.invalid" }), null);
  assert.equal(validateFcmSubscription({ kind: "fcm", token: "https://other.invalid" }), null);
  assert.deepEqual(await push.deliver(registration, { id: "../private" }), invalid);
  assert.deepEqual(await push.deliver(registration, { id: "private-task-title" }), invalid);
  assert.deepEqual(await push.deliver(registration, { id }, { isCurrent: () => false }), stopped);
  assert.deepEqual(await push.deliver(registration, { id }, { signal: AbortSignal.abort() }), stopped);
  assert.equal(state.seen.length, 0);
  let current = true;
  state.oauth = () => { current = false; return Response.json(access); };
  assert.deepEqual(await push.deliver(registration, { id }, { isCurrent: () => current }), stopped);
  assert.deepEqual(state.seen.map(call => call.endpoint), [tokenEndpoint]);
  delete state.oauth;
  assert.equal((await push.deliver(registration, { id })).success, true);
  let checks = 0;
  assert.deepEqual(await push.deliver(registration, { id }, { isCurrent: () => ++checks < 2 }), stopped);
  assert.deepEqual(state.seen.map(call => call.endpoint), [tokenEndpoint, tokenEndpoint, sendEndpoint]);
});

test("unregistered alone expires the registration, while invalid and permission responses stop without deleting it", async t => {
  const { config, state } = fixture(t);
  const push = createFcmPush(config);
  const outcome = (status, value) => {
    state.send = () => Response.json(value, { status });
    return push.deliver(registration, { id });
  };
  const error = (code, status, errorCode) => ({ error: { code, status, details: [{ "@type": fcmError, errorCode }] } });
  assert.deepEqual(await outcome(404, error(404, "NOT_FOUND", "UNREGISTERED")), { success: false, permanent: true, expired: true });
  assert.deepEqual(await outcome(404, error(404, "NOT_FOUND", "INVALID_ARGUMENT")), { success: false, permanent: true });
  assert.deepEqual(await outcome(400, error(400, "INVALID_ARGUMENT", "INVALID_ARGUMENT")), { success: false, permanent: true });
  assert.deepEqual(await outcome(403, error(403, "PERMISSION_DENIED", "SENDER_ID_MISMATCH")), { success: false, permanent: true });
  assert.deepEqual(await outcome(401, error(401, "UNAUTHENTICATED", "THIRD_PARTY_AUTH_ERROR")), { success: false, permanent: false, retryAt: state.time + 60_000 });
  assert.deepEqual(await outcome(200, accepted), { success: true, permanent: false });
  assert.deepEqual(state.seen.slice(-2).map(call => call.endpoint), [tokenEndpoint, sendEndpoint]);
});

test("quota and uncertain FCM dispatch schedule one bounded retry in the dispatcher", async t => {
  const { config, state } = fixture(t);
  const push = createFcmPush(config);
  state.send = () => Response.json({}, { status: 429, headers: { "Retry-After": "140" } });
  assert.deepEqual(await push.deliver(registration, { id }), { success: false, permanent: false, retryAt: state.time + 140_000 });
  assert.deepEqual(state.seen.map(call => call.endpoint), [tokenEndpoint, sendEndpoint]);
  const check = async (send, delay = 120_000) => {
    state.send = send;
    const count = state.seen.length;
    assert.deepEqual(await push.deliver(registration, { id }, { attempt: 2 }), { success: false, permanent: false, retryAt: state.time + delay });
    assert.equal(state.seen.length, count + 1);
  };
  await check(() => Response.json({}, { status: 503, headers: { "Retry-After": new Date(state.time + 180_000).toUTCString() } }), 180_000);
  await check(() => Response.json({}, { status: 500 }));
  await check(() => { throw new Error("request interrupted"); });
  await check(() => Response.json({ name: "projects/wrong-project/messages/1" }));
  await check(() => Response.json({ text: "x".repeat(17_000) }));
  await check(() => Object.defineProperty(Response.json(accepted), "url", { value: "https://other.invalid" }));
  state.send = () => Response.json({}, { status: 429, headers: { "Retry-After": "90000" } });
  assert.deepEqual(await push.deliver(registration, { id }), { success: false, permanent: true });
});

test("a returned OAuth scope or destination mismatch prevents the FCM call", async t => {
  const { config, state } = fixture(t);
  const push = createFcmPush(config);
  state.oauth = () => Response.json({ ...access, scope: "https://www.googleapis.com/auth/cloud-platform" });
  assert.deepEqual(await push.deliver(registration, { id }), { success: false, permanent: false, retryAt: state.time + 60_000 });
  state.oauth = () => Object.defineProperty(Response.json(access), "redirected", { value: true });
  assert.deepEqual(await push.deliver(registration, { id }), { success: false, permanent: false, retryAt: state.time + 60_000 });
  assert.deepEqual(state.seen.map(call => call.endpoint), [tokenEndpoint, tokenEndpoint]);
});
