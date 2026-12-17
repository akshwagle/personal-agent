// The connection record: one app on one device, and how the agent reaches it. Only non-secret facts live here.
// A token is never a field; `tokenRef` is the keychain name of one. Records are what the two devices sync.
import { secretLike } from "./plugin-catalog.js";

export const STATUSES = Object.freeze(["none", "needs-you", "connecting", "connected", "refused", "failed"]);
export const ADAPTERS = Object.freeze(["official-mcp", "discovered-mcp", "mac-native", "android-native", "website"]);
export const DEVICES = Object.freeze(["mac", "phone"]);
const KINDS = ["os-permission", "sign-in", "question", "terms"];
const FIELDS = ["id", "appKey", "device", "adapter", "status", "requirements", "answers", "tokenRef", "updatedAt", "updatedBy", "generation", "revoked"];
const secretName = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// One stable name for an app across devices. Add a row only when a bundle id or package name differs from the display name.
const aliases = Object.freeze({
  "com.swiggy.android": "swiggy", "in.swiggy.android": "swiggy", "com.application.zomato": "zomato",
  "com.apple.notes": "notes", "com.apple.ical": "calendar", "com.apple.finder": "finder", "com.apple.mobilesms": "messages",
  "com.google.android.gm": "gmail", "com.slack": "slack", "com.github.android": "github", "com.google.android.apps.maps": "maps",
  "com.google.android.calendar": "calendar",
});
export const appKeyFor = name => {
  const text = String(name).trim();
  return aliases[text.toLowerCase()] ?? text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
};

export function makeRecord({ appKey, device, adapter = null, now = () => new Date().toISOString() }) {
  return { id: `${appKey}@${device}`, appKey, device, adapter, status: "none", requirements: [], answers: {}, tokenRef: null,
    updatedAt: now(), updatedBy: device, generation: 0, revoked: false };
}

export function validateRecord(value) {
  const no = error => ({ ok: false, error });
  if (!value || typeof value !== "object" || Array.isArray(value)) return no("A record is an object.");
  for (const key of Object.keys(value)) if (!FIELDS.includes(key)) return no(`Unknown field ${key}.`);
  if (typeof value.appKey !== "string" || !/^[\p{L}\p{N}-]{1,60}$/u.test(value.appKey)) return no("Bad app key.");
  if (!DEVICES.includes(value.device)) return no("Bad device.");
  if (value.id !== `${value.appKey}@${value.device}`) return no("The id must be app key and device.");
  if (value.adapter !== null && !ADAPTERS.includes(value.adapter)) return no("Bad adapter.");
  if (!STATUSES.includes(value.status)) return no("Bad status.");
  if (value.tokenRef !== null && !(typeof value.tokenRef === "string" && secretName.test(value.tokenRef))) return no("Bad token reference.");
  if (typeof value.updatedAt !== "string" || Number.isNaN(Date.parse(value.updatedAt))) return no("Bad time.");
  if (!DEVICES.includes(value.updatedBy)) return no("Bad writer.");
  if (!Number.isSafeInteger(value.generation) || value.generation < 0) return no("Bad generation.");
  if (typeof value.revoked !== "boolean") return no("Bad revoke flag.");
  if (!Array.isArray(value.requirements) || value.requirements.length > 20) return no("Bad requirements.");
  for (const item of value.requirements) {
    if (!item || typeof item.key !== "string" || !KINDS.includes(item.kind) || typeof item.label !== "string" || typeof item.done !== "boolean") return no("Bad requirement.");
    if (item.label.length > 200 || (item.code !== undefined && typeof item.code !== "string")) return no("Bad requirement.");
    // A step may carry the page to open (a sign-in link). Only https, so a synced record can never hand a device a script or file link.
    // Loopback http is for local test fixtures only and needs AGENT_ALLOW_LOOPBACK_SIGNIN=1.
    const loopbackOk = process.env.AGENT_ALLOW_LOOPBACK_SIGNIN === "1";
    const urlOk = typeof item.url === "string" && item.url.length <= 2000 && (/^https:\/\/[^\s]+$/.test(item.url) || (loopbackOk && /^http:\/\/127\.0\.0\.1[:/][^\s]*$/.test(item.url)));
    if (item.url !== undefined && !urlOk) return no("Bad requirement.");
    for (const key of Object.keys(item)) if (!["key", "kind", "label", "done", "code", "url"].includes(key)) return no("Bad requirement.");
  }
  if (!value.answers || typeof value.answers !== "object" || Array.isArray(value.answers) || Object.keys(value.answers).length > 20) return no("Bad answers.");
  for (const [key, answer] of Object.entries(value.answers)) {
    if (typeof answer !== "string" || answer.length > 300) return no("Answers are short text.");
    if (secretLike.test(answer) || secretLike.test(key)) return no("Answers must not hold keys or passwords.");
  }
  return { ok: true, record: value };
}

// Shapes of real credentials (the words "token" or "password" are not flagged: tokenRef is a legitimate field name).
const shapes = [/\bBearer\s+[\w.~+/-]{8,}/i, /\bsk-[\w-]{16,}/i, /\bgh[pousr]_[\w]{20,}/i, /\bxox[abp]-[\w-]{10,}/i, /\bAKIA[\w]{12,}/,
  /\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/, /[A-Za-z0-9_-]{40,}/];
/** Findings (short labels, never the matched text) for anything in the text that looks like a credential. Empty when clean. */
export const scanForSecrets = value => shapes.flatMap((shape, index) => shape.test(String(value)) ? [`shape-${index}`] : []);

/** The line a row shows for this record, as seen from the device `viewer` ("mac" or "phone"). */
export function connectionLabel(record, viewer) {
  const home = record.device === viewer ? (viewer === "mac" ? "this Mac" : "this phone") : (record.device === "mac" ? "your Mac" : "your phone");
  if (record.revoked || record.status === "none") return "Not connected";
  if (record.status === "connected") return record.device === viewer ? `Connected on ${home}` : `Connected through ${home}`;
  if (record.status === "connecting") {
    const signIn = record.requirements.find(item => item.kind === "sign-in" && !item.done && item.url);
    return signIn && record.updatedBy !== viewer && record.device !== viewer ? `Finish signing in on ${viewer === "phone" ? "this phone" : "this Mac"}` : `Finish signing in on ${home}`;
  }
  if (record.status === "needs-you") return `Needs you on ${home}`;
  if (record.status === "refused") return "The service refused this agent";
  return "Could not connect";
}
