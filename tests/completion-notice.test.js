import test from "node:test";
import assert from "node:assert/strict";
import { noticeFor } from "../src/completion-notice.js";

const done = { state: "completed", ranOn: "phone", result: { text: "Found 4 biryani options above 4.5. Best is Meghana Foods." } };

test("speaks on the origin device", () => {
  const out = noticeFor({ origin: "mac", task: done });
  assert.equal(out.device, "mac");
  assert.equal(out.text, "Done on your phone: Found 4 biryani options above 4.5.");
});
test("an offline origin queues the notice", () => {
  const out = noticeFor({ origin: "phone", task: done, originOnline: false });
  assert.equal(out.queued, true);
});
test("a failed task says so without raw errors", () => {
  const out = noticeFor({ origin: "phone", task: { state: "failed", ranOn: "mac", result: { text: "Error: ENOENT at /Users/x/secret.js:12" } } });
  assert.equal(out.text, "That task did not finish on your Mac. Open the app to see why.");
});

import { speakNotice, speakFinished } from "../src/completion-notice.js";

test("speakNotice says the text with the browser speech and reports whether it could", () => {
  const said = [];
  const synth = { speak: u => said.push(u.text) };
  class Utterance { constructor(text) { this.text = text; } }
  assert.equal(speakNotice({ text: "Done." }, synth, Utterance), true);
  assert.deepEqual(said, ["Done."]);
  assert.equal(speakNotice({ text: "Done." }, null, Utterance), false);
  assert.equal(speakNotice(null, synth, Utterance), false);
  assert.equal(speakNotice({ text: "Done." }, { speak() { throw new Error("blocked"); } }, Utterance), false);
});
test("speakFinished builds the notice from a finished turn and stays quiet for others", () => {
  const said = [];
  globalThis.speechSynthesis = { speak: u => said.push(u.text) };
  globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  try {
    speakFinished("phone")({ state: "completed", text: "Four. Easy." });
    speakFinished("phone")({ state: "running", text: "x" });
    assert.deepEqual(said, ["Done on your Mac: Four."]);
  } finally {
    delete globalThis.speechSynthesis;
    delete globalThis.SpeechSynthesisUtterance;
  }
});
