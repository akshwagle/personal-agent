// A quiet periodic check. It only runs the read-only work it is given (suggestions and briefs), never an external action.
// Off when the interval is zero, silent during quiet hours, and held while the stop switch is on.

export function createHeartbeat({ everyMs, quiet, killed, run, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let busy = false;
  let timer = null;
  let running = false;

  async function tick() {
    if (killed()) return "stopped";
    if (quiet()) return "quiet";
    if (busy) return "busy";
    busy = true;
    try {
      await run();
      return "ran";
    } catch {
      return "failed";
    } finally {
      busy = false;
    }
  }

  function schedule() {
    if (!running) return;
    timer = setTimer(async () => { await tick(); schedule(); }, everyMs);
    timer?.unref?.();
  }

  return {
    tick,
    start() {
      if (!(everyMs > 0) || running) return;
      running = true;
      schedule();
    },
    stop() {
      running = false;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}
