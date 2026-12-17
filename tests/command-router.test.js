import test from "node:test";
import assert from "node:assert/strict";
import { routeCommand } from "../src/command-router.js";

const biryani = "search on all the food delivery apps for chicken biryani above 4.5 rating and then give me the best options list comparing all the options (i do not have any card)";
const devices = { mac: { apps: ["Safari", "Notes"] }, phone: { apps: ["Swiggy", "Zomato", "Chrome"] } };

test("unclear command asks first", () => {
  const out = routeCommand({ text: "order biryani", origin: "mac", devices });
  assert.equal(out.status, "clarify");
  assert.equal(out.questions.length, 2);
});
test("clear command shows a confirm line and does not run", () => {
  const out = routeCommand({ text: biryani, origin: "mac", devices });
  assert.equal(out.status, "confirm");
  assert.match(out.summary, /background/i);
});
test("runs only after confirmation, in the background on the Mac when the apps have websites", () => {
  const out = routeCommand({ text: biryani, origin: "mac", devices, confirmed: true });
  assert.equal(out.status, "run");
  assert.equal(out.device, "mac");
  assert.equal(out.via, "mcp");
  assert.equal(out.background, true);
  assert.deepEqual(out.endpoints, ["https://mcp.swiggy.com/food", "https://mcp-server.zomato.com/mcp"]);
  assert.deepEqual(out.fallback, { device: "mac", via: "web" }, "the website is the fallback when the service is not signed in");
  assert.equal(out.needsApproval, false);
});
test("an app without a website runs on the phone", () => {
  const out = routeCommand({ text: "search Rapido for a bike ride price", origin: "mac", devices: { mac: { apps: [] }, phone: { apps: ["Rapido"] } }, confirmed: true });
  assert.equal(out.device, "phone");
  assert.equal(out.via, "app");
  assert.equal(out.background, false);
});
test("web search goes to the Mac in the background", () => {
  const out = routeCommand({ text: "search the web for ESP32 drone flight controllers", origin: "phone", devices, confirmed: true });
  assert.equal(out.device, "mac");
  assert.equal(out.via, "web");
});
test("an app on neither device asks", () => {
  const out = routeCommand({ text: "compare prices on Swiggy and Foobar", origin: "mac", devices: { mac: { apps: [] }, phone: { apps: [] } }, confirmed: true });
  assert.equal(out.status, "ask");
});
test("food apps on neither device ask instead of guessing", () => {
  const out = routeCommand({ text: biryani, origin: "mac", devices: { mac: { apps: ["Safari"] }, phone: { apps: ["Chrome"] } }, confirmed: true });
  assert.equal(out.status, "ask");
});
test("same app on both devices: the origin wins", () => {
  const both = { mac: { apps: ["Rapido"] }, phone: { apps: ["Rapido"] } };
  assert.equal(routeCommand({ text: "search Rapido for a bike ride price", origin: "mac", devices: both, confirmed: true }).device, "mac");
  assert.equal(routeCommand({ text: "search Rapido for a bike ride price", origin: "phone", devices: both, confirmed: true }).device, "phone");
});
test("unattended runs skip questions and say which reading they took", () => {
  const out = routeCommand({ text: "order biryani", origin: "phone", devices, unattended: true });
  assert.equal(out.status, "run");
  assert.match(out.reading, /assumed/i);
});
test("an order needs exact approval", () => {
  const out = routeCommand({ text: "order biryani on Swiggy near HSR", origin: "phone", devices, confirmed: true });
  assert.equal(out.needsApproval, true);
});

test("when apps are attached, only attached apps are used", () => {
  const attached = { mac: { apps: ["Safari"] }, phone: { apps: ["Swiggy", "Zomato"], attached: ["Zomato"] } };
  const out = routeCommand({ text: biryani, origin: "mac", devices: attached, confirmed: true });
  assert.equal(out.status, "run");
  assert.deepEqual(out.apps, ["Zomato"]);
});
test("an installed app that is not attached asks the owner to attach it", () => {
  const out = routeCommand({ text: biryani, origin: "mac", devices: { mac: { apps: [] }, phone: { apps: ["Swiggy"], attached: ["Chrome"] } }, confirmed: true });
  assert.equal(out.status, "ask");
  assert.match(out.question, /attach/i);
});
