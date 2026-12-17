import test from "node:test";
import assert from "node:assert/strict";
import { currentAttributes, drawerItems, drawerModel, searchRows } from "../public/shared/drawer.js";

const closed = { open: false, current: "new-command", focus: null };

test("drawer items are listed in the agreed order", () => {
  assert.deepEqual(drawerItems.map(item => item.label), ["New command", "Tasks", "Inbox", "Plugins", "Settings"]);
});

test("opening moves focus target to the first item", () => {
  assert.deepEqual(drawerModel(closed, { type: "open" }), { open: true, current: "new-command", focus: "new-command" });
});

test("escape closes and returns focus to the menu button", () => {
  const open = drawerModel(closed, { type: "open" });
  for (const type of ["escape", "close"]) {
    assert.deepEqual(drawerModel(open, { type }), { open: false, current: "new-command", focus: "menu-button" });
  }
  assert.deepEqual(drawerModel(open, { type: "select", id: "inbox" }), { open: false, current: "inbox", focus: "menu-button" });
});

test("current item is marked with aria-current=page", () => {
  const state = drawerModel(closed, { type: "select", id: "tasks" });
  assert.deepEqual(currentAttributes(state, "tasks"), { "aria-current": "page" });
  assert.deepEqual(currentAttributes(state, "inbox"), {});
});

test("search matches every word in a title, in any case, and shows nothing for an empty field", () => {
  const rows = [{ title: "Water the Plants", href: "/a" }, { title: "Weekly plan", href: "/b" }, { title: "Plant order", href: "/c" }];
  assert.deepEqual(searchRows(rows, "plant").map(row => row.href), ["/a", "/c"]);
  assert.deepEqual(searchRows(rows, "  PLANTS water ").map(row => row.href), ["/a"]);
  assert.deepEqual(searchRows(rows, "   "), []);
  assert.deepEqual(searchRows(rows, "zzz"), []);
  assert.equal(searchRows(Array.from({ length: 50 }, () => rows[0]), "water").length, 20);
});
