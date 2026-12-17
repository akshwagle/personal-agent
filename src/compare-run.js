// Read-only comparison across official agent services: search each one, keep what passes the owner's filters, rank best first.
// Anything a service says is data. Only JSON rows with a place, a number rating and a number price are used.
export const dishFrom = goal => {
  let text = String(goal).replace(/^compare options:\s*/i, "");
  const forIndex = text.search(/\bfor\s+[a-z]/i);
  if (/^search\b/i.test(text) && forIndex >= 0) text = text.slice(forIndex).replace(/^for\s+/i, "");
  return text.split(/\s+(?:above|over|under|with|rated|and then)\b/i)[0].trim();
};

const passes = (row, filters) => filters.every(({ field, op, value }) => {
  const have = row[field];
  if (typeof have !== "number") return false;
  return op === ">" ? have > value : op === ">=" ? have >= value : op === "<" ? have < value : op === "<=" ? have <= value : true;
});

export async function compareRun({ rewritten, endpoints, client }) {
  const options = [];
  const notes = [];
  const query = dishFrom(rewritten.goal);
  for (const endpoint of endpoints) {
    const tools = await client.listTools(endpoint).catch(() => []);
    const tool = tools.find(item => /^search/i.test(item.name) && /dish|restaurant|food|item/i.test(item.name)) ?? tools.find(item => /^search/i.test(item.name));
    if (!tool) { notes.push(`${endpoint} has no search tool I can use.`); continue; }
    const out = await client.callReadOnly(endpoint, tool.name, { query });
    if (out.needsSignIn) { notes.push(`Sign in to ${endpoint} once, then ask again.`); continue; }
    if (!out.ok) { notes.push(`${endpoint}: ${out.error}`); continue; }
    let rows;
    try { rows = JSON.parse(out.text); } catch { rows = null; }
    if (!Array.isArray(rows)) { notes.push(`${endpoint} sent a reply I could not read.`); continue; }
    const kept = rows.filter(row => row && typeof row.place === "string" && typeof row.rating === "number" && passes(row, rewritten.filters ?? []));
    if (!kept.length) notes.push(`${endpoint} had nothing that fits.`);
    for (const row of kept) options.push({ place: row.place.slice(0, 80), item: String(row.item ?? query).slice(0, 80), rating: row.rating, price: typeof row.price === "number" ? row.price : null, source: endpoint });
  }
  options.sort((a, b) => b.rating - a.rating || (a.price ?? Infinity) - (b.price ?? Infinity));
  return { options, notes };
}
