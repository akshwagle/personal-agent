import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createDriveMcpWriter, driveMcpCreateAction } from "../src/drive-mcp-writer.js";
import { driveWriteScope } from "../src/drive-writer.js";

const binding = { bindingId: "b".repeat(48), actor: "owner@example.invalid" };
const input = { ...binding, parentId: "approved-folder", name: "test-notes.md", content: "Check résumé ✓\nSecond line.\n", exposure: "owner-only" };
const canonical = { operation: "drive.create", ...input, mimeType: "text/markdown" };
const fileId = "reserved-drive-file";
const bytes = Buffer.from(input.content, "utf8");
const owner = { type: "user", role: "owner", emailAddress: binding.actor };
const outsider = { type: "user", role: "reader", emailAddress: "other@example.invalid" };
const result = { fileId, parentId: input.parentId, sha256: createHash("sha256").update(bytes).digest("hex"), exposure: input.exposure };

function fixture() {
  const events = [];
  const parent = { id: input.parentId, owner: binding.actor, mimeType: "application/vnd.google-apps.folder",
    capabilities: { canAddChildren: true }, trashed: false, visibility: "PRIVATE", etag: "folder-version-1" };
  const saved = { id: fileId, owner: binding.actor, parentId: input.parentId, title: input.name, mimeType: "text/markdown",
    trashed: false, visibility: "PRIVATE", fileSize: String(bytes.length), etag: "file-version-1" };
  const state = { parentPermissions: [{ ...owner }], filePermissions: [{ ...owner }], created: false, defaultExposure: "owner-only", fileIdOccupied: false };
  const transport = {
    async verify({ bindingId, actor }) {
      events.push("verify");
      assert.deepEqual({ bindingId, actor }, binding);
      return { ...binding, scope: driveWriteScope, standardTier: true, enforcesOwnerOnlyAtCommit: true };
    },
    async getFileMetadata({ fileId: id, excludeContentSnippets, includeRichMetadata }) {
      assert.equal(excludeContentSnippets, true);
      assert.equal(includeRichMetadata, true);
      events.push("metadata:" + id);
      if (id === input.parentId) return parent;
      assert.equal(id, fileId);
      assert.equal(state.created, true);
      return saved;
    },
    async getFilePermissions({ fileId: id }) {
      events.push("permissions:" + id);
      return { permissions: id === input.parentId ? state.parentPermissions : state.filePermissions };
    },
    async generateId({ space, type, count }) {
      events.push("generate");
      assert.deepEqual({ space, type, count }, { space: "drive", type: "files", count: 1 });
      return { space, ids: [fileId] };
    },
    async createIfPrivate({ bindingId, actor, arguments: args, condition }) {
      events.push("guarded-create");
      assert.deepEqual({ bindingId, actor }, binding);
      assert.deepEqual(args, { title: input.name, parentId: input.parentId, contentMimeType: "text/markdown", textContent: input.content,
        disableConversionToGoogleType: true, pregeneratedId: fileId });
      assert.deepEqual(condition, { parentId: input.parentId, parentEtag: "folder-version-1", owner: binding.actor,
        exposure: "owner-only", mustBeNew: true });
      if (parent.etag !== condition.parentEtag || parent.visibility !== "PRIVATE" || state.parentPermissions.length !== 1 ||
          state.defaultExposure !== condition.exposure || state.fileIdOccupied) {
        return { outcome: "precondition_failed" };
      }
      state.created = true;
      return { outcome: "created", id: fileId, raw: "private provider diagnostics" };
    },
    async downloadFileContent({ fileId: id }) {
      events.push("download:" + id);
      assert.equal(id, fileId);
      return { id, title: saved.title, mimeType: saved.mimeType, content: bytes.toString("base64") };
    },
  };
  const options = { ...input, authorize(action) {
    assert.equal(Object.isFrozen(action), true);
    assert.deepEqual(action, canonical);
    return true;
  }, begin(evidence) {
    events.push("begin");
    assert.equal(Object.isFrozen(evidence), true);
    assert.deepEqual(evidence, result);
    return true;
  } };
  const writer = createDriveMcpWriter({ transport });
  return { writer, events, state, transport, parent, saved, options, run(overrides = {}) { return writer.create({ ...options, ...overrides }); } };
}

test("Drive MCP accepts only one explicitly private, scoped text file and requires a guarded transport", async () => {
  assert.deepEqual(driveMcpCreateAction(input), canonical);
  assert.deepEqual(driveMcpCreateAction(canonical), canonical);
  for (const invalid of [{ exposure: undefined }, { exposure: "shared" }, { operation: "drive.share" }, { parentId: "root" }, { parentId: "appDataFolder" },
    { actor: binding.actor.toUpperCase() }, { parentId: "https://drive.google.com/drive/folders/example" }, { mimeType: "text/plain" },
    { name: "../notes.md" }, { content: "a".repeat(64_001) }, { content: "-----BEGIN PRIVATE KEY-----" }, { recipient: outsider.emailAddress }]) {
    assert.equal(driveMcpCreateAction({ ...input, ...invalid }), null);
  }
  const f = fixture();
  const transport = { ...f.transport, createIfPrivate: undefined, createFile() { assert.fail("An ordinary create tool is not a guarded transport"); } };
  await assert.rejects(createDriveMcpWriter({ transport }).create(f.options), { code: "drive_mcp_private_guard" });
  assert.deepEqual(f.events, []);
  f.transport.verify = async () => ({ ...binding, scope: driveWriteScope, standardTier: true });
  await assert.rejects(f.run(), { code: "drive_mcp_private_guard" });
  assert.deepEqual(f.events, []);
});

test("Drive MCP binds exact bytes, identity and checked parent to a single durable guarded create", async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), result);
  assert.equal(f.state.created, true);
  assert.deepEqual(f.events, ["verify", "metadata:" + input.parentId, "permissions:" + input.parentId, "generate", "begin", "guarded-create",
    "metadata:" + fileId, "permissions:" + fileId, "download:" + fileId, "metadata:" + fileId]);
});

test("Drive MCP stops before upload on stale consent, wrong scope, or unverifiable folder access", async () => {
  for (const proof of [{ actor: outsider.emailAddress }, { scope: "https://www.googleapis.com/auth/drive" }, { standardTier: false }]) {
    const f = fixture();
    f.transport.verify = async () => ({ ...binding, scope: driveWriteScope, standardTier: true, enforcesOwnerOnlyAtCommit: true, ...proof });
    await assert.rejects(f.run(), { code: "drive_mcp_identity" });
    assert.deepEqual(f.events, []);
  }
  for (const changed of [{ id: "wrong-folder" }, { sharedDriveId: "shared-drive" }, { owner: outsider.emailAddress },
    { visibility: "UNLISTED" }, { mimeType: "application/vnd.google-apps.shortcut" }, { trashed: true }, { etag: undefined },
    { capabilities: { canAddChildren: false } }]) {
    const f = fixture();
    Object.assign(f.parent, changed);
    await assert.rejects(f.run(), { code: "drive_mcp_destination" });
    assert.deepEqual(f.events, ["verify", "metadata:" + input.parentId]);
  }
  for (const permissions of [[owner, outsider], [{ ...owner, pendingOwner: true }], [{ ...owner, emailAddress: outsider.emailAddress }], null]) {
    const f = fixture();
    f.state.parentPermissions = permissions;
    await assert.rejects(f.run(), { code: "drive_mcp_destination" });
    assert.equal(f.events.includes("generate"), false);
  }
  const f = fixture();
  await assert.rejects(f.run({ authorize: () => false }), { code: "drive_mcp_scope" });
  assert.deepEqual(f.events, []);
  await assert.rejects(f.run({ begin: async () => true }), { code: "drive_mcp_scope" });
  assert.equal(f.events.includes("guarded-create"), false);

  const reserved = fixture();
  reserved.transport.generateId = async () => ({ space: "drive", ids: [input.parentId] });
  await assert.rejects(reserved.run(), { code: "drive_mcp_destination" });
  assert.equal(reserved.events.includes("begin"), false);
  const cancelled = fixture();
  const worker = new AbortController();
  cancelled.transport.generateId = async () => {
    worker.abort();
    return { space: "drive", ids: [fileId] };
  };
  await assert.rejects(cancelled.run({ signal: worker.signal }), { code: "drive_mcp_cancelled" });
  assert.equal(cancelled.events.includes("begin"), false);
});

test("Drive MCP relies on the guarded commit to reject inherited ACL, default visibility, and ID collision races", async () => {
  for (const change of [
    f => { f.state.parentPermissions.push(outsider); },
    f => { f.parent.etag = "folder-version-2"; },
    f => { f.state.defaultExposure = "domain-readable"; },
    f => { f.state.fileIdOccupied = true; },
  ]) {
    const f = fixture();
    await assert.rejects(f.run({ begin(evidence) {
      change(f);
      return f.options.begin(evidence);
    } }), { code: "drive_mcp_destination_changed" });
    assert.equal(f.state.created, false);
    assert.deepEqual(f.events.slice(-2), ["begin", "guarded-create"]);
  }
});

test("Drive MCP keeps exact recovery evidence for ambiguous dispatch and mismatched post-create reads", async () => {
  for (const change of [
    f => { f.transport.createIfPrivate = async () => { f.events.push("guarded-create"); throw new Error("private provider diagnostic"); }; },
    f => { f.transport.createIfPrivate = async () => { f.events.push("guarded-create"); return { outcome: "created", id: "different-file" }; }; },
    f => { f.saved.parentId = "different-folder"; },
    f => { f.state.filePermissions.push(outsider); },
    f => { f.transport.downloadFileContent = async () => ({ id: fileId, title: input.name, mimeType: f.saved.mimeType, content: "YQ==" }); },
    f => {
      const download = f.transport.downloadFileContent;
      f.transport.downloadFileContent = async options => { f.saved.etag = "file-version-2"; return download(options); };
    },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.run(), error => {
      assert.equal(error.code, "drive_mcp_unknown");
      assert.deepEqual(error.evidence, result);
      assert.doesNotMatch(JSON.stringify(error), /private provider diagnostic|résumé/);
      return true;
    });
    assert.equal(f.events.filter(event => event === "guarded-create").length, 1);
  }
});
