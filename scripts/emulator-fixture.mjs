// Drives the phone adapter against a real emulator with the debug build of the phone app and the fixture shop installed.
// The Mac side is the real broker and the real android-native adapter; only the channel to the phone is adb (debug builds only).
// Prints one PASS or FAIL line per step. Usage: node scripts/emulator-fixture.mjs [serial]
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { createAndroidNative } from "../src/adapters/android-native.js";
import { argsHash, createBroker } from "../src/connection-broker.js";
import { createConnectionStore } from "../src/connection-store.js";

const run = promisify(execFile);
const adb = process.env.ADB ?? `${process.env.HOME}/Library/Android/sdk/platform-tools/adb`;
const serial = process.argv[2] ?? "emulator-5554";
if (!serial.startsWith("emulator-")) { console.error("This script only drives an emulator."); process.exit(2); }

async function send(message) {
  const json = JSON.stringify(message).replaceAll("'", "'\\''");
  const { stdout } = await run(adb, ["-s", serial, "shell", `am broadcast -a local.personalagent.android.DEBUG_JOB -p local.personalagent.android --es job '${json}'`], { timeout: 30_000 });
  const data = /data="(.*)"\s*$/m.exec(stdout)?.[1];
  if (!data) throw new Error("the phone did not answer");
  return JSON.parse(data);
}
const shell = command => run(adb, ["-s", serial, "shell", command], { timeout: 15_000 });

let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed += 1; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`); };
const approvalFor = (appKey, tool, args) => ({ id: `a-${tool}`, appKey, tool, argsHash: argsHash(args) });

const store = createConnectionStore(new DatabaseSync(":memory:"));
const broker = createBroker({ store, device: "mac", adapters: [createAndroidNative({ send, phoneApps: () => ["Fixture Shop"], allowed: () => [] })] });
const KEY = "fixture-shop";
const COMMAND = "cmd-emulator-fixture-1";

// Start from a closed fixture shop so the cart is empty. This stops the app; it never starts one.
await shell("am force-stop local.personalagent.fixtureshop");
const begun = await broker.begin({ name: "Fixture Shop" });
check("connect from the phone path", begun.status === "connected", `status ${begun.status}${begun.code ? ", " + begun.code : ""}`);
if (begun.status !== "connected") { console.log("FAILED the app did not connect, so the later steps were not run"); process.exit(1); }
const record = broker.records().find(item => item.appKey === KEY);
check("the Mac shows the record, home phone, adapter android-native, no token", record?.device === "phone" && record.adapter === "android-native" && record.status === "connected" && record.tokenRef === null, JSON.stringify({ id: record?.id, status: record?.status }));

const tools = await broker.tools(KEY);
const names = tools.map(tool => tool.name);
check("tools discovered on the phone", ["read_screen", "tap", "open_app"].every(name => names.includes(name)), names.join(","));

const refusedOpen = await broker.call(KEY, "open_app", {}, null);
check("opening the app without a command id is refused", refusedOpen.code === "no-command", refusedOpen.message);
const opened = await broker.call(KEY, "open_app", {}, null, { commandId: COMMAND });
check("opening the app with the command id works", opened.ok === true);
await new Promise(resolve => setTimeout(resolve, 2500));

const read = await broker.call(KEY, "read_screen", {}, null);
check("read tool returns the screen text", read.ok === true && /Fixture shop/.test(read.data) && /Cart: 0/.test(read.data), JSON.stringify(read.data));
check("what the app showed is marked untrusted", read.untrusted === true);

const args = { label: "Add to cart" };
const askFirst = await broker.call(KEY, "tap", args, null);
check("act tool without approval is refused", askFirst.code === "approval-needed");
const tapped = await broker.call(KEY, "tap", args, approvalFor(KEY, "tap", args));
check("act tool with the matching approval runs", tapped.ok === true, JSON.stringify(tapped));
await new Promise(resolve => setTimeout(resolve, 800));
const after = await broker.call(KEY, "read_screen", {}, null);
check("the app changed (cart is 1)", after.ok === true && /Cart: 1/.test(after.data), JSON.stringify(after.data));
const wrong = await broker.call(KEY, "tap", args, approvalFor(KEY, "tap", { label: "Place order" }));
check("an approval for different arguments is refused", wrong.code === "approval-needed");

await shell("input keyevent KEYCODE_HOME");
await new Promise(resolve => setTimeout(resolve, 1500));
const away = await broker.call(KEY, "tap", args, approvalFor(KEY, "tap", args));
check("a tap is refused when another app is in front", away.ok === false, JSON.stringify(away));
const readAway = await broker.call(KEY, "read_screen", {}, null);
check("reading is refused when the app is not in front", readAway.ok === false);

await broker.revoke(KEY);
const gone = await broker.call(KEY, "read_screen", {}, null);
check("after revoke the app is no longer reachable", gone.code === "not-connected");
const detached = await send({ op: "tools", app: "Fixture Shop" });
check("the phone dropped the attachment", detached.ok === false);

console.log(failed === 0 ? "ALL PASS emulator fixture" : `FAILED ${failed} step(s)`);
process.exit(failed === 0 ? 0 : 1);
