// Decides whether queued work should wait because the battery reached the owner's chosen level.
import { decide } from "./stay-awake-policy.js";

export function holdReason(power, setting) {
  return decide({ ...setting, source: power?.source, percent: Number(power?.percent) }).acceptWork ? null : "battery_low";
}
