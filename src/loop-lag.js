import { monitorEventLoopDelay } from "node:perf_hooks";

// The histogram records the whole gap between its timer's runs, so the interval itself is taken off.
export function createLoopLagMonitor({ intervalMs = 50 } = {}) {
  const histogram = monitorEventLoopDelay({ resolution: intervalMs });
  histogram.enable();
  return {
    p99: () => Math.max(0, histogram.percentile(99) / 1e6 - intervalMs),
    stop: () => { histogram.disable(); },
  };
}
