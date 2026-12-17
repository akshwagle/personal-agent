import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";

const [executable, mode, ...extra] = process.argv.slice(2);
assert.ok(executable && isAbsolute(executable) && !extra.length && [undefined, "--window", "--pasteboard"].includes(mode),
  "Use node native/verify.mjs /absolute/app/executable [--window|--pasteboard].");

function invoke(...args) {
  return execFileSync(executable, args, { encoding: "utf8", maxBuffer: 4096, timeout: 12_000, stdio: ["ignore", "pipe", "pipe"] });
}

const status = JSON.parse(invoke("status"));
assert.equal(status.schema, "personal-agent.native-status/v1");
assert.equal(status.platform, "macos");
assert.equal(status.capabilities.openDemoWindow, true);
assert.equal(status.capabilities.verifyDemoPasteboard, true);
assert.equal(status.capabilities.menuBar, true);
assert.equal(typeof status.capabilities.displayAvailable, "boolean");
assert.ok(["granted", "unavailable"].includes(status.permissions.accessibility));
assert.ok(["granted", "unavailable"].includes(status.permissions.screenRecording));
assert.ok(["granted", "denied", "not-determined", "restricted", "unknown"].includes(status.permissions.microphone));
assert.ok(["granted", "denied", "not-determined", "restricted", "unknown"].includes(status.permissions.speechRecognition));
assert.throws(() => invoke("status", "extra"), error => error.status === 1 && error.stdout === "");
console.log("Native status, including Speech Recognition, and input rejection verified.");

if (mode === "--window") {
  const receipt = JSON.parse(invoke("open-demo-window"));
  assert.equal(receipt.action, "open-demo-window");
  assert.equal(receipt.title, "Personal Agent Demo");
  assert.ok(Number.isSafeInteger(receipt.windowNumber) && receipt.windowNumber > 0);
  assert.equal(receipt.verified, true);
  console.log("AppKit verified the live demo window.");
}

if (mode === "--pasteboard") {
  const receipt = JSON.parse(invoke("verify-demo-pasteboard"));
  assert.deepEqual(receipt, { action: "verify-demo-pasteboard", scope: "private-pasteboard", verified: true });
  console.log("AppKit verified a live write and read on the private demo pasteboard.");
}
