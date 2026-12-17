import test from "node:test";
import assert from "node:assert/strict";
import { createWebReader } from "../src/web-reader.js";

function fakeChromium() {
  const log = { launches: [], pages: 0, closed: 0 };
  return { log, chromium: { launchPersistentContext: async (dir, options) => {
    log.launches.push({ dir, options });
    return { newPage: async () => { log.pages += 1; return { goto: async url => { log.url = url; }, innerText: async () => "x".repeat(60_000), close: async () => { log.closed += 1; } }; }, close: async () => { log.closed += 1; } };
  } } };
}

test("opens a headless browser with its own profile and returns the page text, capped", async () => {
  const { chromium, log } = fakeChromium();
  const reader = createWebReader({ chromium, profileDir: "/tmp/agent-web-profile" });
  const text = await reader.read("https://example.com/search?q=a");
  assert.equal(text.length, 20_000);
  assert.equal(log.launches[0].dir, "/tmp/agent-web-profile");
  assert.equal(log.launches[0].options.headless, true);
  assert.equal(log.url, "https://example.com/search?q=a");
  await reader.close();
  assert.ok(log.closed >= 2);
});

test("refuses anything that is not an http or https page", async () => {
  const { chromium } = fakeChromium();
  const reader = createWebReader({ chromium, profileDir: "/tmp/x" });
  await assert.rejects(() => reader.read("file:///etc/passwd"), /http/i);
});

test("the browser is launched once and reused", async () => {
  const { chromium, log } = fakeChromium();
  const reader = createWebReader({ chromium, profileDir: "/tmp/x" });
  await reader.read("https://a.example/");
  await reader.read("https://b.example/");
  assert.equal(log.launches.length, 1);
});

test("sign-in opens a visible window on the same profile and reading waits until it is closed", async () => {
  const launches = [];
  let onClose;
  const chromium = { launchPersistentContext: async (dir, options) => {
    launches.push({ dir, options });
    return { on: (event, handler) => { if (event === "close") onClose = handler; }, pages: () => [], newPage: async () => ({ goto: async url => { launches.at(-1).url = url; }, innerText: async () => "ok", close: async () => {} }), close: async () => {} };
  } };
  const reader = createWebReader({ chromium, profileDir: "/tmp/agent-web-profile" });
  assert.deepEqual(await reader.signIn("https://www.zomato.com"), { opened: true });
  assert.equal(launches[0].options.headless, false);
  assert.equal(launches[0].dir, "/tmp/agent-web-profile");
  assert.equal(launches[0].url, "https://www.zomato.com");
  assert.deepEqual(await reader.signIn("https://www.zomato.com"), { opened: false, alreadyOpen: true });
  await assert.rejects(() => reader.read("https://www.zomato.com/x"), /close the sign-in window/);
  onClose();
  assert.equal(await reader.read("https://www.zomato.com/x"), "ok");
  await assert.rejects(() => reader.signIn("javascript:alert(1)"), /http/);
});
