import assert from "node:assert/strict";
import test from "node:test";
import { setupOwnerKey } from "../scripts/relay-owner-key.mjs";

const fakeSecrets = initial => {
  const map = new Map(Object.entries(initial ?? {}));
  return { map, get: async name => map.get(name) ?? null, set: async (name, value) => { map.set(name, value); }, remove: async name => { map.delete(name); } };
};

test("the owner key is made once, kept in the Keychain and piped to wrangler, never printed or put in argv", async () => {
  const secrets = fakeSecrets();
  const runs = []; const lines = [];
  const exec = async (command, args, input, options) => { runs.push({ command, args, input, options }); return { code: 0 }; };
  const result = await setupOwnerKey({ secrets, exec, log: line => lines.push(line), workerDir: "/w" });
  assert.equal(result.ok, true);
  const key = secrets.map.get("relay-owner-key");
  assert.match(key, /^[A-Za-z0-9_-]{43,}$/, "At least 32 random bytes, base64url.");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].command, "npx");
  assert.deepEqual(runs[0].args, ["wrangler", "secret", "put", "OWNER_KEY"]);
  assert.equal(runs[0].input, key, "The key goes over stdin.");
  assert.equal(runs[0].options.cwd, "/w");
  assert.ok(!JSON.stringify(runs.map(run => run.args)).includes(key), "Never in argv.");
  assert.ok(!lines.join("\n").includes(key), "Never printed.");
  assert.ok(!JSON.stringify(result).includes(key));

  // Running it again reuses the stored key, so Macs already set up keep working.
  await setupOwnerKey({ secrets, exec, log: () => {}, workerDir: "/w" });
  assert.equal(runs[1].input, key);
  assert.equal(secrets.map.get("relay-owner-key"), key);
  // --new makes a fresh key.
  await setupOwnerKey({ secrets, exec, log: () => {}, workerDir: "/w", rotate: true });
  assert.notEqual(secrets.map.get("relay-owner-key"), key);
  assert.equal(runs[2].input, secrets.map.get("relay-owner-key"));
});

test("a wrangler failure is reported and the key stays in the Keychain for a retry", async () => {
  const secrets = fakeSecrets();
  const lines = [];
  const result = await setupOwnerKey({ secrets, exec: async () => ({ code: 1 }), log: line => lines.push(line), workerDir: "/w" });
  assert.equal(result.ok, false);
  assert.match(lines.join("\n"), /wrangler/i);
  assert.ok(secrets.map.get("relay-owner-key"));
  const refused = await setupOwnerKey({ secrets: { get: async () => null, set: async () => { throw new Error("The keychain refused to save the key."); } }, exec: async () => { throw new Error("must not run"); }, log: () => {}, workerDir: "/w" });
  assert.equal(refused.ok, false, "Without a saved key nothing is sent to Cloudflare.");
});

test("a failed upload of a rotated key says paired connections stay refused until it is rerun without --new", async () => {
  const lines = [];
  const secrets = { get: async () => "old", set: async () => {} };
  const run = rotate => setupOwnerKey({ secrets, exec: async () => ({ code: 1 }), log: line => lines.push(line), workerDir: "/w", rotate });
  assert.equal((await run(true)).ok, false);
  assert.match(lines.at(-1), /paired connections will be refused until you run this again without --new/);
  await run(false);
  assert.doesNotMatch(lines.at(-1), /refused/);
});
