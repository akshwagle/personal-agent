import test from "node:test";
import assert from "node:assert/strict";
import { pickSkills } from "../src/default-skills.js";

test("a comparison gets research skills", () => {
  const { skills } = pickSkills({ goal: "Compare options across all matching apps" });
  assert.ok(skills.includes("anthropic-skills:deep-research"));
});
test("code work gets test first and verification", () => {
  const { skills } = pickSkills({ goal: "Fix the failing login test in the repo" });
  assert.ok(skills.includes("superpowers:test-driven-development"));
  assert.ok(skills.includes("superpowers:verification-before-completion"));
});
test("an unknown task gets nothing and never throws", () => {
  assert.deepEqual(pickSkills({ goal: "hmm" }), { skills: [], plugins: [] });
  assert.deepEqual(pickSkills({}), { skills: [], plugins: [] });
  assert.deepEqual(pickSkills(undefined), { skills: [], plugins: [] });
});
