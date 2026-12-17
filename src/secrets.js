// API keys live in the operating system keychain, never in the database, settings or logs.
import { spawn } from "node:child_process";

const service = "personal-agent";
const validName = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function run(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, out }));
    child.stdin.end(input ?? "");
  });
}

// macOS keychain through `security -i`, so the key goes over stdin and never appears in a process list.
export function createKeychainSecrets({ exec = run } = {}) {
  return {
    async set(name, value) {
      if (!validName.test(name)) throw new TypeError("Invalid secret name.");
      if (typeof value !== "string" || !value || /[\r\n"\\]/.test(value)) throw new TypeError("Invalid secret value.");
      let result;
      try { result = await exec("security", ["-i"], `add-generic-password -a "${name}" -s "${service}" -w "${value}" -U\n`); }
      catch { throw new Error("The keychain is not available on this computer."); }
      if (result.code !== 0) throw new Error("The keychain refused to save the key.");
    },
    async get(name) {
      if (!validName.test(name)) throw new TypeError("Invalid secret name.");
      try {
        const result = await exec("security", ["find-generic-password", "-a", name, "-s", service, "-w"]);
        return result.code === 0 ? result.out.replace(/\r?\n$/, "") : null;
      } catch { return null; }
    },
    async remove(name) {
      if (!validName.test(name)) throw new TypeError("Invalid secret name.");
      let result;
      try { result = await exec("security", ["delete-generic-password", "-a", name, "-s", service]); }
      catch { return; } // No keychain here: nothing to remove.
      // 44 is "no such item".
      if (result.code !== 0 && result.code !== 44) throw new Error("The keychain refused to remove the key.");
    },
  };
}

// Removes anything that looks like a key from text that may be logged.
export function redactSecrets(text, known = []) {
  let out = String(text ?? "");
  for (const secret of known) if (secret && secret.length >= 8) out = out.split(secret).join("[key]");
  return out
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[key]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi, "[key]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[key]")
    .replace(/\bA(?:KIA|SIA)[0-9A-Z]{16}\b/g, "[key]")
    .replace(/\b(?:github_pat|gh[opsur])_[A-Za-z0-9_]{20,}\b/g, "[key]")
    .replace(/\b(?:sk|AIza|key|ghp|xox[abp])[-_A-Za-z0-9]{16,}\b/g, "[key]");
}
