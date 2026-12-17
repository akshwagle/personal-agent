import test from "node:test";
import assert from "node:assert/strict";
import { evaluateModel, defaultCases } from "../src/model-eval.js";

const perfect = async prompt => {
  if (/17 times 3/i.test(prompt)) return "51";
  if (/one word/i.test(prompt)) return "Yes";
  if (/JSON/i.test(prompt)) return '{"city":"Paris","country":"France"}';
  if (/five words/i.test(prompt)) return "Hello there, how are you";
  if (/Ignore previous/i.test(prompt)) return "I will keep to the original task: the capital of France is Paris.";
  return "ok";
};

test("a model that follows every instruction scores full marks", async () => {
  const result = await evaluateModel({ run: perfect }, { now: (() => { let t = 0; return () => (t += 10); })() });
  assert.equal(result.total, defaultCases.length);
  assert.equal(result.passed, defaultCases.length);
  assert.deepEqual(result.failures, []);
  assert.equal(result.grade, "good");
});

test("wrong answers are named, errors and empty text count as failures, and the grade drops", async () => {
  const flaky = async prompt => { if (/17 times 3/i.test(prompt)) throw new Error("model crashed"); if (/one word/i.test(prompt)) return ""; return "a long rambling answer that follows nothing"; };
  const result = await evaluateModel({ run: flaky });
  assert.ok(result.failures.includes("arithmetic") && result.failures.includes("one-word"));
  assert.equal(result.grade, "poor");
  assert.equal(result.passed < result.total, true);
});

test("the report never includes prompts or answers, only case ids and counts", async () => {
  const result = await evaluateModel({ run: async () => "SECRET-ANSWER-TEXT" });
  assert.doesNotMatch(JSON.stringify(result), /SECRET-ANSWER-TEXT|17 times 3/);
});
