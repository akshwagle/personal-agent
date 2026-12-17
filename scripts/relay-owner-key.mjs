#!/usr/bin/env node
// Owner step, run once after the first `wrangler deploy` of relay/worker:
//   node scripts/relay-owner-key.mjs          (reuses the key already in the Keychain, if any)
//   node scripts/relay-owner-key.mjs --new    (makes a fresh key; rooms already claimed keep working)
// Makes the signaling Worker's OWNER_KEY: 32 random bytes as base64url. It is kept in the macOS Keychain
// (entry `relay-owner-key`, read by the Mac when it joins a room) and piped over stdin to
// `npx wrangler secret put OWNER_KEY`. The key is never printed, logged or passed as an argument.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createKeychainSecrets } from "../src/secrets.js";

export const OWNER_KEY_ENTRY = "relay-owner-key";
const defaultWorkerDir = fileURLToPath(new URL("../relay/worker/", import.meta.url));

function runWithStdin(command, args, input, { cwd }) {
  return new Promise((resolve, reject) => {
    // Wrangler's own output (login prompts, the "Success" line) goes to the terminal; it never echoes the value.
    const child = spawn(command, args, { cwd, stdio: ["pipe", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("close", code => resolve({ code }));
    child.stdin.end(input);
  });
}

export async function setupOwnerKey({ secrets = createKeychainSecrets(), exec = runWithStdin, log = line => console.log(line),
  workerDir = defaultWorkerDir, rotate = false, random = randomBytes } = {}) {
  let key = rotate ? null : await secrets.get(OWNER_KEY_ENTRY);
  const reused = Boolean(key);
  if (!key) {
    key = random(32).toString("base64url");
    try { await secrets.set(OWNER_KEY_ENTRY, key); }
    catch (error) {
      log(`Could not save the owner key in the Keychain: ${error.message} Nothing was sent to Cloudflare.`);
      return { ok: false, reused: false };
    }
    log("Saved a new owner key in the Keychain.");
  } else {
    log("Using the owner key already in the Keychain.");
  }
  log("Sending it to Cloudflare with `npx wrangler secret put OWNER_KEY` (you may be asked to log in)...");
  let result;
  try { result = await exec("npx", ["wrangler", "secret", "put", "OWNER_KEY"], key, { cwd: workerDir }); }
  catch { result = { code: -1 }; }
  if (result.code !== 0) {
    log("wrangler did not store the owner key. Check that you are logged in and the Worker is deployed, then run this again; the Keychain copy is reused." +
      (rotate ? " The Keychain now holds a new key that Cloudflare does not have, so paired connections will be refused until you run this again without --new." : ""));
    return { ok: false, reused };
  }
  log("Done. Only this Mac can now claim new signaling rooms.");
  return { ok: true, reused };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await setupOwnerKey({ rotate: process.argv.includes("--new") });
  process.exit(result.ok ? 0 : 1);
}
