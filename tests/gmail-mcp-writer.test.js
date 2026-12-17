import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { createGmailMcpWriter, gmailAttachmentMetadata, gmailMcpSendAction } from "../src/gmail-mcp-writer.js";
import { gmailSendScope } from "../src/gmail-writer.js";

const bindingId = "a".repeat(48);
const actor = "sender@example.invalid";
const subject = "userFixtureSubject";
const token = "fixture-not-a-live-token";
const endpoint = "https://gmailmcp.googleapis.com/mcp/v1";
const identityUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const opaqueState = '{"elicitationId":"fixture","requestBinding":"preserve exactly"}';
const message = { bindingId, actor, to: ["one@example.invalid"], cc: ["two@example.invalid"], bcc: ["three@example.invalid"],
  subject: "Fixture subject", body: "First line\r\nSecond line", replyThreadId: "thread-123" };
const resultFixture = { resultType: "complete", structuredContent: { id: "message-1", threadId: message.replyThreadId,
  viewUrl: "https://mail.google.com/mail/u/0/#all/message-1", ignored: "Provider result metadata" } };

const attachment = (filename, mimeType, data) => ({ filename, mimeType, content: Buffer.from(data).toString("base64") });
const note = attachment("Résumé.txt", "text/plain", "Fixture text and accents à\r\n");
const dataFile = attachment("results.json", "application/json", '{"verified":true}\n');

function png(extra) {
  function chunk(name, data) {
    const header = Buffer.alloc(8);
    const footer = Buffer.alloc(4);
    header.writeUInt32BE(data.length);
    header.write(name, 4, 4, "ascii");
    footer.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])));
    return Buffer.concat([header, data, footer]);
  }
  const ihdr = Buffer.from("00000001000000010802000000", "hex");
  return attachment("image.png", "image/png", Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr),
    ...(extra ? [chunk("tEXt", Buffer.from("Comment\u0000Fictitious metadata"))] : []),
    chunk("IDAT", deflateSync(Buffer.alloc(4))), chunk("IEND", Buffer.alloc(0))]));
}

function prompt(choices = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"]) {
  return { resultType: "input_required", requestState: opaqueState, inputRequests: { approval_choice: {
    method: "elicitation/create", params: { mode: "form", message: "Gmail displays its exact recipient context.", requestedSchema: {
      type: "object", required: ["approval_choice"], properties: {
        approval_choice: { type: "string", title: "Allow sending this Gmail message?", enum: choices },
      },
    } },
  } } };
}

function rpcResponse(id, result, sse = false) {
  const rpc = { jsonrpc: "2.0", id, result };
  return sse ? new Response(`: metadata\n\nevent: message\ndata: ${JSON.stringify(rpc)}\n\n`, { headers: { "content-type": "text/event-stream" } })
    : Response.json(rpc);
}

function fixture(onTool = (rpc, index) => rpcResponse(rpc.id, index === 1 ? prompt() : resultFixture, index === 1), { now } = {}) {
  const requests = [];
  const order = [];
  let grant = { kind: "gmail-mcp-send", bindingId, actor, subject, token, scope: gmailSendScope, standardTier: true };
  let identity = { sub: subject, email: actor, email_verified: true };
  const writer = createGmailMcpWriter({ now, readGrant(id) {
    assert.equal(id, bindingId);
    return grant;
  }, async fetcher(url, options) {
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    if (String(url) === identityUrl) {
      order.push("identity");
      assert.equal(options.method, "GET");
      return Response.json(identity);
    }
    assert.equal(String(url), endpoint);
    assert.equal(options.method, "POST");
    assert.equal(options.headers["MCP-Protocol-Version"], "2026-07-28");
    assert.equal(options.headers.Accept, "application/json, text/event-stream");
    const rpc = JSON.parse(options.body);
    assert.equal(rpc.jsonrpc, "2.0");
    assert.equal(rpc.method, "tools/call");
    assert.equal(rpc.params.name, "send_message");
    assert.deepEqual(rpc.params._meta["io.modelcontextprotocol/clientCapabilities"], { elicitation: { form: {} } });
    assert.equal(rpc.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    requests.push(rpc);
    order.push("call");
    return onTool(rpc, requests.length);
  } });
  return { requests, order, changeGrant(overrides) { grant = { ...grant, ...overrides }; }, changeIdentity(value) { identity = value; },
    start(overrides = {}) {
      return writer.start({ ...message, begin() { order.push("begin"); return true; },
        authorize: approved => approved.bindingId === bindingId, ...overrides });
    },
    send(overrides = {}) {
      return writer.send({ ...message, begin() { order.push("begin"); return true; },
        beginContinuation() { order.push("begin-confirmation"); return true; },
        authorize: approved => approved.bindingId === bindingId,
        approveProvider() { order.push("user-decision"); return "ALLOW_ONCE"; }, ...overrides });
    } };
}

test("prepares exact local Gmail fields without requiring draft or inbox access", async () => {
  assert.deepEqual(gmailMcpSendAction(message), { ...message, body: "First line\nSecond line" });
  assert.equal(gmailMcpSendAction({ ...message, replyThreadId: "https://example.invalid" }), null);
  assert.equal(gmailMcpSendAction({ ...message, actor: actor.toUpperCase() }), null);
  assert.equal(gmailMcpSendAction({ ...message, attachments: ["fixture.txt"] }), null);
  const { replyThreadId, ...newMessage } = message;
  assert.equal(Object.hasOwn(gmailMcpSendAction(newMessage), "replyThreadId"), false);
  await assert.rejects(createGmailMcpWriter().send(message), { code: "gmail_mcp_setup" });
});

test("projects only literal attachment metadata and retains canonical UTF-8, MIME and bytes", () => {
  const image = png();
  const attachments = [note, dataFile, image];
  const metadata = attachments.map(({ filename, mimeType, content }) => ({ filename, mimeType, size: Buffer.from(content, "base64").length,
    sha256: createHash("sha256").update(Buffer.from(content, "base64")).digest("hex") }));
  assert.deepEqual(gmailAttachmentMetadata(attachments), metadata);
  assert.deepEqual(gmailAttachmentMetadata(), []);
  assert.deepEqual(gmailMcpSendAction({ ...message, attachments: [] }), gmailMcpSendAction(message));
  assert.deepEqual(gmailMcpSendAction({ ...message, attachments }).attachments, attachments);
  for (const item of [attachment("agenda.md", "text/markdown", "# Agenda\n"), attachment("results.csv", "text/csv", "name,count\nroom,3\n")]) {
    assert.deepEqual(gmailMcpSendAction({ ...message, attachments: [item] }).attachments, [item]);
  }
  assert.equal(gmailAttachmentMetadata([attachment("report.txt", "text/plain", "a".repeat(750_000))])[0].size, 750_000);
});

test("rejects malformed, noncanonical, unsafe or oversized attachments before credentials or dispatch", async () => {
  const f = fixture();
  for (const list of [null, {}, [note, dataFile, png(), note], [note, { ...note, filename: "réSumé.TXT" }], [png(), { ...png(), filename: "second.png" }],
    [png(true)], [{ ...png(), content: Buffer.alloc(40).toString("base64") }],
    [{ ...note, filename: "../report.txt" }], [{ ...note, filename: "sub\\report.txt" }], [{ ...note, filename: "e\u0301.txt" }],
    [{ ...note, filename: "secret.txt" }], [{ ...note, filename: "report\r\n.txt" }], [{ ...note, filename: "report.html", mimeType: "text/html" }],
    [{ ...note, mimeType: "text/plain; charset=utf-8" }], [{ ...note, filename: "report.cſv", mimeType: undefined }],
    [{ ...note, inline: false }], [{ ...note, path: "/shared" }],
    [{ ...note, content: "Zh==" }], [{ ...note, content: "Zg" }], [{ ...note, content: "Zg==\n" }],
    [attachment("binary.txt", "text/plain", [0xff, 0xfe])], [attachment("nul.txt", "text/plain", "a\u0000b")],
    [attachment("backup.txt", "text/plain", "-----BEGIN PRIVATE KEY-----\nfixture\n")],
    [attachment("backup.txt", "text/plain", `github_pat_${"a".repeat(35)}`)],
    [attachment("config.json", "application/json", '{"access_token":"fixture-secret"}')],
    [attachment("config.json", "application/json", '{"access_toke\\u006e":"fixture-secret"}')],
    [attachment("invalid.json", "application/json", "{broken JSON")],
    [attachment("large.txt", "text/plain", "a".repeat(750_001))],
    [attachment("large.txt", "text/plain", "a".repeat(749_999)), attachment("extra.txt", "text/plain", "bc")],
  ]) {
    assert.equal(gmailAttachmentMetadata(list), null);
    assert.equal(gmailMcpSendAction({ ...message, attachments: list }), null);
    await assert.rejects(f.send({ attachments: list }), { code: "gmail_mcp_scope" });
  }
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.order, []);
});

test("provider continuation sends the same regular attachment bytes and exposes only hashes in approvals and receipts", async () => {
  const files = [note, png()];
  const expected = gmailAttachmentMetadata(files);
  const f = fixture();
  const filesInput = structuredClone(files);
  const reply = await f.send({ attachments: filesInput, authorize(action) {
    assert.deepEqual(action.attachments, files);
    assert.ok(Object.isFrozen(action.attachments));
    assert.ok(Object.isFrozen(action.attachments[0]));
    return true;
  }, approveProvider(approval) {
    filesInput[0].content = Buffer.from("edit after approval").toString("base64");
    filesInput.reverse();
    assert.deepEqual(approval.action.attachments, expected);
    assert.match(approval.details, /attachments/);
    assert.equal(JSON.stringify(approval).includes(note.content), false);
    return "ALLOW_ONCE";
  } });
  assert.equal(f.requests.length, 2);
  const wire = files.map(file => ({ ...file, inline: false }));
  assert.deepEqual(f.requests[0].params.arguments.attachments, wire);
  assert.deepEqual(f.requests[1].params.arguments, f.requests[0].params.arguments);
  assert.deepEqual(reply, { messageId: "message-1", threadId: message.replyThreadId, attachments: expected });
  assert.equal(JSON.stringify(reply).includes(note.content), false);
});

test("compares any provider attachment metadata with the whole approved set and discards provider payloads", async () => {
  const { filename, mimeType } = note;
  const { filename: dataName, mimeType: dataMime } = dataFile;
  const remote = [{ id: "provider-2", partId: "2", filename: dataName, mimeType: dataMime },
    { id: "provider-1", partId: "1", filename, mimeType }];
  const withMetadata = (rpc, attachments) => rpcResponse(rpc.id, { ...resultFixture, structuredContent: {
    ...resultFixture.structuredContent, attachments, raw: "provider message payload that must be discarded",
  } });
  const files = [note, dataFile];
  const valid = fixture(rpc => withMetadata(rpc, remote));
  assert.deepEqual(await valid.send({ attachments: files }), { messageId: "message-1", threadId: message.replyThreadId,
    attachments: gmailAttachmentMetadata(files) });
  for (const returned of [null, [], [remote[0]], [remote[0], remote[0]], [remote[0], { ...remote[1], filename: "other.txt" }],
    [remote[0], { ...remote[1], mimeType: "application/octet-stream" }], [remote[0], { ...remote[1], size: 3 }],
    [remote[0], { ...remote[1], sha256: "a".repeat(64) }], [remote[0], { ...remote[1], inline: true }],
  ]) {
    const f = fixture((rpc, index) => index === 1 ? rpcResponse(rpc.id, prompt()) : withMetadata(rpc, returned));
    await assert.rejects(f.send({ attachments: files }), { code: "gmail_mcp_unknown" });
    assert.equal(f.requests.length, 2);
  }
});

test("an exact Gmail thread send waits for a separate owner response and uses Google's bound retry", async () => {
  const f = fixture();
  const receipt = await f.send({ async approveProvider(prompt, signal) {
    assert.equal(f.requests.length, 1);
    assert.equal(signal.aborted, false);
    assert.deepEqual(prompt.action, gmailMcpSendAction(message));
    assert.equal(Object.isFrozen(prompt.action.to), true);
    assert.deepEqual(prompt.choices, ["ALLOW_ONCE", "DENY_ONCE"]);
    assert.equal(prompt.question, "Allow sending this Gmail message?");
    assert.equal(JSON.stringify(prompt).includes(opaqueState), false);
    f.order.push("owner-approved");
    return "ALLOW_ONCE";
  } });
  assert.deepEqual(f.order, ["identity", "begin", "call", "owner-approved", "begin-confirmation", "call"]);
  const [initial, continuation] = f.requests;
  assert.deepEqual(initial.params.arguments, { to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject,
    body: "First line\nSecond line", replyThreadId: message.replyThreadId, includeSignature: false });
  assert.equal(initial.params.requestState, undefined);
  assert.deepEqual(continuation.params.arguments, initial.params.arguments);
  assert.equal(continuation.params.requestState, opaqueState);
  assert.deepEqual(continuation.params.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
  assert.deepEqual(receipt, { messageId: "message-1", threadId: message.replyThreadId });
});

test("requires the exact owner and scope and commits dispatch before the first policy-permitted tool call", async () => {
  const f = fixture(rpc => rpcResponse(rpc.id, { resultType: "complete", content: [{ type: "text", text: JSON.stringify(resultFixture.structuredContent) }] }));
  for (const scope of ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/gmail.send.self"]) {
    f.changeGrant({ scope });
    await assert.rejects(f.send(), { code: "gmail_mcp_identity" });
  }
  assert.deepEqual(f.order, []);
  f.changeGrant({ scope: gmailSendScope });
  f.changeIdentity({ email: actor, email_verified: true, sub: "differentAccountSubject" });
  await assert.rejects(f.send(), { code: "gmail_mcp_identity" });
  f.changeIdentity({ email: actor, email_verified: true, sub: subject });
  await assert.rejects(f.send({ begin() {} }), { code: "gmail_mcp_scope" });
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await f.send(), { messageId: "message-1", threadId: message.replyThreadId });
  assert.deepEqual(f.order.slice(-3), ["identity", "begin", "call"]);
});

test("unsupported provider form, dismissed prompt, sticky approval, or changed account never resubmits", async () => {
  for (const choose of [() => null, () => "ALLOW_TOOL_ALWAYS", () => { throw new Error("closed"); }]) {
    const f = fixture();
    await assert.rejects(f.send({ approveProvider: choose }), { code: "gmail_mcp_approval_required" });
    assert.equal(f.requests.length, 1);
  }
  const unsupported = fixture(rpc => rpcResponse(rpc.id, prompt(["ALLOW_TOOL_ALWAYS", "DENY_ONCE"])));
  await assert.rejects(unsupported.send(), { code: "gmail_mcp_approval_required" });
  assert.equal(unsupported.requests.length, 1);
  assert.equal(unsupported.order.includes("user-decision"), false);
  const changed = fixture();
  await assert.rejects(changed.send({ approveProvider() {
    changed.changeGrant({ token: "different-fixture-token" });
    return "ALLOW_ONCE";
  } }), { code: "gmail_mcp_identity" });
  assert.equal(changed.requests.length, 1);
  const revoked = fixture();
  let ownerGrant = true;
  await assert.rejects(revoked.send({ authorize: () => ownerGrant, approveProvider() {
    ownerGrant = false;
    return "ALLOW_ONCE";
  } }), { code: "gmail_mcp_scope" });
  assert.equal(revoked.requests.length, 1);
  const cancelled = fixture();
  const control = new AbortController();
  await assert.rejects(cancelled.send({ signal: control.signal, approveProvider() {
    control.abort();
    return new Promise(() => {});
  } }), { code: "gmail_mcp_cancelled" });
  assert.equal(cancelled.requests.length, 1);
});

test("only passes Google's explicit denial and treats mismatched or missing receipts as uncertain without retry", async () => {
  const declined = fixture((rpc, index) => rpcResponse(rpc.id, index === 1 ? prompt() : {
    resultType: "complete", isError: true, content: [{ type: "text", text: "Action canceled. The user declined the confirmation request." }],
  }));
  await assert.rejects(declined.send({ approveProvider: () => "DENY_ONCE" }), { code: "gmail_mcp_denied" });
  assert.equal(declined.requests.length, 2);
  assert.equal(declined.requests[1].params.inputResponses.approval_choice.content.approval_choice, "DENY_ONCE");

  for (const onTool of [
    (_, index) => { if (index === 2) throw new Error("private provider failure"); },
    (rpc, index) => index === 2 && rpcResponse(rpc.id, { ...resultFixture, structuredContent: { id: "sent", threadId: "other-thread" } }),
    (rpc, index) => index === 2 && rpcResponse(rpc.id, { ...resultFixture, structuredContent: {
      ...resultFixture.structuredContent, toRecipients: ["different-recipient@example.invalid"],
    } }),
    (rpc, index) => index === 2 && rpcResponse(rpc.id, { ...resultFixture, structuredContent: {
      ...resultFixture.structuredContent, sender: "different-sender@example.invalid", subject: "Unapproved subject",
    } }),
    (rpc, index) => index === 2 && rpcResponse(rpc.id, { resultType: "complete", structuredContent: { extra: "a".repeat(65_537) } }),
    (rpc, index) => index === 2 && rpcResponse("other-request", resultFixture),
    (rpc, index) => index === 2 && Response.redirect("https://example.invalid/wrong-origin"),
  ]) {
    const f = fixture((rpc, index) => index === 1 ? rpcResponse(rpc.id, prompt()) : onTool(rpc, index));
    await assert.rejects(f.send(), { code: "gmail_mcp_unknown" });
    assert.equal(f.requests.length, 2);
  }
});

test("contradictory Gmail provider responses cannot create a prompt or report a safe denial", async () => {
  const denied = { resultType: "complete", isError: true, content: [{ type: "text", text: "Action canceled. The user declined the confirmation request." }] };
  for (const ambiguous of [
    { ...prompt(), structuredContent: resultFixture.structuredContent },
    { ...denied, structuredContent: resultFixture.structuredContent },
    { ...resultFixture, requestState: opaqueState },
  ]) {
    const f = fixture(rpc => rpcResponse(rpc.id, ambiguous));
    await assert.rejects(f.send(), { code: "gmail_mcp_unknown" });
    assert.equal(f.requests.length, 1);
    assert.equal(f.order.includes("user-decision"), false);
  }
  const inconsistentConfirmation = fixture((rpc, index) => rpcResponse(rpc.id, index === 1 ? prompt() :
    { ...denied, structuredContent: resultFixture.structuredContent }));
  await assert.rejects(inconsistentConfirmation.send({ approveProvider: () => "DENY_ONCE" }), { code: "gmail_mcp_unknown" });
  assert.equal(inconsistentConfirmation.requests.length, 2);
});

test("a staged Gmail prompt confirms the same action with a fresh worker and consumes the request once", async () => {
  let complete;
  const f = fixture((rpc, index) => {
    if (index !== 1) return new Promise(resolve => { complete = () => resolve(rpcResponse(rpc.id, resultFixture)); });
    const response = prompt();
    response.inputRequests.approval_choice.params.message = `Unexpected provider text ${opaqueState} or ${token}`;
    return rpcResponse(rpc.id, response);
  }, { now: () => 500 });
  const initialWorker = new AbortController();
  let initialWorkerActive = true;
  const originalRecipients = [...message.to];
  const staged = await f.start({ signal: initialWorker.signal, authorize: () => initialWorkerActive, to: originalRecipients });
  initialWorkerActive = false;
  initialWorker.abort();
  originalRecipients[0] = "later-edit@example.invalid";
  assert.deepEqual(Object.keys(staged), ["prompt", "confirm"]);
  assert.deepEqual(staged.prompt.action, gmailMcpSendAction(message));
  assert.equal(staged.prompt.expiresAt, 90_500);
  assert.equal(Object.isFrozen(staged.prompt), true);
  assert.deepEqual(staged.prompt.choices, ["ALLOW_ONCE", "DENY_ONCE"]);
  assert.equal(JSON.stringify(staged).includes("requestBinding"), false);
  assert.equal(JSON.stringify(staged).includes(token), false);

  let authorizationCount = 0;
  let beginningCount = 0;
  const options = { decision: "ALLOW_ONCE", signal: new AbortController().signal, authorize(action) {
    authorizationCount++;
    assert.deepEqual(action, gmailMcpSendAction(message));
    return true;
  }, begin() {
    beginningCount++;
    assert.equal(f.requests.length, 1);
    return true;
  } };
  await assert.rejects(staged.confirm({ ...options, decision: "ALLOW_TOOL_ALWAYS" }), { code: "gmail_mcp_approval_required" });
  const sent = staged.confirm(options);
  await assert.rejects(staged.confirm(options), { code: "gmail_mcp_approval_required" });
  assert.equal(authorizationCount, 1);
  assert.equal(beginningCount, 1);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests[1].params.arguments, f.requests[0].params.arguments);
  assert.equal(f.requests[1].params.requestState, opaqueState);
  complete();
  assert.deepEqual(await sent, { messageId: "message-1", threadId: message.replyThreadId });
  await assert.rejects(staged.confirm(options), { code: "gmail_mcp_approval_required" });
});

test("continuation fails closed on expired prompt, old credential, or missing synchronous permission", async () => {
  const active = { signal: new AbortController().signal, authorize: () => true, begin: () => true, decision: "ALLOW_ONCE" };
  for (const overrides of [
    { signal: undefined }, { signal: AbortSignal.abort() }, { authorize: () => false },
    { authorize: async () => true }, { begin: () => false }, { begin: async () => true },
  ]) {
    const f = fixture();
    const staged = await f.start();
    await assert.rejects(staged.confirm({ ...active, ...overrides }), { code: overrides.signal?.aborted ? "gmail_mcp_cancelled" : "gmail_mcp_scope" });
    assert.equal(f.requests.length, 1);
  }
  for (const changed of [{ token: "replacement-fixture-token" }, { actor: "other@example.invalid" }, { subject: "otherSubject" }, { standardTier: false }]) {
    const f = fixture();
    const staged = await f.start();
    f.changeGrant(changed);
    await assert.rejects(staged.confirm(active), { code: "gmail_mcp_identity" });
    assert.equal(f.requests.length, 1);
  }
  let time = 500;
  const f = fixture(undefined, { now: () => time });
  const staged = await f.start();
  time = staged.prompt.expiresAt;
  await assert.rejects(staged.confirm(active), { code: "gmail_mcp_approval_required" });
  assert.equal(f.requests.length, 1);
  const cancelled = fixture();
  const ticket = await cancelled.start();
  const control = new AbortController();
  await assert.rejects(ticket.confirm({ ...active, signal: control.signal, begin() {
    control.abort();
    return true;
  } }), { code: "gmail_mcp_cancelled" });
  assert.equal(cancelled.requests.length, 1);
});

test("staged start handles immediate receipts and requires provider evidence for explicit denial", async () => {
  const deniedResult = { resultType: "complete", isError: true, _meta: { "google.com/error": { details: [{
    "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "mcp.googleapis.com", reason: "UserDeniedAction",
  }] } } };
  const immediate = fixture(rpc => rpcResponse(rpc.id, resultFixture));
  assert.deepEqual(await immediate.start(), { receipt: { messageId: "message-1", threadId: message.replyThreadId } });
  assert.deepEqual(immediate.order, ["identity", "begin", "call"]);

  for (const [completion, code] of [[deniedResult, "gmail_mcp_denied"], [resultFixture, "gmail_mcp_unknown"]]) {
    const f = fixture((rpc, index) => rpcResponse(rpc.id, index === 1 ? prompt() : completion));
    const staged = await f.start();
    const options = { signal: new AbortController().signal, authorize: () => true, begin: () => true, decision: "DENY_ONCE" };
    await assert.rejects(staged.confirm(options), { code });
    assert.equal(f.requests[1].params.inputResponses.approval_choice.content.approval_choice, "DENY_ONCE");
    await assert.rejects(staged.confirm({ ...options, decision: "ALLOW_ONCE" }), { code: "gmail_mcp_approval_required" });
    assert.equal(f.requests.length, 2);
  }
});
