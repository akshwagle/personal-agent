// A tiny mailbox relay anyone can run for free. It stores ciphertext only, so it can neither read nor forge a command.
// Messages wait here while the laptop sleeps (queue mode) and are fetched when it wakes.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";

const pairPattern = /^[A-Za-z0-9_-]{22,64}$/;
const directions = new Set(["to-laptop", "to-phone"]);

export function createRelay({ filename = ":memory:", now = Date.now, ttlMs = 86_400_000, maxMessages = 200, maxBytes = 65_536, maxPairs = 10_000, perMinute = 60 } = {}) {
  const db = new DatabaseSync(filename, { timeout: 5000 });
  db.exec(`
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS relay_pairs (
      pair TEXT PRIMARY KEY, token_hash BLOB NOT NULL, window_start INTEGER NOT NULL, requests INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS relay_boxes (
      pair TEXT NOT NULL REFERENCES relay_pairs(pair), direction TEXT NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY(pair,direction)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS relay_messages (
      pair TEXT NOT NULL, direction TEXT NOT NULL, seq INTEGER NOT NULL, sealed TEXT NOT NULL, counter INTEGER, at INTEGER NOT NULL,
      PRIMARY KEY(pair,direction,seq), FOREIGN KEY(pair,direction) REFERENCES relay_boxes(pair,direction)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS relay_message_expiry ON relay_messages(at);
  `);
  const getPair = db.prepare("SELECT token_hash,window_start,requests FROM relay_pairs WHERE pair=?");
  const pairCount = db.prepare("SELECT count(*) AS total FROM relay_pairs");
  const addPair = db.prepare("INSERT INTO relay_pairs VALUES(?,?,?,1)");
  const rate = db.prepare("UPDATE relay_pairs SET window_start=?,requests=? WHERE pair=?");
  const prune = db.prepare("DELETE FROM relay_messages WHERE at<=?");
  const count = db.prepare("SELECT count(*) AS total FROM relay_messages WHERE pair=? AND direction=?");
  const advance = db.prepare(`INSERT INTO relay_boxes VALUES(?,?,1) ON CONFLICT(pair,direction)
    DO UPDATE SET seq=seq+1 RETURNING seq`);
  const insert = db.prepare("INSERT INTO relay_messages VALUES(?,?,?,?,?,?)");
  const list = db.prepare(`SELECT seq,sealed,counter,at FROM relay_messages WHERE pair=? AND direction=? AND seq>?
    AND (? IS NULL OR counter>?) ORDER BY seq`);
  const remove = db.prepare("DELETE FROM relay_messages WHERE pair=? AND direction=? AND seq<=?");
  const digest = token => createHash("sha256").update(token).digest();

  function atomic(work) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function authorize(pair, header) {
    const token = /^Bearer ([A-Za-z0-9_-]{22,128})$/.exec(header ?? "")?.[1];
    if (!token) return 401;
    return atomic(() => {
      const time = now();
      const entry = getPair.get(pair);
      const hash = digest(token);
      if (!entry) {
        if (pairCount.get().total >= maxPairs) return 401;
        addPair.run(pair, hash, time);
        return perMinute < 1 ? 429 : 200;
      }
      if (!timingSafeEqual(entry.token_hash, hash)) return 401;
      const reset = time - entry.window_start > 60_000;
      const requests = reset ? 1 : entry.requests + 1;
      if (requests > perMinute) return 429;
      rate.run(reset ? time : entry.window_start, requests, pair);
      return 200;
    });
  }

  async function body(req) {
    let size = 0; const chunks = [];
    for await (const chunk of req) { size += chunk.length; if (size > maxBytes + 1024) throw Object.assign(new Error("too large"), { status: 413 }); chunks.push(chunk); }
    return Buffer.concat(chunks).toString("utf8");
  }

  const handler = async (req, res) => {
    // The phone page calls the relay from its own origin. Access is by bearer token, never cookies, so any origin may ask.
    const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, DELETE, OPTIONS", "access-control-allow-headers": "authorization, content-type", "access-control-max-age": "600" };
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...cors }); res.end(JSON.stringify(value)); };
    if (req.method === "OPTIONS") { res.writeHead(204, { ...cors, "cache-control": "no-store" }); return res.end(); }
    try {
      const url = new URL(req.url, "http://relay");
      const [, v1, route, pair, direction] = url.pathname.split("/");
      if (v1 !== "v1" || route !== "m" || !pairPattern.test(pair ?? "") || !directions.has(direction)) return send(404, { error: "not_found" });
      const access = authorize(pair, req.headers.authorization);
      if (access !== 200) return send(access, { error: access === 429 ? "slow_down" : "unauthorized" });
      prune.run(now() - ttlMs);
      if (req.method === "POST") {
        const { sealed, counter } = JSON.parse(await body(req));
        if (typeof sealed !== "string" || !/^[A-Za-z0-9_-]+$/.test(sealed) || sealed.length > maxBytes) return send(400, { error: "bad_message" });
        const seq = atomic(() => {
          if (count.get(pair, direction).total >= maxMessages) return null;
          const { seq } = advance.get(pair, direction);
          insert.run(pair, direction, seq, sealed, Number.isSafeInteger(counter) ? counter : null, now());
          return seq;
        });
        if (seq === null) return send(507, { error: "mailbox_full" });
        return send(201, { seq });
      }
      if (req.method === "GET") {
        const after = Number(url.searchParams.get("after") ?? 0);
        const counter = url.searchParams.has("afterCounter") ? Number(url.searchParams.get("afterCounter")) : null;
        if (counter !== null && (!Number.isSafeInteger(counter) || counter < -1)) return send(400, { error: "bad_cursor" });
        return send(200, { messages: list.all(pair, direction, Number.isFinite(after) ? after : 0, counter, counter) });
      }
      if (req.method === "DELETE") {
        const upto = Number(url.searchParams.get("upto") ?? 0);
        if (!Number.isSafeInteger(upto) || upto < 0) return send(400, { error: "bad_cursor" });
        const remaining = atomic(() => {
          remove.run(pair, direction, upto);
          return count.get(pair, direction).total;
        });
        return send(200, { remaining });
      }
      return send(405, { error: "method_not_allowed" });
    } catch (error) {
      const status = error.status ?? (error instanceof SyntaxError || error instanceof TypeError ? 400 : 503);
      return send(status, { error: status === 413 ? "too_large" : status === 503 ? "storage_unavailable" : "bad_request" });
    }
  };

  return {
    handler,
    listen: (port = 8787, host = "127.0.0.1") => new Promise((resolve, reject) => {
      const server = createServer(handler);
      server.once("close", () => db.close());
      server.once("error", reject);
      server.listen(port, host, () => resolve(server));
    }),
  };
}
