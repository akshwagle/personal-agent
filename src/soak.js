// A long-running self-test for the 1.0 gate: an isolated worker runs a harmless task every interval for the chosen hours,
// memory is sampled after each one, and any task that has not finished is counted as stuck.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "./store.js";
import { createWorker } from "./worker.js";

const mb = 1024 * 1024;

export async function runSoak({ hours = 24, taskEveryMs = 10_000, taskTimeoutMs = 30_000, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  memory = () => process.memoryUsage().rss, draft = async () => "ok", onProgress = () => {} } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "personal-agent-soak-"));
  const store = createStore(join(directory, "tasks.sqlite"), Date.now);
  try {
    const worker = createWorker(store, draft, { dataDir: directory });
    const started = now();
    const samples = [];
    let tasksRun = 0; let stuckTasks = 0;
    while (now() - started < hours * 3_600_000) {
      const task = store.enqueue({ source: "direct", title: "Soak", grant: { kind: "none", scope: "none" }, key: `soak-${tasksRun}`,
        input: { prompt: "Say hello in five words", mode: "chat", runner: "ollama", allowExternal: false, attachments: [] } });
      tasksRun += 1;
      let timer;
      await Promise.race([worker.tick(), new Promise(resolve => { timer = setTimeout(resolve, taskTimeoutMs); timer.unref?.(); })]);
      clearTimeout(timer);
      if (store.detail(task.taskId)?.state !== "completed") stuckTasks += 1;
      samples.push(memory());
      if (tasksRun % 60 === 0) onProgress({ tasksRun, stuckTasks, elapsedHours: (now() - started) / 3_600_000 });
      await sleep(taskEveryMs);
    }
    // Memory settles during the first few tasks, so growth is measured from after that warm-up.
    const warm = Math.min(samples.length - 1, Math.max(1, Math.floor(samples.length * 0.05)));
    const memoryGrowthMb = samples.length > 1 ? Math.max(0, Math.round(((samples.at(-1) - samples[warm]) / mb) * 10) / 10) : 0;
    return { hours: Math.round(((now() - started) / 3_600_000) * 10) / 10, tasksRun, stuckTasks, memoryGrowthMb };
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
}
