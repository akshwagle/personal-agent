import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

export const nativeActions = ["open-demo-window", "verify-demo-pasteboard"];
const execute = promisify(execFile);

export function nativeDisplayUnavailable(error) {
  const detail = typeof error?.stderr === "string" ? error.stderr.trim() : null;
  return error?.code === 1 && ["No macOS display is available to the bridge.", "No macOS display is available."].includes(detail);
}

export function createNativeBridge(executable) {
  if (executable && !isAbsolute(executable)) throw new Error("Use an absolute native bridge path");

  async function invoke(action, signal) {
    const { stdout } = await execute(executable, [action], { signal, cwd: "/", env: {}, timeout: 12_000, maxBuffer: 4096 });
    return JSON.parse(stdout);
  }

  return {
    async status() {
      if (!executable) return { available: false };
      try {
        const result = await invoke("status");
        if (result.schema !== "personal-agent.native-status/v1" || result.platform !== "macos") return { available: false };
        const capabilities = Object.fromEntries(["openDemoWindow", "verifyDemoPasteboard", "menuBar", "displayAvailable"]
          .map(name => [name, result.capabilities?.[name] === true]));
        const permissions = Object.fromEntries(["accessibility", "screenRecording", "microphone", "speechRecognition"].map(name => {
          const value = result.permissions?.[name];
          return [name, ["granted", "denied", "unavailable", "not-determined", "restricted", "unknown"].includes(value) ? value : "unknown"];
        }));
        return { available: true, capabilities, permissions };
      } catch {
        return { available: false };
      }
    },
    async run(action, signal) {
      if (!executable || !nativeActions.includes(action)) return null;
      const receipt = await invoke(action, signal);
      if (receipt.action !== action || receipt.verified !== true) return null;
      if (action === "open-demo-window") {
        if (receipt.title !== "Personal Agent Demo" || !Number.isSafeInteger(receipt.windowNumber) || receipt.windowNumber < 1) return null;
        return "AppKit verified that the Personal Agent Demo window was visible.";
      }
      return receipt.scope === "private-pasteboard" ? "AppKit wrote and read a fixture on its private pasteboard." : null;
    },
  };
}
