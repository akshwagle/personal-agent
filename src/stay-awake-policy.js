// When the Mac may stay awake with the lid closed, and when queued work should wait. The root helper
// (native/power-helper/personal-agent-power.sh) applies the same table to the system sleep setting.
export const defaultThreshold = 10;

export const clampThreshold = value => Number.isFinite(value) ? Math.min(90, Math.max(10, Math.round(value))) : defaultThreshold;

export function decide({ source, percent, enabled, threshold }) {
  if (!enabled) return { stayAwake: false, acceptWork: true, reason: "off" };
  if (source === "ac") return { stayAwake: true, acceptWork: true, reason: "charging" };
  if (percent > clampThreshold(threshold)) return { stayAwake: true, acceptWork: true, reason: "above-threshold" };
  return { stayAwake: false, acceptWork: false, reason: "battery-low" };
}
