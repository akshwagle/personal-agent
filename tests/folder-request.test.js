import assert from "node:assert/strict";
import test from "node:test";
import { understandLocally } from "../src/intent.js";
import { buildFolderBody, runFolderRead } from "../src/folder-request.js";

const now = new Date("2026-12-08T10:00:00");
const understand = text => understandLocally(text, now);

test("understands folder and file lookups on this Mac", () => {
  const list = understand("what is on my desktop");
  assert.equal(list.kind, "folder-read");
  assert.equal(list.fields.path, "Desktop");
  assert.equal(list.safe, true);
  assert.equal(understand("show me my downloads folder").fields.path, "Downloads");
  const find = understand("find the invoice file on my mac");
  assert.equal(find.kind, "folder-read");
  assert.equal(find.fields.query, "invoice");
});

test("preparation returns only a local source selection and dispatch reads the checked result", async () => {
  let opened = false;
  const reader = {
    async list(path) {
      opened = true;
      return { path, entries: [{ name: "plan.md", type: "file", size: 12 }, { name: "notes", type: "folder" }], truncated: false };
    },
    read: async () => { throw new Error("unused"); },
    find: async () => ({ matches: [] }),
  };
  const prompt = "what is on my desktop";
  const body = buildFolderBody({ fields: { path: "Desktop" }, prompt, home: "/Users/me" });
  const read = { source: "files", path: "/Users/me/Desktop" };
  assert.deepEqual(body, { mode: "source-read", runner: "local", prompt, read });
  assert.equal(opened, false);
  await assert.rejects(runFolderRead({ reader, read, authorize: () => false }), { code: "folder_revoked" });
  assert.equal(opened, false);
  const result = await runFolderRead({ reader, read, authorize: () => true });
  assert.equal(opened, true);
  assert.match(result.text, /plan\.md/);
  assert.deepEqual(result.sourceRead.scope, read);
  assert.match(result.sourceRead.digest, /^[a-f0-9]{64}$/);
});

test("rejects ambiguous selectors before dispatch and an unreadable folder at dispatch", async () => {
  const reader = { list: async () => { throw new Error("no"); }, read: async () => { throw new Error("no"); }, find: async () => ({ matches: [] }) };
  const params = { prompt: "check the file", home: "/Users/me" };
  for (const fields of [{ path: "Desktop", query: "both" }, { path: "../Desktop" }, { query: "" }]) {
    assert.equal(buildFolderBody({ fields, ...params }), null);
  }
  const { read } = buildFolderBody({ fields: { path: "Desktop" }, ...params });
  await assert.rejects(runFolderRead({ reader, read, authorize: () => true }), /no/);
});
