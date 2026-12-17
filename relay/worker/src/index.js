// Cloudflare Worker: the signaling room for the direct phone-Mac link, plus TURN credential minting.
// One Durable Object per pair id holds the room. It uses the WebSocket Hibernation API, so an idle room costs nothing:
// the token hash and queued sealed details live in Durable Object storage, the side of each socket in its tag.
// Nothing here logs; tokens are never stored (only their SHA-256), and messages are sealed details it cannot read.
// Only the owner's Mac can claim a room: side=mac with the Worker secret OWNER_KEY in `x-pa-owner`. Without
// OWNER_KEY configured no room can be claimed. Phones, TURN calls and Macs without the key only use claimed rooms.
import { CORS, SIDES, createRoom, parseRequest, pickIceServers, secretMatches } from "./room.js";

const TURN_TTL_SECONDS = 86_400;
const TURN_PER_HOUR = 30;
const FREE_STUN = [{ urls: ["stun:stun.cloudflare.com:3478"] }];

const json = (status, value) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } });
const page = (status, text) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Personal Agent</title><p>${text}</p>`, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
const refusal = status => json(status, { error: { 400: "bad_request", 401: "unauthorized", 404: "not_found", 405: "method_not_allowed", 426: "upgrade_required", 429: "slow_down" }[status] ?? "error" });
const parse = request => parseRequest({ method: request.method, url: request.url, header: name => request.headers.get(name) });

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "cache-control": "no-store" } });
    const route = parse(request);
    if (route.error) return refusal(route.error);
    // A wrong owner key can never claim or join: refuse it here. When OWNER_KEY is not configured the header is
    // ignored (the Durable Object then refuses any claim), so an already-paired Mac keeps working.
    if ((route.route === "oauth-in" || route.route === "oauth-out" || route.route === "oauth-expect") && request.method !== "GET") return refusal(405);
    if (route.route === "room" && route.owner !== null && env.OWNER_KEY && !secretMatches(route.owner, env.OWNER_KEY)) return refusal(401);
    // Everything else needs the room's stored claim to decide, which only its Durable Object has. Validating first
    // means malformed requests never wake one; a well-formed request for an unclaimed room wakes an empty object that
    // refuses it and stores nothing.
    return env.ROOM.get(env.ROOM.idFromName(route.pairId)).fetch(request);
  },
};

const sideOf = ws => {
  const attached = ws.deserializeAttachment?.();
  return SIDES.includes(attached?.side) ? attached.side : null;
};
const sender = ws => msg => { if (ws.readyState !== undefined && ws.readyState !== 1) throw new Error("closed"); ws.send(msg); };

// Not extending DurableObject keeps this importable by Node tests; fetch and the webSocket* handlers work the same.
export class Room {
  // Overridable in tests (Node has no WebSocketPair and refuses status 101).
  static makePair = () => Object.values(new WebSocketPair());
  static upgradeResponse = (client, headers) => new Response(null, { status: 101, webSocket: client, headers });
  static fetchFn = (url, init) => fetch(url, init);
  static now = () => Date.now();
  static turnTimeoutMs = 10_000;

  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.current = { mac: null, phone: null };
    this.leave = { mac: null, phone: null };
    this.turnTimes = [];
    ctx.blockConcurrencyWhile(async () => {
      const state = await ctx.storage.get("room");
      this.room = createRoom({ now: () => Room.now(), state: state ?? null, save: snapshot => { this.ctx.storage.put("room", snapshot); } });
      // After hibernation the sockets are still open: re-attach the newest one for each side.
      for (const side of SIDES) {
        const sockets = ctx.getWebSockets(side);
        let newest = null;
        for (const ws of sockets) if (!newest || (ws.deserializeAttachment()?.at ?? 0) >= (newest.deserializeAttachment()?.at ?? 0)) newest = ws;
        if (newest) this.attach(side, newest);
      }
      if (this.room.nextExpiry() !== null) await this.schedule();
    });
  }

  // Abandoned rooms: an alarm at the first expiry deletes expired queue entries. The claim stays (the room is paired).
  async schedule() {
    const next = this.room.nextExpiry();
    if (next === null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current === undefined || current > next) await this.ctx.storage.setAlarm(next);
  }

  async alarm() {
    this.room.prune();
    const next = this.room.nextExpiry();
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  attach(side, ws) {
    this.current[side] = ws;
    this.leave[side] = this.room.resume(side, sender(ws));
  }

  detach(ws) {
    const side = sideOf(ws);
    if (side && this.current[side] === ws) {
      this.leave[side]?.();
      this.current[side] = null;
      this.leave[side] = null;
    }
  }

  async fetch(request) {
    const route = parse(request);
    if (route.error) return refusal(route.error);
    if (route.route === "turn") return this.turn(route.token);
    if (route.route === "oauth-in") {
      const kept = this.room.oauthDeposit(route.state, route.code);
      if (kept) await this.schedule();
      return page(kept ? 200 : 404, kept ? "Signed in. You can close this tab and go back to the agent." : "This sign-in link has expired. Go back to the agent and try again.");
    }
    if (route.route === "oauth-expect") {
      const kept = this.room.oauthExpect(route.token, route.state);
      if (kept) await this.schedule();
      return kept ? json(200, { ok: true }) : refusal(404);
    }
    if (route.route === "oauth-out") {
      const code = this.room.oauthTake(route.token, route.state);
      return code === null ? refusal(404) : json(200, { code });
    }
    if (!route.upgrade) return refusal(426);
    if (route.owner !== null && this.env?.OWNER_KEY && !secretMatches(route.owner, this.env.OWNER_KEY)) return refusal(401);
    const claim = route.side === "mac" && Boolean(this.env?.OWNER_KEY) && secretMatches(route.owner, this.env.OWNER_KEY);
    if (!this.room.authorize(route.token, { claim })) return refusal(401);
    const [client, server] = Room.makePair();
    for (const old of this.ctx.getWebSockets(route.side)) {
      this.detach(old);
      try { old.close(4000, "replaced"); } catch { /* already gone */ }
    }
    this.ctx.acceptWebSocket(server, [route.side]);
    server.serializeAttachment({ side: route.side, at: Room.now() });
    this.attach(route.side, server);
    return Room.upgradeResponse(client, route.protocol ? { "Sec-WebSocket-Protocol": route.protocol } : {});
  }

  async webSocketMessage(ws, message) {
    const side = sideOf(ws);
    if (!side || this.current[side] !== ws) { try { ws.close(4000, "replaced"); } catch { /* gone */ } return; }
    if (typeof message !== "string") { this.detach(ws); ws.close(1003, "text only"); return; }
    const result = this.room.forward(side, message);
    if (result === "rejected") { this.detach(ws); ws.close(1008, "bad message"); }
    else if (result === "queued") await this.schedule();
  }

  async webSocketClose(ws, code, reason) {
    this.detach(ws);
    // Complete the closing handshake (Cloudflare's hibernation guidance).
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
      else ws.close();
    } catch { /* already closed */ }
  }

  async webSocketError(ws) {
    this.detach(ws);
  }

  async turn(token) {
    if (!this.room.check(token)) return refusal(401);
    const hourAgo = Room.now() - 3_600_000;
    this.turnTimes = this.turnTimes.filter(at => at > hourAgo);
    if (this.turnTimes.length >= TURN_PER_HOUR) return refusal(429);
    this.turnTimes.push(Room.now());
    const { TURN_KEY_ID: keyId, TURN_KEY_API_TOKEN: apiToken } = this.env ?? {};
    if (!keyId || !apiToken) return json(200, { iceServers: FREE_STUN });
    try {
      const response = await Room.fetchFn(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
        signal: AbortSignal.timeout(Room.turnTimeoutMs),
      });
      if (response.status !== 201 && response.status !== 200) return json(502, { error: "turn_unavailable" });
      return json(200, { iceServers: pickIceServers(await response.json()) });
    } catch {
      return json(502, { error: "turn_unavailable" });
    }
  }
}
