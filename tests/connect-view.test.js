import test from "node:test";
import assert from "node:assert/strict";
import { appKeyOf, connectModel, rowLine } from "../public/shared/connect-view.js";

const base = { id: "swiggy@mac", appKey: "swiggy", device: "mac", adapter: "official-mcp", status: "none", requirements: [], answers: {}, revoked: false, label: "Not connected", failure: null };

test("no record reads as not connected", () => {
  assert.equal(connectModel(null, "Swiggy").state, "none");
  assert.equal(rowLine(null), "Not connected");
  assert.equal(rowLine({ ...base, revoked: true, label: "Connected on this Mac" }), "Not connected");
});

test("an unanswered question is asked, an answered one (here or on the other device) is not", () => {
  const ask = { ...base, status: "needs-you", label: "Needs you on this Mac", requirements: [{ key: "city", kind: "question", label: "Which city?", done: false }, { key: "terms", kind: "terms", label: "I accept the terms.", done: false }] };
  const first = connectModel(ask, "Swiggy");
  assert.equal(first.state, "asking");
  assert.deepEqual(first.questions.map(item => item.key), ["city", "terms"]);
  const answered = connectModel({ ...ask, answers: { city: "Pune", terms: "yes" } }, "Swiggy");
  assert.deepEqual(answered.questions, [], "the other device never repeats a question");
  assert.equal(answered.state, "working");
});

test("sign-in and permission steps are waiting steps with their own state", () => {
  const record = { ...base, status: "connecting", label: "Finish signing in on this Mac", requirements: [
    { key: "signin", kind: "sign-in", label: "Sign in to Swiggy", done: false, url: "https://swiggy.example/signin" },
    { key: "ax", kind: "os-permission", label: "Allow Accessibility", done: true }] };
  const model = connectModel(record, "Swiggy");
  assert.equal(model.state, "working");
  assert.deepEqual(model.waiting.map(item => item.key), ["signin"]);
  assert.equal(model.steps.find(item => item.key === "signin").url, "https://swiggy.example/signin");
});

test("a refused or failed record shows the plain message with the app name and one next step", () => {
  const refused = { ...base, status: "refused", label: "The service refused this agent", requirements: [{ key: "refused:official-mcp", kind: "sign-in", label: "x", done: false, code: "refused-by-service" }],
    failure: { code: "refused-by-service", message: "{app} only lets apps it has approved connect. This agent is not approved.", next: "Use website sign-in" } };
  const model = connectModel(refused, "Swiggy");
  assert.equal(model.state, "failed");
  assert.equal(model.failure.message, "Swiggy only lets apps it has approved connect. This agent is not approved.");
  assert.equal(model.failure.next, "Use website sign-in");
  assert.deepEqual(model.steps, [], "the refusal marker is not drawn as a step");
});

test("connected shows the line the server wrote, and app keys match the broker's", () => {
  assert.equal(connectModel({ ...base, status: "connected", label: "Connected through your Mac" }, "Swiggy").line, "Connected through your Mac");
  assert.equal(appKeyOf("System Settings"), "system-settings");
  assert.equal(appKeyOf("  Fixture Ask! "), "fixture-ask");
});
