import { execFileSync } from "node:child_process";

// macOS records the time of the last wake (including dark wakes) in kern.waketime.
// The aggregate verifier compares it before and after a check: a change means the Mac slept during that check,
// so its timeouts measured sleep rather than the fixture.
export function parseWakeTime(text) {
  const match = /\{\s*sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)\s*\}/.exec(text ?? "");
  return match ? Number(match[1]) * 1000 + Math.floor(Number(match[2]) / 1000) : null;
}

export function lastWakeTime({ platform = process.platform,
  read = () => execFileSync("/usr/sbin/sysctl", ["-n", "kern.waketime"], { encoding: "utf8", timeout: 2000 }) } = {}) {
  if (platform !== "darwin") return null;
  try { return parseWakeTime(read()); } catch { return null; }
}
