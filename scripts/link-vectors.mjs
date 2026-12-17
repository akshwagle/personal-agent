#!/usr/bin/env node
// Writes tests/fixtures/link-vectors.json from the Node code the Mac runs, so the Android app's Kotlin twins
// (LinkFrames.kt, LinkSeal.kt) are checked against it. Test keys only. Run again only when the wire format changes.
//   node scripts/link-vectors.mjs
import { writeFileSync } from "node:fs";
import { open, seal } from "../src/e2e.js";
import { CHUNK, encodeRequest, encodeResponse, textBody } from "../public/mobile/link-frames.js";

const key = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
const pairId = "vector-pair-id-000000000";
const b64 = bytes => Buffer.from(bytes).toString("base64");
const frameJson = frame => typeof frame === "string" ? { text: frame } : { binary: b64(frame) };

const sealed = [
  ["to-laptop", 1, { type: "offer", session: "s".repeat(22), sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n" }],
  ["to-phone", 1_797_000_000_000, { type: "answer", session: "s".repeat(22), sdp: "v=0\r\n" }],
  ["to-phone", 1_797_000_000_001, { type: "pair", code: "0123abcd-0123abcd-0123abcd", note: "नमस्ते ✓" }],
].map(([direction, counter, payload]) => ({ direction, counter, payload: JSON.stringify(payload), sealed: seal(key, payload, { pairId, direction, counter }) }));

const [first] = sealed;
const flipped = Buffer.from(first.sealed, "base64url");
flipped[flipped.length - 1] ^= 1;
const rejected = [
  { name: "flipped bit", direction: first.direction, counter: first.counter, sealed: flipped.toString("base64url") },
  { name: "other direction", direction: "to-phone", counter: first.counter, sealed: first.sealed },
  { name: "other counter", direction: first.direction, counter: first.counter + 1, sealed: first.sealed },
  { name: "too short", direction: first.direction, counter: first.counter, sealed: first.sealed.slice(0, 30) },
];
for (const item of sealed) open(key, item.sealed, { pairId, direction: item.direction, counter: item.counter });
// Accepted in this order by a receiver; the ones marked false are replays.
const replay = [[1, true], [2, true], [2, false], [1, false]].map(([index, accept]) => ({ index, accept }));

const big = Uint8Array.from({ length: CHUNK * 2 + 7 }, (_, index) => index % 251);
const messages = [
  { kind: "req", id: "11111111-2222-3333-4444-555555555555", method: "POST", path: "/api/commands/approve",
    headers: { "content-type": "application/json" }, body: textBody('{"requestId":"a"}') },
  { kind: "res", id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", status: 200, headers: { "content-type": "application/octet-stream" }, body: big },
  { kind: "res", id: "00000000-0000-0000-0000-000000000001", status: 204, headers: {}, body: new Uint8Array(0) },
].map(({ kind, body, ...message }) => ({ kind, ...message, body: b64(body),
  frames: [...(kind === "req" ? encodeRequest : encodeResponse)({ ...message, body })].map(frameJson) }));

const id = "11111111-2222-3333-4444-555555555555";
const head = size => ({ text: JSON.stringify({ t: "res", id, status: 200, headers: {}, size }) });
const chunk = length => ({ binary: b64(Buffer.concat([Buffer.from(id.replaceAll("-", ""), "hex"), Buffer.alloc(length, 1)])) });
const end = { text: JSON.stringify({ t: "end", id }) };
const badFrames = [
  { name: "not JSON", frames: [{ text: "nope" }] },
  { name: "no id", frames: [{ text: JSON.stringify({ t: "res" }) }] },
  { name: "chunk for an unknown id", frames: [chunk(1)] },
  { name: "chunk overruns the declared size", frames: [head(2), chunk(3)] },
  { name: "ends early", frames: [head(2), chunk(1), end] },
  { name: "id used twice", frames: [head(2), head(2)] },
  { name: "empty chunk", frames: [head(2), chunk(0)] },
  { name: "chunk above 16 KiB", frames: [head(CHUNK * 2), chunk(CHUNK + 1)] },
  { name: "bad status", frames: [{ text: JSON.stringify({ t: "res", id, status: 99, headers: {}, size: 0 }) }] },
  { name: "size too large", frames: [head(512 * 1024 * 1024 + 1)] },
];

writeFileSync(new URL("../tests/fixtures/link-vectors.json", import.meta.url),
  JSON.stringify({ key: key.toString("base64url"), pairId, sealed, rejected, replay, messages, badFrames }) + "\n");
console.log("Wrote tests/fixtures/link-vectors.json");
