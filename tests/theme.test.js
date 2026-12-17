import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const files = { dashboard: "public/dashboard.css", phone: "public/mobile/app.css" };
const luminance = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

// Tokens come from the first block that declares them (light) and from the dark media block.
function tokens(css, scheme) {
  const dark = css.indexOf("@media (prefers-color-scheme: dark)");
  const text = scheme === "dark" ? css.slice(dark) : css.slice(0, dark === -1 ? undefined : dark);
  const map = {};
  for (const [, name, value] of text.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) map[name] = value;
  if (scheme === "light") { const color = /\n\s*color:\s*(#[0-9a-fA-F]{6})/.exec(text); if (color) map.text ??= color[1]; }
  return map;
}

for (const [name, path] of Object.entries(files)) {
  const css = readFileSync(path, "utf8");
  for (const scheme of ["light", "dark"]) {
    test(`${name} ${scheme}: every text and background pair has at least 4.5:1 contrast`, () => {
      const t = tokens(css, scheme);
      const canvas = t.bg ?? (scheme === "dark" ? css.match(/background:\s*(#[0-9a-f]{6})/g)?.at(-1)?.slice(-7) : "#faf9f5");
      const pairs = [["text", canvas], ["text", t.surface], ["muted", canvas], ["muted", t.surface], ["muted", t["surface-2"]],
        ["on-accent", t.accent], ["accent-text", canvas], ["accent-text", t.surface], ["accent-text", t.soft ?? t["accent-soft"]]];
      for (const [fg, bg] of pairs) {
        const foreground = t[fg] ?? (fg === "text" ? t.text : undefined);
        assert.ok(foreground && bg, `${name} ${scheme} is missing ${fg} or its background`);
        assert.ok(ratio(foreground, bg) >= 4.5, `${name} ${scheme}: ${fg} ${foreground} on ${bg} is ${ratio(foreground, bg).toFixed(2)}:1`);
      }
      for (const [fg, bg] of [["focus", canvas], ["control", t.surface], ["border-strong", t.surface]]) {
        if (t[fg]) assert.ok(ratio(t[fg], bg) >= 3, `${name} ${scheme}: ${fg} on ${bg} is under 3:1`);
      }
    });
  }
  test(`${name}: no weight above 600, no all-caps labels, no text under 12px`, () => {
    assert.deepEqual([...css.matchAll(/font-weight:\s*(\d+)/g)].map(m => Number(m[1])).filter(w => w > 600), []);
    assert.doesNotMatch(css, /text-transform:\s*uppercase/);
    const small = [...css.matchAll(/font-size:\s*([\d.]+)(rem|px)/g)].map(m => (m[2] === "rem" ? Number(m[1]) * 16 : Number(m[1]))).filter(px => px < 12);
    assert.deepEqual(small, []);
  });
}
