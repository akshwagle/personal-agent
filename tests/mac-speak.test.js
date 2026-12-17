import test from "node:test";
import assert from "node:assert/strict";
import { createMacSpeaker } from "../src/mac-speak.js";

const settings = value => ({ setting: (_name, fallback) => value ?? fallback });

test("speaks the notice with say", async () => {
  const calls = [];
  const speaker = createMacSpeaker({ run: async (file, args) => { calls.push([file, args]); return { code: 0 }; }, settings: settings() });
  assert.equal(await speaker.speak("Done on your phone: found 4 options."), true);
  assert.deepEqual(calls, [["say", ["--", "Done on your phone: found 4 options."]]]);
});
test("the owner can turn spoken notices off", async () => {
  const calls = [];
  const speaker = createMacSpeaker({ run: async () => { calls.push(1); return { code: 0 }; }, settings: settings(false) });
  assert.equal(await speaker.speak("Done."), false);
  assert.equal(calls.length, 0);
});
test("control characters and a leading dash cannot become options", async () => {
  const calls = [];
  const speaker = createMacSpeaker({ run: async (file, args) => { calls.push(args); return { code: 0 }; }, settings: settings() });
  await speaker.speak("\u0007-v Zarvox\nhello");
  assert.equal(calls[0][0], "--");
  assert.equal(calls[0][1], "v Zarvox hello");
});
test("a failing say reports false and never throws", async () => {
  assert.equal(await createMacSpeaker({ run: async () => { throw new Error("no say"); }, settings: settings() }).speak("Done."), false);
});
test("long text is cut to a short spoken line", async () => {
  const calls = [];
  await createMacSpeaker({ run: async (f, a) => { calls.push(a[1]); return { code: 0 }; }, settings: settings() }).speak("a".repeat(900));
  assert.ok(calls[0].length <= 200);
});
