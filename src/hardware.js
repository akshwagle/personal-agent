// Sizes the local model to the machine. The plan's floor is 8 GB of RAM with no GPU:
// the OS and a browser use about half of it, so the default local model must stay small.
import os from "node:os";

export function describeMachine(system = os) {
  return {
    ramGb: Math.round((system.totalmem() / 2 ** 30) * 10) / 10,
    freeGb: Math.round((system.freemem() / 2 ** 30) * 10) / 10,
    cores: system.cpus().length,
    arch: system.arch(),
    platform: system.platform(),
  };
}

// paramsB is billions of parameters at 4-bit; approxGb is the memory the loaded model needs.
const tiers = [
  { tier: "none", minRamGb: 0, paramsB: 0, approxGb: 0, reason: "Under 6 GB of RAM. Use a free-tier or own key; a local model would starve the system." },
  { tier: "small", minRamGb: 6, paramsB: 3, approxGb: 2, reason: "A 1 to 3 billion parameter model fits next to the system and a browser." },
  { tier: "medium", minRamGb: 16, paramsB: 8, approxGb: 5, reason: "A 7 to 8 billion parameter model fits with room left for the system." },
  { tier: "large", minRamGb: 32, paramsB: 14, approxGb: 9, reason: "A 14 billion parameter model fits with room left for the system." },
];

export function recommendLocalModel({ ramGb, gpu = false } = {}) {
  const ram = Number(ramGb);
  if (!Number.isFinite(ram) || ram < 0) throw new TypeError("ramGb must be a non-negative number");
  let pick = tiers[0];
  for (const tier of tiers) if (ram >= tier.minRamGb) pick = tier;
  const slow = !gpu && pick.paramsB >= 7;
  return {
    tier: pick.tier, paramsB: pick.paramsB, approxGb: pick.approxGb, reason: pick.reason,
    speedNote: pick.tier === "none" ? "" : slow ? "Without a GPU this is slow for multi-step work; answers stream as they arrive." : pick.tier === "small" ? "Best for simple commands and offline use. Harder reasoning works better with a key." : "",
  };
}

// Picks the largest installed model that fits the memory budget. `models` is `[{ name, sizeBytes }]` as `ollama list` reports.
export function pickInstalledModel(models, recommendation) {
  if (!recommendation || recommendation.tier === "none") return null;
  const budget = recommendation.approxGb * 2 ** 30 * 1.25;
  const fits = (models ?? []).filter(model => Number.isFinite(model.sizeBytes) && model.sizeBytes <= budget);
  fits.sort((a, b) => b.sizeBytes - a.sizeBytes);
  return fits[0]?.name ?? null;
}

// Unloads the local model after it has been idle, and at once under memory pressure.
export function createModelUnloader({ unload, idleMs = 60_000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let timer = null;
  const clear = () => { if (timer) { clearTimer(timer); timer = null; } };
  return {
    used() { clear(); timer = setTimer(() => { timer = null; unload(); }, idleMs); timer?.unref?.(); },
    pressure() { clear(); unload(); },
    stop: clear,
  };
}
