import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNativeBridge, nativeDisplayUnavailable } from "../src/native.js";

test("native status keeps Speech Recognition separate and maps older bridge output to unknown", async t => {
  const directory = mkdtempSync(join(tmpdir(), "agent-native-status-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = join(directory, "native-fixture");
  const bridge = createNativeBridge(executable);
  for (const [speechRecognition, expected] of [["granted", "granted"], ["denied", "denied"], ["not-determined", "not-determined"],
    ["restricted", "restricted"], ["unknown", "unknown"], [undefined, "unknown"], [true, "unknown"]]) {
    const status = { schema: "personal-agent.native-status/v1", platform: "macos", capabilities: { menuBar: true },
      permissions: { accessibility: "unavailable", screenRecording: "granted", microphone: "denied", speechRecognition } };
    writeFileSync(executable, `#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = status ] || exit 1\nprintf '%s\\n' '${JSON.stringify(status)}'\n`, { mode: 0o700 });
    assert.deepEqual(await bridge.status(), {
      available: true,
      capabilities: { openDemoWindow: false, verifyDemoPasteboard: false, menuBar: true, displayAvailable: false },
      permissions: { accessibility: "unavailable", screenRecording: "granted", microphone: "denied", speechRecognition: expected },
    });
  }
  assert.deepEqual(await createNativeBridge().status(), { available: false });
});

test("native display reporting accepts only the bridge's fixed error", () => {
  assert.equal(nativeDisplayUnavailable({ code: 1, stderr: "No macOS display is available to the bridge.\n" }), true);
  assert.equal(nativeDisplayUnavailable({ code: 1, stderr: "No macOS display is available.\n" }), true);
  assert.equal(nativeDisplayUnavailable({ code: 1, stderr: "Unknown local output from an executable." }), false);
  assert.equal(nativeDisplayUnavailable({ code: "ENOENT", stderr: "No macOS display is available.\n" }), false);
  assert.equal(nativeDisplayUnavailable(undefined), false);
});
