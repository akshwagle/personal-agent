import test from "node:test";
import { pluginCapabilities } from "../public/shared/plugins-view.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { phoneRows, pluginCatalog, pluginView, withNotify } from "../src/plugins.js";

const rows = [{ id: "gmail", state: "connected" }, { id: "calendar", state: "setup" }, { id: "slack", state: "connected" }, { id: "slack", state: "attention" }];

test("the catalog is the five services the agent can work with", () => {
  assert.deepEqual(pluginCatalog.map(item => item.id), ["gmail", "calendar", "drive", "slack", "github"]);
});

test("a plugin is connected when any of its rows is linked, and notification flags come from the given map", () => {
  const view = pluginView(rows, { gmail: true, slack: false });
  const byId = Object.fromEntries(view.map(item => [item.id, item]));
  assert.equal(byId.gmail.connected, true);
  assert.equal(byId.slack.connected, true, "One linked Slack workspace is enough.");
  assert.equal(byId.calendar.connected, false);
  assert.equal(byId.drive.connected, false);
  assert.equal(byId.gmail.notify, true);
  assert.equal(byId.slack.notify, false);
  assert.equal(byId.calendar.notify, true, "Notifications default to on.");
  assert.ok(view.every(item => typeof item.label === "string" && typeof item.about === "string"));
});

test("withNotify changes one known plugin and rejects anything else", () => {
  assert.deepEqual(withNotify({}, "gmail", false), { gmail: false });
  assert.deepEqual(withNotify({ gmail: false }, "slack", true), { gmail: false, slack: true });
  assert.equal(withNotify({}, "instagram", true), null);
  assert.equal(withNotify({}, "gmail", "yes"), null);
});

test("every catalog entry has a logo path that exists on disk", () => {
  for (const { id, logo } of pluginCatalog) {
    assert.equal(logo, `/assets/plugins/${id}.svg`);
    const file = new URL("../public" + logo, import.meta.url);
    assert.ok(existsSync(file), logo);
    // Static pictures only: nothing that runs or loads from elsewhere.
    const svg = readFileSync(file, "utf8").replaceAll("http://www.w3.org/2000/svg", "");
    assert.doesNotMatch(svg, /<script|<foreignObject|<image|\son\w+=|href=|url\(|@import|https?:/i, logo);
  }
  assert.ok(existsSync(new URL("../public/assets/plugins/NOTICE.md", import.meta.url)));
});

test("a linked plugin names its account and the Terminal commands that disconnect it", () => {
  const byId = Object.fromEntries(pluginView([
    { id: "gmail", state: "connected" }, { id: "gmail", state: "connected", readSource: "mcp" }, { id: "drive", state: "attention" },
    { id: "slack", state: "connected", target: "first-workspace" }, { id: "slack", state: "connected", target: "second-workspace" },
    { id: "github", state: "connected", target: "fixture-owner repositories", bindingId: "never-sent" },
  ]).map(item => [item.id, item]));
  assert.equal(byId.gmail.account, null);
  assert.deepEqual(byId.gmail.disconnect, ["npm run google:account -- gmail disconnect", "npm run gmail:mcp-read-account -- disconnect"]);
  assert.equal(byId.slack.account, "first-workspace, second-workspace");
  assert.deepEqual(byId.slack.disconnect, ["npm run slack:account -- disconnect"]);
  assert.deepEqual(byId.github.disconnect, ["npm run github:account -- disconnect"]);
  assert.deepEqual([byId.drive.account, byId.drive.disconnect], [null, []]);
  assert.ok(!JSON.stringify(byId).includes("never-sent"));
});

test("a phone is told only the Slack workspace or GitHub owner, and how many links one command removes one at a time", () => {
  const rows = [{ id: "slack", state: "connected", target: "first-workspace / #private-channel" },
    { id: "slack", state: "connected", target: "first-workspace / #second-channel" },
    { id: "github", state: "connected", target: "fixture-owner/private-repo" }];
  const byId = Object.fromEntries(pluginView(phoneRows(rows)).map(item => [item.id, item]));
  assert.deepEqual([byId.slack.account, byId.slack.links], ["first-workspace", 2]);
  assert.deepEqual([byId.github.account, byId.github.links], ["fixture-owner", 1]);
  assert.doesNotMatch(JSON.stringify(byId), /private-channel|second-channel|private-repo/);
  assert.equal(rows[2].target, "fixture-owner/private-repo", "the Mac's own rows are unchanged");
});

test("read links never enable writes and phones only show the exact operations exposed by their device grants", () => {
  const slack = { id: "slack", connected: true };
  const desktop = pluginCapabilities(slack, { destinations: [{ channelPost: true }] });
  assert.deepEqual(desktop.map(row => row.status), ["Scoped access", "Ready for exact review", "Ready for exact review", "Link write access"]);
  const phone = pluginCapabilities(slack, { destinations: [{ dm: true }] }, { phone: true });
  assert.deepEqual(phone.map(row => row.status), ["Enable on Mac", "Enable on Mac", "Enable on Mac", "Ready for exact review"]);
  assert.equal(pluginCapabilities(slack, {}, { phone: true, slackRead: true })[0].status, "Scoped access");
  const drive = pluginCapabilities({ id: "drive", connected: true }, { drive: { status: "connected" } }, { phone: true });
  assert.deepEqual(drive.map(row => row.status), ["Use the Mac app", "Ready for exact review", "Enable on Mac", "Enable on Mac", "Enable on Mac"]);
  assert.equal(pluginCapabilities({ id: "github", connected: true }, {}, { phone: true }).length, 2);
  assert.doesNotMatch(JSON.stringify(phone), /bindingId|workspaceLabel|recipient/i);
});
