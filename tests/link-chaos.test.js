// 1,000 seeded sessions between a phone and a Mac that talk through the real signalling room, the real sealing and
// counters, the real chunked frames and the phone's real outbox, while the network misbehaves:
//   room messages (both directions): 5 % dropped, 5 % delivered twice, each delayed 0–500 ms (so they can pass each other);
//   data channel: ordered and reliable while it is open (as a WebRTC data channel is), delayed 0–500 ms per frame,
//   and forced closed with a 1 % chance per frame, which loses every frame still in flight.
// After a close both sides rejoin the room and the phone sends its waiting commands again.
// Time is virtual, so the run takes seconds and every failure can be replayed from its seed.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { createReceiver, seal } from "../src/e2e.js";
import { bodyText, createAssembler, encodeRequest, encodeResponse, textBody } from "../public/mobile/link-frames.js";
import { createOutbox } from "../public/mobile/local-store.js";
import { createRoom } from "../relay/worker/src/room.js";

const SESSIONS = 1000;
const TOKEN = "t".repeat(32);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// What the Mac answers for a command: 0–70,000 bytes (up to five chunks), fixed by the command's requestId alone.
function answerFor(requestId) {
  const size = parseInt(createHash("sha256").update(requestId).digest("hex").slice(0, 4), 16) % 70_001;
  const out = new Uint8Array(size);
  for (let offset = 0, n = 0; offset < size; n++) {
    const block = createHash("sha256").update(`${requestId}:${n}`).digest();
    out.set(block.subarray(0, Math.min(block.length, size - offset)), offset);
    offset += block.length;
  }
  return out;
}

const memoryStorage = () => {
  const map = new Map();
  return { getItem: key => (map.has(key) ? map.get(key) : null), setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); }, key: index => [...map.keys()][index] ?? null, get length() { return map.size; } };
};

function runSession(seed, stats) {
  const rand = mulberry32(seed);
  const between = (low, high) => low + Math.floor(rand() * (high - low + 1));
  const key = randomBytes(32);
  const pairId = randomBytes(16).toString("base64url");

  let clock = 1_000_000;
  const start = clock;
  const events = [];
  let sequence = 0;
  const now = () => clock;
  const later = (ms, run) => { events.push({ at: clock + ms, order: sequence++, run }); };

  // A message between a device and the room.
  const flaky = deliver => {
    if (rand() < 0.05) { stats.dropped++; return; }
    const copies = rand() < 0.05 ? 2 : 1;
    if (copies === 2) stats.duplicated++;
    for (let i = 0; i < copies; i++) later(between(0, 500), deliver);
  };

  // ---- signalling through the real room, sealed with the real counters
  const room = createRoom({ now });
  const macSees = createReceiver(key, { pairId, direction: "to-laptop" });
  const phoneSees = createReceiver(key, { pairId, direction: "to-phone" });
  let macCounter = 0;
  let phoneCounter = 0;
  const post = (side, payload) => {
    const counter = side === "mac" ? macCounter++ : phoneCounter++;
    const direction = side === "mac" ? "to-phone" : "to-laptop";
    const message = JSON.stringify({ c: counter, s: seal(key, payload, { pairId, direction, counter }) });
    flaky(() => { room.deliver(side, TOKEN, message); });
  };
  const hear = (receiver, handle) => message => {
    let envelope;
    try { envelope = JSON.parse(message); } catch { return; }
    let payload;
    try { payload = receiver.accept(envelope.s, envelope.c); } catch { stats.refused++; return; }
    handle(payload);
  };
  let leaveMac = () => {};
  let leavePhone = () => {};
  let macHandler = () => {};
  let phoneHandler = () => {};
  const joinMac = () => { leaveMac = room.join("mac", TOKEN, message => flaky(() => macHandler(message)), { claim: true }); };
  const joinPhone = () => { leavePhone = room.join("phone", TOKEN, message => flaky(() => phoneHandler(message))); };

  // ---- the data channel
  let generation = 0;
  let open = false;
  const lastAt = { toMac: 0, toPhone: 0 };
  let macAssembler = null;
  let phoneAssembler = null;
  let finished = false;
  let helloLoop = 0;
  let pumpLoop = 0;

  function closeChannel() {
    generation++;
    open = false;
    macAssembler = null;
    phoneAssembler = null;
    stats.closed++;
    leaveMac();
    leavePhone();
    later(between(0, 300), joinMac);
    later(between(0, 300), joinPhone);
    startHello();
  }
  const send = (direction, frames, receive) => {
    const sentIn = generation;
    for (const frame of frames) {
      if (rand() < 0.01) { closeChannel(); return; }
      const at = Math.max(lastAt[direction], clock + between(0, 500));
      lastAt[direction] = at;
      later(at - clock, () => { if (generation === sentIn) receive(frame); });
    }
  };

  // ---- the Mac: runs a command once, however often it arrives
  const ran = new Map();
  const runs = new Map();
  macHandler = hear(macSees, payload => {
    if (payload?.t === "hello" && payload.gen === generation) {
      macAssembler = createAssembler({ now });
      post("mac", { t: "ready", gen: generation });
    }
  });
  const macFrame = frame => {
    if (!macAssembler) return;
    let message;
    try { message = macAssembler.push(frame); } catch { stats.refused++; return; }
    if (!message) return;
    if (message.headers["x-sha256"] !== sha(message.body)) { stats.refused++; return; }
    const { requestId } = JSON.parse(bodyText(message.body));
    if (!ran.has(requestId)) {
      runs.set(requestId, (runs.get(requestId) ?? 0) + 1);
      ran.set(requestId, answerFor(requestId));
    }
    const answer = ran.get(requestId);
    send("toPhone", encodeResponse({ id: message.id, status: 200, headers: { "x-sha256": sha(answer) }, body: answer }), phoneFrame);
  };

  // ---- the phone: keeps commands in its outbox until the right answer arrives
  const outbox = createOutbox({ storage: memoryStorage(), deviceId: "chaos-phone", now });
  const sent = new Map();
  const verified = new Map();
  const wanted = [];
  for (let i = 0, count = between(1, 4); i < count; i++) {
    const body = { requestId: randomUUID(), text: `command ${i}` };
    outbox.add({ path: "/api/commands/understand", body });
    wanted.push(body.requestId);
  }
  phoneHandler = hear(phoneSees, payload => {
    if (payload?.t === "ready" && payload.gen === generation && !open) {
      open = true;
      phoneAssembler = createAssembler({ now });
      startPump();
    }
  });
  function startHello() {
    const id = ++helloLoop;
    const tick = () => {
      if (id !== helloLoop || open || finished) return;
      post("phone", { t: "hello", gen: generation });
      later(1000, tick);
    };
    tick();
  }
  function startPump() {
    const id = ++pumpLoop;
    const tick = () => {
      if (id !== pumpLoop || !open || finished) return;
      for (const item of outbox.pending()) {
        outbox.attempt(item.key);
        stats.attempts++;
        const body = textBody(JSON.stringify(item.body));
        const frameId = randomUUID();
        sent.set(frameId, { key: item.key, requestId: item.body.requestId });
        send("toMac", encodeRequest({ id: frameId, method: "POST", path: item.path, headers: { "x-sha256": sha(body) }, body }), macFrame);
        if (!open) return;
      }
      later(3000, tick);
    };
    tick();
  }
  function phoneFrame(frame) {
    if (!phoneAssembler) return;
    let message;
    try { message = phoneAssembler.push(frame); } catch { stats.refused++; return; }
    const entry = message && sent.get(message.id);
    if (!entry) return;
    const hash = sha(message.body);
    if (message.headers["x-sha256"] !== hash) { stats.refused++; return; }
    verified.set(entry.requestId, hash);
    outbox.done(entry.key);
    if (!outbox.pending().length) finished = true;
  }

  // ---- run
  joinMac();
  joinPhone();
  startHello();
  for (let steps = 0; events.length; steps++) {
    assert.ok(steps < 300_000 && clock - start < 3_600_000, `seed ${seed} did not settle (outbox ${outbox.pending().length}, closes so far ${stats.closed})`);
    let next = 0;
    for (let i = 1; i < events.length; i++) {
      if (events[i].at < events[next].at || (events[i].at === events[next].at && events[i].order < events[next].order)) next = i;
    }
    const [event] = events.splice(next, 1);
    clock = Math.max(clock, event.at);
    event.run();
  }

  assert.equal(outbox.pending().length, 0, `seed ${seed}: every command left the outbox`);
  for (const requestId of wanted) {
    assert.equal(runs.get(requestId), 1, `seed ${seed}: command ${requestId} ran exactly once`);
    assert.equal(verified.get(requestId), sha(answerFor(requestId)), `seed ${seed}: the answer matched its SHA-256`);
  }
  assert.equal(runs.size, wanted.length, `seed ${seed}: nothing but the phone's commands ran`);
  stats.commands += wanted.length;
}

test("1,000 chaotic sessions run every outbox command exactly once and return every answer intact", () => {
  const stats = { dropped: 0, duplicated: 0, closed: 0, refused: 0, attempts: 0, commands: 0 };
  for (let seed = 1; seed <= SESSIONS; seed++) runSession(seed, stats);
  assert.ok(stats.commands >= SESSIONS, "every session carried at least one command");
  assert.ok(stats.dropped > 0 && stats.duplicated > 0 && stats.closed > 0, "the run really dropped, duplicated and closed: " + JSON.stringify(stats));
  assert.ok(stats.refused > 0, "replayed or reordered sealed messages were refused, not accepted twice");
  console.log("link chaos:", JSON.stringify({ sessions: SESSIONS, ...stats }));
});
