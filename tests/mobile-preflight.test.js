import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { adbCounts, apkFirebaseResources, linkReport, readAdbDevices } from "../scripts/mobile-preflight.mjs";

test("the ADB report counts conventional emulators and devices without returning identifiers", () => {
  const rows = ["List of devices attached", "physical-one\tunauthorized", "physical-two\tdevice model:Fixture",
    "emulator-5554\tdevice", "emulator-5556\toffline", ""];
  assert.deepEqual(adbCounts(rows.join("\n")), { physical: 2, physicalReady: 1, emulators: 2, emulatorsReady: 1 });
  assert.deepEqual(adbCounts(rows[0]), { physical: 0, physicalReady: 0, emulators: 0, emulatorsReady: 0 });
});

test("the ADB inventory only queries an existing loopback server and handles invalid or missing replies", async () => {
  const body = "emulator-5554\tdevice\n";
  const header = `OKAY${Buffer.byteLength(body).toString(16).padStart(4, "0")}`;
  const replies = [[header.slice(0, 5), header.slice(5) + body], ["OKAY0001"], ["FAIL"]];
  const requests = [];
  const server = createServer(socket => {
    let request = "";
    socket.setEncoding("ascii");
    socket.on("data", chunk => {
      request += chunk;
      if (request.length < 16) return;
      requests.push(request);
      const [first, rest = ""] = replies.shift();
      socket.write(first);
      socket.end(rest);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    assert.deepEqual(await readAdbDevices(port), { physical: 0, physicalReady: 0, emulators: 1, emulatorsReady: 1 });
    assert.deepEqual(await readAdbDevices(port), { state: "check-failed" });
    assert.deepEqual(await readAdbDevices(port), { state: "check-failed" });
    assert.deepEqual(requests, Array(3).fill("000Chost:devices"));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  assert.deepEqual(await readAdbDevices(port), { state: "server-unavailable" });
});

test("the APK Firebase report checks the exact compiled string resource names", () => {
  const entries = ["google_app_id", "google_api_key", "gcm_defaultSenderId", "project_id"]
    .map((name, index) => `    resource 0x7f09000${index} string/${name}`);
  assert.equal(apkFirebaseResources("    resource 0x7f090004 string/google_app_id_other"), "absent");
  assert.equal(apkFirebaseResources(entries.slice(0, 2).join("\n")), "incomplete");
  assert.equal(apkFirebaseResources(entries.join("\n")), "present");
});

test("the link report keeps only known states and is unknown while the worker is not ready", () => {
  const text = JSON.stringify({ state: "connected", path: "relay", pairId: "private" });
  assert.deepEqual(linkReport(text, true), { state: "connected", path: "relay" });
  assert.deepEqual(linkReport(text, false), { state: "unknown", path: null });
  assert.deepEqual(linkReport('{"state":"idle","path":null}', true), { state: "not-paired", path: null });
  assert.deepEqual(linkReport('{"state":"waiting","path":"elsewhere"}', true), { state: "waiting", path: null });
  for (const bad of [null, "", "nonsense", '{"state":"secret"}']) assert.deepEqual(linkReport(bad, true), { state: "unknown", path: null });
});
