import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { adminArguments, runPowerHelper } from "../scripts/power-helper.mjs";

const script = resolve("native/power-helper/personal-agent-power.sh");
const mac = process.platform === "darwin";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-helper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = name => join(dir, name);
  // The fake keeps SleepDisabled in a file, so a second run sees what the first one applied.
  writeFileSync(at("pmset"), `#!/bin/sh
case "$*" in
  "-g batt") /bin/cat '${at("battery")}' ;;
  "-g") printf 'System-wide power settings:\\n SleepDisabled\\t\\t%s\\n' "$(/bin/cat '${at("state")}')" ;;
  "-a disablesleep 0"|"-a disablesleep 1") printf '%s' "$3" > '${at("state")}'; printf '%s\\n' "$*" >> '${at("calls")}' ;;
  *) printf 'unexpected %s\\n' "$*" >> '${at("calls")}' ;;
esac
`);
  chmodSync(at("pmset"), 0o755);
  writeFileSync(at("state"), "0");
  const battery = (source, percent) => writeFileSync(at("battery"), `Now drawing from '${source}'\n -InternalBattery-0 (id=1234)\t${percent}%; discharging; 3:10 remaining present: true\n`);
  const run = (conf = at("power.conf")) => {
    const result = spawnSync("/bin/sh", [script], { env: { PMSET: at("pmset"), CONF: conf, LOG: at("log") }, timeout: 5000, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const lines = name => existsSync(at(name)) ? readFileSync(at(name), "utf8").trim().split("\n") : [];
  return { at, battery, run, state: () => readFileSync(at("state"), "utf8"), calls: () => lines("calls"), log: () => lines("log") };
}

test("applies pmset only on change", { skip: !mac }, t => {
  const f = fixture(t);
  writeFileSync(f.at("power.conf"), "enabled=1\nthreshold=30\n");
  f.battery("Battery Power", 31);
  f.run(); f.run();
  assert.deepEqual(f.calls(), ["-a disablesleep 1"]);
  f.battery("Battery Power", 30);
  f.run(); f.run();
  assert.deepEqual(f.calls(), ["-a disablesleep 1", "-a disablesleep 0"]);
  f.battery("AC Power", 5);
  f.run();
  assert.equal(f.state(), "1", "the charger keeps the Mac awake at any level");
  assert.equal(f.log().length, 3);
  assert.match(f.log()[0], /^\d{4}-\d\d-\d\dT[\d:]+Z disablesleep 1 \(above-threshold\)$/);
  assert.match(f.log()[1], /disablesleep 0 \(battery-low\)$/);
  assert.match(f.log()[2], /disablesleep 1 \(charging\)$/);
});

test("malformed config means disabled", { skip: !mac }, t => {
  const f = fixture(t);
  f.battery("AC Power", 80);
  const marker = f.at("ran");
  const bad = [
    "", "enabled=1\n", "enabled=1\nthreshold=9\n", "enabled=1\nthreshold=91\n", "enabled=2\nthreshold=20\n",
    "threshold=20\nenabled=1\n", "enabled=1\nthreshold=20\n\n", "enabled=1\r\nthreshold=20\r\n", " enabled=1\nthreshold=20\n",
    `enabled=1\nthreshold=$(/usr/bin/touch ${marker})\n`, `enabled=1\nthreshold=20; /usr/bin/touch ${marker}\n`, "enabled=1\n" + "threshold=20\n".repeat(5000),
  ];
  for (const text of bad) {
    writeFileSync(f.at("power.conf"), text);
    writeFileSync(f.at("state"), "1");
    f.run();
    assert.equal(f.state(), "0", JSON.stringify(text.slice(0, 60)));
  }
  assert.equal(existsSync(marker), false, "nothing in the file is ever run");
  // A link, a pipe, a folder and a missing file are all refused without waiting on them.
  writeFileSync(f.at("real"), "enabled=1\nthreshold=20\n");
  symlinkSync(f.at("real"), f.at("link"));
  execFileSync("/usr/bin/mkfifo", [f.at("pipe")]);
  for (const conf of [f.at("link"), f.at("pipe"), f.at("."), f.at("missing")]) {
    writeFileSync(f.at("state"), "1");
    f.run(conf);
    assert.equal(f.state(), "0", conf);
  }
});

test("an unreadable battery level on battery lets the Mac sleep", { skip: !mac }, t => {
  const f = fixture(t);
  writeFileSync(f.at("power.conf"), "enabled=1\nthreshold=30\n");
  writeFileSync(f.at("battery"), "Now drawing from 'Battery Power'\n");
  writeFileSync(f.at("state"), "1");
  f.run();
  assert.equal(f.state(), "0");
});

test("a hung battery read cannot freeze the helper", { skip: !mac }, t => {
  const f = fixture(t);
  writeFileSync(f.at("power.conf"), "enabled=1\nthreshold=30\n");
  const fake = readFileSync(f.at("pmset"), "utf8").replace(/"-g batt"\).*;;/, '"-g batt") exec /bin/sleep 60 ;;');
  writeFileSync(f.at("pmset"), fake);
  writeFileSync(f.at("state"), "1");
  const result = spawnSync("/bin/sh", [script], { env: { PMSET: f.at("pmset"), CONF: f.at("power.conf"), LOG: f.at("log") }, timeout: 20_000 });
  assert.equal(result.status, 0);
  assert.equal(f.state(), "0", "an unanswered reading lets the Mac sleep");
  const text = readFileSync(script, "utf8");
  assert.match(text, /alarm 5;\n\s*sysopen/, "the setting reader is bounded too");
  assert.doesNotMatch(text, /^[^#\n]*(?<!limit )"\$pmset" -/m, "every pmset call is bounded");
});

test("test overrides are ignored when the helper runs as root", () => {
  const text = readFileSync(script, "utf8");
  assert.match(text, /if \[ "\$\(\/usr\/bin\/id -u\)" != 0 \]; then\n(  [a-z]+=\$\{[A-Z]+:-[^}]*\}\n){3}fi\n/);
  assert.equal(text.match(/\$\{?(PMSET|CONF|LOG)\b/g).length, 3, "the overrides are read only inside that block");
  assert.doesNotMatch(text, /^\s*(\.|source|eval)\s/m);
});

test("the administrator command is fixed and the file contents travel only as encoded arguments", () => {
  const first = adminArguments("install", { helper: Buffer.from("one"), plist: Buffer.from("two") });
  const second = adminArguments("install", { helper: Buffer.from("'; rm -rf / #"), plist: Buffer.from("\"$(id)\"") });
  const text = args => args.slice(0, args.indexOf("--"));
  assert.deepEqual(text(first), text(second));
  for (const value of second.slice(second.indexOf("--") + 1)) assert.match(value, /^[A-Za-z0-9+/]+=*$/);
  const install = text(first).join("\n");
  assert.match(install, /with administrator privileges/);
  assert.match(install, /chown root:wheel/);
  assert.match(install, /chmod 0755 \/Library\/PrivilegedHelperTools\/personal-agent-power\.sh/);
  assert.match(install, /chmod 0644 \/Library\/LaunchDaemons\/local\.personal-agent\.power\.plist/);
  const remove = adminArguments("uninstall").join("\n");
  assert.match(remove, /bootout system\/local\.personal-agent\.power[\s\S]*pmset -a disablesleep 0/);
  assert.match(remove, /local\.personal-agent\.power\.plist; \/usr\/bin\/pmset -a disablesleep 0;/, "sleep is restored even if removal fails");
});

test("both administrator scripts compile and build a valid shell command", { skip: !mac }, t => {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-scripts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = { helper: Buffer.from("one"), plist: Buffer.from("two") };
  for (const action of ["install", "uninstall"]) {
    const args = adminArguments(action, files);
    // Only the command string is evaluated: the line that would run it as administrator is turned into a return.
    const dry = args.map(value => value.replace("do shell script ", "return ").replace(" with administrator privileges", ""));
    assert.doesNotMatch(dry.join(" "), /administrator|do shell script/);
    writeFileSync(join(dir, action), execFileSync("/usr/bin/osascript", dry));
    execFileSync("/bin/sh", ["-n", join(dir, action)]);
  }
});

test("install turns the setting on after the one prompt and uninstall turns it off; a refusal changes nothing", async t => {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "power.conf");
  const calls = [];
  let code = 1;
  const run = async (command, args) => { calls.push([command, ...args]); return { code, output: "" }; };
  await assert.rejects(runPowerHelper("install", { run, file }), /did not allow/);
  assert.equal(existsSync(file), false);
  code = 0;
  await runPowerHelper("install", { run, file });
  assert.equal(readFileSync(file, "utf8"), "enabled=1\nthreshold=10\n");
  await runPowerHelper("uninstall", { run, file });
  assert.equal(readFileSync(file, "utf8"), "enabled=0\nthreshold=10\n");
  assert.deepEqual(calls.map(call => call[0]), Array(3).fill("/usr/bin/osascript"));
});

test("the installer asks the one question and never installs the helper without a yes", () => {
  const text = readFileSync("scripts/install.sh", "utf8");
  assert.ok(text.includes("Let Personal Agent keep this Mac working with the lid closed while it is charging or above a battery level you choose? macOS will ask for your password once. [y/N]"));
  assert.match(text, /read -r answer <\/dev\/tty/);
});
