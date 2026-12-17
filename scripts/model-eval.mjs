#!/usr/bin/env node
// Checks a local Ollama model: node scripts/model-eval.mjs <model>. Nothing leaves this machine; only the score is printed.
import { createOllamaProvider } from "../src/model-router.js";
import { evaluateModel } from "../src/model-eval.js";

const model = process.argv[2];
if (!model) { console.error("Usage: node scripts/model-eval.mjs <ollama-model-name>"); process.exit(2); }
const provider = createOllamaProvider({ model });
if (!(await provider.available())) { console.error("Ollama is not running, or no model name was given."); process.exit(1); }
const result = await evaluateModel(provider);
console.log(`${model}: ${result.passed}/${result.total} (${result.grade}) in ${(result.ms / 1000).toFixed(1)} s${result.failures.length ? ` · missed: ${result.failures.join(", ")}` : ""}`);
process.exit(result.grade === "poor" ? 1 : 0);
