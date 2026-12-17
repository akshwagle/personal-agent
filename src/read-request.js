import { createHash } from "node:crypto";
import { redactSecrets } from "./secrets.js";

// The task body for a read of one linked app, built on the Mac from a plain request. It is the same body the dashboard's
// connection mode posts. Only simple reads are built here; anything that needs a choice (a GitHub issue, a Slack channel,
// the Gmail MCP pilot) returns null so the owner gets the card.
const simple = new Set(["gmail", "contacts", "drive"]);
const week = 7 * 86_400_000;

export function buildReadBody({ service, query = "", prompt, rows = [], now = Date.now() }) {
  if (!simple.has(service)) return null;
  const eligible = rows.filter(entry => entry.id === service && entry.state === "connected" && !entry.readSource &&
    /^[a-f0-9]{48}$/.test(entry.bindingId ?? ""));
  if (eligible.length !== 1) return null;
  const [row] = eligible;
  const connection = { service, bindingId: row.bindingId };
  if (row.requiresQuery) {
    const text = String(query).trim().slice(0, 80);
    if (!text) return null;
    connection.query = text;
  }
  if (row.requiresRange) {
    connection.timeMin = new Date(now - week).toISOString();
    connection.timeMax = new Date(now).toISOString();
  }
  return { prompt: String(prompt ?? query).trim().slice(0, 3000), mode: "connection", runner: "local", allowExternal: false, connection, grant: true };
}

export function sourceReadResult(source, scope, rawText) {
  const text = redactSecrets(rawText);
  const bytes = Buffer.from(text);
  const limit = 12_000;
  // Discard an incomplete UTF-8 character at the boundary.
  let end = limit;
  if (bytes.length > limit) while ((bytes[end] & 0xc0) === 0x80) end -= 1;
  const bounded = bytes.length > limit ? bytes.subarray(0, end).toString("utf8") + "\n(more data not shown)" : text;
  const digest = createHash("sha256").update(JSON.stringify([source, scope, bounded])).digest("hex");
  return { text: bounded, verified: true, sourceRead: { source, scope, digest } };
}
