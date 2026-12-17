// Lists the tools the mac-native adapter would generate for apps on this Mac. Reads only each app's scripting dictionary file;
// no Apple event is sent, so no macOS permission prompt appears. Usage: node scripts/mac-tools-report.mjs Notes Calendar Finder
import { findApp, readAppSdef } from "../src/adapters/mac-native.js";
import { parseSdef, toolsFromSdef } from "../src/adapters/sdef.js";

for (const name of process.argv.slice(2)) {
  const path = await findApp(name);
  if (!path) { console.log(`${name}: not installed`); continue; }
  const xml = await readAppSdef(path);
  const tools = toolsFromSdef(parseSdef(xml));
  console.log(`${name}: ${path}`);
  console.log(`  dictionary ${xml ? `${xml.length} characters` : "none (window-tree fallback)"}, ${tools.length} tools`);
  for (const tool of tools) console.log(`  ${tool.kind.padEnd(4)} ${tool.irreversible ? "irreversible " : ""}${tool.needsFront ? "front " : ""}${tool.name}`);
}
