#!/usr/bin/env node
// Local signaling server for tests and offline development: the same two routes as the Cloudflare Worker
// (relay/worker/src/index.js), built on the same room logic, on loopback only. Rooms live in memory.
//   node scripts/signal-dev.mjs --port 8788
// TURN is not needed on loopback, so its route answers { iceServers: [] }.
// With `ownerKey`, the Worker's rule applies: only side=mac with that key in `x-pa-owner` may claim a new room.
// Without it (tests and offline development), the first valid mac or phone join claims the room, as before.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { CORS, createRoom, parseRequest, secretMatches } from "../relay/worker/src/room.js";

const STATUS_TEXT = { 400: "Bad Request", 401: "Unauthorized", 404: "Not Found", 405: "Method Not Allowed", 426: "Upgrade Required", 503: "Service Unavailable" };

export async function startSignalDev({ port = 8788, host = "127.0.0.1", maxRooms = 1000, roomOptions = {}, ownerKey = null } = {}) {
  const rooms = new Map();
  const sockets = new Map(); // `${pairId}|${side}` -> ws
  const roomFor = (pairId, create) => {
    if (!rooms.has(pairId) && create && rooms.size < maxRooms) rooms.set(pairId, createRoom(roomOptions));
    return rooms.get(pairId) ?? null;
  };
  const parse = req => parseRequest({ method: req.method, url: `http://${host}${req.url}`, header: name => req.headers[name] ?? null });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, handleProtocols: offered => (offered.has("pa.v1") ? "pa.v1" : false) });

  const server = createServer((req, res) => {
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...CORS }); res.end(JSON.stringify(value)); };
    if (req.method === "OPTIONS") { res.writeHead(204, { ...CORS, "cache-control": "no-store" }); return res.end(); }
    req.resume();
    const route = parse(req);
    if (route.error) return send(route.error, { error: "refused" });
    if (route.route === "room") return send(426, { error: "upgrade_required" });
    if (route.route === "oauth-in") {
      const kept = roomFor(route.pairId, false)?.oauthDeposit(route.state, route.code) === true;
      res.writeHead(kept ? 200 : 404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
      return res.end(kept ? "<!doctype html><p>Signed in. You can close this tab and go back to the agent.</p>" : "<!doctype html><p>This sign-in link has expired.</p>");
    }
    if (route.route === "oauth-expect") {
      const room = roomFor(route.pairId, false);
      if (!room?.check(route.token)) return send(401, { error: "unauthorized" });
      return room.oauthExpect(route.token, route.state) ? send(200, { ok: true }) : send(404, { error: "not_found" });
    }
    if (route.route === "oauth-out") {
      const room = roomFor(route.pairId, false);
      if (!room?.check(route.token)) return send(401, { error: "unauthorized" });
      const code = room.oauthTake(route.token, route.state);
      return code === null ? send(404, { error: "not_found" }) : send(200, { code });
    }
    const room = roomFor(route.pairId, false);
    if (!room?.check(route.token)) return send(401, { error: "unauthorized" });
    return send(200, { iceServers: [] });
  });

  server.on("upgrade", (req, socket, head) => {
    const refuse = status => { socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Refused"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    const route = parse(req);
    if (route.error) return refuse(route.error);
    if (route.route !== "room") return refuse(405);
    if (ownerKey && route.owner !== null && !secretMatches(route.owner, ownerKey)) return refuse(401);
    const claim = ownerKey ? route.side === "mac" && secretMatches(route.owner, ownerKey) : true;
    const room = roomFor(route.pairId, claim);
    if (!room) return refuse(rooms.size >= maxRooms && claim ? 503 : 401);
    if (!room.authorize(route.token, { claim })) return refuse(401);
    wss.handleUpgrade(req, socket, head, ws => {
      const key = `${route.pairId}|${route.side}`;
      const old = sockets.get(key);
      sockets.set(key, ws);
      if (old) old.close(4000, "replaced");
      const leave = room.resume(route.side, msg => { if (ws.readyState !== ws.OPEN) throw new Error("closed"); ws.send(msg); });
      const detach = () => { if (sockets.get(key) === ws) { sockets.delete(key); leave(); } };
      ws.on("message", (data, isBinary) => {
        if (sockets.get(key) !== ws) return ws.close(4000, "replaced");
        if (isBinary) { detach(); return ws.close(1003, "text only"); }
        if (room.forward(route.side, data.toString("utf8")) === "rejected") { detach(); ws.close(1008, "bad message"); }
      });
      ws.on("close", detach);
      ws.on("error", detach);
    });
  });

  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  const actual = server.address().port;
  return {
    url: `http://${host}:${actual}`,
    port: actual,
    close: () => new Promise(resolve => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const at = process.argv.indexOf("--port");
  const port = at > 0 ? Number(process.argv[at + 1]) : 8788;
  if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error("Usage: node scripts/signal-dev.mjs [--port 8788]"); process.exit(2); }
  const server = await startSignalDev({ port });
  console.log(`Signaling server on ${server.url} (loopback only)`);
  const stop = () => server.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
