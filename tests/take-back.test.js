import assert from "node:assert/strict";
import test from "node:test";
import { providerReviewOperations } from "../src/external-actions.js";
import { takeBackFor } from "../src/take-back.js";

test("a finished Calendar event with a known id can be cancelled", () => {
  assert.deepEqual(takeBackFor({ operation: "calendar.create", state: "done", eventId: "evt1" }),
    { available: true, operation: "calendar.cancel", label: "Cancel this event" });
});

test("a Calendar receipt without the event id cannot be cancelled", () => {
  const result = takeBackFor({ operation: "calendar.create", state: "done" });
  assert.equal(result.available, false);
  assert.match(result.reason, /event/i);
});

test("a sent email and a Slack post say they cannot be taken back", () => {
  for (const operation of ["gmail.send", "slack.post", "slack.reply", "slack.dm"]) {
    const result = takeBackFor({ operation, state: "done" });
    assert.equal(result.available, false, operation);
    assert.match(result.reason, /cannot be taken back/i);
  }
});

test("an action that did not finish has nothing to take back", () => {
  for (const state of ["failed", "unknown", "pending"]) {
    const result = takeBackFor({ operation: "calendar.create", state, eventId: "evt1" });
    assert.deepEqual(result, { available: false, reason: "This action did not finish." });
  }
});

test("an unknown operation is unavailable", () => {
  assert.equal(takeBackFor({ operation: "mystery.op", state: "done" }).available, false);
  assert.equal(takeBackFor(null).available, false);
});

test("every reviewed provider operation gets an answer and only Calendar create can be taken back", () => {
  for (const operation of providerReviewOperations) {
    const result = takeBackFor({ operation, state: "done", eventId: "evt1" });
    assert.equal(typeof result.available, "boolean", operation);
    assert.equal(result.available, operation === "calendar.create", operation);
  }
});
