import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { createHash } from "node:crypto";
import { WorkspaceError } from "./workspace.js";

const maxBytes = 240_000;

export function researchSources(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) return null;
  const sources = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length > 500) return null;
    let url;
    try { url = new URL(entry); } catch { return null; }
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || !url.hostname.includes(".") ||
        isIP(url.hostname) || /(?:^|\.)(?:localhost|local|internal|home|lan)$/i.test(url.hostname)) return null;
    sources.push(url.href);
  }
  return new Set(sources).size === sources.length ? sources : null;
}

export const researchScope = urls => urls.join(" · ");

function publicAddress(address) {
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split(".").map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && [0, 168].includes(b)) && !(a === 192 && b === 88 && c === 99) && !(a === 198 && [18, 19].includes(b)) &&
    !(a === 198 && b === 51 && c === 100) && !(a === 203 && b === 0 && c === 113);
}

function connect(url, address, signal) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent: false, signal, family: 4, autoSelectFamily: false, servername: url.hostname, rejectUnauthorized: true,
      lookup: (_host, _options, callback) => callback(null, address, 4),
      headers: { Accept: "text/html,text/plain,text/markdown", "Accept-Encoding": "identity", "User-Agent": "PersonalAgent/0.1" },
    }, response => {
      const contentType = (response.headers["content-type"] ?? "").split(";")[0].toLowerCase().trim();
      if (response.statusCode !== 200 || !["text/plain", "text/markdown", "text/html"].includes(contentType) ||
          Number(response.headers["content-length"]) > maxBytes || (response.headers["content-encoding"] ?? "identity") !== "identity") {
        response.destroy();
        reject(new Error("Unsupported source response"));
        return;
      }
      const chunks = [];
      let length = 0;
      response.on("data", chunk => {
        length += chunk.length;
        if (length > maxBytes) response.destroy(new Error("Source too large"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => resolve({ contentType, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

function pageText({ text, contentType }) {
  let plain = text;
  if (contentType === "text/html") {
    const parts = [];
    const hidden = new Set(["script", "style", "template", "noscript", "svg"]);
    let skipping;
    let capture = 0;
    for (const [token] of text.matchAll(/<[^<>]{0,4000}>|[^<]+|</g)) {
      if (token.startsWith("<")) {
        const tag = /^<(\/?)([a-z0-9]+)\b/i.exec(token);
        const kind = tag?.[2].toLowerCase();
        if (skipping) {
          if (tag?.[1] === "/" && skipping === kind) skipping = null;
        } else if (hidden.has(kind) && !tag[1]) skipping = kind;
      } else if (!skipping) {
        parts.push(token);
        capture += token.length;
        if (capture > 12_000) break;
      }
    }
    plain = parts.join(" ").replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, entity) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " })[entity]);
  }
  return plain.replace(/\s+/g, " ").trim().slice(0, 3500);
}

function bounded(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function createResearchReader({ resolve = lookup, get = connect } = {}) {
  return async (urls, signal, authorize) => {
    const allowed = researchSources(urls);
    if (!allowed) throw new WorkspaceError("Approve up to three specific public HTTPS pages without queries or fragments.");
    return Promise.all(allowed.map(async source => {
      const url = new URL(source);
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(7000)]);
      try {
        authorize();
        const addresses = await bounded(resolve(url.hostname, { family: 4, all: true }), timeout);
        if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw new Error("Nonpublic source");
        timeout.throwIfAborted();
        authorize();
        const text = pageText(await get(url, addresses[0].address, timeout));
        if (!text) throw new Error("No readable text");
        return { url: source, text, retrievedAt: new Date().toISOString(), digest: createHash("sha256").update(text).digest("hex") };
      } catch {
        return { url: source, error: "Could not read this approved public page. Confirm its exact address and access." };
      }
    }));
  };
}
