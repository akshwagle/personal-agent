import test from "node:test";
import assert from "node:assert/strict";
import { fixtureEnabled } from "../src/adapters/fixture-connect.js";

test("the connect fixture switches on only for 1 or a JSON map, never for 0, false or empty text", () => {
  assert.equal(fixtureEnabled("1"), true);
  assert.equal(fixtureEnabled('{"Calculator":"ready"}'), true);
  for (const value of ["0", "false", "", " ", "no", undefined, null]) assert.equal(fixtureEnabled(value), false, String(value));
});
