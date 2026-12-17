import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createConnections, scopeFor } from "../src/connections.js";
import { createGoogleConnections, googleReadRequest, googleReadScope } from "../src/google-connections.js";

const email = "owner@example.invalid";
const subject = "owner-fixture";
const client = { clientId: "fixture123.apps.googleusercontent.com", clientSecret: "fixture-secret" };
const bindingId = "7".repeat(48);
const scope = {
  gmail: "https://www.googleapis.com/auth/gmail.metadata",
  contacts: "https://www.googleapis.com/auth/contacts.readonly",
  drive: "https://www.googleapis.com/auth/drive.metadata.readonly",
};
const json = value => Response.json(value);
const bearer = { access_token: "fixture-access", token_type: "Bearer" };

function fixture(t, fetcher, service, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "personal-agent-google-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const google = createGoogleConnections({ dataDir, fetcher, warmup: async () => {}, ...options });
  google.designate(email);
  if (service) {
    writeFileSync(join(dataDir, ".google-" + service + "-credentials.json"), JSON.stringify({
      ...client, version: 1, service, email, subject, bindingId, standardTier: true,
      refreshToken: "fixture-refresh", scopes: "openid email " + scope[service],
    }), { mode: 0o600 });
  }
  return { google, dataDir };
}

function preflight(url, options, service) {
  assert.equal(options.redirect, "error");
  if (String(url) === "https://oauth2.googleapis.com/token") {
    assert.equal(options.method, "POST");
    assert.equal(options.body.get("grant_type"), "refresh_token");
    return json({ ...bearer, scope: "openid https://www.googleapis.com/auth/userinfo.email " + scope[service] });
  }
  assert.equal(options.method, "GET");
  assert.equal(options.headers.Authorization, "Bearer fixture-access");
  if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo") {
    return json({ email, sub: subject, email_verified: true });
  }
  return null;
}

const read = (google, service, details = {}) => google.read({ service, bindingId, authorize() {}, ...details });

test("Google read grants fix the service, operation and exact approved prefix", () => {
  assert.deepEqual(googleReadRequest({ service: "gmail" }), { service: "gmail", query: "" });
  assert.deepEqual(googleReadRequest({ service: "gmail", includeThreadRefs: false }), { service: "gmail", query: "" });
  assert.deepEqual(googleReadRequest({ service: "gmail", includeThreadRefs: true }), { service: "gmail", query: "", includeThreadRefs: true });
  assert.equal(googleReadScope({ service: "gmail" }), "Gmail · latest 8 Inbox message headers");
  assert.equal(googleReadScope({ service: "gmail", includeThreadRefs: false }), "Gmail · latest 8 Inbox message headers");
  assert.equal(googleReadScope({ service: "gmail", includeThreadRefs: true }), "Gmail · latest 8 Inbox message headers and verified thread references");
  assert.equal(googleReadRequest({ service: "gmail", includeThreadRefs: "true" }), null);
  assert.equal(googleReadRequest({ service: "contacts", query: "Meera", includeThreadRefs: true }), null);
  assert.equal(googleReadRequest({ service: "gmail", query: "from:someone" }), null);
  assert.equal(googleReadRequest({ service: "contacts", query: "" }), null);
  assert.equal(googleReadRequest({ service: "drive", query: "unclear\u202e" }), null);
  assert.equal(googleReadRequest({ service: "constructor", query: "x" }), null);
  assert.match(googleReadScope({ service: "contacts", query: "  Meera " }), /Meera and one phone number each/);
});

test("Gmail reads only metadata for current Inbox messages", async t => {
  const seen = [];
  const { google } = fixture(t, async (url, options) => {
    const result = preflight(url, options, "gmail");
    if (result) return result;
    seen.push(url.pathname);
    assert.equal(url.origin, "https://gmail.googleapis.com");
    if (url.pathname.endsWith("/messages")) {
      assert.equal(url.searchParams.get("labelIds"), "INBOX");
      assert.equal(url.searchParams.get("maxResults"), "8");
      assert.equal(url.searchParams.has("q"), false);
      return json({ messages: [{ id: "abc" }, { id: "outside" }], nextPageToken: "opaque" });
    }
    assert.deepEqual(url.searchParams.getAll("metadataHeaders"), ["From", "Subject", "Date"]);
    assert.equal(url.searchParams.get("format"), "metadata");
    assert.equal(url.searchParams.get("fields"), "labelIds,payload(headers(name,value))");
    const labelIds = url.pathname.endsWith("/abc") ? ["INBOX"] : ["ARCHIVED"];
    return json({ id: "unrequested-id", threadId: "unrequested-thread", labelIds, snippet: "ignored private body", payload: { headers: [
      { name: "From", value: "Sender" }, { name: "Subject", value: "Fixture" },
      { name: "Date", value: "Yesterday" }, { name: "To", value: "ignored recipient" },
    ] } });
  }, "gmail");
  assert.deepEqual(await read(google, "gmail"), {
    items: [{ from: "Sender", subject: "Fixture", date: "Yesterday" }], truncated: true,
  });
  assert.equal(seen.length, 3);
  assert.deepEqual(google.status("drive"), { status: "google_setup" });
});

test("a scoped Gmail Inbox read exposes only verified thread references and selected headers", async t => {
  const authorizations = [];
  const { google } = fixture(t, async (url, options) => {
    const approved = preflight(url, options, "gmail");
    if (approved) return approved;
    assert.equal(url.origin, "https://gmail.googleapis.com");
    const listPath = "/gmail/v1/users/me/messages";
    if (url.pathname === listPath) {
      assert.equal(url.searchParams.get("fields"), "messages(id),nextPageToken");
      assert.equal(url.searchParams.get("labelIds"), "INBOX");
      assert.equal(url.searchParams.get("includeSpamTrash"), "false");
      assert.equal(url.searchParams.get("maxResults"), "8");
      assert.equal(url.searchParams.has("q"), false);
      return json({ messages: [{ id: "inbox-message", threadId: "unverified-list-ref" }, { id: "moved-message" }, { id: "spam-message" }], nextPageToken: "another-page" });
    }
    const id = url.pathname.slice(listPath.length + 1);
    assert.equal(url.pathname, `${listPath}/${id}`);
    assert.ok(["inbox-message", "moved-message", "spam-message"].includes(id));
    assert.equal(url.searchParams.get("fields"), "id,threadId,labelIds,payload(headers(name,value))");
    assert.equal(url.searchParams.get("format"), "metadata");
    assert.deepEqual(url.searchParams.getAll("metadataHeaders"), ["From", "Subject", "Date"]);
    const labelIds = id === "moved-message" ? ["SENT"] : id === "spam-message" ? ["INBOX", "SPAM"] : ["INBOX"];
    return json({ id, labelIds, threadId: id + "-thread", snippet: "unapproved snippet", raw: "unapproved raw body",
      payload: { body: { data: "unapproved body" }, headers: [
        { name: "From", value: "Alice\u202e Example <sender@example.invalid>" }, { name: "Subject", value: "A scoped thread" },
        { name: "Date", value: "Sat, 5 Dec 2026 00:00:00 GMT" }, { name: "Authentication-Results", value: "unapproved auth headers" },
      ] } });
  }, "gmail");
  const connections = createConnections({ google });
  const old = connections.approve({ service: "gmail", bindingId });
  assert.deepEqual(old, { input: { service: "gmail", bindingId }, grant: { kind: "connection-read", scope: "Gmail · latest 8 Inbox message headers" } });
  assert.deepEqual(connections.approve({ service: "gmail", bindingId, includeThreadRefs: false }), old);
  const extended = connections.approve({ service: "gmail", bindingId, includeThreadRefs: true });
  assert.deepEqual(extended.input, { ...old.input, includeThreadRefs: true });
  assert.notEqual(extended.grant.scope, old.grant.scope);
  assert.equal(extended.grant.scope, scopeFor(extended.input));
  assert.throws(() => connections.approve({ service: "drive", bindingId, includeThreadRefs: true, query: "Fixture" }), { code: "connection_scope" });
  const receipt = await connections.read(extended.input, undefined, request => {
    if (request) {
      authorizations.push(request);
      return googleReadScope(request) === extended.grant.scope;
    }
    return true;
  });
  assert.ok(authorizations.length >= 6);
  assert.ok(authorizations.every(request => request.includeThreadRefs === true));
  assert.deepEqual(receipt.gmailThreads, [{ threadId: "inbox-message-thread", subject: "A scoped thread",
    from: "Alice  Example <sender@example.invalid>", date: "Sat, 5 Dec 2026 00:00:00 GMT" }]);
  assert.equal(receipt.verified, false);
  assert.equal(JSON.stringify(receipt).includes("unapproved"), false);
  assert.equal(JSON.stringify(receipt).includes("unverified-list-ref"), false);
  assert.equal(JSON.stringify(receipt).includes('"messageId"'), false);
});

test("Gmail thread reads reject legacy-only approval and mismatched message or malformed thread identities", async t => {
  let detail = { id: "other-message", threadId: "thread-1", labelIds: ["INBOX"] };
  let calls = 0;
  const { google } = fixture(t, async (url, options) => {
    calls++;
    return preflight(url, options, "gmail") ?? json(url.pathname.endsWith("/messages") ? { messages: [{ id: "inbox-message" }] } : detail);
  }, "gmail");
  const includeThreadRefs = true;
  const old = googleReadScope({ service: "gmail" });
  await assert.rejects(read(google, "gmail", { includeThreadRefs, authorize: request => googleReadScope(request) === old }), { code: "google_scope" });
  assert.equal(calls, 0);
  await assert.rejects(read(google, "gmail", { includeThreadRefs }), { code: "google_unavailable" });
  detail = { ...detail, id: "inbox-message", threadId: "https://untrusted.invalid/thread" };
  await assert.rejects(read(google, "gmail", { includeThreadRefs }), { code: "google_unavailable" });
  detail.threadId = undefined;
  await assert.rejects(read(google, "gmail", { includeThreadRefs }), { code: "google_unavailable" });
});

test("Contacts searches the approved name prefix and returns one phone number", async t => {
  const requests = [];
  const { google } = fixture(t, async (url, options) => {
    const result = preflight(url, options, "contacts");
    if (result) return result;
    if (url.pathname.endsWith(":batchGet")) {
      requests.push("details");
      assert.equal(url.searchParams.get("personFields"), "names,phoneNumbers");
      assert.equal(url.searchParams.get("sources"), "READ_SOURCE_TYPE_CONTACT");
      assert.deepEqual(url.searchParams.getAll("resourceNames"), ["people/c001", "people/c004"]);
      return json({ responses: [
        { requestedResourceName: "people/c001", person: { resourceName: "people/c001",
          names: [{ displayName: "Meera" }], emailAddresses: ["discard"], phoneNumbers: [
            { value: "5555555500" }, { value: "+1 555 555 0155", metadata: { primary: true } },
          ] } },
        { requestedResourceName: "people/c004", person: { resourceName: "people/c004",
          names: [{ displayName: "Conflicting name at read" }], phoneNumbers: [{ value: "discard" }] } },
      ] });
    }
    requests.push(url.searchParams.get("query"));
    assert.equal(url.origin + url.pathname, "https://people.googleapis.com/v1/people:searchContacts");
    if (!url.searchParams.get("query")) {
      assert.equal(url.searchParams.get("readMask"), "metadata");
      return json({});
    }
    assert.equal(url.searchParams.get("readMask"), "names");
    assert.ok(!url.searchParams.get("fields").includes("phoneNumbers"));
    return json({ results: [
      { person: { resourceName: "people/c001", names: [{ displayName: "Meera" }] } },
      { person: { resourceName: "people/c002", names: [{ displayName: "Different name" }], phoneNumbers: [{ value: "discard" }] } },
      { person: { resourceName: "people/me", names: [{ displayName: "Meera" }] } },
      { person: { resourceName: "people/c004", names: [{ displayName: "Meera second" }] } },
    ] });
  }, "contacts");
  assert.deepEqual(await read(google, "contacts", { query: "Mee" }), {
    items: [{ name: "Meera", phone: "+1 555 555 0155" }], truncated: false,
  });
  assert.deepEqual(requests, ["", "Mee", "details"]);
});

test("Drive quotes names safely and returns only untrashed owned metadata", async t => {
  const { google } = fixture(t, async (url, options) => {
    const result = preflight(url, options, "drive");
    if (result) return result;
    assert.equal(url.origin + url.pathname, "https://www.googleapis.com/drive/v3/files");
    assert.equal(url.searchParams.get("q"), "'me' in owners and trashed = false and name contains 'Owner\\'s'");
    return json({ files: [
      { name: "Owner's notes", mimeType: "text/plain", ownedByMe: true, trashed: false, description: "discard" },
      { name: "Owner's shared", ownedByMe: false, trashed: false },
      { name: "Owner's old", ownedByMe: true, trashed: true },
    ] });
  }, "drive");
  assert.deepEqual(await read(google, "drive", { query: "Owner's" }), {
    items: [{ name: "Owner's notes", mimeType: "text/plain", modifiedTime: "" }], truncated: false,
  });
});

test("Google rejects a stale binding, missing consent, wrong identity and widened token scope", async t => {
  let calls = 0;
  const { google } = fixture(t, async (url, options) => {
    calls++;
    if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo") {
      return json({ email, sub: "different-subject", email_verified: true });
    }
    const token = preflight(url, options, "gmail");
    assert.ok(token, "No inbox access should happen");
    return token;
  }, "gmail");
  assert.throws(() => google.designate("another@example.invalid"), { code: "google_identity" });
  await assert.rejects(read(google, "gmail", { bindingId: "2".repeat(48) }), { code: "google_scope" });
  await assert.rejects(read(google, "gmail", { authorize: () => false }), { code: "google_scope" });
  assert.equal(calls, 0);
  await assert.rejects(read(google, "gmail"), { code: "google_identity" });
  assert.equal(calls, 2);
  await assert.rejects(read(google, "gmail", { includeThreadRefs: true }), { code: "google_identity" });
  assert.equal(calls, 4);

  const overbroad = fixture(t, async url => {
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    return json({ ...bearer, scope: "openid email " + scope.gmail + " " + scope.drive });
  }, "gmail");
  await assert.rejects(read(overbroad.google, "gmail"), { code: "google_policy" });
});

test("a rejected Google refresh is durable and limited to the exact old binding", async t => {
  let attempts = 0;
  const { google, dataDir } = fixture(t, async (url, options) => {
    attempts++;
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    assert.equal(options.body.get("grant_type"), "refresh_token");
    return Response.json({ error: "invalid_grant", error_description: "private account detail" }, { status: 400 });
  }, "drive");
  await assert.rejects(read(google, "drive", { query: "Fixture" }), error => error.code === "google_reconnect" &&
    error.message.includes("google:account -- drive login") && !error.message.includes("private account detail"));
  const restarted = createGoogleConnections({ dataDir, fetcher: () => assert.fail("This token must not be used again") });
  assert.deepEqual(restarted.status("drive"), { status: "google_reconnect" });
  await assert.rejects(read(restarted, "drive", { query: "Fixture" }), { code: "google_reconnect" });
  assert.equal(attempts, 1);
  assert.deepEqual(restarted.status("gmail"), { status: "google_setup" });

  restarted.disconnect("drive");
  const relinkedId = "8".repeat(48);
  writeFileSync(join(dataDir, ".google-drive-credentials.json"), JSON.stringify({
    ...client, version: 1, service: "drive", email, subject, bindingId: relinkedId, standardTier: true,
    refreshToken: "fixture-relinked", scopes: "openid email " + scope.drive,
  }), { flag: "wx", mode: 0o600 });
  assert.deepEqual(restarted.status("drive"), { status: "connected", bindingId: relinkedId });
  await assert.rejects(read(restarted, "drive", { query: "Fixture" }), { code: "google_scope" });
});

test("Google link saves only a matching verified account against a separate service grant", async t => {
  let onCallback;
  let selectedEmail = "other@example.invalid";
  function callbackServer(_options, handler) {
    onCallback = url => handler({ method: "GET", headers: { host: url.host }, url: "/" + url.search }, {
      writeHead(status) { assert.equal(status, 200); },
      end(_message, sent) { sent(); },
    });
    return {
      once() {}, listen(port, host, listening) { assert.equal(host, "127.0.0.1"); listening(); },
      address() { return { port: 3333 }; }, close() {}, closeAllConnections() {},
    };
  }
  const { google, dataDir } = fixture(t, async (url, options) => {
    if (String(url) === "https://oauth2.googleapis.com/token") {
      assert.equal(options.body.get("grant_type"), "authorization_code");
      return json({ ...bearer, scope: "openid email " + scope.contacts, refresh_token: "fixture-only" });
    }
    assert.equal(String(url), "https://openidconnect.googleapis.com/v1/userinfo");
    return json({ email: selectedEmail, sub: subject, email_verified: true });
  }, null, { callbackServer });
  const login = () => google.login({
    service: "contacts", ...client, standardTier: true,
    openBrowser(address) {
      const auth = new URL(address);
      assert.equal(auth.searchParams.get("scope"), "openid email " + scope.contacts);
      assert.equal(auth.searchParams.get("login_hint"), email);
      const url = new URL(auth.searchParams.get("redirect_uri"));
      url.search = new URLSearchParams({ state: auth.searchParams.get("state"), code: "fixture-code" });
      onCallback(url);
    },
  });
  await assert.rejects(login(), { code: "google_identity" });
  assert.deepEqual(google.status("contacts"), { status: "google_setup" });
  selectedEmail = email;
  await login();
  const oldBinding = google.status("contacts").bindingId;
  assert.match(oldBinding, /^[a-f0-9]{48}$/);
  assert.equal(statSync(join(dataDir, ".google-contacts-credentials.json")).mode & 0o777, 0o600);
  google.disconnect("contacts");
  await login();
  assert.notEqual(google.status("contacts").bindingId, oldBinding);
});
