import assert from "node:assert/strict";
import test from "node:test";
import { sourceReadResult } from "../src/read-request.js";
import { redactSecrets } from "../src/secrets.js";

// Synthetic shapes only; none of these is a working credential.
const samples = {
  "AWS access key": "AKIA" + "ABCDEFGHIJKLMNOP",
  "bearer token": "Bearer " + "abcdefghijklmnopqrstuvwxyz0123456789",
  "JWT": "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0" + ".c2lnbmF0dXJlc2lnbmF0dXJl",
  "GitHub fine-grained token": "github_pat_" + "11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz0123456789",
  "OAuth GitHub token": "gho_" + "abcdefghijklmnopqrstuvwxyz0123456789",
  "private key block": "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAfakefakefake\n-----END RSA PRIVATE KEY-----",
};

for (const [name, secret] of Object.entries(samples)) {
  test(`redactSecrets removes a ${name}`, () => {
    const out = redactSecrets(`before ${secret} after`);
    assert.ok(!out.includes(secret.slice(8, 30)), out);
    assert.match(out, /before .*\[key\].* after|before \[key\] after/s);
  });
}

test("text read from a provider is redacted before it becomes model context", () => {
  const secret = samples["AWS access key"];
  const result = sourceReadResult("slack", "channel", `deploy key is ${secret} ok`);
  assert.ok(!result.text.includes(secret));
  assert.match(result.text, /deploy key is \[key\] ok/);
});

test("ordinary text is left alone", () => {
  assert.equal(redactSecrets("Meet Sam at 3pm about the key lime pie"), "Meet Sam at 3pm about the key lime pie");
});
