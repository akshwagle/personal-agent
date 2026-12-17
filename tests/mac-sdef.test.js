import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseSdef, toolsFromSdef } from "../src/adapters/sdef.js";

const fixture = name => readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const byName = tools => Object.fromEntries(tools.map(tool => [tool.name, tool]));

test("a Notes dictionary yields read tools for notes and an act tool to make one", async () => {
  const tools = byName(toolsFromSdef(parseSdef(await fixture("notes.sdef.xml"))));
  assert.equal(tools.list_notes.kind, "read");
  assert.equal(tools.count_notes.kind, "read");
  assert.equal(tools.make_note.kind, "act");
  assert.equal(tools.make_note.irreversible, false);
  assert.deepEqual(Object.keys(tools.make_note.inputSchema.properties.properties.properties).sort(), ["body", "name"]);
  assert.equal(tools.delete_note.kind, "act");
  assert.equal(tools.delete_note.irreversible, true);
  assert.ok(tools.list_notes.inputSchema.properties.properties.items.enum.includes("plaintext"));
});

test("hidden properties and unreadable names never become tool inputs", async () => {
  const tools = byName(toolsFromSdef(parseSdef(await fixture("notes.sdef.xml"))));
  assert.equal(tools.list_notes.inputSchema.properties.properties.items.enum.includes("secret thing"), false);
});

test("a Finder dictionary flags delete-like commands as irreversible and the rest by their name", async () => {
  const tools = byName(toolsFromSdef(parseSdef(await fixture("finder.sdef.xml"))));
  assert.equal(tools.empty_trash.kind, "act");
  assert.equal(tools.empty_trash.irreversible, true);
  assert.equal(tools.restart.irreversible, true);
  assert.equal(tools.activate.kind, "act", "an unknown command word is act, not read");
  assert.equal(tools.activate.needsFront, true);
  assert.equal(tools.list_items.kind, "read");
  assert.equal(tools.empty_trash.needsFront, false);
});

test("commands that take an object reference are left out because nothing safe can fill them in", async () => {
  const tools = byName(toolsFromSdef(parseSdef(await fixture("finder.sdef.xml"))));
  for (const name of ["make_alias", "eject", "reveal", "move_to_trash", "update", "show"]) assert.equal(tools[name], undefined, `${name} needs an object reference and cannot run blind`);
});

test("the app itself is not a thing to list or make, and a class whose name contains a front-word does not claim the front", () => {
  const xml = `<dictionary><suite><class name="application"><property name="name" type="text"/></class><class name="open file alarm" plural="open file alarms"><property name="name" type="text"/></class></suite></dictionary>`;
  const tools = byName(toolsFromSdef(parseSdef(xml)));
  assert.equal(tools.list_applications, undefined);
  assert.equal(tools.list_open_file_alarms.needsFront, false);
});

test("malformed and empty input yield nothing and never throw", () => {
  assert.deepEqual(parseSdef("<dictionary><suite><class name='x'"), { commands: [], classes: [] });
  assert.deepEqual(parseSdef(""), { commands: [], classes: [] });
  assert.deepEqual(parseSdef(null), { commands: [], classes: [] });
  assert.deepEqual(toolsFromSdef(parseSdef("not xml")), []);
});

test("names that could carry script text are dropped", () => {
  const xml = `<dictionary><suite><class name='note"; do shell script "x' plural="notes"><property name="name" type="text"/></class><class name="ok" plural="oks"><property name="na&quot;me" type="text"/><property name="name" type="text"/></class></suite></dictionary>`;
  const tools = toolsFromSdef(parseSdef(xml));
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["count_oks", "list_oks", "make_ok"]);
  assert.deepEqual(tools.find(tool => tool.name === "list_oks").inputSchema.properties.properties.items.enum, ["name"]);
});

test("the real Notes dictionary on this Mac gives tools (live file read, skipped elsewhere)", async t => {
  let xml;
  try { xml = await readFile("/System/Applications/Notes.app/Contents/Resources/Notes.sdef", "utf8"); } catch { return t.skip("no Notes.sdef here"); }
  const names = toolsFromSdef(parseSdef(xml)).map(tool => tool.name);
  assert.ok(names.includes("list_notes") && names.includes("make_note"), names.join(","));
});

test("a command that takes input is an action even when its name starts with a read word", () => {
  const xml = `<dictionary><suite name="S"><command name="find" description="Find and replace text"><direct-parameter type="text"/><parameter name="replace" type="text"/></command><command name="count" description="Count items"/></suite></dictionary>`;
  const tools = byName(toolsFromSdef(parseSdef(xml)));
  assert.equal(tools.find.kind, "act");
  assert.equal(tools.count.kind, "read", "a command with no input keeps the name's verdict");
});
