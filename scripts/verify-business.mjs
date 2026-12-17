import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodexRunnerError, createCodexRunner } from "../src/codex-runner.js";

const dataDir = process.env.AGENT_DATA_DIR ?? join(homedir(), ".personal-agent");
const evidence = process.env.AGENT_GOAL_EVIDENCE ?? fileURLToPath(new URL("../.goal-evidence", import.meta.url));
const runner = createCodexRunner({ dataDir });

async function verify() {
  const { status } = await runner.status();
  if (status !== "connected") throw new CodexRunnerError(status);
  const taskId = randomUUID();
  const abort = new AbortController();
  const events = [];
  let threadId;
  await assert.rejects(runner.run({ taskId, allowExternal: true, signal: abort.signal,
    prompt: "Harmless Personal Agent verification. Write a long outline of a fictional public park, using numbered bullets.",
    onEvent(event) {
      if (event.type === "thread") threadId = event.threadId;
      if (event.type === "progress") {
        events.push(event.status);
        if (event.status === "started") abort.abort();
      }
    },
  }), { code: "cancelled" });
  assert.ok(threadId && events.includes("started") && events.includes("interrupted"), "The official server did not confirm the interrupted turn.");

  const resumed = await createCodexRunner({ dataDir }).run({ taskId, threadId, allowExternal: true,
    prompt: "For this harmless Personal Agent verification, reply with only the words PARK FIXTURE VERIFIED.",
  });
  assert.equal(resumed.threadId, threadId);
  assert.match(resumed.text, /PARK FIXTURE VERIFIED/i);
  const proof = {
    id: "business-runner", kind: "live-account", status: "passed", observedAt: new Date().toISOString(), method: "npm run codex:verify",
    observations: {
      "business-account": "Official ChatGPT auth matched the privately bound Business account and forced workspace.",
      noninteractive: "The bundled Codex app-server returned the expected harmless text without interactive input.",
      events: "Observed structured thread binding and turn start events.",
      interrupt: "App-server reported an interrupted terminal turn after a turn/interrupt request.",
      resume: "A new runner instance used the saved exact task thread to get a verified reply.",
    },
  };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, "business-runner.json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("Verified the designated Business runner and saved redacted live evidence.");
}

try { await verify(); } catch (error) {
  console.error(error instanceof CodexRunnerError ? error.message : "The live Business verification did not meet every required check.");
  process.exitCode = 1;
}
