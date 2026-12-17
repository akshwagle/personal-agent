import test from "node:test";
import assert from "node:assert/strict";
import { rewritePrompt } from "../src/prompt-rewriter.js";

const biryani = "search on all the food delivery apps for chicken biryani above 4.5 rating and then give me the best options list comparing all the options (i do not have any card)";

test("keeps the rating threshold", () => {
  const out = rewritePrompt({ text: biryani });
  assert.deepEqual(out.filters, [{ field: "rating", op: ">", value: 4.5 }]);
});
test("no card means read only", () => {
  const out = rewritePrompt({ text: biryani });
  assert.equal(out.readOnly, true);
  assert.ok(out.constraints.includes("do not place an order"));
});
test("compares across apps", () => {
  const out = rewritePrompt({ text: biryani });
  assert.match(out.goal, /compare/i);
  assert.match(out.output, /ranked list/i);
});
test("the biryani command needs no questions", () => {
  assert.deepEqual(rewritePrompt({ text: biryani }).questions, []);
});
test("asks only what is missing", () => {
  const out = rewritePrompt({ text: "order biryani" });
  assert.deepEqual(out.needs.sort(), ["app", "location"]);
  assert.equal(out.questions.length, 2);
});
test("answers remove questions", () => {
  const out = rewritePrompt({ text: "order biryani", answers: { location: "HSR Layout", app: "Swiggy" } });
  assert.deepEqual(out.questions, []);
});
test("never more than three questions", () => {
  assert.ok(rewritePrompt({ text: "order book deliver everything" }).questions.length <= 3);
});
test("an order is not read only unless there is no card", () => {
  assert.equal(rewritePrompt({ text: "order biryani on Swiggy near HSR" }).readOnly, false);
});
