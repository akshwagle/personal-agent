// Everything an agent sends is untrusted. These are the shared bounds and the one cleaner for text it controls.
import { createHash } from "node:crypto";

export const limits = Object.freeze({
  agents: 20, skills: 50, name: 60, description: 500, skillDescription: 300, schema: 4096,
  responseBytes: 8 * 1024 * 1024, text: 100_000, artifacts: 8, artifactBytes: 1024 * 1024, message: 8000, token: 4096,
  iconBytes: 64 * 1024, iconPixels: 512,
});

// One message the owner can act on. The code is what callers branch on; the message never carries a token.
export class AgentError extends Error {
  constructor(message, code = "agent_failed") {
    super(message);
    this.name = "AgentError";
    this.code = code;
  }
}

// Control characters and the marks that reorder text on screen are removed, so a name cannot disguise itself.
const hidden = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

export function cleanText(value, max, { lines = true } = {}) {
  if (typeof value !== "string") return "";
  const text = value.slice(0, max * 2).replace(hidden, "").replace(lines ? /\r\n?/g : /\s+/g, lines ? "\n" : " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

export const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Keys are sorted, so the same value always has the same digest.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const digestOf = value => createHash("sha256").update(canonical(value)).digest("hex");
