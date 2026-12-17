export const gmailSendScope = "https://www.googleapis.com/auth/gmail.send";

const bindingPattern = /^[a-f0-9]{48}$/;
const receiptPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const localPartPattern = /^[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const domainLabelPattern = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const subjectControls = /[\p{Cc}\p{Cf}]/u;
const bodyControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;
const maxRecipients = 15;
const maxSubjectBytes = 240;
const maxBodyBytes = 12_000;
const errors = {
  gmail_write_setup: "Link a verified, send-only Gmail connection on the Mac first.",
  gmail_write_scope: "Approve the exact Gmail sender, recipients, subject and plain-text message.",
  gmail_write_identity: "Gmail could not confirm the approved sender, send-only permission and no-charge tier.",
  gmail_write_cancelled: "The Gmail action stopped before sending.",
  gmail_write_unknown: "Gmail may have accepted the message. Check Sent for the approved message before authorizing another send.",
};

export class GmailWriteError extends Error {
  constructor(code) {
    super(errors[code]);
    this.name = "GmailWriteError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

function validEmail(value) {
  if (typeof value !== "string" || value.length > 254) return false;
  const parts = value.split("@");
  if (parts.length !== 2) return false;
  const [localPart, domain] = parts;
  if (localPart.length > 64 || !localPartPattern.test(localPart)) return false;
  const labels = domain.split(".");
  return labels.length > 1 && labels.every(label => domainLabelPattern.test(label));
}

export function gmailEnvelope(input = {}) {
  const { actor, to, cc = [], bcc = [], subject, body } = input ?? {};
  if (!validEmail(actor) || !Array.isArray(to) || !to.length || !Array.isArray(cc) || !Array.isArray(bcc) ||
      to.length + cc.length + bcc.length > maxRecipients ||
      typeof subject !== "string" || !subject.trim() || !subject.isWellFormed() || subjectControls.test(subject) ||
      Buffer.byteLength(subject) > maxSubjectBytes ||
      typeof body !== "string" || !body.trim() || !body.isWellFormed() || bodyControls.test(body) ||
      Buffer.byteLength(body) > maxBodyBytes) return null;
  const recipients = [...to, ...cc, ...bcc];
  if (!recipients.every(validEmail) || new Set(recipients.map(email => email.toLowerCase())).size !== recipients.length) return null;
  return { actor, to: [...to], cc: [...cc], bcc: [...bcc], subject, body: body.replace(/\r\n?/g, "\n") };
}

function encodeSubject(subject) {
  const words = [];
  let word = "";
  let bytes = 0;
  for (const char of subject) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 42) {
      words.push(word);
      word = "";
      bytes = 0;
    }
    word += char;
    bytes += size;
  }
  words.push(word);
  return words.map(part => `=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`).join("\r\n ");
}

function encodeRecipients(label, values) {
  return values.length ? [`${label}: ${values.join(",\r\n ")}`] : [];
}

function encodeMime({ actor, to, cc, bcc, subject, body }) {
  const content = Buffer.from(body.replaceAll("\n", "\r\n")).toString("base64");
  const lines = [
    `From: ${actor}`,
    `Date: ${new Date().toUTCString().replace(/GMT$/, "+0000")}`,
    ...encodeRecipients("To", to),
    ...encodeRecipients("Cc", cc),
    ...encodeRecipients("Bcc", bcc),
    `Subject: ${encodeSubject(subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    ...content.match(/.{1,76}/g),
    "",
  ];
  return Buffer.from(lines.join("\r\n")).toString("base64url");
}

function stopBeforeSend(signal) {
  if (signal?.aborted) throw new GmailWriteError("gmail_write_cancelled");
}

// A transport is installed explicitly. Its verifier attests account, scope and
// tier, and its send method must preserve Google approval requirements.
export function createGmailWriter({ transport } = {}) {
  const supported = typeof transport?.list === "function" && typeof transport?.verify === "function" &&
    typeof transport?.send === "function";

  function list() {
    if (!supported) return [];
    try {
      const rows = transport.list();
      if (!Array.isArray(rows)) return [];
      const links = rows.filter(link => matches(bindingPattern, link?.bindingId) && validEmail(link.actor));
      return links.filter(link => links.filter(other => other.bindingId === link.bindingId).length === 1)
        .map(({ bindingId, actor }) => ({ bindingId, actor }));
    } catch {
      return [];
    }
  }

  async function send({ bindingId, actor, to, cc, bcc, subject, body, signal, begin } = {}) {
    const envelope = gmailEnvelope({ actor, to, cc, bcc, subject, body });
    if (!envelope || !matches(bindingPattern, bindingId) || typeof begin !== "function") {
      throw new GmailWriteError("gmail_write_scope");
    }
    stopBeforeSend(signal);
    if (!supported) throw new GmailWriteError("gmail_write_setup");
    const linked = () => list().some(link => link.bindingId === bindingId && link.actor === actor);
    if (!linked()) throw new GmailWriteError("gmail_write_scope");
    const request = { bindingId, actor, signal };
    let verified;
    try {
      verified = await transport.verify({ ...request });
    } catch {
      stopBeforeSend(signal);
      throw new GmailWriteError("gmail_write_identity");
    }
    if (verified?.bindingId !== bindingId || verified.actor !== actor ||
        verified.scope !== gmailSendScope || verified.standardTier !== true) {
      throw new GmailWriteError("gmail_write_identity");
    }
    const raw = encodeMime(envelope);
    if (!linked()) throw new GmailWriteError("gmail_write_scope");
    stopBeforeSend(signal);
    if (begin() !== true) throw new GmailWriteError("gmail_write_scope");
    try {
      // Gmail messages.send accepts a base64url RFC 2822 message in the raw
      // field and returns the provider's immutable message and thread IDs.
      const receipt = await transport.send({ ...request, raw });
      if (!matches(receiptPattern, receipt?.id) || !matches(receiptPattern, receipt.threadId)) {
        throw new GmailWriteError("gmail_write_unknown");
      }
      return { messageId: receipt.id, threadId: receipt.threadId };
    } catch {
      throw new GmailWriteError("gmail_write_unknown");
    }
  }

  return { list, send };
}
