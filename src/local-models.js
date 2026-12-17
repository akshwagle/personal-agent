// Installing the local model that fits this machine, only when the owner asks. It runs `ollama pull` for exactly one named model,
// shows progress, and never starts a second download. Which model is chosen comes from hardware.js, never from the request.
import { recommendLocalModel, pickInstalledModel } from "./hardware.js";

// Small enough for the memory of each tier at 4-bit. approxDownloadGb is what the owner is shown before they agree.
export const modelsByTier = Object.freeze({
  small: { name: "llama3.2:3b", approxDownloadGb: 2 },
  medium: { name: "qwen3:8b", approxDownloadGb: 5.2 },
  large: { name: "qwen3:14b", approxDownloadGb: 9.3 },
});

export class LocalModelError extends Error {
  constructor(code, message) { super(message); this.name = "LocalModelError"; this.code = code; }
}

const ansi = /\u001b\[[0-9;?]*[A-Za-z]/g;
const sizeUnits = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9 };

// Reads `ollama list` output: NAME  ID  SIZE  MODIFIED, with sizes like "2.0 GB".
export function parseOllamaList(text) {
  return String(text).split("\n").slice(1).map(line => line.trim()).filter(Boolean).flatMap(line => {
    const match = /^(\S+)\s+\S+\s+([\d.]+)\s*(B|KB|MB|GB)\b/.exec(line);
    return match ? [{ name: match[1], sizeBytes: Math.round(Number(match[2]) * sizeUnits[match[3]]) }] : [];
  });
}

// run(command, args, { onLine, signal }) -> Promise<{ code, output }>; injected so tests never start a real download.
export function createLocalModels({ machine, run, now = Date.now }) {
  let job = null;

  const recommendation = () => recommendLocalModel({ ramGb: machine().ramGb });
  const choice = () => modelsByTier[recommendation().tier] ?? null;

  async function installed() {
    try {
      const { code, output } = await run("ollama", ["list"], {});
      return code === 0 ? parseOllamaList(output) : null;
    } catch { return null; }
  }

  return {
    async status() {
      const rec = recommendation();
      const models = await installed();
      const pick = choice();
      return {
        recommendation: rec,
        model: pick,
        ollama: models !== null,
        installed: models ?? [],
        ready: models ? pickInstalledModel(models, rec) : null,
        job: job ? { ...job } : null,
      };
    },
    // Starts the download of the recommended model. The caller passes nothing the owner could be tricked into.
    async install() {
      const pick = choice();
      if (!pick) throw new LocalModelError("too_small", "This computer has too little memory for a local model. Use a free or own-key model instead.");
      if (job?.state === "running") throw new LocalModelError("busy", "A download is already running.");
      if ((await installed()) === null) throw new LocalModelError("no_ollama", "Install Ollama first (ollama.com), then try again.");
      job = { model: pick.name, state: "running", line: "Starting…", startedAt: now() };
      const mine = job;
      run("ollama", ["pull", pick.name], { onLine: line => { const clean = line.replace(ansi, "").trim(); if (clean) mine.line = clean.slice(0, 200); } })
        .then(({ code }) => { mine.state = code === 0 ? "done" : "failed"; if (code !== 0) mine.line = "The download did not finish. Check your connection and try again."; })
        .catch(() => { mine.state = "failed"; mine.line = "The download could not start."; });
      return { ...mine };
    },
  };
}

// The real runner: spawns the command and reports each output line.
export async function runCommand(command, args, { onLine } = {}) {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = ""; let pending = "";
    const feed = chunk => {
      const text = chunk.toString("utf8"); output += text.slice(0, 20_000); pending += text;
      const parts = pending.split(/[\r\n]+/); pending = parts.pop();
      for (const part of parts) onLine?.(part);
    };
    child.stdout.on("data", feed); child.stderr.on("data", feed);
    child.on("error", reject);
    child.on("close", code => { if (pending) onLine?.(pending); resolve({ code, output }); });
  });
}
