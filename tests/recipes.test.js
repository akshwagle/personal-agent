import test from "node:test";
import assert from "node:assert/strict";
import { createRecipes } from "../src/recipes.js";

const fakeStore = () => { const data = {}; return { setting: (key, fallback) => data[key] ?? fallback, saveSetting: (key, value) => { data[key] = value; } }; };
const route = [{ tool: "search", slots: ["query"] }, { tool: "place_order", slots: ["item", "address"] }];

test("save then find a route per app and task; a route keeps slot names, never typed values", () => {
  const recipes = createRecipes(fakeStore());
  assert.equal(recipes.find("swiggy", "food"), null);
  assert.equal(recipes.save("swiggy", "food", route).ok, true);
  assert.deepEqual(recipes.find("swiggy", "food"), route);
  assert.equal(recipes.save("swiggy", "food", [{ tool: "place_order", slots: ["item"], args: { item: "Biryani" } }]).ok, false, "values are not saved");
  assert.equal(recipes.save("swiggy", "food", [{ tool: "rm -rf /", slots: [] }]).ok, false);
});

test("a shortcut is offered at the third use and not before", () => {
  const recipes = createRecipes(fakeStore());
  recipes.save("uber", "cab", [{ tool: "book_ride", slots: ["destination"] }]);
  assert.equal(recipes.use("uber", "cab"), 1);
  assert.equal(recipes.offerShortcut("uber", "cab"), false);
  recipes.use("uber", "cab");
  assert.equal(recipes.offerShortcut("uber", "cab"), false);
  assert.equal(recipes.use("uber", "cab"), 3);
  assert.equal(recipes.offerShortcut("uber", "cab"), true);
  recipes.acceptShortcut("uber", "cab");
  assert.equal(recipes.offerShortcut("uber", "cab"), false, "once accepted it is not offered again");
});
