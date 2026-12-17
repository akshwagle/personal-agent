// Reads the power source and battery level on a Mac.

export function parsePmsetBattery(text) {
  const output = String(text);
  const source = /Now drawing from 'AC Power'/.test(output) ? "ac" : "battery";
  const percent = /InternalBattery.*\s(\d{1,3})%/.exec(output);
  // As in the helper, a level that cannot be read on battery counts as empty. A desktop Mac has no battery line and is on AC.
  const unread = source === "ac" ? 100 : 0;
  return { source, percent: percent && Number(percent[1]) <= 100 ? Number(percent[1]) : unread };
}

// run(command, args) -> Promise<{ code, output }>
export function createMacPower({ run }) {
  let last = { source: "ac", percent: 100 };
  const refresh = async () => {
    try { const { code, output } = await run("pmset", ["-g", "batt"]); if (code === 0) last = parsePmsetBattery(output); } catch { /* keep the last reading */ }
    return last;
  };
  return {
    refresh,
    source: () => last.source,
    batteryPercent: () => last.percent,
  };
}
