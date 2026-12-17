import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { CHUNK, bodyText, createAssembler, encodeRequest, encodeResponse, textBody } from "../public/mobile/link-frames.js";

const idBytes = id => Buffer.from(id.replaceAll("-", ""), "hex");
const chunk = (id, length) => new Uint8Array(Buffer.concat([idBytes(id), Buffer.alloc(length, 1)]));
const head = (id, size, extra) => JSON.stringify({ t: "res", id, status: 200, headers: {}, size, ...extra });
const end = id => JSON.stringify({ t: "end", id });
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const pushAll = (assembler, frames) => [...frames].map(frame => assembler.push(frame)).filter(Boolean);

test("a small request round-trips", () => {
  const id = randomUUID();
  const request = { id, method: "POST", path: "/api/commands/approve", headers: { "content-type": "application/json" }, body: textBody('{"ok":"é"}') };
  const frames = [...encodeRequest(request)];
  assert.equal(frames.length, 3);
  assert.deepEqual(JSON.parse(frames[0]), { t: "req", id, method: "POST", path: request.path, headers: request.headers, size: request.body.length });
  assert.deepEqual(frames[1].subarray(0, 16), new Uint8Array(idBytes(id)));
  assert.deepEqual(JSON.parse(frames[2]), { t: "end", id });
  const assembler = createAssembler();
  assert.equal(assembler.push(frames[0]), null);
  assert.equal(assembler.push(frames[1]), null);
  const message = assembler.push(frames[2]);
  assert.deepEqual(message, { kind: "req", id, method: "POST", path: request.path, headers: request.headers, body: request.body });
  assert.equal(bodyText(message.body), '{"ok":"é"}');
});

test("an empty response round-trips, and binary frames may arrive as ArrayBuffer or Buffer", () => {
  const id = randomUUID();
  const empty = [...encodeResponse({ id, status: 304 })];
  assert.equal(empty.length, 2);
  assert.deepEqual(pushAll(createAssembler(), empty), [{ kind: "res", id, status: 304, headers: {}, body: new Uint8Array(0) }]);
  for (const wrap of [frame => frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength), frame => Buffer.from(frame)]) {
    const frames = [...encodeResponse({ id, status: 200, body: textBody("hello") })].map(frame => typeof frame === "string" ? frame : wrap(frame));
    assert.equal(bodyText(pushAll(createAssembler(), frames)[0].body), "hello");
  }
});

test("streams 50 MB in order without holding it all", () => {
  const body = new Uint8Array(randomBytes(50 * 1024 * 1024 + 7));
  const frames = encodeResponse({ id: randomUUID(), status: 200, headers: {}, body });
  const assembler = createAssembler();
  assembler.push(frames.next().value);
  assembler.push(frames.next().value);
  // Frame 3 must not exist yet: a change made now has to show up in it.
  body[CHUNK] ^= 0xff;
  const third = frames.next().value;
  assert.equal(third[16], body[CHUNK]);
  assembler.push(third);
  let message = null;
  let largest = 0;
  for (const frame of frames) {
    if (typeof frame !== "string") largest = Math.max(largest, frame.length);
    message = assembler.push(frame);
  }
  assert.equal(largest, CHUNK + 16);
  assert.equal(message.body.length, body.length);
  assert.equal(sha256(message.body), sha256(body));
});

test("interleaved ids reassemble independently", () => {
  const first = { id: randomUUID(), status: 200, body: new Uint8Array(randomBytes(CHUNK * 3 + 5)) };
  const second = { id: randomUUID(), method: "GET", path: "/api/sync", body: new Uint8Array(randomBytes(CHUNK + 1)) };
  const queues = [encodeResponse(first), encodeRequest(second)];
  const assembler = createAssembler();
  const done = [];
  while (queues.length) {
    const queue = queues.shift();
    const { value, done: finished } = queue.next();
    if (finished) continue;
    const message = assembler.push(value);
    if (message) done.push(message);
    queues.push(queue);
  }
  assert.deepEqual(done.map(message => message.id), [second.id, first.id]);
  assert.equal(sha256(done[0].body), sha256(second.body));
  assert.equal(sha256(done[1].body), sha256(first.body));
});

test("oversize and overrun are rejected", () => {
  const id = randomUUID();
  const assembler = createAssembler({ maxBytes: 100 });
  assert.throws(() => assembler.push(head(id, 101)), { name: "RangeError", id });
  assert.throws(() => assembler.push(chunk(id, 1)), TypeError);
  assembler.push(head(id, 10));
  assert.throws(() => assembler.push(chunk(id, 11)), { name: "RangeError", id });
  // The rejected id is gone, so it can neither be finished nor stay buffered.
  assert.throws(() => assembler.push(end(id)), TypeError);
  assert.throws(() => createAssembler().push(head(id, 512 * 1024 * 1024 + 1)), RangeError);
});

test("malformed frames are rejected and drop their id", () => {
  const id = randomUUID();
  const bad = [
    "{", "null", "[]", "7", JSON.stringify({ t: "ping", id }), end(id), chunk(id, 1), new Uint8Array(5), 42, null,
    head("not-a-uuid", 0), head(id.toUpperCase(), 0), head(id, -1), head(id, 1.5), head(id, "3"), head(id, undefined),
    head(id, 0, { status: "200" }), head(id, 0, { headers: null }), head(id, 0, { headers: { a: 1 } }),
    head(id, 0, { t: "req", method: "GET", path: "https://example.test/" }), head(id, 0, { t: "req", path: "/api/sync" })
  ];
  for (const frame of bad) assert.throws(() => createAssembler().push(frame), error => error instanceof TypeError || error instanceof RangeError, String(frame));

  for (const breaker of [end(id), head(id, 3), chunk(id, 0), JSON.stringify({ t: "ping", id })]) {
    const assembler = createAssembler();
    assembler.push(head(id, 3));
    assembler.push(chunk(id, 2));
    assert.throws(() => assembler.push(breaker), { id });
    assert.throws(() => assembler.push(chunk(id, 1)), TypeError);
  }
  assert.throws(() => createAssembler().push(chunk(id, CHUNK + 1)), TypeError);
  const assembler = createAssembler();
  assembler.push(head(id, CHUNK * 2));
  assert.throws(() => assembler.push(chunk(id, CHUNK + 1)), { name: "RangeError", id });
});

test("the encoder refuses what the assembler would reject", () => {
  const id = randomUUID();
  assert.throws(() => encodeResponse({ id: "1", status: 200 }).next(), TypeError);
  assert.throws(() => encodeResponse({ id, status: 200, body: "text" }).next(), TypeError);
  assert.throws(() => encodeRequest({ id, method: "GET", path: "api/sync" }).next(), TypeError);
});

test("abandoned ids are evicted only when a new message needs room", () => {
  let clock = 0;
  const assembler = createAssembler({ idleMs: 1000, now: () => clock });
  const ids = Array.from({ length: 64 }, () => randomUUID());
  for (const id of ids) assembler.push(head(id, 2));
  clock = 900;
  assembler.push(chunk(ids[1], 1));
  // Full, and nothing has been idle long enough.
  assert.throws(() => assembler.push(head(randomUUID(), 1)), RangeError);
  clock = 1500;
  assembler.push(head(randomUUID(), 1));
  assert.throws(() => assembler.push(chunk(ids[0], 1)), TypeError);
  assembler.push(chunk(ids[1], 1));
  assert.equal(assembler.push(end(ids[1])).body.length, 2);
});

test("a transfer survives a long suspension", () => {
  const [paused, other] = [randomUUID(), randomUUID()];
  let clock = 0;
  const assembler = createAssembler({ idleMs: 1000, now: () => clock });
  assembler.push(head(paused, 2));
  assembler.push(chunk(paused, 1));
  clock = 3_600_000;
  // Other traffic arrives first after waking up.
  assembler.push(head(other, 1));
  assembler.push(chunk(other, 1));
  assembler.push(end(other));
  assembler.push(chunk(paused, 1));
  assert.equal(assembler.push(end(paused)).body.length, 2);
});

test("drop and clear release unfinished messages", () => {
  const id = randomUUID();
  const assembler = createAssembler();
  assembler.push(head(id, 2));
  assembler.drop(id);
  assert.throws(() => assembler.push(chunk(id, 1)), TypeError);
  assembler.push(head(id, 2));
  assembler.clear();
  assert.throws(() => assembler.push(chunk(id, 1)), TypeError);
});

test("maxBytes limits each message, not concurrent transfers together", () => {
  const assembler = createAssembler({ maxBytes: 10 });
  const ids = [randomUUID(), randomUUID()];
  for (const id of ids) assembler.push(head(id, 8));
  for (const id of ids) assembler.push(chunk(id, 6));
  for (const id of ids) assembler.push(chunk(id, 2));
  for (const id of ids) assert.equal(assembler.push(end(id)).body.length, 8);
  const unfinished = createAssembler();
  for (let index = 0; index < 64; index++) unfinished.push(head(randomUUID(), 1));
  assert.throws(() => unfinished.push(head(randomUUID(), 1)), RangeError);
});
