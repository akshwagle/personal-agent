// "Keep working with the lid closed": the owner's setting, kept in the two-line file the root helper reads.
// This module never changes the system sleep setting itself; scripts/power-helper.mjs installs the helper that does.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { clampThreshold, defaultThreshold } from "./stay-awake-policy.js";

export const defaultPowerConfig = () => join(homedir(), "Library", "Application Support", "Personal Agent", "power.conf");
export const helperPath = "/Library/PrivilegedHelperTools/personal-agent-power.sh";

export const helperLabel = "local.personal-agent.power";

const readCommand = (command, args) => new Promise(resolve => {
  execFile(command, args, { timeout: 5000 }, (error, stdout) => resolve({ code: error ? 1 : 0, output: String(stdout) }));
});

// Both reads need no privileges. A helper switched off in Login Items keeps its file but is no longer loaded.
export async function readSleepStatus(run = readCommand) {
  const [loaded, settings] = await Promise.all([
    run("/bin/launchctl", ["print", `system/${helperLabel}`]), run("/usr/bin/pmset", ["-g"]),
  ]);
  return { helperLoaded: loaded.code === 0, sleepDisabled: settings.code === 0 && /^\s*SleepDisabled\s+1/m.test(settings.output) };
}

export function readPowerConfig(file) {
  const off = { enabled: false, threshold: defaultThreshold };
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 63) return off;
    const match = /^enabled=([01])\nthreshold=([1-8][0-9]|90)\n?$/.exec(readFileSync(file, "utf8"));
    return match ? { enabled: match[1] === "1", threshold: Number(match[2]) } : off;
  } catch { return off; }
}

export function writePowerConfig(file, { enabled, threshold }) {
  const saved = { enabled: enabled === true, threshold: clampThreshold(threshold) };
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `enabled=${saved.enabled ? 1 : 0}\nthreshold=${saved.threshold}\n`);
  chmodSync(temporary, 0o644);
  renameSync(temporary, file);
  return saved;
}

// `away` is the stored setting of the removed Away mode: { get(), set(value) }. `restore` shows the administrator prompt,
// so it runs only when the owner asks.
export function createStayAwakeSetting({ file, audit, helperInstalled = () => existsSync(helperPath), run, restore,
  power = () => ({ source: "ac", percent: 100 }), away = { get: () => null, set: () => {} } }) {
  const read = () => readPowerConfig(file);
  let status = { helperLoaded: false, sleepDisabled: false };
  const warningFor = ({ threshold }, leftOn) => {
    if (status.sleepDisabled && !status.helperLoaded) return "helper-off";
    const { source, percent } = power();
    if (status.sleepDisabled && source === "battery" && !(percent > threshold)) return "battery-low";
    return leftOn ? "away-left-on" : null;
  };
  const state = () => {
    const setting = read();
    const leftOn = away.get()?.on === true;
    return { ...setting, helperInstalled: helperInstalled(), ...status, warning: warningFor(setting, leftOn),
      offerRestore: leftOn || (status.sleepDisabled && !status.helperLoaded) };
  };
  const note = (action, detail) => { try { audit?.append({ actor: "owner", action, detail }); } catch { /* the log is best effort here */ } };
  const refresh = async () => {
    status = await readSleepStatus(run);
    // A loaded helper owns the sleep setting, so nothing is left over from Away mode.
    if (status.helperLoaded && away.get()?.on) away.set({ on: false });
    return state();
  };
  return {
    read,
    state,
    refresh,
    async restore() {
      if (!(await refresh()).offerRestore) throw new Error("The Mac can already sleep.");
      await restore();
      away.set({ on: false });
      note("sleep_restored", {});
      return refresh();
    },
    save(next) {
      note("stay_awake_set", writePowerConfig(file, next));
      return state();
    },
  };
}
