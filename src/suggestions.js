// Suggestions learned from one person's own use, on the device, with no model. A pattern counter watches what the user
// repeats. Each suggestion carries its reason; observation is opt-in; nothing is suggested in the first week.
const dayMs = 86_400_000;
const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// A day number that ignores time zones and daylight changes: whole local calendar days since 1970.
const dayNumber = ms => { const d = new Date(ms); return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / dayMs); };

export function createSuggestionEngine({ now = Date.now, dailyLimit = 3, quietMs = 7 * dayMs, offLimits = [], maxEvents = 5000 } = {}) {
  const state = { observingSince: null, events: [], dismissals: {}, retired: [], never: [], shown: [] };

  // Finds repeating patterns: the same thing on the last three weeks' same weekday, or three days running.
  function detect() {
    const byKey = new Map();
    for (const event of state.events) {
      if (!byKey.has(event.key)) byKey.set(event.key, { label: event.label, app: event.app, days: new Set() });
      byKey.get(event.key).days.add(dayNumber(event.at));
    }
    const found = [];
    for (const [key, info] of byKey) {
      const days = [...info.days].sort((a, b) => a - b);
      const last3 = days.slice(-3);
      if (last3.length < 3) continue;
      const weekly = last3[1] - last3[0] === 7 && last3[2] - last3[1] === 7;
      const daily = last3[1] - last3[0] === 1 && last3[2] - last3[1] === 1;
      if (weekly) found.push({ id: `weekly:${key}`, kind: "weekly", key, label: info.label, app: info.app, weekday: new Date(last3[2] * dayMs).getUTCDay(), last: last3[2], evidence: last3 });
      else if (daily) found.push({ id: `daily:${key}`, kind: "daily", key, label: info.label, app: info.app, last: last3[2], evidence: last3 });
    }
    return found.filter(pattern => !state.retired.includes(pattern.id) && !state.never.includes(pattern.id));
  }

  const dateText = day => new Date(day * dayMs).toISOString().slice(0, 10);

  return {
    startObserving() { state.observingSince ??= now(); },
    stopObserving() { state.observingSince = null; },
    observing: () => state.observingSince !== null,
    record({ key, label = key, app = null, at = now() }) {
      if (state.observingSince === null) return false;
      if (typeof key !== "string" || !key || key.length > 120) throw new TypeError("key is required");
      state.events.push({ key, label: String(label).slice(0, 120), app, at });
      if (state.events.length > maxEvents) state.events.splice(0, state.events.length - maxEvents);
      return true;
    },
    // Returns at most `dailyLimit` a day, none in the first week, none while the user is busy, none for off-limits apps.
    suggest({ focus = false, sharing = false, inCall = false } = {}) {
      if (state.observingSince === null || now() - state.observingSince < quietMs || focus || sharing || inCall) return [];
      const today = dayNumber(now());
      state.shown = state.shown.filter(item => item.day === today);
      const out = [];
      for (const pattern of detect()) {
        if (state.shown.length + out.length >= dailyLimit) break;
        if (pattern.app && offLimits.includes(pattern.app)) continue;
        if (pattern.last === today || state.shown.some(item => item.pattern === pattern.id)) continue;
        if (pattern.kind === "weekly" && new Date(today * dayMs).getUTCDay() !== pattern.weekday) continue;
        const reason = pattern.kind === "weekly"
          ? `You did “${pattern.label}” the last three ${names[pattern.weekday]}s (${pattern.evidence.map(dateText).join(", ")}). Do it now?`
          : `You did “${pattern.label}” the last three days in a row. Do it now?`;
        out.push({ id: `${pattern.id}@${today}`, pattern: pattern.id, label: pattern.label, reason });
      }
      for (const item of out) state.shown.push({ day: today, pattern: item.pattern });
      return out;
    },
    // accept keeps the pattern; two dismissals in a row retire it; never retires it at once.
    respond(suggestionId, answer) {
      const pattern = String(suggestionId).split("@")[0];
      if (answer === "accept") { state.dismissals[pattern] = 0; return { kept: true }; }
      if (answer === "never") { state.never.push(pattern); return { kept: false }; }
      if (answer !== "dismiss") throw new TypeError("answer must be accept, dismiss or never");
      state.dismissals[pattern] = (state.dismissals[pattern] ?? 0) + 1;
      if (state.dismissals[pattern] >= 2) { state.retired.push(pattern); return { kept: false }; }
      return { kept: true };
    },
    // The “What I've noticed” screen: every pattern with its evidence, so the owner can edit or delete any of them.
    patterns: () => detect().map(({ id, kind, label, app, evidence }) => ({ id, kind, label, app, evidence: evidence.map(dateText) })),
    forget(key) {
      state.events = state.events.filter(event => event.key !== key);
      state.retired = state.retired.filter(id => id !== `weekly:${key}` && id !== `daily:${key}`);
    },
    forgetAll() { state.events = []; state.retired = []; state.never = []; state.dismissals = {}; state.shown = []; },
    exportState: () => structuredClone(state),
    importState(saved) { Object.assign(state, structuredClone({ ...state, ...saved })); },
  };
}
