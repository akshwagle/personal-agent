import test from "node:test";
import assert from "node:assert/strict";
import { deviceApps } from "../src/device-apps.js";

test("joins the Mac list and the apps each active phone chose to share", () => {
  const out = deviceApps({
    macNames: ["Safari", "Notes"],
    devices: [{ id: "p1" }, { id: "p2", revoked: true }, { id: "p3" }],
    phoneApps: { p1: { names: ["Swiggy", "Zomato"] }, p2: { names: ["OldApp"] }, p3: { names: ["Zomato", "Chrome"] } },
  });
  assert.deepEqual(out.mac.apps, ["Safari", "Notes"]);
  assert.deepEqual(out.phone.apps, ["Swiggy", "Zomato", "Chrome"]);
});
test("a phone that shared nothing and a bad shape give empty lists, never an error", () => {
  assert.deepEqual(deviceApps({ macNames: undefined, devices: [{ id: "p1" }], phoneApps: { p1: { names: "nope" } } }), { mac: { apps: [] }, phone: { apps: [] } });
  assert.deepEqual(deviceApps({}), { mac: { apps: [] }, phone: { apps: [] } });
});

test("attached apps are carried per device, and a device with none attached has no attached list", () => {
  const out = deviceApps({ macNames: ["Safari"], devices: [{ id: "p1" }], phoneApps: { p1: { names: ["Swiggy", "Zomato"] } },
    attached: [{ device: "phone", name: "Zomato" }, { device: "phone", name: "Gone" }] });
  assert.deepEqual(out.phone.attached, ["Zomato"]);
  assert.equal("attached" in out.mac, false);
});
