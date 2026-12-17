import { createHash } from "node:crypto";

// A client sends back the hash of each section it already holds, so only sections that differ travel again.
export function syncSections(sections, have) {
  const hashes = {};
  const changed = {};
  for (const [name, value] of Object.entries(sections)) {
    hashes[name] = createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
    if (have[name] !== hashes[name]) changed[name] = value;
  }
  return { hashes, changed };
}
