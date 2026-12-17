import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { gitCredentialArguments, githubCredentialFd } from "../src/github-git-credential.js";

const owner = "fixture-owner";
const repository = "fixture-repo";
const fields = { protocol: "https", host: "github.com", path: owner + "/" + repository + ".git" };
const secret = "ghs_fixture_0123456789abcdef.1234";
const helper = fileURLToPath(new URL("../src/github-git-credential.js", import.meta.url));
const request = traits => Object.entries({ ...fields, ...traits }).map(([key, value]) => key + "=" + value).join("\n") + "\n\n";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "personal-agent-git-credential-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const store = join(cwd, "fallback-called");
  const env = { PATH: "/usr/bin:/bin", LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/usr/bin/false", SSH_ASKPASS: "/usr/bin/false", GIT_ALLOW_PROTOCOL: "" };
  const options = gitCredentialArguments(owner, repository);
  const fallback = ["-c", "credential.helper=!touch '" + store + "'"];

  async function run(executable, args, input, { token = secret, fd = true, delay = false } = {}) {
    assert.ok(!JSON.stringify(args).includes(secret));
    assert.ok(!JSON.stringify(env).includes(secret));
    const stdio = ["pipe", "pipe", "pipe"];
    if (fd) {
      stdio.push(...Array(githubCredentialFd - stdio.length).fill("ignore"));
      stdio.push("pipe");
    }
    const child = spawn(executable, args, { cwd, env, stdio, timeout: 3000 });
    const out = [];
    const errors = [];
    child.stdout.on("data", chunk => out.push(chunk));
    child.stderr.on("data", chunk => errors.push(chunk));
    child.stdin.on("error", () => {});
    child.stdio[githubCredentialFd]?.on("error", () => {});
    child.stdin.end(input);
    function send() {
      child.stdio[githubCredentialFd]?.end(Buffer.from(token));
    }
    if (delay) setTimeout(send, 100).unref();
    else send();
    const [code] = await once(child, "close");
    const stdout = Buffer.concat(out).toString();
    assert.ok(!Buffer.concat(errors).includes(secret));
    for (const chunk of out) chunk.fill(0);
    for (const name of readdirSync(cwd)) assert.ok(!readFileSync(join(cwd, name)).includes(secret));
    return { code, stdout };
  }

  return {
    store,
    fill(input, args = [], extra) { return run("/usr/bin/git", [...options, ...args, "credential", "fill"], input, extra); },
    direct(input, action = "get", extra) { return run(process.execPath, [helper, owner, repository, action], input, extra); },
    setupFallback() {
      const config = join(cwd, "global");
      writeFileSync(config, "[credential]\nhelper = !touch '" + store + "'\n", { mode: 0o600 });
      env.GIT_CONFIG_GLOBAL = config;
    },
    fallback,
  };
}

test("Apple Git passes one synthetic App token from the anonymous descriptor to the exact HTTPS path", async t => {
  const f = fixture(t);
  f.setupFallback();
  const result = await f.fill(request(), [], { delay: true });
  assert.equal(result.code, 0);
  assert.ok(result.stdout.includes("username=x-access-token\n"));
  assert.ok(result.stdout.includes("password=" + secret + "\n"));
  assert.equal(existsSync(f.store), false);
});

test("Git rejects another protocol, host, port, repository or actor without invoking fallback", async t => {
  const f = fixture(t);
  for (const bad of [{ protocol: "http" }, { host: "github.com.invalid" }, { host: "github.com:443" },
    { path: "fixture-owner/other-repo.git" }, { path: "different-owner/fixture-repo.git" }, { username: "another-actor" }]) {
    const result = await f.fill(request(bad), f.fallback);
    assert.equal(result.code, 128);
    assert.equal(result.stdout, "");
  }
  assert.equal(existsSync(f.store), false);
  assert.throws(() => gitCredentialArguments("fixture'owner", repository));
  assert.throws(() => gitCredentialArguments(owner, "repo.git"));
});

test("the helper refuses ambiguous requests, malformed tokens or missing descriptors and never stores them", async t => {
  const f = fixture(t);
  const repeated = request().replace("\n\n", "\nhost=github.com\n\n");
  for (const input of [repeated, request({ path: fields.path + " " }), request({ password: "received-password" }),
    request({ host: "github.com\r" }), request({ protocol: "h".repeat(8192) })]) {
    assert.deepEqual(await f.direct(input), { code: 0, stdout: "quit=true\n\n" });
  }
  assert.deepEqual(await f.fill(request(), f.fallback, { fd: false }), { code: 128, stdout: "" });
  assert.equal(existsSync(f.store), false);
  assert.deepEqual(await f.direct(request(), "get", { token: "ghs_fixture_0123456789abcdef\nusername=another" }), { code: 0, stdout: "quit=true\n\n" });
  for (const action of ["store", "erase", "other"]) assert.deepEqual(await f.direct(request(), action), { code: 0, stdout: "" });
});
