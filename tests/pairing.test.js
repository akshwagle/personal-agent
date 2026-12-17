import test from "node:test";
import assert from "node:assert/strict";
import { generateIdentity } from "../src/e2e.js";
import { createPairingOffer, parsePairingUri } from "../src/pairing.js";

const { publicKey } = generateIdentity();

test("an offer round-trips through the QR text and expires after ten minutes", () => {
  const offer = createPairingOffer({ relayUrl: "https://relay.example.test", publicKey, now: () => 1000 });
  const parsed = parsePairingUri(offer.uri, () => 2000);
  assert.deepEqual([parsed.relayUrl, parsed.pairId, parsed.publicKey, parsed.token], ["https://relay.example.test", offer.pairId, publicKey, offer.token]);
  assert.equal(offer.expiresAt, 1000 + 600_000);
  assert.throws(() => parsePairingUri(offer.uri, () => offer.expiresAt + 1), RangeError);
});

test("each offer is unique and the relay must be https or a private-network address", () => {
  const a = createPairingOffer({ relayUrl: "https://r.example.test", publicKey }); const b = createPairingOffer({ relayUrl: "https://r.example.test", publicKey });
  assert.notEqual(a.token, b.token); assert.notEqual(a.pairId, b.pairId);
  assert.ok(createPairingOffer({ relayUrl: "http://192.168.1.20:8787", publicKey }));
  for (const bad of ["http://example.com", "ftp://x.test", "https://user:pw@x.test", "https://x.test/?a=1", "nope"]) assert.throws(() => createPairingOffer({ relayUrl: bad, publicKey }), TypeError, bad);
  assert.throws(() => createPairingOffer({ relayUrl: "https://x.test", publicKey: "not valid!" }), TypeError);
});

test("damaged, foreign or other-version codes are refused", () => {
  const { uri } = createPairingOffer({ relayUrl: "https://r.example.test", publicKey });
  for (const bad of ["https://example.com", "personalagent://other?v=1", uri.replace("v=1", "v=2"), uri.replace(/p=[^&]+/, "p=short"), uri.replace(/t=[^&]+/, "t=short"), "garbage"]) assert.throws(() => parsePairingUri(bad), TypeError, bad);
});
