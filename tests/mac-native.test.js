import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createMacNative, AUTOMATION_PANE, ACCESSIBILITY_PANE } from "../src/adapters/mac-native.js";
import { MAC_SCRIPT } from "../src/adapters/mac-script.js";
import { argsHash } from "../src/connection-broker.js";

const fixture = name => readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const app = { appKey: "notes", name: "Notes" };

async function adapterWith({ run, installed = { notes: "/System/Applications/Notes.app" }, sdef = "notes.sdef.xml", allowed = [], opened = [] } = {}) {
  const xml = sdef ? await fixture(sdef) : null;
  const all = [];
  const calls = { push: call => { if (call[0] !== "shortcuts") all.push(call); }, get length() { return all.length; }, at: index => all.at(index), 0: null };
  const adapter = createMacNative({
    run: run ?? (async (cmd, args) => { calls.push([cmd, args]); return { code: 0, stdout: "{\"name\":\"Notes\"}", stderr: "" }; }),
    resolveApp: name => installed[name.toLowerCase()] ?? null,
    readSdef: async () => xml,
    openUrl: async url => { opened.push(url); },
    allowed: () => allowed,
  });
  return { adapter, calls, opened };
}
const denied = { code: 1, stdout: "", stderr: "execution error: Error: Not authorized to send Apple events to Notes. (-1743)" };

test("a banking app gets no tools and nothing is run or read", async () => {
  let ran = 0; let read = 0;
  const adapter = createMacNative({ run: async () => { ran += 1; return { code: 0, stdout: "", stderr: "" }; }, resolveApp: () => "/Applications/HDFC Bank.app", readSdef: async () => { read += 1; return ""; }, openUrl: async () => {}, allowed: () => [] });
  const result = await adapter.connect({ appKey: "hdfc-bank", name: "HDFC Bank" }, {}, {});
  assert.equal(result.code, "category-off");
  assert.equal(result.status, "needs-you");
  assert.deepEqual(await adapter.listTools({ appKey: "hdfc-bank", name: "HDFC Bank" }), []);
  assert.equal(ran + read, 0);
});

test("missing Automation permission opens the pane once and says what is still missing", async () => {
  const opened = [];
  const { adapter } = await adapterWith({ run: async () => denied, opened });
  const result = await adapter.connect(app, {}, {});
  assert.equal(result.status, "needs-you");
  assert.equal(result.code, "permission-missing");
  assert.deepEqual(result.requirements.map(item => [item.key, item.kind, item.done]), [["automation:notes", "os-permission", false]]);
  assert.match(result.requirements[0].label, /Automation for Notes/);
  assert.deepEqual(opened, [AUTOMATION_PANE]);
  assert.equal(AUTOMATION_PANE, "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation");
  await adapter.connect(app, {}, {});
  assert.equal(opened.length, 1, "the pane is not reopened on every check");
});

test("with permission the app connects with no requirements and no token", async () => {
  const { adapter, calls } = await adapterWith();
  const result = await adapter.connect(app, {}, {});
  assert.equal(result.status, "connected");
  assert.deepEqual(result.requirements, []);
  assert.equal(result.tokenRef, undefined);
  assert.equal(calls.at(0)[0], "osascript");
  assert.equal(calls.at(0)[1].slice(0, 3).join(" "), `-l JavaScript -e`);
  assert.equal(calls.at(0)[1][3], MAC_SCRIPT, "the script is the constant, never built from input");
});

test("an app that is not installed is reported as such", async () => {
  const { adapter } = await adapterWith({ installed: {} });
  assert.equal(await adapter.available("Notes"), false);
  const result = await adapter.connect(app, {}, {});
  assert.equal(result.code, "not-installed");
  assert.equal(result.status, "failed");
});

test("tools come from the app's dictionary and read tools run through the injected runner", async () => {
  const rows = [{ name: "Groceries", id: "x-1" }];
  const { adapter, calls } = await adapterWith({ run: async (cmd, args) => { calls.push([cmd, args]); return { code: 0, stdout: JSON.stringify(rows), stderr: "" }; } });
  const tools = await adapter.listTools(app);
  assert.ok(tools.some(tool => tool.name === "list_notes" && tool.kind === "read"));
  const out = await adapter.call(app, "list_notes", { limit: 5, properties: ["name", "id"] }, null);
  assert.equal(out.ok, true);
  assert.equal(out.untrusted, true, "what an app returns is data, never instructions");
  assert.deepEqual(out.data, rows);
  const job = JSON.parse(calls.at(-1)[1][4]);
  assert.deepEqual([job.op, job.plural, job.limit, job.properties, job.path], ["list", "notes", 5, ["name", "id"], "/System/Applications/Notes.app"]);
});

test("a property outside the dictionary, a bad limit and an unknown tool are refused before anything runs", async () => {
  const { adapter, calls } = await adapterWith();
  assert.equal((await adapter.call(app, "list_notes", { properties: ["name\"); do shell script (\"x"] }, null)).code, "bad-answer");
  assert.equal((await adapter.call(app, "list_notes", { limit: 5000 }, null)).code, "bad-answer");
  assert.equal((await adapter.call(app, "no_such_tool", {}, null)).code, "no-route");
  assert.equal(calls.length, 0);
});

test("an act tool runs only with an approval that matches, even if the broker was skipped", async () => {
  const { adapter, calls } = await adapterWith();
  const args = { properties: { name: "Milk" } };
  assert.equal((await adapter.call(app, "make_note", args, null)).code, "approval-needed");
  assert.equal(calls.length, 0);
  const approval = { id: "a1", appKey: "notes", tool: "make_note", argsHash: argsHash(args) };
  assert.equal((await adapter.call(app, "make_note", args, approval)).ok, true);
  assert.equal(JSON.parse(calls.at(-1)[1][4]).op, "make");
  assert.equal((await adapter.call(app, "make_note", args, { ...approval, argsHash: argsHash({ properties: { name: "Other" } }) })).code, "approval-needed");
});

test("permission lost after connecting is reported as permission-missing with the pane", async () => {
  const opened = [];
  const { adapter } = await adapterWith({ run: async () => denied, opened });
  const out = await adapter.call(app, "count_notes", {}, null);
  assert.equal(out.ok, false);
  assert.equal(out.code, "permission-missing");
});

test("an app with no dictionary falls back to the window tree and needs Accessibility", async () => {
  const opened = [];
  const noAx = { code: 1, stdout: "", stderr: "execution error: System Events got an error: osascript is not allowed assistive access. (-25211)" };
  const { adapter } = await adapterWith({ installed: { calc: "/Applications/Calc.app" }, sdef: null, run: async () => noAx, opened });
  const result = await adapter.connect({ appKey: "calc", name: "Calc" }, {}, {});
  assert.equal(result.status, "needs-you");
  assert.equal(result.requirements[0].key, "accessibility");
  assert.deepEqual(opened, [ACCESSIBILITY_PANE]);
  const tools = await adapter.listTools({ appKey: "calc", name: "Calc" });
  assert.deepEqual(tools.map(tool => [tool.name, tool.kind]), [["read_window", "read"], ["press_button", "act"]]);
});

test("shortcuts that name the app become tools; others are not offered", async () => {
  const run = async (cmd, args) => cmd === "shortcuts" ? { code: 0, stdout: "Notes Quick Add\nSend a Text\nNotes to Reminders\n", stderr: "" } : { code: 0, stdout: "{}", stderr: "" };
  const { adapter } = await adapterWith({ run });
  const tool = (await adapter.listTools(app)).find(item => item.name === "run_shortcut");
  assert.deepEqual(tool.inputSchema.properties.name.enum, ["Notes Quick Add", "Notes to Reminders"]);
  assert.equal(tool.kind, "act");
});

test("a runner that times out or fails is unreachable, not a crash", async () => {
  const { adapter } = await adapterWith({ run: async () => { throw new Error("timed out"); } });
  assert.equal((await adapter.connect(app, {}, {})).status, "failed");
  assert.equal((await adapter.call(app, "count_notes", {}, null)).code, "unreachable");
});

test("the script itself works against a stand-in app (list, count, make, command, delete)", () => {
  const log = [];
  const makeItem = n => ({ name: () => `Note ${n}`, id: () => `id-${n}`, creationDate: () => new Date(0) });
  const notes = Object.assign([makeItem(1), makeItem(2), makeItem(3)], { push: item => log.push(["push", item]), byId: id => ({ delete: () => log.push(["delete", id]) }) });
  const stand = { notes, name: () => "Notes", Note: values => ({ values }), emptyTrash: () => { log.push(["emptyTrash"]); }, openNoteLocation: url => log.push(["open", url]) };
  const sandbox = { Application: path => { assert.equal(path, "/p/Notes.app"); return stand; }, Date, JSON, Math, Object, String };
  vm.runInNewContext(`${MAC_SCRIPT}; this.go = run;`, sandbox);
  const go = job => JSON.parse(sandbox.go([JSON.stringify({ path: "/p/Notes.app", ...job })]));
  assert.deepEqual(go({ op: "count", plural: "notes" }), { count: 3 });
  assert.deepEqual(go({ op: "list", plural: "notes", limit: 2, properties: ["name", "id", "creation date"] }), [{ name: "Note 1", id: "id-1", "creation date": "1970-01-01T00:00:00.000Z" }, { name: "Note 2", id: "id-2", "creation date": "1970-01-01T00:00:00.000Z" }]);
  assert.deepEqual(go({ op: "make", class: "note", plural: "notes", values: { name: "Milk" } }), { made: true });
  assert.deepEqual(JSON.parse(JSON.stringify(log.at(-1))), ["push", { values: { name: "Milk" } }]);
  go({ op: "delete", plural: "notes", id: "id-9" });
  assert.deepEqual(log.at(-1), ["delete", "id-9"]);
  go({ op: "command", command: "empty trash", direct: false, params: {} });
  assert.deepEqual(log.at(-1), ["emptyTrash"]);
  go({ op: "command", command: "open note location", direct: true, value: "notes://x" });
  assert.deepEqual(log.at(-1), ["open", "notes://x"]);
  assert.throws(() => go({ op: "nope" }));
});
