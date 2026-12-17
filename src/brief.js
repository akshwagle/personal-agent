import { reserveFilePaths, validateOperation } from "./workspace.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = { type: "string" };
const strOrNull = { type: ["string", "null"] };
const strings = { type: "array", items: str };
const object = properties => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

// Snapshot of ReelMind's published v1 schema from complete-report/implementation-spec.ts.
export const IMPLEMENTATION_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://reelmind.local/schemas/implementation-v1.json",
  title: "ReelMind implementation spec v1",
  ...object({
    schema: { const: "reelmind.implementation/v1" },
    reel: object({
      id: { type: "string", pattern: "^[0-9a-f-]{36}$" },
      url: str, reportVersion: { type: "number" }, title: str, creator: strOrNull,
    }),
    generatedAt: str,
    untrustedContent: { const: true },
    notice: { type: "string", minLength: 1 },
    completeness: object({
      percent: { type: "number" },
      notCovered: { type: "array", items: object({ item: str, reason: str }) },
    }),
    prerequisites: {
      type: "array",
      items: object({
        kind: { enum: ["account", "apiKey", "hardware", "os", "software", "cost"] },
        name: { type: "string", minLength: 1 }, version: strOrNull, detail: str, source: strings,
      }),
    },
    envVars: {
      type: "array",
      items: object({
        name: { type: "string", pattern: "^[A-Z][A-Z0-9_]*$" },
        purpose: str, secret: { type: "boolean" }, source: strings,
      }),
    },
    steps: {
      type: "array",
      items: object({
        id: { type: "string", pattern: "^step-\\d+$" },
        goal: { type: "string", minLength: 1 }, title: { type: "string", minLength: 1 },
        commands: {
          type: "array",
          items: object({ run: { type: "string", minLength: 1 }, where: { enum: ["shell", "claude"] } }),
        },
        files: {
          type: "array",
          items: object({
            path: { type: "string", minLength: 1 }, content: str, action: { enum: ["create", "edit"] },
          }),
        },
        config: { type: "array", items: object({ key: str, value: str, file: strOrNull }) },
        expectedOutput: strOrNull, verify: strOrNull,
        errors: { type: "array", items: object({ error: str, fix: str }) },
        dependsOn: strings, source: strings, manual: strOrNull,
      }),
    },
    verification: strings,
    secretsRequired: { type: "array", items: object({ name: { type: "string", minLength: 1 }, purpose: str }) },
    manualSteps: { type: "array", items: object({ step: strOrNull, reason: { type: "string", minLength: 1 } }) },
    riskFlags: { type: "array", items: object({ flag: { type: "string", minLength: 1 }, detail: str }) },
  }),
};

function validatesAgainst(schema, value) {
  if (Object.hasOwn(schema, "const") && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;

  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (schema.type && ![schema.type].flat().includes(kind)) return false;
  if (kind === "number") return Number.isFinite(value);
  if (kind === "string") {
    return value.length >= (schema.minLength ?? 0) && (!schema.pattern || new RegExp(schema.pattern).test(value));
  }
  if (schema.items) return value.every(item => validatesAgainst(schema.items, item));
  if (schema.properties) {
    if (!schema.required.every(key => Object.hasOwn(value, key))) return false;
    return Object.entries(value).every(([key, entry]) =>
      Object.hasOwn(schema.properties, key) && validatesAgainst(schema.properties[key], entry));
  }
  return true;
}

/** Acknowledge only the versioned Implementation Brief contract. Contents stay untrusted. */
export function receivedBrief(body) {
  const spec = body?.spec;
  const reel = spec?.reel;
  if (body?.source !== "reelmind" || !Object.hasOwn(body, "spec") || !Object.hasOwn(body, "source") ||
      Object.keys(body).some(key => key !== "source" && key !== "spec") ||
      !Array.isArray(spec?.steps) || !spec.steps.length || spec.steps.length > 1000 ||
      !validatesAgainst(IMPLEMENTATION_SCHEMA, spec) ||
      !UUID.test(reel.id) || !Number.isSafeInteger(reel.reportVersion) || reel.reportVersion < 1 ||
      !reel.title.trim()) {
    return null;
  }
  return {
    source: "reelmind",
    title: reel.title.trim().slice(0, 180),
    key: reel.id.toLowerCase() + ":" + reel.reportVersion,
    input: canonical(spec),
  };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

const SAFE_FILE = /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,89}\.(?:md|txt|json)$/;

/** Materialize only literal file-only tasks. No command interpreter or filesystem path resolution. */
export function prepareArtifacts(spec) {
  if (spec.completeness?.percent !== 100 ||
      !["prerequisites", "envVars", "riskFlags", "manualSteps", "secretsRequired", "verification"].every(key => Array.isArray(spec[key])) ||
      spec.prerequisites.length || spec.envVars.length || spec.manualSteps.length || spec.secretsRequired.length || spec.verification.length ||
      spec.riskFlags.some(flag => flag?.flag !== "untrusted_content")) return null;

  const artifacts = new Map();
  const usedSteps = new Set();
  let totalBytes = 0;
  for (const step of spec.steps) {
    if (!Array.isArray(step.commands) || !Array.isArray(step.config) || !Array.isArray(step.files) ||
        !Array.isArray(step.dependsOn) || !step.dependsOn.every(id => usedSteps.has(id)) ||
        usedSteps.has(step.id) || step.commands.length || step.config.length || step.manual !== null ||
        step.verify !== null || step.expectedOutput !== null || !step.files.length) return null;
    usedSteps.add(step.id);
    for (const file of step.files) {
      if (file?.action !== "create" || typeof file.path !== "string" || !SAFE_FILE.test(file.path) ||
          typeof file.content !== "string" || !file.content.trim() || file.content.includes("\0")) return null;
      if (file.path.endsWith(".json")) {
        try { JSON.parse(file.content); } catch { return null; }
      }
      const name = file.path.toLowerCase();
      if (artifacts.has(name)) return null;
      totalBytes += Buffer.byteLength(file.content);
      if (totalBytes > 250_000 || artifacts.size >= 20) return null;
      artifacts.set(name, { name: file.path, text: file.content });
    }
  }
  return [...artifacts.values()];
}

function orderDependencies(steps) {
  const position = new Map(steps.map((step, index) => [step.id, index]));
  const byId = new Map(steps.map(step => [step.id, step]));
  const counts = new Map();
  const followers = new Map();
  for (const step of steps) {
    const depends = new Set(step.dependsOn);
    counts.set(step.id, depends.size);
    for (const id of depends) {
      if (!position.has(id)) return null;
      if (!followers.has(id)) followers.set(id, []);
      followers.get(id).push(step.id);
    }
  }
  const ready = steps.filter(step => counts.get(step.id) === 0).map(step => step.id);
  const ordered = [];
  while (ready.length) {
    const id = ready.shift();
    ordered.push(byId.get(id));
    for (const follower of followers.get(id) ?? []) {
      const remaining = counts.get(follower) - 1;
      counts.set(follower, remaining);
      if (!remaining) ready.push(follower);
    }
    ready.sort((a, b) => position.get(a) - position.get(b));
  }
  return ordered.length === steps.length ? ordered : null;
}

export function prepareBriefPlan(spec) {
  if (!validatesAgainst(IMPLEMENTATION_SCHEMA, spec) || !spec.steps.length) {
    return { steps: [], pending: ["Review the stored Implementation Brief. Its file scope could not be validated."] };
  }

  const holds = [];
  if (spec.prerequisites.length) holds.push("Confirm the brief’s prerequisites.");
  if (spec.envVars.length || spec.secretsRequired.length) holds.push("Review configuration and credential requirements in the pinned brief.");
  const stepIds = new Set(spec.steps.map(step => step.id));
  if (spec.manualSteps.some(item => !stepIds.has(item.step))) holds.push("Complete the manual requirements that apply to the whole brief.");
  if (spec.riskFlags.some(item => !["untrusted_content", "incomplete", "web_sourced_steps", "gated_resource"].includes(item.flag))) {
    holds.push("Review reported risks before running this brief.");
  }
  if (stepIds.size !== spec.steps.length) holds.push("Review repeated step identifiers in the pinned brief.");
  if (holds.length) return { steps: [], pending: holds };
  const ordered = orderDependencies(spec.steps);
  if (!ordered) return { steps: [], pending: ["Resolve missing or circular step dependencies in the pinned brief."] };

  const pending = [];
  if (spec.completeness.percent !== 100 || spec.completeness.notCovered.length || spec.riskFlags.some(item => item.flag === "incomplete")) {
    pending.push("Review the brief’s gaps and incomplete information.");
  }
  if (spec.riskFlags.some(item => item.flag === "web_sourced_steps" || item.flag === "gated_resource")) {
    pending.push("Review carried sources or gated resources in the pinned brief.");
  }
  const names = new Map();
  const manualIds = new Set(spec.manualSteps.map(item => item.step));
  let fileCount = 0;
  let bytes = 0;
  const steps = ordered.map(step => {
    const operations = step.files.map(file => {
      if (file.action !== "create") return null;
      const ext = file.path.split(".").at(-1).toLowerCase();
      const check = ext === "json" ? "json" : ["js", "mjs", "cjs"].includes(ext) ? "javascript" : "text";
      return validateOperation({ path: file.path, content: file.content, check }, { allowFolders: true });
    });
    const scope = { id: step.id, dependsOn: step.dependsOn };
    if (step.commands.length || step.config.length || step.manual !== null || manualIds.has(step.id) || !operations.length) {
      return { ...scope, blocked: "Review the step’s commands, configuration or manual requirements. The file grant covers literal creates." };
    }
    if (operations.some(operation => !operation)) return { ...scope, blocked: "Review unsupported file paths, file types, edits or content in the pinned brief." };
    const size = operations.reduce((total, operation) => total + Buffer.byteLength(operation.content), 0);
    if (!reserveFilePaths(operations, names)) holds.push("Review conflicting output file or folder paths.");
    if (bytes + size > 250_000 || fileCount + operations.length > 20) {
      return { ...scope, blocked: "This step exceeds the isolated brief workspace’s file or size allowance." };
    }
    bytes += size;
    fileCount += operations.length;
    return { ...scope, operations, requiresReview: step.verify !== null || step.expectedOutput !== null };
  });
  return holds.length ? { steps: [], pending: [...new Set(holds)] } : { steps, pending, verificationRequired: spec.verification.length > 0 };
}
