import assert from "node:assert/strict";
import test from "node:test";
import { appStates, classifyApp } from "../src/app-states.js";

test("sorts apps into categories by what they are", () => {
  const cases = { "HDFC Bank": "banking", PhonePe: "payments", "1Password": "password-manager", "System Settings": "system-settings", Messages: "messaging",
    WhatsApp: "messaging", Safari: "browser", Xcode: "developer", Pages: "other", "Coinbase Wallet": "crypto-wallet" };
  for (const [name, category] of Object.entries(cases)) assert.equal(classifyApp(name).category, category, name);
});

test("lists every app, with sensitive ones waiting for the owner to allow them", () => {
  const apps = appStates({ names: ["Messages", "HDFC Bank", "Safari"], allowed: [] });
  const by = Object.fromEntries(apps.map(app => [app.name, app]));
  assert.equal(by.Messages.state, "ready");
  assert.equal(by["HDFC Bank"].state, "allow-first");
  assert.equal(by["HDFC Bank"].moneyAlwaysAsks, true);
  assert.equal(apps.length, 3);
  const allowed = appStates({ names: ["HDFC Bank"], allowed: ["banking"] })[0];
  assert.equal(allowed.state, "ready");
  assert.equal(allowed.moneyAlwaysAsks, true);
});

test("phone money, wallet, credential and settings apps wait for the owner even without a bank or wallet word in the name", () => {
  const names = ["AU 0101", "MobiKwik", "slice", "FamApp", "Wallet", "Samsung Pass", "Secure Folder", "Settings", "Digilocker", "Aadhaar", "Yoti ID", "Amazon Pay", "YONO SBI", "GPay"];
  for (const row of appStates({ names, allowed: [] })) assert.equal(row.state, "allow-first", row.name);
  const by = Object.fromEntries(appStates({ names, allowed: [] }).map(row => [row.name, row]));
  for (const name of ["AU 0101", "MobiKwik", "slice", "FamApp", "Wallet", "Amazon Pay"]) assert.equal(by[name].moneyAlwaysAsks, true, name);
  for (const name of ["Swiggy", "Zomato", "Amazon", "Blinkit", "Calculator", "Clock", "Maps", "Camera", "Settings Helper Demo"]) assert.equal(appStates({ names: [name], allowed: [] })[0].state, "ready", name);
});
