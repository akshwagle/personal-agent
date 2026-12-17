// A plain health report. Each check says what is wrong and the one thing to do about it.
// A check that throws is reported as unable to run; its error text is never shown, because it may hold private details.

export async function runDoctor({ checks }) {
  const results = [];
  for (const check of checks) {
    try {
      const { ok, message, fix } = await check.run();
      results.push({ id: check.id, ok: ok === true, message: String(message ?? ""), ...(ok === true || !fix ? {} : { fix: String(fix) }) });
    } catch {
      results.push({ id: check.id, ok: false, message: "This check could not run.", fix: "Run the health check again." });
    }
  }
  return { ok: results.every(result => result.ok), results };
}

// Nothing of ours opens another app on the phone by itself. These are the ways a process of ours could do it. A line about our own
// app (the runner's install check starts it) is fine, and the one Kotlin file that wraps a command-gated launch is allowed.
const launchPatterns = [/\bam\s+start\b/, /["']am["']\s*,\s*["']start["']/, /\bcmd\s+activity\s+start\b/, /["']activity["']\s*,\s*["']start["']/, /\bmonkey\b[^\n]*\s-p\b/, /getLaunchIntentForPackage/];
const ownApp = "local.personalagent.android";

/** Every line in `files` ({ path, text }) that starts another app. Empty when clean. */
export function findStrayLaunches(files) {
  const found = [];
  for (const file of files) {
    if (/(^|\/)LaunchGuard\.kt$/.test(file.path)) continue;
    const text0 = String(file.text);
    const ownsPkg = new RegExp(`^\\s*pkg=["']?${ownApp.replace(/\./g, "\\.")}`, "m").test(text0);
    text0.split("\n").forEach((text, index) => {
      // A line about our own app is fine, a search for the words "am start" is not a launch, and "$pkg" is ours in a script that sets it so.
      if (text.includes(ownApp) || /\bgrep\b/.test(text) || (ownsPkg && /\$\{?pkg\}?\//.test(text))) return;
      if (launchPatterns.some(pattern => pattern.test(text))) found.push({ path: file.path, line: index + 1 });
    });
  }
  return found;
}

const minimumNode = 22;
const runnerStaleMs = 5 * 60 * 1000;
const runnerBusyMs = 60 * 60 * 1000;

export function defaultChecks({ nodeVersion = process.version, exec, stopped, runnerBeatAt, runnerStatus = () => null, launchFiles = null, now = Date.now }) {
  return [
    {
      id: "node",
      run: async () => {
        const major = Number(/^v?(\d+)/.exec(nodeVersion)?.[1]);
        return major >= minimumNode
          ? { ok: true, message: `Node ${nodeVersion}` }
          : { ok: false, message: `Node ${nodeVersion} is too old.`, fix: `Install Node ${minimumNode} or newer.` };
      },
    },
    {
      id: "python",
      run: async () => {
        const result = await exec("/usr/bin/python3", ["--version"]).catch(() => ({ code: 127 }));
        return result.code === 0
          ? { ok: true, message: "Python is installed." }
          : { ok: false, message: "Python is missing, so folder reads cannot run.", fix: "Run xcode-select --install in Terminal once." };
      },
    },
    // Only the running worker knows its stop state, so the check exists only when the caller can supply it.
    ...(stopped ? [{
      id: "stop-switch",
      run: async () => stopped()
        ? { ok: false, message: "The agent is stopped and will not claim tasks.", fix: "Press Resume in the dashboard." }
        : { ok: true, message: "The agent is running." },
    }] : []),
    // The caller supplies our own scripts and sources, because this module reads no files.
    ...(launchFiles ? [{
      id: "no-stray-launch",
      run: async () => {
        const found = findStrayLaunches(await launchFiles());
        return found.length === 0
          ? { ok: true, message: "Nothing of ours opens a phone app without a command." }
          : { ok: false, message: `Something opens another app: ${found.slice(0, 3).map(item => `${item.path}:${item.line}`).join(", ")}.`, fix: "Remove that launch, or make it run only for a command the owner gave." };
      },
    }] : []),
    {
      id: "runner",
      run: async () => {
        const beat = runnerBeatAt();
        const age = beat ? now() - beat : Infinity;
        // The runner does not beat while it runs one long check. A "running" status written within the last hour counts as busy, not stopped.
        const status = runnerStatus();
        if (age > runnerStaleMs && status && /^\S+ running\b/.test(status.line) && now() - status.at <= runnerBusyMs) return { ok: true, message: "The Mac runner is busy with a check." };
        return age <= runnerStaleMs
          ? { ok: true, message: "The Mac runner is answering." }
          : { ok: false, message: "The Mac runner has not answered recently.", fix: "Run bash .goal-evidence/claude-handoff/runner.sh in Terminal and leave it open." };
      },
    },
  ];
}
