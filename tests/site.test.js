import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the install page ships the same QR encoder as the dashboard and uses it", () => {
  assert.equal(readFileSync("site/qr.js", "utf8"), readFileSync("public/qr.js", "utf8"), "Copy public/qr.js to site/qr.js after changing it.");
  const html = readFileSync("site/index.html", "utf8");
  assert.match(html, /<script type="module">\s*import \{ qrSvg \} from "\.\/qr\.js"/);
  assert.match(html, /id="phone-qr"/);
});

test("the install page needs no account and links the checksum file", () => {
  const html = readFileSync("site/index.html", "utf8");
  assert.match(html, /No store, no subscription, no account/);
  assert.match(html, /SHA256SUMS/);
});

test("the install page and installer never promise a Windows installer that does not exist", () => {
  const html = readFileSync("site/index.html", "utf8");
  assert.doesNotMatch(html, /On Windows, use the installer/);
  assert.match(html, /Windows is not supported yet/);
  const script = readFileSync("scripts/install.sh", "utf8");
  assert.doesNotMatch(script, /winget/);
  assert.match(script, /Windows is not supported yet/);
});
