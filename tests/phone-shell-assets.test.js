import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

// The Android app shows the phone page from files packaged inside it. A page that imports a file the app does not package
// cannot open at all, so every import must be packaged and allowed.
const gradle = readFileSync("mobile/android/app/build.gradle.kts", "utf8");
const pages = readFileSync("mobile/android/app/src/main/kotlin/local/personalagent/android/PhonePages.kt", "utf8");
const phoneFiles = readdirSync("public/mobile").filter(name => name.endsWith(".js"));

function imports(file) {
  const text = readFileSync(`public/mobile/${file}`, "utf8");
  return [...text.matchAll(/(?:from|import)\s*\(?\s*["']\/([\w.-]+\.js)["']/g)].map(match => match[1]);
}

test("every script the phone page imports is packaged in the app and allowed by it", () => {
  const needed = new Set(["app.js"]);
  const queue = ["app.js"];
  while (queue.length) {
    for (const name of imports(queue.shift())) {
      if (needed.has(name)) continue;
      needed.add(name);
      if (phoneFiles.includes(name)) queue.push(name);
    }
  }
  for (const name of needed) {
    assert.ok(gradle.includes(`"${name}"`), `${name} is imported by the phone page but not packaged in build.gradle.kts`);
    assert.ok(pages.includes(`"${name}"`), `${name} is imported by the phone page but not allowed in PhonePages.kt`);
  }
});
