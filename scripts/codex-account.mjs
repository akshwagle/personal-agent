import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { CodexRunnerError, createCodexRunner } from "../src/codex-runner.js";

const exec = promisify(execFile);
const dataDir = process.env.AGENT_DATA_DIR ?? join(homedir(), ".personal-agent");
const executable = process.env.AGENT_CODEX_EXECUTABLE;
const command = process.argv[2] ?? "status";

try {
  const runner = createCodexRunner({ dataDir, executable });
  if (command === "status") {
    const { status } = await runner.status();
    if (status === "connected") console.log("The local Codex runner is connected to the configured Business workspace.");
    else throw new CodexRunnerError(status);
  } else if (command === "probe") {
    const scratch = mkdtempSync(join(tmpdir(), "personal-agent-codex-probe-"));
    try {
      writeFileSync(join(scratch, "codex-account.json"), JSON.stringify({
        version: 1, bindingId: randomUUID(), email: "probe@example.invalid", workspaceId: randomUUID(),
      }), { mode: 0o600 });
      await createCodexRunner({ dataDir: scratch, executable }).probeLocal();
      console.log("Verified local Codex app-server startup, signed-out account detection and a restricted thread without a model turn.");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } else if (command === "login" && stdin.isTTY) {
    const input = createInterface({ input: stdin, output: stdout });
    let email;
    let workspaceId;
    let automaticReloadOff;
    try {
      email = (await input.question("Designated ChatGPT email: ")).trim();
      workspaceId = (await input.question("Selected Business workspace ID: ")).trim();
      automaticReloadOff = (await input.question("Have you verified Automatic reload is off in that workspace’s Billing settings? [y/N] ")).trim().toLowerCase() === "y";
    } finally {
      input.close();
    }
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.once("SIGINT", cancel);
    try {
      await runner.login({
        email, workspaceId, automaticReloadOff, signal: stop.signal,
        async openBrowser(url) {
          await exec("/usr/bin/open", [url], { timeout: 10_000 });
          console.log("Finish ChatGPT sign-in in the browser and select the configured Business workspace.");
        },
      });
      console.log("Verified the local Codex runner account and Business plan.");
    } finally {
      process.off("SIGINT", cancel);
    }
  } else {
    console.error("Run node scripts/codex-account.mjs status or probe, or use login in an interactive Mac terminal.");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof CodexRunnerError ? error.message : "The local Codex account operation did not finish.");
  process.exitCode = 1;
}
