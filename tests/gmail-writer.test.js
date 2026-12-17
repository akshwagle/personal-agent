import assert from "node:assert/strict";
import test from "node:test";
import { createGmailWriter, gmailEnvelope, gmailSendScope } from "../src/gmail-writer.js";

const link = { bindingId: "1".repeat(48), actor: "owner@example.invalid" };
const action = {
  ...link, to: ["you@example.invalid"], cc: ["cc@example.invalid"], bcc: ["bcc@example.invalid"],
  subject: "Fixture reply", body: "Two lines.\nOne message.",
};
const verification = { ...link, scope: gmailSendScope, standardTier: true };
const providerReceipt = { id: "gmail_fixture_123", threadId: "thread_fixture" };

function harness(overrides = {}) {
  const steps = [];
  const transport = {
    list() { return [link]; },
    async verify(request) {
      steps.push("verify");
      assert.deepEqual({ bindingId: request.bindingId, actor: request.actor }, link);
      return verification;
    },
    async send(request) {
      steps.push("send");
      assert.equal(request.bindingId, link.bindingId);
      assert.equal(request.actor, link.actor);
      return providerReceipt;
    },
    ...overrides,
  };
  const writer = createGmailWriter({ transport });
  return { writer, steps, begin() { steps.push("begin"); return true; } };
}

test("Gmail has no implicit provider connection or transport", async () => {
  const writer = createGmailWriter();
  assert.deepEqual(writer.list(), []);
  await assert.rejects(writer.send({ ...action, begin() { assert.fail("No transport"); } }), { code: "gmail_write_setup" });
});

test("Gmail rejects blind duplicate recipients and header, control and Unicode injection", () => {
  const invalid = [
    { actor: "Other <owner@example.invalid>" },
    { to: ["one@example.invalid\r\nBcc: unknown@example.invalid"] },
    { to: [] },
    { cc: [], bcc: ["YOU@example.invalid"] },
    { cc: "one@example.invalid" },
    { subject: "honest subject\nYet another header" },
    { subject: "misleading\u202E" },
    { subject: "a".repeat(241) },
    { body: "\uD800" },
    { body: "Hello\x00" },
    { body: "x".repeat(12_001) },
  ];
  for (const change of invalid) assert.equal(gmailEnvelope({ ...action, ...change }), null);
  assert.deepEqual(gmailEnvelope({ ...action, cc: undefined, bcc: undefined, body: "a\r\nb\rc" }), {
    actor: link.actor, to: action.to, cc: [], bcc: [], subject: action.subject, body: "a\nb\nc",
  });
});

test("Gmail validates the sender and a durable start before sending exactly one MIME message", async () => {
  const controller = new AbortController();
  let raw;
  const steps = [];
  const { writer } = harness({
    list: () => [{ ...link, credential: "discard" }],
    async verify() { steps.push("verify"); return verification; },
    async send(request) {
      steps.push("send");
      assert.equal(request.signal, controller.signal);
      assert.deepEqual(Object.keys(request).sort(), ["actor", "bindingId", "raw", "signal"]);
      raw = Buffer.from(request.raw, "base64url").toString("utf8");
      return { ...providerReceipt, providerResponse: "private metadata" };
    },
  });
  assert.deepEqual(writer.list(), [link]);
  const unicode = "नमस्ते ☕ ".repeat(4).trim();
  const result = await writer.send({
    ...action, subject: unicode, body: "Literal **plain text**\nLine two",
    signal: controller.signal, begin() { steps.push("begin"); return true; },
  });
  assert.deepEqual(steps, ["verify", "begin", "send"]);
  assert.deepEqual(result, { messageId: providerReceipt.id, threadId: providerReceipt.threadId });
  const [header, content] = raw.split("\r\n\r\n");
  assert.match(header, /^From: owner@example\.invalid\r\nDate: .* \+0000/m);
  assert.match(header, /To: you@example\.invalid\r\nCc: cc@example\.invalid\r\nBcc: bcc@example\.invalid/);
  assert.match(header, /Content-Type: text\/plain; charset=UTF-8/);
  const decoded = [...header.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
    .map(match => Buffer.from(match[1], "base64").toString("utf8")).join("");
  assert.equal(decoded, unicode);
  assert.equal(Buffer.from(content, "base64").toString("utf8"), "Literal **plain text**\r\nLine two");
});

test("Gmail stops when the account, grant, scope, or project tier changes before dispatch", async () => {
  for (const change of [
    { actor: "other@example.invalid" }, { scope: "https://mail.google.com/" }, { standardTier: false },
  ]) {
    const { writer } = harness({
      async verify() { return { ...verification, ...change }; },
      send() { assert.fail("Preflight failure must stop the message"); },
    });
    await assert.rejects(writer.send({ ...action, begin() { assert.fail("Preflight failed"); } }), { code: "gmail_write_identity" });
  }
  let current = [link];
  const { writer } = harness({
    list: () => current,
    async verify() { current = [{ ...link, bindingId: "2".repeat(48) }]; return verification; },
    send() { assert.fail("Connection changed during verification"); },
  });
  await assert.rejects(writer.send({ ...action, begin() { assert.fail("Connection changed"); } }), { code: "gmail_write_scope" });
  const declined = harness();
  await assert.rejects(declined.writer.send({ ...action, begin: () => false }), { code: "gmail_write_scope" });
  assert.deepEqual(declined.steps, ["verify"]);

  const cancelled = harness();
  await assert.rejects(cancelled.writer.send({ ...action, signal: AbortSignal.abort(), begin: cancelled.begin }), {
    code: "gmail_write_cancelled",
  });
  assert.deepEqual(cancelled.steps, []);
});

test("Gmail treats a missing reply or invalid receipt as ambiguous without retrying", async () => {
  for (const respond of [() => { throw new Error("private provider info"); }, () => ({ id: "receipt", threadId: "" })]) {
    let started = 0;
    let sent = 0;
    const { writer } = harness({ send() { sent++; return respond(); } });
    await assert.rejects(writer.send({
      ...action, begin() { started++; return true; },
    }), error => error.code === "gmail_write_unknown" && !error.message.includes("private provider info"));
    assert.equal(started, 1);
    assert.equal(sent, 1);
  }
});
