import test from "node:test";
import assert from "node:assert/strict";
import { attachApp, attachInto } from "../src/app-plugins.js";

test("a banking app waits until its category is allowed", () => {
  assert.equal(attachApp({ device: "phone", name: "HDFC Bank" }).state, "allow-first");
  assert.equal(attachApp({ device: "phone", name: "HDFC Bank", allowed: ["banking"] }).state, "ready");
});
test("an ordinary app is ready at once", () => {
  assert.equal(attachApp({ device: "phone", name: "Swiggy" }).state, "ready");
});
test("a payments app always asks before moving money", () => {
  const entry = attachApp({ device: "phone", name: "PhonePe", allowed: ["payments"] });
  assert.equal(entry.moneyAlwaysAsks, true);
});
test("attaching twice keeps one entry per device and app", () => {
  const entry = attachApp({ device: "phone", name: "Swiggy" });
  const list = attachInto(attachInto([], entry), entry);
  assert.equal(list.length, 1);
  assert.equal(entry.id, "phone:swiggy");
});
test("the same app on two devices is two plugins", () => {
  const list = attachInto(attachInto([], attachApp({ device: "mac", name: "Zomato" })), attachApp({ device: "phone", name: "Zomato" }));
  assert.equal(list.length, 2);
});
