import assert from "node:assert/strict";
import test from "node:test";
import { qrMatrix, qrSvg } from "../public/qr.js";

const finder = (grid, row, col) => {
  for (let r = 0; r < 7; r += 1) for (let c = 0; c < 7; c += 1) {
    const dark = r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
    if (grid[row + r][col + c] !== dark) return false;
  }
  return true;
};

test("sizes follow the version, finder patterns sit in three corners, and the timing line alternates", () => {
  for (const [length, size] of [[1, 21], [17, 21], [18, 25], [32, 25], [33, 29], [271, 57]]) {
    const grid = qrMatrix("x".repeat(length));
    assert.equal(grid.length, size, `${length} bytes`);
    assert.ok(finder(grid, 0, 0) && finder(grid, 0, size - 7) && finder(grid, size - 7, 0));
    for (let i = 8; i < size - 8; i += 1) assert.equal(grid[6][i], i % 2 === 0);
    assert.equal(grid[size - 8][8], true);
  }
});

test("the same text gives the same code, different text differs, and too much text is refused", () => {
  assert.deepEqual(qrMatrix("personalagent"), qrMatrix("personalagent"));
  assert.notDeepEqual(qrMatrix("personalagent"), qrMatrix("personalagenT"));
  assert.throws(() => qrMatrix("x".repeat(272)), RangeError);
  assert.match(qrSvg("hello", { label: "Pairing code" }), /aria-label="Pairing code"/);
});
