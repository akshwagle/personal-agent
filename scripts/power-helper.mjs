// Installs, removes or reports the root helper that keeps this Mac working with the lid closed.
//   node scripts/power-helper.mjs install|uninstall|status
// install and uninstall show macOS's own password prompt once; this code never sees the password.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultPowerConfig, helperLabel as label, helperPath, readPowerConfig, readSleepStatus, writePowerConfig } from "../src/away.js";

const daemonPath = `/Library/LaunchDaemons/${label}.plist`;
const source = name => readFileSync(new URL(`../native/power-helper/${name}`, import.meta.url));

// The command text is fixed. The two files are read before the prompt and handed over as base64 arguments, so what
// root writes is what was read here, whatever happens to the checkout while the password prompt is open.
const place = (item, path, mode) =>
  ` && /usr/bin/printf %s " & quoted form of (item ${item} of argv) & " | /usr/bin/base64 -D > ${path}` +
  ` && /usr/sbin/chown root:wheel ${path} && /bin/chmod ${mode} ${path}`;
const installScript = [
  "on run argv",
  `do shell script "umask 022 && /bin/mkdir -p /Library/PrivilegedHelperTools` +
    place(1, helperPath, "0755") + place(2, daemonPath, "0644") +
    ` && { /bin/launchctl bootout system/${label} 2>/dev/null; /bin/launchctl enable system/${label}; ` +
    `/bin/launchctl bootstrap system ${daemonPath}; }" with administrator privileges`,
  "end run",
];
const uninstallScript = [
  `do shell script "{ /bin/launchctl bootout system/${label} 2>/dev/null; /bin/rm -f ${helperPath} ${daemonPath}; ` +
    `/usr/bin/pmset -a disablesleep 0; }" with administrator privileges`,
];

export function adminArguments(action, files) {
  const script = action === "install" ? installScript : uninstallScript;
  const args = script.flatMap(line => ["-e", line]);
  return action === "install" ? [...args, "--", files.helper.toString("base64"), files.plist.toString("base64")] : args;
}

const runCommand = (command, args) => new Promise(resolve => {
  execFile(command, args, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, output: String(stdout), error: String(stderr ?? "") }));
});

export async function runPowerHelper(action, { run = runCommand, file = defaultPowerConfig() } = {}) {
  if (action === "status") {
    const { helperLoaded, sleepDisabled } = await readSleepStatus(run);
    return { installed: existsSync(helperPath) && existsSync(daemonPath), loaded: helperLoaded, sleepDisabled, ...readPowerConfig(file) };
  }
  if (action !== "install" && action !== "uninstall") throw new Error("Use: node scripts/power-helper.mjs install|uninstall|status");
  const files = action === "install" ? { helper: source("personal-agent-power.sh"), plist: source(`${label}.plist`) } : undefined;
  const { code, error = "" } = await run("/usr/bin/osascript", adminArguments(action, files));
  if (code !== 0) {
    if (/-128|User canceled/i.test(error)) throw new Error("You cancelled the password prompt, so nothing changed.");
    const detail = error.replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error("The Mac did not allow the change." + (detail ? ` (${detail})` : ""));
  }
  return writePowerConfig(file, { ...readPowerConfig(file), enabled: action === "install" });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPowerHelper(process.argv[2]).then(result => console.log(JSON.stringify(result, null, 2)), error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
