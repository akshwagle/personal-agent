import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMacInboxAlerts, createMacNotifier } from "../src/mac-notify.js";
import { createStore } from "../src/store.js";
import { createLocalStore, createNotifyLedger, noticeMessage } from "../public/mobile/local-store.js";

function fixture(muted = {}) {
  const calls = [];
  const values = { macPluginNotifications: muted };
  const settings = { setting: (name, fallback = null) => values[name] ?? fallback, saveSetting: (name, value) => { values[name] = value; } };
  const run = async (...call) => { calls.push(call); return { code: 0 }; };
  return { calls, values, settings, run, notifier: createMacNotifier({ run, settings }) };
}

test("a muted plugin sends nothing", async () => {
  const { calls, notifier } = fixture({ slack: false });
  assert.equal(await notifier.notify({ source: "slack", title: "A task completed." }), false);
  assert.deepEqual(calls, []);
});

test("titles cannot break out of the AppleScript string", async () => {
  const { calls, notifier } = fixture();
  const hostile = 'a" & (do shell script "id") \\" \n\r\t\u0000  ‮b\ud800';
  assert.equal(await notifier.notify({ source: "gmail", title: hostile }), true);
  const [command, [flag, script]] = calls[0];
  assert.equal(command, "osascript");
  assert.equal(flag, "-e");
  const body = /^display notification "([^"\\]*)" with title "Personal Agent"$/u.exec(script)?.[1];
  assert.equal(body, "a & (do shell script id) b");
  await notifier.notify({ source: "gmail", title: "\u{1f600}".repeat(200) });
  assert.equal([...calls[1][1][1].split('"')[1]].length, 120);
  assert.equal(await notifier.notify({ source: "gmail", title: ' "\\\n ' }), false);
  assert.equal(calls.length, 2);
});

test("unmuted sources notify once", async () => {
  const { calls, notifier } = fixture({ slack: false });
  assert.equal(await notifier.notify({ source: "chat", title: "A task completed." }), true);
  assert.equal(calls.length, 1);
  const failing = createMacNotifier({ run: async () => { throw new Error("no osascript"); }, settings: { setting: (_, fallback) => fallback } });
  assert.equal(await failing.notify({ source: "chat", title: "x" }), false);
});

test("each inbox item is announced at most once, also after a restart, and old items never", async t => {
  const directory = mkdtempSync(join(tmpdir(), "mac-alerts-"));
  const path = join(directory, "tasks.sqlite");
  let store = createStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const { calls, run } = fixture({ slack: false });
  const alerts = () => createMacInboxAlerts({ engagement: store.engagement, settings: store,
    notifier: createMacNotifier({ run, settings: store }) });
  const remind = title => { store.engagement.scheduleReminder({ title, at: Date.now() }); store.engagement.tick(); };
  const shown = () => calls.map(call => call[1][1].split('"')[1]);

  remind("Old one");
  await alerts().tick();
  assert.deepEqual(shown(), []);

  remind("Water the plants");
  const running = alerts();
  await running.tick();
  await running.tick();
  assert.deepEqual(shown(), ["Water the plants"]);

  store.close();
  store = createStore(path);
  await alerts().tick();
  assert.equal(calls.length, 1);

  for (let index = 1; index <= 8; index++) remind("Backlog " + index);
  await alerts().tick();
  assert.equal(calls.length, 4);
  await alerts().tick();
  assert.equal(calls.length, 4);

  store.saveSetting("macPluginNotifications", { system: false });
  remind("Muted");
  await alerts().tick();
  assert.equal(calls.length, 4);
});

test("one Mac notification for a digest that every paired device receives", async t => {
  const directory = mkdtempSync(join(tmpdir(), "mac-digest-"));
  let time = Date.UTC(2026, 11, 7, 8, 59);
  const store = createStore(join(directory, "tasks.sqlite"), () => time);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const { calls, run } = fixture({ slack: false });
  const alerts = createMacInboxAlerts({ engagement: store.engagement, settings: store,
    notifier: createMacNotifier({ run, settings: store }) });
  const schedule = (device, at) => store.engagement.digestSchedule(device, { daily: true, weekly: true, time: at, timeZone: "UTC" });
  schedule("first-phone", "09:00");
  schedule("second-phone", "09:00");
  schedule("late-phone", "10:00");
  await alerts.tick();

  time = Date.UTC(2026, 11, 7, 9, 0);
  assert.equal(store.engagement.tick().length, 4);
  await alerts.tick();
  assert.equal(calls.length, 1);

  time = Date.UTC(2026, 11, 7, 10, 0);
  assert.equal(store.engagement.tick().length, 2);
  await alerts.tick();
  assert.equal(calls.length, 1);

  time = Date.UTC(2026, 11, 8, 9, 0);
  store.engagement.tick();
  await alerts.tick();
  assert.equal(calls.length, 2);
});

function storage() {
  const map = new Map();
  return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), removeItem: key => map.delete(key),
    key: index => [...map.keys()][index] ?? null, get length() { return map.size; } };
}

test("the phone announces only items it has not seen, and nothing on the first sync", () => {
  const disk = storage();
  const ledger = () => createNotifyLedger({ storage: disk, deviceId: "device-1" });
  const ids = items => items.map(item => item.id);
  assert.deepEqual(ledger().fresh([{ id: "a" }, { id: "b" }]), []);
  assert.deepEqual(ids(ledger().fresh([{ id: "c" }, { id: "a" }])), ["c"]);
  assert.deepEqual(ledger().fresh([{ id: "c" }, { id: "a" }, { id: "b" }]), []);
  createLocalStore({ storage: disk, deviceId: "device-1" }).clear();
  assert.deepEqual(ledger().fresh([{ id: "c" }]), []);
  ledger().clear();
  assert.equal(disk.length, 0);
  assert.deepEqual(ledger().fresh([]), []);
  assert.deepEqual(ids(ledger().fresh([{ id: "d" }])), ["d"]);
  const full = createNotifyLedger({ storage: { ...storage(), setItem() { throw new Error("full"); } }, deviceId: "device-1" });
  assert.deepEqual(full.fresh([{ id: "e" }]), []);
  assert.deepEqual(full.fresh([{ id: "f" }]), []);
});

test("an item that waits for the owner says where to review it, and never offers to approve", async t => {
  const directory = mkdtempSync(join(tmpdir(), "mac-review-"));
  const store = createStore(join(directory, "tasks.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const { calls, run } = fixture();
  const alerts = createMacInboxAlerts({ engagement: store.engagement, settings: store, notifier: createMacNotifier({ run, settings: store }) });
  const { taskId } = store.enqueue({ source: "direct", title: "Fixture", input: { prompt: "Fixture" } });
  await alerts.tick();
  assert.ok(store.engagement.record({ kind: "completed", taskId, key: "one" }));
  assert.ok(store.engagement.record({ kind: "blocked", taskId, key: "two" }));
  await alerts.tick();
  const scripts = calls.map(call => call[1][1]);
  assert.equal(scripts.length, 2);
  assert.doesNotMatch(scripts[0], /subtitle/);
  assert.match(scripts[1], /^display notification "A task needs your attention\." with title "Personal Agent" subtitle "Review it in Personal Agent"$/);
  assert.doesNotMatch(scripts.join(), /Approve/i);
});

test("the phone notice carries a task to review only for items that wait for the owner", () => {
  const item = { id: "11111111-1111-4111-8111-111111111111", source: "chat", title: "Personal Agent", body: "A task needs your attention.",
    kind: "blocked", taskId: "22222222-2222-4222-8222-222222222222" };
  assert.deepEqual(noticeMessage(item), { id: item.id, action: "notify", source: "chat", title: item.body, review: item.taskId });
  assert.deepEqual(noticeMessage({ ...item, kind: "decision" }).review, item.taskId);
  for (const other of [{ kind: "completed" }, { kind: "reminder" }, { taskId: null }, { taskId: "x/../y" }]) {
    assert.equal("review" in noticeMessage({ ...item, ...other }), false, JSON.stringify(other));
  }
  assert.equal(noticeMessage({ ...item, body: " " }), null);
});
