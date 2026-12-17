import { spawn } from "node:child_process";

// The non-blocking form of spawnSync. The child starts before this returns its promise, so a check made
// just before the call stays adjacent to the use. A run that times out or overflows never reports a code.
export function runAsync(cmd, args, { input, timeoutMs, maxBuffer = 1024 * 1024, cwd, env } = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd, env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const output = { stdout: [], stderr: [] };
    let size = 0;
    let error;
    let force;
    function stop(code) {
      if (error) return;
      error = Object.assign(new Error(`${cmd} ${code}`), { code });
      child.kill("SIGTERM");
      force = setTimeout(() => child.kill("SIGKILL"), 1000);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    const timer = timeoutMs ? setTimeout(() => stop("ETIMEDOUT"), timeoutMs) : undefined;
    for (const name of ["stdout", "stderr"]) {
      child[name]?.on("data", data => {
        size += data.length;
        if (size > maxBuffer) stop("ENOBUFS");
        else output[name].push(data);
      });
    }
    child.on("error", failure => { error ??= failure; });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(force);
      resolve({ code: error ? null : code, signal: signal ?? (child.pid && error ? "SIGTERM" : null),
        stdout: Buffer.concat(output.stdout), stderr: Buffer.concat(output.stderr), ...(error ? { error } : {}) });
    });
    // A child that exits before reading its input reports that through its exit code.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}
