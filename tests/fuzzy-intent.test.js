import test from "node:test";
import assert from "node:assert/strict";
import { repairTranscript, resolveAmbiguity, missingQuestion } from "../src/fuzzy-intent.js";

const vocabulary = { apps: ["Gmail", "Slack", "GitHub", "WhatsApp"], contacts: ["Ravi", "Dhiraj"] };

test("split words are joined when the joined word is one the agent knows", () => {
  const result = repairTranscript("check my g mail for the in voice", vocabulary);
  assert.equal(result.text, "check my Gmail for the invoice");
  assert.deepEqual(result.changes.map(change => change.to), ["Gmail", "invoice"]);
});

test("a misheard app or contact name is repaired to the closest known one", () => {
  assert.equal(repairTranscript("open slak", vocabulary).text, "open Slack");
  assert.equal(repairTranscript("message Dhirag that I am late", vocabulary).text, "message Dhiraj that I am late");
  assert.equal(repairTranscript("check git hub issues", vocabulary).text, "check GitHub issues");
});

test("words that are already right, and common words, are left alone", () => {
  const text = "show me what is on my calendar tomorrow";
  assert.deepEqual(repairTranscript(text, vocabulary), { text, changes: [] });
  assert.equal(repairTranscript("send the slack summary", vocabulary).changes.length, 0);
});

test("a repaired name is reported with the original words", () => {
  const { changes } = repairTranscript("message Dhirag hello", vocabulary);
  assert.deepEqual(changes, [{ from: "Dhirag", to: "Dhiraj" }]);
});

test("one clear winner is chosen, and a near tie asks one question naming both", () => {
  assert.deepEqual(resolveAmbiguity([{ kind: "app-read", score: 0.9 }, { kind: "chat", score: 0.4 }]), { kind: "app-read" });
  const tie = resolveAmbiguity([{ kind: "gmail-send", score: 0.62 }, { kind: "slack-dm", score: 0.58 }]);
  assert.equal(typeof tie.ask, "string");
  assert.match(tie.ask, /gmail/i);
  assert.match(tie.ask, /slack/i);
  assert.deepEqual(resolveAmbiguity([]), { ask: "What would you like me to do?" });
});

test("a missing detail becomes one short question", () => {
  assert.equal(missingQuestion("slack-post", ["channel"]), "Which channel?");
  assert.equal(missingQuestion("gmail-send", ["to", "body"]), "Who should it go to?");
  assert.equal(missingQuestion("slack-dm", ["text"]), "What should it say?");
  assert.equal(missingQuestion("calendar-create", ["start"]), "When should it be?");
  assert.equal(missingQuestion("chat", []), null);
});
