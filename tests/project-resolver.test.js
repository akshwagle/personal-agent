import assert from "node:assert/strict";
import test from "node:test";
import { resolveProject } from "../src/project-resolver.js";

const projects = [
  { id: "p1", name: "CabRoach", relevantPeople: "Dhiraj, Lokap Sir" },
  { id: "p2", name: "ReelMind Report", relevantPeople: "Dhiraj" },
  { id: "p3", name: "IRoC-U Drone", relevantPeople: "Divyesh Sinha\nTeam leads" },
  { id: "p4", name: "School Report", relevantPeople: "" },
];

test("a project name picks that project", () => {
  assert.deepEqual(resolveProject({ words: "write the CabRoach update", projects }), { status: "one", project: projects[0] });
});

test("matching ignores case and accents", () => {
  assert.equal(resolveProject({ words: "status of IROC-U drone", projects }).project?.id, "p3");
  assert.equal(resolveProject({ words: "cäbroach please", projects }).project?.id, "p1");
});

test("a word two projects share asks one question", () => {
  const result = resolveProject({ words: "send the report to Sam", projects });
  assert.equal(result.status, "ask");
  assert.deepEqual(result.options.map(p => p.id), ["p2", "p4"]);
});

test("nothing matching returns none", () => {
  assert.deepEqual(resolveProject({ words: "what time is it", projects }), { status: "none" });
});

test("a project name inside quotation marks does not choose a project", () => {
  assert.equal(resolveProject({ words: 'tell Divyesh "CabRoach launches soon"', projects }).project?.id, "p3");
});

test("a person listed by one project only selects it; a shared person does not", () => {
  assert.equal(resolveProject({ words: "ask Divyesh about it", projects }).project?.id, "p3");
  assert.deepEqual(resolveProject({ words: "message Lokap Sir", projects }).project?.id, "p1");
  assert.equal(resolveProject({ words: "message Dhiraj", projects }).status, "ask");
});

test("a project name beats a person match", () => {
  assert.equal(resolveProject({ words: "ReelMind Report for Dhiraj", projects }).project?.id, "p2");
});
