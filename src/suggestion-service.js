// Connects the suggestion engine to the app: what is recorded, what stays on screen today, and what the owner can change.
// Everything stays in this Mac's database. Nothing is sent anywhere and no model is involved.
import { createSuggestionEngine } from "./suggestions.js";

const safeModes = new Set(["chat", "research"]);

// A short, stable key for "the same request again": lower-case words only, first eight words.
export function keyFor(prompt) {
  const words = String(prompt ?? "").toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 8);
  return words.length >= 2 ? words.join(" ") : null;
}

export function createSuggestionService({ settings, offLimits, now = Date.now }) {
  const engine = createSuggestionEngine({ now, offLimits });
  const saved = settings.get("engine");
  if (saved) engine.importState(saved);
  let today = { day: null, items: [] };
  const dayKey = () => new Date(now()).toDateString();
  const save = () => settings.set("engine", engine.exportState());
  // Phone answers carry a request ID; a resent answer returns the first result instead of counting twice.
  const answered = Array.isArray(settings.get("answered")) ? settings.get("answered") : [];

  return {
    // Called once when a task from the owner starts. Ignores anything that is not a plain request they typed or spoke.
    record(task) {
      if (!engine.observing() || task?.source !== "direct" || !safeModes.has(task.input?.mode)) return false;
      const key = keyFor(task.input?.prompt);
      if (!key) return false;
      const recorded = engine.record({ key, label: String(task.input.prompt).trim().slice(0, 100) });
      if (recorded) save();
      return recorded;
    },
    // Shows today's suggestions and adds any new ones, marking them shown. Saves only when something new appeared.
    status(context = {}) {
      if (today.day !== dayKey()) today = { day: dayKey(), items: [] };
      const fresh = engine.suggest(context);
      for (const item of fresh) today.items.push(item);
      if (fresh.length) save();
      return { observing: engine.observing(), suggestions: today.items.map(({ id, label, reason }) => ({ id, label, reason })), patterns: engine.patterns() };
    },
    // A pure read of what status() already showed today, for background syncs: nothing new is shown and nothing is saved.
    today: () => ({ observing: engine.observing(),
      suggestions: today.day === dayKey() ? today.items.map(({ id, label, reason }) => ({ id, label, reason })) : [] }),
    setObserving(on) { if (on) engine.startObserving(); else engine.stopObserving(); save(); return engine.observing(); },
    respond(id, answer, requestId) {
      const prior = requestId === undefined ? undefined : answered.find(([seen]) => seen === requestId);
      if (prior) return prior[1];
      const result = engine.respond(id, answer);
      today.items = today.items.filter(item => item.id !== id);
      if (requestId !== undefined) {
        answered.push([requestId, result]);
        answered.splice(0, Math.max(0, answered.length - 200));
        settings.set("answered", answered);
      }
      save();
      return result;
    },
    forget(key) { engine.forget(key); save(); },
    forgetAll() { engine.forgetAll(); today = { day: null, items: [] }; save(); },
  };
}
