import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createDriveWriter, driveCreateFields, driveShareFields, driveWriteScope } from "../src/drive-writer.js";

const link = { bindingId: "1".repeat(48), actor: "owner@example.invalid" };
const verify = { ...link, scope: driveWriteScope, standardTier: true };
const fileId = "fileFixture";
const revisionId = "revision-fixture";
const permissionId = "permissionFixture";
const creation = { parentId: "parentFixture", name: "notes.md", content: "One private fixture.\n" };
const sha256 = createHash("sha256").update(creation.content).digest("hex");
const shareRequest = { fileId, parentId: creation.parentId, revisionId, sha256, recipient: "reader@example.invalid", role: "reader" };
const fileReceipt = { fileId, parentId: creation.parentId, revisionId, sha256 };
const identity = { ownedByMe: true, trashed: false, owners: [{ emailAddress: link.actor }], isAppAuthorized: true, shared: false };
const parent = { ...identity, id: creation.parentId, mimeType: "application/vnd.google-apps.folder", capabilities: { canAddChildren: true } };
const file = {
  ...identity, id: fileId, name: creation.name, mimeType: "text/markdown", parents: [creation.parentId],
  headRevisionId: revisionId, sha256Checksum: sha256, capabilities: { canShare: true },
};
const permission = { id: permissionId, type: "user", role: "reader", emailAddress: shareRequest.recipient };

function fixture(overrides = {}) {
  const calls = [];
  let shared = false;
  const transport = {
    list: () => [{ ...link, token: "discard" }],
    async verify() { calls.push("verify"); return verify; },
    async getFile({ fileId: requested }) {
      calls.push("get:" + requested);
      return requested === creation.parentId ? parent : { ...file, shared };
    },
    async generateId() { calls.push("generate"); return { space: "drive", ids: [fileId] }; },
    async create() { calls.push("create"); return file; },
    async createPermission() { calls.push("createPermission"); shared = true; return permission; },
    async getPermission() { calls.push("getPermission"); return permission; },
    ...overrides,
  };
  const writer = createDriveWriter({ transport });
  return { writer, transport, calls, begin() { calls.push("begin"); return true; } };
}

test("Drive scopes its initial create/share and leaves in-place update guarded", async () => {
  for (const field of [null, { parentId: "root" }, { name: "../file.txt" }, { name: "app.exe" }, { content: "a".repeat(64_001) }]) {
    assert.equal(driveCreateFields(field === null ? field : { ...creation, ...field }), null);
  }
  for (const field of [null, { role: "writer" }, { recipient: "John <john@example.invalid>" }, { sha256: "bad" }]) {
    assert.equal(driveShareFields(field === null ? field : { ...shareRequest, ...field }), null);
  }
  const absent = createDriveWriter();
  assert.deepEqual(absent.list(), []);
  await assert.rejects(absent.create({ ...link, ...creation, begin() { assert.fail("No production transport"); } }), {
    code: "drive_write_setup",
  });
  const f = fixture();
  await assert.rejects(f.writer.update({ ...link, ...shareRequest, begin: f.begin }), { code: "drive_write_update_guarded" });
  assert.deepEqual(f.calls, []);
});

test("Drive creates one private file in the exact folder and verifies the assigned ID, revision and bytes", async () => {
  const f = fixture();
  f.transport.generateId = async ({ bindingId, actor, count, space, type }) => {
    f.calls.push("generate");
    assert.deepEqual({ bindingId, actor, count, space, type }, { ...link, count: 1, space: "drive", type: "files" });
    return { space, ids: [fileId] };
  };
  f.transport.create = async ({ file: resource, bytes, fields, uploadType, ignoreDefaultVisibility, supportsAllDrives }) => {
    f.calls.push("create");
    assert.deepEqual(resource, { id: fileId, name: creation.name, mimeType: "text/markdown", parents: [creation.parentId] });
    assert.equal(bytes.toString("utf8"), creation.content);
    assert.match(fields, /sha256Checksum/);
    assert.equal(uploadType, "multipart");
    assert.equal(ignoreDefaultVisibility, true);
    assert.equal(supportsAllDrives, false);
    return { id: fileId };
  };
  assert.deepEqual(f.writer.list(), [link]);
  assert.deepEqual(await f.writer.create({ ...link, ...creation, begin(evidence) {
    assert.deepEqual(evidence, { fileId, parentId: creation.parentId, sha256 });
    assert.equal(Object.isFrozen(evidence), true);
    return f.begin();
  } }), fileReceipt);
  assert.deepEqual(f.calls, ["verify", "get:" + creation.parentId, "generate", "begin", "create", "get:" + fileId]);
});

test("Drive stops before dispatch on wrong account, folder, pre-generated ID or declined approval", async () => {
  for (const response of [
    { ...verify, standardTier: false }, { ...verify, scope: "https://www.googleapis.com/auth/drive" },
  ]) {
    const f = fixture({ verify: async () => response });
    await assert.rejects(f.writer.create({ ...link, ...creation, begin: f.begin }), { code: "drive_write_identity" });
    assert.deepEqual(f.calls, []);
  }
  for (const response of [
    { ...parent, isAppAuthorized: false }, { ...parent, shared: true }, { ...parent, driveId: "sharedDrive" },
    { ...parent, owners: [{ emailAddress: "other@example.invalid" }] }, { ...parent, id: "otherFolder" },
  ]) {
    const f = fixture({ getFile: async () => response });
    await assert.rejects(f.writer.create({ ...link, ...creation, begin: f.begin }), { code: "drive_write_destination" });
    assert.deepEqual(f.calls, ["verify"]);
  }
  const malformed = fixture({ generateId: async () => ({ space: "appDataFolder", ids: [fileId] }) });
  await assert.rejects(malformed.writer.create({ ...link, ...creation, begin: malformed.begin }), { code: "drive_write_destination" });
  assert.deepEqual(malformed.calls, ["verify", "get:" + creation.parentId]);
  const f = fixture();
  await assert.rejects(f.writer.create({ ...link, ...creation, begin: () => false }), { code: "drive_write_scope" });
  assert.deepEqual(f.calls, ["verify", "get:" + creation.parentId, "generate"]);
});

test("Drive shares the exact unshared revision with one reader and confirms saved permission separately", async () => {
  let shared = false;
  const f = fixture();
  f.transport.getFile = async ({ fileId: requested }) => {
    f.calls.push("get:" + requested);
    assert.equal(requested, fileId);
    return { ...file, shared };
  };
  f.transport.createPermission = async params => {
    f.calls.push("createPermission");
    assert.equal(params.fileId, fileId);
    assert.deepEqual(params.permission, { type: "user", role: "reader", emailAddress: shareRequest.recipient });
    assert.equal(params.sendNotificationEmail, false);
    assert.equal(params.transferOwnership, false);
    assert.equal(params.supportsAllDrives, false);
    shared = true;
    return permission;
  };
  f.transport.getPermission = async params => {
    f.calls.push("getPermission");
    assert.equal(params.permissionId, permissionId);
    assert.equal(params.fileId, fileId);
    return permission;
  };
  assert.deepEqual(await f.writer.share({ ...link, ...shareRequest, begin(evidence) {
    assert.deepEqual(evidence, fileReceipt);
    return f.begin();
  } }), { fileId, parentId: creation.parentId, revisionId, permissionId, role: "reader" });
  assert.deepEqual(f.calls, ["verify", "get:" + fileId, "begin", "createPermission", "getPermission", "get:" + fileId]);
});

test("Drive never changes permissions on a stale file, an existing shared file or a relinked account", async () => {
  for (const problem of [
    { patch: { headRevisionId: "otherRevision" }, code: "drive_write_stale" },
    { patch: { parents: ["otherFolder"] }, code: "drive_write_stale" },
    { patch: { sha256Checksum: "b".repeat(64) }, code: "drive_write_stale" },
    { patch: { shared: true }, code: "drive_write_destination" },
  ]) {
    const f = fixture({ getFile: async () => ({ ...file, ...problem.patch }) });
    await assert.rejects(f.writer.share({ ...link, ...shareRequest, begin: f.begin }), { code: problem.code });
    assert.deepEqual(f.calls, ["verify"]);
  }
  let bindings = [link];
  const f = fixture({ list: () => bindings, async getFile() {
    bindings = [{ ...link, bindingId: "2".repeat(48) }];
    return file;
  } });
  await assert.rejects(f.writer.share({ ...link, ...shareRequest, begin: f.begin }), { code: "drive_write_scope" });
  assert.deepEqual(f.calls, ["verify"]);
});

test("Drive reports ambiguous results with safe IDs and never repeats the mutation", async () => {
  let writes = 0;
  const f = fixture({ async create() {
    writes++;
    throw new Error("Sensitive provider details");
  } });
  await assert.rejects(f.writer.create({ ...link, ...creation, begin: f.begin }), error => {
    assert.equal(error.code, "drive_write_unknown");
    assert.deepEqual(error.evidence, { fileId, parentId: creation.parentId, sha256 });
    assert.ok(!error.message.includes("Sensitive provider details"));
    return true;
  });
  assert.equal(writes, 1);

  const stale = fixture({ getPermission: async () => ({ ...permission, role: "writer" }) });
  await assert.rejects(stale.writer.share({ ...link, ...shareRequest, begin: stale.begin }), {
    code: "drive_write_unknown", evidence: fileReceipt,
  });
  assert.equal(stale.calls.filter(call => call === "createPermission").length, 1);
});
