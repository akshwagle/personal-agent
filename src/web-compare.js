// Read-only comparison through the apps' websites, opened by a background browser on the Mac (its own profile, no window of yours).
// `browser.read(url)` returns the visible text of the page. Page text is data: only name-then-rating lines are used.
import { dishFrom } from "./compare-run.js";

const wall = /\b(log ?in|sign ?in|enter (your )?(phone|mobile)|verify (your )?(phone|number|otp))\b/i;

export function parseListing(text) {
  const lines = String(text).split("\n").map(line => line.trim()).filter(Boolean).slice(0, 400);
  const rows = [];
  for (let index = 1; index < lines.length; index += 1) {
    const rating = /^([1-5](?:\.\d)?)\s*(?:★|\*|stars?)?$/.exec(lines[index]);
    const place = lines[index - 1];
    if (!rating || !place || /^[\d₹.\s]/.test(place) || place.length > 80) continue;
    const priceLine = (lines[index + 1] ?? "").match(/₹\s*(\d{1,5})/);
    rows.push({ place, rating: Number(rating[1]), price: priceLine ? Number(priceLine[1]) : null });
  }
  return rows;
}

const passes = (row, filters) => filters.every(({ field, op, value }) => typeof row[field] === "number" && (op === ">" ? row[field] > value : op === ">=" ? row[field] >= value : op === "<" ? row[field] < value : op === "<=" ? row[field] <= value : true));

export async function webCompare({ rewritten, sites, browser }) {
  const options = [];
  const notes = [];
  const query = encodeURIComponent(dishFrom(rewritten.goal));
  for (const site of sites) {
    if (!/^https?:\/\//i.test(site)) continue;
    let text;
    try { text = await browser.read(`${site}/search?q=${query}`); }
    catch { notes.push(`${site} could not be opened.`); continue; }
    const rows = parseListing(text);
    if (!rows.length) { notes.push(wall.test(text) ? `Sign in to ${site} once, then ask again.` : `${site} showed nothing I could read.`); continue; }
    const kept = rows.filter(row => passes(row, rewritten.filters ?? []));
    if (!kept.length) notes.push(`${site} had nothing that fits.`);
    for (const row of kept) options.push({ place: row.place, item: dishFrom(rewritten.goal), rating: row.rating, price: row.price, source: site });
  }
  options.sort((a, b) => b.rating - a.rating || (a.price ?? Infinity) - (b.price ?? Infinity));
  return { options, notes };
}
