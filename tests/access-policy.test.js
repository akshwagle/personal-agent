import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, renameSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccessPolicy } from "../src/access-policy.js";

const memory = () => {
  const values = new Map();
  return { setting: (name, fallback = null) => values.has(name) ? structuredClone(values.get(name)) : fallback,
    saveSetting: (name, value) => { values.set(name, structuredClone(value)); return value; } };
};
const tree = () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "policy-")));
  mkdirSync(join(base, "doc")); mkdirSync(join(base, "doc2"));
  writeFileSync(join(base, "doc", "a.txt"), "allowed");
  writeFileSync(join(base, "doc2", "a.txt"), "other");
  return base;
};

test("a granted folder covers its contents and not a sibling that shares the prefix", () => {
  const base = tree();
  try {
    const policy = createAccessPolicy({ store: memory() });
    policy.grantRoot(join(base, "doc"));
    assert.deepEqual(policy.roots(), [join(base, "doc")]);
    assert.equal(policy.allowsPath(join(base, "doc", "a.txt")), true);
    assert.equal(policy.allowsPath(join(base, "doc2", "a.txt")), false);
    assert.equal(policy.allowsPath(join(base, "doc")), true);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

const bindingId = "a".repeat(48);
const binding = { bindingId };
const slackTarget = { teamId: "T12345678", channelId: "C12345678" };
const githubTarget = { owner: "fixture-owner", repo: "fixture-repo", repositoryId: 128 };

test("a standing read only covers the exact source and binding, and revocation invalidates a queued pin", () => {
  const policy = createAccessPolicy({ store: memory() });
  assert.equal(policy.readGrant("gmail", binding), null);
  policy.grantRead("gmail", binding);
  assert.deepEqual(policy.reads(), ["gmail"]);
  const approved = policy.readGrant("gmail", binding);
  assert.equal(policy.isCurrentRead(approved), true);
  assert.equal(policy.readGrant("gmail"), null);
  const other = { bindingId: "b".repeat(48) };
  assert.equal(policy.readGrant("gmail", other), null);
  assert.equal(policy.readGrant("drive", binding), null);
  policy.grantRead("gmail", other);
  assert.equal(policy.isCurrentRead(approved), true);
  policy.revokeRead("gmail", other);
  assert.equal(policy.readGrant("gmail", other), null);
  assert.equal(policy.isCurrentRead(approved), true);
  policy.revokeRead("gmail");
  assert.deepEqual(policy.reads(), []);
  policy.grantRead("gmail", binding);
  assert.equal(policy.isCurrentRead(approved), false);
  assert.equal(policy.isCurrentRead(policy.readGrant("gmail", binding)), true);
});

test("Google Cloud pins the exact account and project scope, and an unknown source is refused", () => {
  const policy = createAccessPolicy({ store: memory() });
  const cloud = { bindingId: "owner@example.invalid", project: "my-fixture-project" };
  policy.grantRead("gcp", cloud);
  assert.equal(policy.isCurrentRead(policy.readGrant("gcp", cloud)), true);
  assert.equal(policy.readGrant("gcp", { bindingId: cloud.bindingId }), null);
  assert.equal(policy.readGrant("gcp", { ...cloud, project: "different-project" }), null);
  assert.equal(policy.readGrant("gcp", { ...cloud, bindingId: "other@example.invalid" }), null);
  assert.throws(() => policy.grantRead("banking"), RangeError);
});

test("Slack and GitHub standing grants bind the exact provider identities and never revive broad records", () => {
  const store = memory();
  const legacy = { source: "slack", bindingId, generation: "legacy-binding-only" };
  store.saveSetting("access:reads", [legacy]);
  const policy = createAccessPolicy({ store });
  assert.deepEqual(policy.reads(), []);
  assert.equal(policy.readGrant("slack", binding), null);
  assert.equal(policy.isCurrentRead(legacy), false);

  for (const [source, target] of [["slack", slackTarget], ["github", githubTarget]]) {
    assert.throws(() => policy.grantRead(source, binding), RangeError);
    assert.throws(() => policy.grantRead(source, { ...binding, target: { ...target, query: "*" } }), RangeError);
    assert.equal(policy.readGrant(source, { ...binding, target }), null);
    policy.grantRead(source, { ...binding, target });
    const old = policy.readGrant(source, { ...binding, target });
    assert.equal(policy.isCurrentRead(old), true);
    assert.equal(policy.readGrant(source, binding), null);
    const other = source === "slack" ? { ...target, channelId: "C98765432" } : { ...target, repo: "second-repo", repositoryId: 129 };
    assert.equal(policy.readGrant(source, { ...binding, target: other }), null);
    assert.equal(policy.isCurrentRead({ ...old, target: other }), false);
    assert.equal(policy.readGrant(source, { bindingId: "b".repeat(48), target }), null);
    assert.equal(policy.readGrant(source, { ...binding, target: source === "slack" ? { ...target, teamId: "T98765432" }
      : { ...target, repositoryId: 130 } }), null);
    policy.grantRead(source, { ...binding, target: other });
    assert.deepEqual(policy.readTargets(source, bindingId), [target, other]);
    policy.revokeRead(source, { ...binding, target });
    assert.equal(policy.isCurrentRead(old), false);
    assert.deepEqual(policy.readTargets(source, bindingId), [other]);
    policy.grantRead(source, { ...binding, target });
    assert.equal(policy.isCurrentRead(old), false);
  }
  const priorRepo = policy.readGrant("github", { ...binding, target: githubTarget });
  const recreatedRepo = { ...githubTarget, repositoryId: 131 };
  policy.grantRead("github", { ...binding, target: recreatedRepo });
  assert.equal(policy.isCurrentRead(priorRepo), false);
  assert.ok(policy.readGrant("github", { ...binding, target: recreatedRepo }));
  assert.equal(policy.readTargets("github", bindingId).length, 2);
  assert.throws(() => policy.grantRead("slack", { ...binding, target: { ...slackTarget, channelId: "*" } }), RangeError);
  assert.throws(() => policy.grantRead("github", { ...binding, target: { ...githubTarget, repositoryId: "128" } }), RangeError);
});

test("grants survive a new policy on the same store, and a missing folder is refused", () => {
  const base = tree();
  try {
    const store = memory();
    const first = createAccessPolicy({ store });
    first.grantRoot(join(base, "doc")); first.grantRead("slack", { ...binding, target: slackTarget });
    const second = createAccessPolicy({ store });
    assert.deepEqual(second.roots(), [join(base, "doc")]);
    assert.deepEqual(second.reads(), ["slack"]);
    assert.throws(() => second.grantRoot(join(base, "missing")), /exist/);
    second.revokeRoot(join(base, "doc"));
    assert.deepEqual(second.roots(), []);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("legacy file choices survive while old source-only account grants require a current binding", () => {
  const base = tree();
  try {
    const store = memory();
    const root = join(base, "doc");
    store.saveSetting("access:roots", [root]);
    store.saveSetting("access:reads", ["files", "gmail", "gcp"]);
    const policy = createAccessPolicy({ store });
    const legacy = policy.readGrant("files");
    assert.deepEqual(policy.roots(), [root]);
    assert.deepEqual(policy.reads(), ["files"]);
    assert.equal(policy.readGrant("gmail", binding), null);
    assert.equal(policy.isCurrentRead(legacy), true);
    renameSync(root, join(base, "old"));
    mkdirSync(root);
    writeFileSync(join(root, "a.txt"), "new folder");
    assert.equal(policy.allowsPath(join(root, "a.txt")), false);
    policy.grantRoot(root);
    assert.equal(policy.allowsPath(join(root, "a.txt")), true);
    assert.equal(policy.isCurrentRead(legacy), false);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
