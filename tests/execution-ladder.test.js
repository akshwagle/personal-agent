import test from "node:test";
import assert from "node:assert/strict";
import { chooseMethods, mcpFor, siteFor } from "../src/execution-ladder.js";

test("food apps with websites run in the background on the Mac first, then the phone", () => {
  const ladder = chooseMethods({ apps: ["Swiggy", "Eatsure"] });
  assert.deepEqual(ladder.map(step => step.method), ["web", "intent", "screen"]);
  assert.equal(ladder[0].background, true);
  assert.deepEqual(ladder[0].sites, ["https://www.swiggy.com", "https://www.eatsure.com"]);
  assert.equal(ladder[1].background, false);
});
test("an approved connector beats everything", () => {
  assert.equal(chooseMethods({ apps: ["Gmail"], connectors: ["Gmail"] })[0].method, "connector");
});
test("an app without a website skips the web step; with no Mac only the phone is left", () => {
  assert.deepEqual(chooseMethods({ apps: ["Rapido"] }).map(step => step.method), ["intent", "screen"]);
  assert.deepEqual(chooseMethods({ apps: ["Swiggy"], macAvailable: false }).map(step => step.method), ["intent", "screen"]);
  assert.deepEqual(chooseMethods({ apps: [] }), []);
  assert.equal(siteFor("nothing"), undefined);
});

test("Swiggy has an official agent service, which beats its website; a mix with an app that lacks one falls back to websites", () => {
  assert.equal(mcpFor("Swiggy"), "https://mcp.swiggy.com/food");
  assert.equal(mcpFor("Instamart"), "https://mcp.swiggy.com/im");
  const alone = chooseMethods({ apps: ["Swiggy"] });
  assert.deepEqual(alone.map(step => step.method), ["mcp", "web", "intent", "screen"]);
  assert.equal(alone[0].background, true);
  assert.deepEqual(alone[0].endpoints, ["https://mcp.swiggy.com/food"]);
  assert.deepEqual(chooseMethods({ apps: ["Swiggy", "Zomato"] }).map(step => step.method), ["mcp", "web", "intent", "screen"]);
  assert.deepEqual(chooseMethods({ apps: ["Swiggy", "Eatsure"] }).map(step => step.method), ["web", "intent", "screen"], "one app without an official service keeps the website route");
  assert.equal(mcpFor("Zomato"), "https://mcp-server.zomato.com/mcp");
});
