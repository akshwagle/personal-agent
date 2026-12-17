import test from "node:test";
import assert from "node:assert/strict";
import { createMacInboxAlerts } from "../src/mac-notify.js";

function fixture(items) {
  const saved = new Map([["macNotifyCursor", 1]]);
  const shown = [];
  const spoken = [];
  const alerts = createMacInboxAlerts({
    engagement: { alerts: () => ({ cursor: 9, items }) },
    settings: { setting: (name, fallback) => saved.get(name) ?? fallback, saveSetting: (name, value) => saved.set(name, value) },
    notifier: { notify: async item => { shown.push(item.title); return true; } },
    speaker: { speak: async text => { spoken.push(text); return true; } },
    speakSources: ["chat"],
  });
  return { alerts, shown, spoken };
}

test("a finished chat task is shown and spoken", async () => {
  const { alerts, shown, spoken } = fixture([{ source: "chat", title: "A task completed." }]);
  await alerts.tick();
  assert.deepEqual(shown, ["A task completed."]);
  assert.deepEqual(spoken, ["A task completed."]);
});
test("mail and other sources are shown but never spoken", async () => {
  const { alerts, shown, spoken } = fixture([{ source: "gmail", title: "New mail from Dana" }]);
  await alerts.tick();
  assert.equal(shown.length, 1);
  assert.deepEqual(spoken, []);
});
test("a muted source is neither shown nor spoken, and without a speaker nothing breaks", async () => {
  const saved = new Map([["macNotifyCursor", 1], ["macPluginNotifications", { chat: false }]]);
  const spoken = [];
  const withSpeaker = createMacInboxAlerts({ engagement: { alerts: () => ({ cursor: 9, items: [{ source: "chat", title: "A task completed." }] }) },
    settings: { setting: (n, f) => saved.get(n) ?? f, saveSetting: (n, v) => saved.set(n, v) },
    notifier: { notify: async () => true }, speaker: { speak: async t => { spoken.push(t); } }, speakSources: ["chat"] });
  await withSpeaker.tick();
  assert.deepEqual(spoken, []);
  const noSpeaker = fixture([{ source: "chat", title: "A task completed." }]);
  noSpeaker.alerts = createMacInboxAlerts({ engagement: { alerts: () => ({ cursor: 9, items: [{ source: "chat", title: "x" }] }) },
    settings: { setting: (n, f) => f, saveSetting() {} }, notifier: { notify: async () => true } });
  await noSpeaker.alerts.tick();
});
