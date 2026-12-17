// Moves the portable settings between machines. Only an allow-list travels: provider approvals, keys, grants and tasks never do,
// so a new Mac must approve each cloud provider itself. Import checks the whole file first and then applies it, or changes nothing.
import { validateProfile } from "./inventory.js";

const format = "personal-agent-settings";
const checks = {
  commandUnderstanding: value => {
    if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value.business ?? true) !== "boolean") throw new Error("commandUnderstanding is not valid.");
    return { business: value.business !== false };
  },
  profile: value => validateProfile(value),
};

export function exportSettings(store, now = () => new Date().toISOString()) {
  const settings = {};
  for (const name of Object.keys(checks)) { const value = store.setting(name, null); if (value !== null) settings[name] = value; }
  return { format, version: 1, exportedAt: now(), settings };
}

export function importSettings(store, file) {
  if (file?.format !== format) throw new Error("This is not a Personal Agent settings file.");
  if (file.version !== 1) throw new Error("This settings file has an unsupported version.");
  const settings = file.settings;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("This settings file has no settings.");
  const clean = {};
  for (const [name, value] of Object.entries(settings)) {
    // Files saved before the lid-closed setting carry the old battery mode; it is skipped.
    if (name === "powerMode") continue;
    if (!Object.hasOwn(checks, name)) throw new Error(`Setting ${name} is not allowed in a settings file.`);
    clean[name] = checks[name](value);
  }
  for (const [name, value] of Object.entries(clean)) store.saveSetting(name, value);
  return { applied: Object.keys(clean) };
}
