import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { findStrayLaunches, defaultChecks, runDoctor } from "../src/doctor.js";
import { collectLaunchFiles } from "../scripts/doctor-files.mjs";

const root = new URL("..", import.meta.url).pathname;

test("a launch of another app is flagged, our own app and plain words are not", () => {
  const found = findStrayLaunches([
    { path: "a.sh", text: 'adb -s "$s" shell am start -n com.instagram.android/.MainActivity\n' },
    { path: "b.sh", text: 'adb shell monkey -p com.zomato.android 1\n' },
    { path: "c.mjs", text: 'run("adb", ["shell", "cmd", "activity", "start", "com.x/.Y"])\n' },
    { path: "d.kt", text: "val i = packageManager.getLaunchIntentForPackage(pkg)\n" },
    { path: "foreign.sh", text: 'pkg=com.zomato.android\nadb shell am start -n $pkg/.Main\n' },
    { path: "ok.sh", text: 'adb shell am start -W -n local.personalagent.android/.MainActivity\n' },
    { path: "own.sh", text: 'pkg=local.personalagent.android\nadb shell am start -n $pkg/.MainActivity\n' },
    { path: "searching.sh", text: 'grep -rnE "am start|VIEW" src\n' },
    { path: "words.md", text: "the program started at 9 am and then monkey business\n" },
  ]);
  assert.deepEqual(found.map(item => item.path).sort(), ["a.sh", "b.sh", "c.mjs", "d.kt", "foreign.sh"]);
  assert.ok(found.every(item => Number.isInteger(item.line) && item.line >= 1));
});

test("the one allowed place that starts another app is AppLauncher", () => {
  assert.equal(findStrayLaunches([{ path: "mobile/android/app/src/main/kotlin/local/personalagent/android/LaunchGuard.kt", text: "start(pkg); packageManager.getLaunchIntentForPackage(pkg)" }]).length, 0);
});

test("the doctor reports a failing line naming the file when a new unguarded launch appears", async () => {
  const bad = [{ path: "scripts/new.sh", text: "adb shell am start -n com.swiggy.android/.Main\n" }];
  const report = await runDoctor({ checks: defaultChecks({ exec: async () => ({ code: 0, out: "" }), runnerBeatAt: () => Date.now(), launchFiles: async () => bad }) });
  const line = report.results.find(item => item.id === "no-stray-launch");
  assert.equal(line.ok, false);
  assert.match(line.message, /scripts\/new\.sh:1/);
  const clean = await runDoctor({ checks: defaultChecks({ exec: async () => ({ code: 0, out: "" }), runnerBeatAt: () => Date.now(), launchFiles: async () => [] }) });
  assert.equal(clean.results.find(item => item.id === "no-stray-launch").ok, true);
});

test("our own sources, scripts and runner scripts hold no launch of another app", async () => {
  const files = await collectLaunchFiles(root);
  assert.ok(files.length > 20, `scanned ${files.length} files`);
  assert.deepEqual(findStrayLaunches(files), []);
});
