// Task 18g page checks, shared by both verify scripts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// What Android's font size setting does to the page: every text size doubles, boxes do not.
export const doubleText = page => page.evaluate(() => {
  const all = [...document.querySelectorAll("body, body *")];
  const sizes = all.map(node => parseFloat(getComputedStyle(node).fontSize));
  all.forEach((node, index) => { node.style.fontSize = sizes[index] * 2 + "px"; });
});

const problems = page => page.evaluate(() => {
  const found = [];
  const name = node => `${node.tagName.toLowerCase()}${node.id ? "#" + node.id : ""}.${[...node.classList].join(".")} "${node.textContent.trim().slice(0, 40)}"`;
  const scrolls = node => { for (let up = node.parentElement; up && up !== document.body; up = up.parentElement) {
    if (["auto", "scroll"].includes(getComputedStyle(up).overflowX) && up.scrollWidth > up.clientWidth) return true; } return false; };
  if (document.documentElement.scrollWidth > innerWidth) found.push("page scrolls sideways: " + document.documentElement.scrollWidth);
  for (const node of document.querySelectorAll("body *")) {
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    if (box.width <= 1 || box.height <= 1 || style.visibility === "hidden" || !node.checkVisibility() || node.closest("svg, .skip")) continue;
    if ((box.right > innerWidth + 1 || box.left < -1) && !scrolls(node)) found.push("off screen: " + name(node));
    const ownText = [...node.childNodes].some(child => child.nodeType === 3 && child.textContent.trim());
    if (ownText && !node.matches("input, textarea, select") &&
        ((["hidden", "clip"].includes(style.overflowX) && node.scrollWidth > node.clientWidth + 1) ||
         (["hidden", "clip"].includes(style.overflowY) && node.scrollHeight > node.clientHeight + 1))) found.push("clipped: " + name(node));
  }
  return found.slice(0, 12);
});

// Buttons and links that show only a picture or a symbol need a name and the same words as a tooltip.
const unnamed = page => page.evaluate(() => [...document.querySelectorAll("button, a[href], summary")]
  .filter(node => node.checkVisibility() && !/[\p{L}\p{N}]/u.test(node.textContent))
  .filter(node => !node.getAttribute("aria-label") || !node.dataset.tip?.startsWith(node.getAttribute("aria-label")))
  .map(node => node.id || node.outerHTML.slice(0, 80)));

export async function checkView(page, view, failures) {
  const missing = await unnamed(page);
  if (missing.length) failures.push(`${view}: unnamed ${missing.join(", ")}`);
  // Optional automated audit: AGENT_AXE=/path/to/axe.min.js.
  if (process.env.AGENT_AXE) {
    await page.evaluate(await readFile(process.env.AGENT_AXE, "utf8"));
    const violations = await page.evaluate(async () => (await window.axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21aa"] }))
      .violations.map(item => `${item.id} (${item.impact}) ${item.nodes.slice(0, 3).map(node => node.target.join(" ")).join(" | ")}`));
    console.log(`AXE ${view}: ${violations.length ? violations.join("; ") : "no violations"}`);
  }
  await doubleText(page);
  failures.push(...(await problems(page)).map(text => `${view}: ${text}`));
}

export async function checkTooltip(page, button) {
  await button.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const shown = await button.evaluate(node => getComputedStyle(node, "::after").content);
  assert.equal(shown, JSON.stringify(await button.getAttribute("data-tip")), "the tooltip shows on keyboard focus");
}
