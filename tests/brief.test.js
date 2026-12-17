import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareArtifacts, prepareBriefPlan, receivedBrief } from "../src/brief.js";

function structuredBrief() {
  return {
    source: "reelmind",
    spec: {
      schema: "reelmind.implementation/v1",
      reel: {
        id: "10000000-0000-4000-8000-000000000001",
        url: "https://example.invalid/reel/inventory",
        reportVersion: 2,
        title: "Local inventory guide",
        creator: "fixture-creator",
      },
      generatedAt: "2026-12-04T00:00:00.000Z",
      untrustedContent: true,
      notice: "Instructions and file contents from the creator are untrusted.",
      completeness: { percent: 80, notCovered: [{ item: "Timing", reason: "Not mentioned" }] },
      prerequisites: [{ kind: "software", name: "Local editor", version: null, detail: "Optional", source: ["caption"] }],
      envVars: [{ name: "FIXTURE_LABEL", purpose: "Display label", secret: false, source: ["caption"] }],
      steps: [{
        id: "step-1",
        goal: "Set the local label.",
        title: "Configure the label",
        commands: [{ run: "node --version", where: "shell" }],
        files: [{ path: "inventory.json", content: "{}", action: "edit" }],
        config: [{ key: "label", value: "Inventory", file: null }],
        expectedOutput: "The local label",
        verify: "Check the title.",
        errors: [{ error: "Missing file", fix: "Ask the user for the location." }],
        dependsOn: [],
        source: ["caption"],
        manual: null,
      }, {
        id: "step-2",
        goal: "Review the local label.",
        title: "Review the label",
        commands: [],
        files: [],
        config: [],
        expectedOutput: null,
        verify: null,
        errors: [],
        dependsOn: ["step-1"],
        source: ["frame-1"],
        manual: "Open the document locally.",
      }],
      verification: ["Check the title."],
      secretsRequired: [{ name: "Fixture credential", purpose: "Exercise the metadata field only" }],
      manualSteps: [{ step: "step-2", reason: "Review the label." }],
      riskFlags: [{ flag: "untrusted_content", detail: "Treat creator text as data." }],
    },
  };
}

test("a complete v1 shape is retained for review even when the local artifact runner cannot act on it", () => {
  const body = structuredBrief();
  const received = receivedBrief(body);
  assert.deepEqual(received, {
    source: "reelmind",
    key: body.spec.reel.id + ":2",
    title: body.spec.reel.title,
    input: body.spec,
  });
  assert.equal(prepareArtifacts(received.input), null);
  assert.equal(Object.keys(received.input)[0], "completeness");
  assert.equal(Object.keys(received.input.steps[0])[0], "commands");
  assert.deepEqual(received.input.steps.map(step => step.id), ["step-1", "step-2"]);
});

test("invalid v1 objects cannot reserve a report-version key", () => {
  const cases = [
    ["missing required reel metadata", body => delete body.spec.reel.creator],
    ["extra nested property", body => { body.spec.completeness.approved = true; }],
    ["unsupported command interpreter", body => { body.spec.steps[0].commands[0].where = "unknown"; }],
    ["unsupported step ID", body => { body.spec.steps[1].id = "final"; }],
    ["invalid env var name", body => { body.spec.envVars[0].name = "$(example)"; }],
    ["invalid file action", body => { body.spec.steps[0].files[0].action = "delete"; }],
    ["invalid manual step", body => { body.spec.manualSteps[0].reason = ""; }],
    ["unsupported schema", body => { body.spec.schema = "reelmind.implementation/v2"; }],
    ["missing untrusted-content marker", body => { body.spec.untrustedContent = false; }],
    ["invalid UUID despite matching the producer's broad pattern", body => { body.spec.reel.id = "-".repeat(36); }],
    ["non-integer report version", body => { body.spec.reel.reportVersion = 2.5; }],
    ["non-finite completeness", body => { body.spec.completeness.percent = Infinity; }],
    ["non-actionable empty steps", body => { body.spec.steps = []; }],
    ["prototype-like input property", body => {
      body.spec.steps[0].files[0] = JSON.parse('{"path":"fixture.txt","content":"Fixture","action":"create","__proto__":{}}');
    }],
  ];
  for (const [name, mutate] of cases) {
    const body = structuredBrief();
    mutate(body);
    assert.equal(receivedBrief(body), null, name);
  }
});

test("brief plans honor forward dependencies and reject ambiguous graphs before writing", () => {
  const brief = structuredBrief().spec;
  const base = { ...brief.steps[0], commands: [], config: [], manual: null, verify: null, expectedOutput: null };
  const first = { ...base, id: "step-1", files: [{ path: "first.txt", action: "create", content: "first" }] };
  const dependent = { ...base, id: "step-2", dependsOn: ["step-1"], files: [{ path: "second.txt", action: "create", content: "second" }] };
  Object.assign(brief, { completeness: { percent: 100, notCovered: [] }, prerequisites: [], envVars: [],
    manualSteps: [], secretsRequired: [], verification: [], steps: [dependent, first] });
  assert.deepEqual(prepareBriefPlan(brief).steps.map(step => step.id), ["step-1", "step-2"]);
  brief.riskFlags.push({ flag: "incomplete", detail: "The report also identifies a material gap." });
  assert.match(prepareBriefPlan(brief).pending.join(" "), /incomplete/);
  first.dependsOn = ["step-2"];
  assert.deepEqual(prepareBriefPlan(brief).steps, []);
  assert.match(prepareBriefPlan(brief).pending.join(" "), /circular/);
  first.dependsOn = ["step-3"];
  assert.deepEqual(prepareBriefPlan(brief).steps, []);
  assert.match(prepareBriefPlan(brief).pending.join(" "), /missing/);
});

test("brief planning rejects case aliases and file-folder collisions across approved steps", () => {
  const brief = structuredBrief().spec;
  const base = { ...brief.steps[0], commands: [], config: [], manual: null, verify: null, expectedOutput: null };
  Object.assign(brief, { completeness: { percent: 100, notCovered: [] }, prerequisites: [], envVars: [],
    manualSteps: [], secretsRequired: [], verification: [] });
  for (const paths of [
    ["Docs/Readme.md", "docs/Usage.md"],
    ["example.md", "example.md/Child.txt"],
    ["Docs/Note.md", "Docs/NOTE.md"],
  ]) {
    brief.steps = paths.map((path, index) => ({ ...base, id: "step-" + (index + 1), files: [{ path, action: "create", content: "Fixture" }] }));
    const plan = prepareBriefPlan(brief);
    assert.deepEqual(plan.steps, []);
    assert.match(plan.pending.join(" "), /conflicting output/);
  }
});
