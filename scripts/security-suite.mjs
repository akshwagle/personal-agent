// Runs the security suite and records the result for the 1.0 gate: node scripts/security-suite.mjs
// Writes .goal-evidence/release/security-suite.json (every attack) and updates manual.json's securitySuite line.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { runSecuritySuite } from "../src/security-suite.js";

const dir = ".goal-evidence/release";
const result = await runSecuritySuite();
for (const item of result.items) console.log(`${item.ok ? "PASS" : "FAIL"}  ${item.id}${item.detail ? "  " + item.detail : ""}`);
console.log(`\n${result.passed}/${result.total} security checks passed.`);
mkdirSync(dir, { recursive: true });
const observedAt = new Date().toISOString();
writeFileSync(`${dir}/security-suite.json`, JSON.stringify({ observedAt, ...result }, null, 2) + "\n");
const manualPath = `${dir}/manual.json`;
const manual = existsSync(manualPath) ? JSON.parse(readFileSync(manualPath, "utf8")) : {};
writeFileSync(manualPath, JSON.stringify({ ...manual, securitySuite: { passed: result.passed, total: result.total, observedAt, source: "scripts/security-suite.mjs" } }, null, 2) + "\n");
process.exit(result.passed === result.total ? 0 : 1);
