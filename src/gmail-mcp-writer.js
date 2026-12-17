import { createHash, randomUUID } from "node:crypto";
import { verifyGoogleIdentity } from "./calendar.js";
import { gmailEnvelope, gmailSendScope } from "./gmail-writer.js";
import { completeGoogleMcpWriteResult, googleApprovalEnvelope, googleApprovalState, googleMcpDenial, googleOneTimeChoices } from "./google-mcp-approval.js";
import { checkedImage, safeText } from "./workspace.js";

const endpoint = "https://gmailmcp.googleapis.com/mcp/v1";
const protocol = "2026-07-28";
const maxResponseBytes = 65_536;
const approvalLifetime = 90_000;
const bindingPattern = /^[a-f0-9]{48}$/;
const providerId = /^[A-Za-z0-9_-]{1,100}$/;
const subjectPattern = /^[A-Za-z0-9_-]{1,255}$/;
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,4096}$/;
const maxAttachmentBytes = 750_000;
const attachmentTypes = { txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", png: "image/png" };
const attachmentName = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,91}\.(txt|md|csv|json|png)$/iu;
const privateName = /(?:^|[ ._-])(?:auth|credentials?|secrets?|passwords?|tokens?|cookies?|keychain|keyring|private[-_ ]?key)(?:[ ._-]|$)/i;
const privateText = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|\b(?:password|(?:client[_ -]?)?secret|api[_ -]?key|(?:access|refresh)[_ -]?token)["']?[\t ]*[:=][\t ]*\S+/i;
const textControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u;
const messages = {
  gmail_mcp_setup: "Link a Gmail send-only agent connection on the Mac before approving this message.",
  gmail_mcp_scope: "Review the exact Gmail sender, recipients, subject, body and reply thread.",
  gmail_mcp_identity: "Google could not verify the exact Gmail sender and send-only connection.",
  gmail_mcp_cancelled: "The Gmail action was stopped before dispatching the message.",
  gmail_mcp_approval_required: "Gmail paused this message for an owner decision. Approve the exact message once to send it.",
  gmail_mcp_denied: "Gmail did not send the message because approval was denied.",
  gmail_mcp_policy: "Google blocked this action under its approval policy.",
  gmail_mcp_unknown: "Gmail may have sent the message. Check Sent or the approved thread before approving a new send.",
};

export class GmailMcpError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GmailMcpError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const object = value => value && typeof value === "object" && !Array.isArray(value);
const unknown = () => new GmailMcpError("gmail_mcp_unknown");

function readableAttachment(bytes, extension) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (textControls.test(text) || !safeText(text, maxAttachmentBytes) || privateText.test(text)) return false;
    if (extension !== "json") return true;
    const json = JSON.stringify(JSON.parse(text));
    return safeText(json, maxAttachmentBytes) && !privateText.test(json);
  } catch {
    return false;
  }
}

function attachmentFiles(values) {
  if (!Array.isArray(values) || values.length > 3) return null;
  const files = [];
  const names = new Set();
  let total = 0;
  let png = false;
  for (const value of values) {
    if (!object(value) || Object.keys(value).length !== 3 ||
        !["filename", "mimeType", "content"].every(key => Object.hasOwn(value, key))) return null;
    const { filename, mimeType, content } = value;
    const name = typeof filename === "string" && attachmentName.exec(filename);
    const extension = name?.[1].toLowerCase();
    if (!extension || !Object.hasOwn(attachmentTypes, extension) || filename !== filename.normalize("NFC") || filename.includes("..") ||
        privateName.test(filename) || !safeText(filename, 400) ||
        names.has(filename.toLowerCase()) || mimeType !== attachmentTypes[extension] || typeof content !== "string" ||
        content.length > 4 * Math.ceil((maxAttachmentBytes - total) / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(content)) return null;
    const bytes = Buffer.from(content, "base64");
    total += bytes.length;
    if (total > maxAttachmentBytes || bytes.toString("base64") !== content) return null;
    if (extension === "png") {
      if (png || !checkedImage(content)?.equals(bytes)) return null;
      png = true;
    } else if (!readableAttachment(bytes, extension)) return null;
    names.add(filename.toLowerCase());
    files.push({ filename, mimeType, content, bytes });
  }
  return files;
}

function attachmentMetadata(files) {
  return files.map(({ filename, mimeType, bytes }) => ({ filename, mimeType, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }));
}

export function gmailAttachmentMetadata(values = []) {
  const files = attachmentFiles(values);
  return files && attachmentMetadata(files);
}

function normalizedSend(input) {
  const { bindingId, replyThreadId } = input ?? {};
  if (!matches(bindingPattern, bindingId) || (replyThreadId !== undefined && !matches(providerId, replyThreadId)) ||
      ["draftId", "replyToMessageId", "htmlBody", "includeSignature"].some(key => Object.hasOwn(input, key))) return null;
  const files = attachmentFiles(input.attachments === undefined ? [] : input.attachments);
  const envelope = gmailEnvelope(input);
  if (!files || !envelope || envelope.actor.toLowerCase() !== envelope.actor) return null;
  const { actor, to, cc, bcc, subject, body } = envelope;
  const action = { bindingId, actor, to, cc, bcc, subject, body, ...(replyThreadId === undefined ? {} : { replyThreadId }),
    ...(files.length ? { attachments: files.map(({ filename, mimeType, content }) => ({ filename, mimeType, content })) } : {}) };
  return { action, files };
}

export function gmailMcpSendAction(input = {}) {
  return normalizedSend(input)?.action ?? null;
}

function checkCancelled(signal) {
  if (signal?.aborted) throw new GmailMcpError("gmail_mcp_cancelled");
}

async function responseText(response) {
  if (!response.body || Number(response.headers.get("content-length")) > maxResponseBytes) throw unknown();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxResponseBytes) throw unknown();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function sseJson(text) {
  const records = [];
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, ""));
    if (data.length) records.push(JSON.parse(data.join("\n")));
  }
  return records.length === 1 ? records[0] : null;
}

async function call(fetcher, token, args, signal, continuation) {
  const id = randomUUID();
  const timeout = AbortSignal.timeout(8_000);
  const params = {
    name: "send_message", arguments: args, ...continuation,
    _meta: {
      "io.modelcontextprotocol/protocolVersion": protocol,
      "io.modelcontextprotocol/clientInfo": { name: "Personal Agent", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    },
  };
  try {
    const response = await fetcher(endpoint, {
      method: "POST", redirect: "error", cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": protocol, "Accept-Language": "en-US" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }),
    });
    if (!response.ok || response.redirected || (response.url && response.url !== endpoint)) {
      await response.body?.cancel().catch(() => {});
      throw unknown();
    }
    const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (mediaType !== "application/json" && mediaType !== "text/event-stream") {
      await response.body?.cancel().catch(() => {});
      throw unknown();
    }
    const text = await responseText(response);
    const rpc = mediaType === "application/json" ? JSON.parse(text) : sseJson(text);
    if (rpc?.jsonrpc !== "2.0" || rpc.id !== id || !object(rpc.result) || Object.hasOwn(rpc, "error")) throw unknown();
    return rpc.result;
  } catch {
    throw unknown();
  }
}

function approvalPrompt(hasAttachments) {
  return {
    question: "Allow sending this Gmail message?",
    details: hasAttachments ? "Review the approved sender, recipients, subject, body, reply thread and attachments before you decide."
      : "Review the approved sender, recipients, subject, body and reply thread before you decide.",
    choices: googleOneTimeChoices,
  };
}

async function awaitOwner(approveProvider, prompt, signal) {
  const timeout = AbortSignal.timeout(approvalLifetime);
  const approvalSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let onAbort;
  try {
    if (approvalSignal.aborted) return null;
    const stopped = new Promise(resolve => {
      onAbort = () => resolve(null);
      approvalSignal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([approveProvider(Object.freeze(prompt), approvalSignal), stopped]);
  } catch {
    return null;
  } finally {
    if (onAbort) approvalSignal.removeEventListener("abort", onAbort);
  }
}

function checkedReceipt(result, action, attachments) {
  if (!completeGoogleMcpWriteResult(result)) throw unknown();
  if (result.isError === true) {
    const denial = googleMcpDenial(result, true);
    if (denial) throw new GmailMcpError(`gmail_mcp_${denial}`);
    throw unknown();
  }
  let message = result.structuredContent;
  if (message === undefined && result.content?.length === 1 && result.content[0]?.type === "text") {
    try { message = JSON.parse(result.content[0].text); } catch { throw unknown(); }
  }
  if (!object(message) || !matches(providerId, message.id) || !matches(providerId, message.threadId) ||
      (action.replyThreadId !== undefined && message.threadId !== action.replyThreadId)) throw unknown();
  for (const [providerField, approvedField] of [["toRecipients", "to"], ["ccRecipients", "cc"], ["bccRecipients", "bcc"]]) {
    if (!Object.hasOwn(message, providerField)) continue;
    const actual = message[providerField];
    const expected = action[approvedField];
    if (!Array.isArray(actual) || actual.length !== expected.length || !actual.every(address => expected.includes(address)) ||
        new Set(actual).size !== actual.length) throw unknown();
  }
  if ((Object.hasOwn(message, "sender") && message.sender !== action.actor) ||
      (Object.hasOwn(message, "subject") && message.subject !== action.subject)) throw unknown();
  if (Object.hasOwn(message, "attachments")) {
    if (!Array.isArray(message.attachments) || message.attachments.length !== attachments.length) throw unknown();
    const byName = new Map(attachments.map(file => [file.filename, file]));
    for (const file of message.attachments) {
      const expected = byName.get(file?.filename);
      if (!expected || file.mimeType !== expected.mimeType || (Object.hasOwn(file, "size") && file.size !== expected.size) ||
          (Object.hasOwn(file, "sha256") && file.sha256 !== expected.sha256) || (Object.hasOwn(file, "inline") && file.inline !== false)) throw unknown();
      byName.delete(file.filename);
    }
  }
  return { messageId: message.id, threadId: message.threadId, ...(attachments.length ? { attachments } : {}) };
}

function approvalDecision(value) {
  return value === "ALLOW_ONCE" || value === "DENY_ONCE";
}

function requirePermission(value) {
  if (value === true) return;
  if (value instanceof Promise) void value.catch(() => {});
  throw new GmailMcpError("gmail_mcp_scope");
}

// The Mac supplies a private OAuth broker and the exact local authorization.
export function createGmailMcpWriter({ fetcher, readGrant, now = Date.now } = {}) {
  function checkSetup() {
    if (typeof fetcher !== "function" || typeof readGrant !== "function") throw new GmailMcpError("gmail_mcp_setup");
  }

  function currentGrant(action, authorize, signal) {
    const { bindingId, actor } = action;
    checkCancelled(signal);
    requirePermission(authorize(action));
    let grant;
    try { grant = readGrant(bindingId); } catch { throw new GmailMcpError("gmail_mcp_identity"); }
    if (grant?.kind !== "gmail-mcp-send" || grant.bindingId !== bindingId || grant.actor !== actor || grant.scope !== gmailSendScope ||
        grant.standardTier !== true || !matches(subjectPattern, grant.subject) || !matches(tokenPattern, grant.token)) {
      throw new GmailMcpError("gmail_mcp_identity");
    }
    return { subject: grant.subject, token: grant.token };
  }

  function recheckGrant(action, authorize, signal, expected) {
    const active = currentGrant(action, authorize, signal);
    if (active.subject !== expected.subject || active.token !== expected.token) throw new GmailMcpError("gmail_mcp_identity");
    checkCancelled(signal);
  }

  function stagedApproval(action, args, attachmentDetails, grant, requestState, display) {
    const displayAction = attachmentDetails.length ? Object.freeze({ ...action, attachments: attachmentDetails }) : action;
    const prompt = Object.freeze({ ...display, action: displayAction, expiresAt: now() + approvalLifetime });
    let used = false;

    async function confirm({ decision, signal, authorize, begin } = {}) {
      if (!approvalDecision(decision) || used || now() >= prompt.expiresAt) throw new GmailMcpError("gmail_mcp_approval_required");
      if (!(signal instanceof AbortSignal) || typeof authorize !== "function" || typeof begin !== "function") {
        throw new GmailMcpError("gmail_mcp_scope");
      }
      checkCancelled(signal);
      // Consume before calling any supplied function, including a reentrant authorization callback.
      used = true;
      recheckGrant(action, authorize, signal, grant);
      if (now() >= prompt.expiresAt) throw new GmailMcpError("gmail_mcp_approval_required");
      requirePermission(begin());
      checkCancelled(signal);
      if (now() >= prompt.expiresAt) throw new GmailMcpError("gmail_mcp_approval_required");
      const completed = await call(fetcher, grant.token, args, signal, {
        requestState,
        inputResponses: { approval_choice: { action: "accept", content: { approval_choice: decision } } },
      });
      const receipt = checkedReceipt(completed, action, attachmentDetails);
      if (decision !== "ALLOW_ONCE") throw unknown();
      return receipt;
    }

    return { prompt, confirm };
  }

  async function start(input = {}) {
    checkSetup();
    const normalized = normalizedSend(input);
    const { signal, authorize, begin } = input ?? {};
    if (!normalized || typeof authorize !== "function" || typeof begin !== "function") throw new GmailMcpError("gmail_mcp_scope");
    const { action, files } = normalized;
    Object.freeze(action.to);
    Object.freeze(action.cc);
    Object.freeze(action.bcc);
    action.attachments?.forEach(Object.freeze);
    if (action.attachments) Object.freeze(action.attachments);
    Object.freeze(action);
    const { bindingId, actor, replyThreadId, attachments, ...envelope } = action;
    const attachmentDetails = Object.freeze(attachmentMetadata(files).map(Object.freeze));
    const args = { ...envelope, includeSignature: false, ...(replyThreadId === undefined ? {} : { replyThreadId }),
      ...(attachments ? { attachments: attachments.map(file => ({ ...file, inline: false })) } : {}) };

    const grant = currentGrant(action, authorize, signal);
    let actualSubject;
    try { actualSubject = await verifyGoogleIdentity(fetcher, grant.token, actor, signal); }
    catch {
      checkCancelled(signal);
      throw new GmailMcpError("gmail_mcp_identity");
    }
    if (actualSubject !== grant.subject) throw new GmailMcpError("gmail_mcp_identity");
    recheckGrant(action, authorize, signal, grant);
    // Google may execute on the first call under account policy.
    requirePermission(begin());
    checkCancelled(signal);
    const initial = await call(fetcher, grant.token, args, signal);
    if (initial.resultType !== "input_required") return { receipt: checkedReceipt(initial, action, attachmentDetails) };
    if (!googleApprovalEnvelope(initial)) throw unknown();
    const requestState = googleApprovalState(initial);
    if (!requestState) throw new GmailMcpError("gmail_mcp_approval_required");
    return stagedApproval(action, args, attachmentDetails, grant, requestState, approvalPrompt(attachmentDetails.length > 0));
  }

  async function send(input = {}) {
    checkSetup();
    const { signal, authorize, begin, beginContinuation = begin, approveProvider } = input ?? {};
    if (typeof approveProvider !== "function") throw new GmailMcpError("gmail_mcp_scope");
    const activeSignal = signal ?? new AbortController().signal;
    const staged = await start({ ...input, signal: activeSignal });
    if (staged.receipt) return staged.receipt;
    const decision = await awaitOwner(approveProvider, staged.prompt, activeSignal);
    if (!approvalDecision(decision)) {
      checkCancelled(activeSignal);
      throw new GmailMcpError("gmail_mcp_approval_required");
    }
    return staged.confirm({ decision, signal: activeSignal, authorize, begin: beginContinuation });
  }

  return { send, start };
}
