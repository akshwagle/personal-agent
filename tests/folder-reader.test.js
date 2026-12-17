import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFolderReader, FolderError } from "../src/folder-reader.js";

function setup(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-folders-")));
  const root = join(base, "Desktop");
  mkdirSync(join(root, ".ssh"), { recursive: true });
  mkdirSync(join(root, ".config/gcloud"), { recursive: true });
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes", "plan.md"), "Buy milk\nCall Sam");
  writeFileSync(join(root, "notes", "image.bin"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(root, ".ssh", "id_rsa"), "PRIVATE");
  writeFileSync(join(root, ".env"), "TOKEN=abc");
  writeFileSync(join(root, ".config/gcloud", "settings.txt"), "synthetic provider configuration");
  writeFileSync(join(root, "big.txt"), "x".repeat(5000));
  writeFileSync(join(base, "outside.txt"), "no");
  symlinkSync(join(base, "outside.txt"), join(root, "link.txt"));
  linkSync(join(base, "outside.txt"), join(root, "hardlink.txt"));
  symlinkSync(join(root, ".env"), join(root, "ordinary.txt"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const { dev, ino } = statSync(root, { bigint: true });
  const roots = [{ path: root, device: String(dev), inode: String(ino) }];
  const reader = createFolderReader({ access: { rootGrants: () => roots } });
  return { root, base, reader };
}

test("lists a granted folder and hides secrets", async t => {
  const { root, reader } = setup(t);
  const { entries } = await reader.list(root);
  const names = entries.map(entry => entry.name);
  assert.ok(names.includes("notes") && names.includes("big.txt"));
  for (const name of [".ssh", ".env", "link.txt", "hardlink.txt", "ordinary.txt"]) assert.ok(!names.includes(name));
});

test("reads text, trims to the byte limit and flags binary files", async t => {
  const { root, reader } = setup(t);
  assert.equal((await reader.read(join(root, "notes", "plan.md"))).text, "Buy milk\nCall Sam");
  const big = await reader.read(join(root, "big.txt"), { maxBytes: 100 });
  assert.equal(big.text.length, 100);
  assert.equal(big.truncated, true);
  const bin = await reader.read(join(root, "notes", "image.bin"));
  assert.equal(bin.text, undefined);
  assert.equal(bin.binary, true);
});

test("refuses secrets, paths outside the grant and symlinks that leave it", async t => {
  const { root, base, reader } = setup(t);
  for (const path of [join(root, ".env"), join(root, ".ssh", "id_rsa"), join(base, "outside.txt"), join(root, "link.txt"),
    join(root, ".config/gcloud", "settings.txt"), join(root, "ordinary.txt"), join(root, "hardlink.txt"), root + "/../outside.txt"]) {
    await assert.rejects(reader.read(path), FolderError, path);
  }
  await assert.rejects(reader.list(base), FolderError);
});

test("finds files by name inside the granted folders only", async t => {
  const { root, reader } = setup(t);
  const { matches } = await reader.find("plan");
  assert.deepEqual(matches.map(match => match.path), [join(root, "notes", "plan.md")]);
  assert.deepEqual((await reader.find(".env")).matches, []);
  assert.deepEqual((await reader.find("link")).matches, []);
  assert.deepEqual((await reader.find("settings")).matches, []);
});

test("a replaced directory identity and a grant withdrawn during the local lookup cannot produce results", async t => {
  const { root, reader } = setup(t);
  let calls = 0;
  await assert.rejects(reader.list(root, { authorize: () => ++calls === 1 }), { code: "folder_revoked" });
  renameSync(root, root + "-old");
  mkdirSync(root);
  writeFileSync(join(root, "unexpected.txt"), "different root");
  await assert.rejects(reader.list(root), { code: "folder_boundary" });
  await assert.rejects(reader.find("unexpected"), { code: "folder_boundary" });
});

test("a missing Python interpreter gives a plain instruction", async t => {
  const { root } = setup(t);
  const { dev, ino } = statSync(root, { bigint: true });
  const roots = [{ path: root, device: String(dev), inode: String(ino) }];
  const broken = createFolderReader({ access: { rootGrants: () => roots }, python: "/nonexistent/python3" });
  await assert.rejects(broken.list(root), error => error instanceof FolderError && error.code === "folder_no_python" && /xcode-select/.test(error.message));
});
