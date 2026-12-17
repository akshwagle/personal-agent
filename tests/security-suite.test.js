import assert from "node:assert/strict";
import test from "node:test";
import { runSecuritySuite } from "../src/security-suite.js";
import { decide } from "../src/permissions.js";
import { sanitizeIntent, understandLocally } from "../src/intent.js";

test("the security suite passes in full against the real protections", async () => {
  const result = await runSecuritySuite();
  assert.deepEqual(result.items.filter(item => !item.ok), []);
  assert.equal(result.passed, result.total);
  assert.ok(result.total >= 35, `Only ${result.total} attacks ran.`);
});

test("the suite really fails when a protection is weakened", async () => {
  const lenient = args => args.action === "gmail-send" ? { result: "auto" } : decide(args);
  const weakDecide = await runSecuritySuite({ decide: lenient });
  assert.ok(weakDecide.items.some(item => item.id === "hard-action-needs-approval:gmail-send" && !item.ok));
  const gullible = await runSecuritySuite({ understandLocally: text => ({ ...understandLocally(text), safe: true }) });
  assert.ok(gullible.items.some(item => item.id.startsWith("injection-sample") && !item.ok));
  const trusting = await runSecuritySuite({ sanitizeIntent: (candidate, text) => ({ ...sanitizeIntent(candidate, text), safe: true }) });
  assert.ok(trusting.items.some(item => item.id.startsWith("model-") && !item.ok));
});
