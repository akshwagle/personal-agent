import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { crc32, deflateSync } from "node:zlib";
import test from "node:test";
import { createCodexRunner } from "../src/codex-runner.js";

const identity = { email: "owner@example.invalid", workspaceId: "12345678-1234-4123-8123-123456789012" };
const account = { type: "chatgpt", email: identity.email, planType: "business" };
const threadId = "thr_fixture";
const turnId = "98765432-1234-4123-8123-123456789012";

function transport(handle) {
  const state = { requests: [], launches: [] };
  state.launch = (executable, args, options) => {
    state.launches.push({ executable, args, options });
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const wire = createInterface({ input: child.stdin });
    function end() {
      if (wire.closed) return;
      wire.close();
      child.stdout.end();
      queueMicrotask(() => child.emit("close", 0));
    }
    child.kill = end;
    child.stdin.on("finish", end);

    const message = packet => child.stdout.write(JSON.stringify(packet) + "\n");
    const notify = (method, params) => message({ method, params });
    wire.on("line", line => {
      const packet = JSON.parse(line);
      state.requests.push(packet);
      const respond = result => message({ id: packet.id, result });
      if (handle?.({ packet, respond, notify, message, options })) return;
      switch (packet.method) {
        case "initialize":
          respond({ platformOs: "macos" });
          break;
        case "config/read":
          respond({ config: {
            approval_policy: "never", model_provider: "openai", sandbox_mode: null, web_search: "disabled",
            forced_login_method: "chatgpt", forced_chatgpt_workspace_id: identity.workspaceId, project_doc_max_bytes: 0,
            cli_auth_credentials_store: "keyring", chatgpt_base_url: "https://chatgpt.com/backend-api/",
            features: {
              apps: false, browser_use: false, computer_use: false, hooks: false, memories: false, multi_agent: false,
              plugins: false, remote_plugin: false, shell_tool: false, skill_mcp_dependency_install: false,
            },
            mcp_servers: {},
            skills: { bundled: { enabled: false }, include_instructions: false },
            default_permissions: "pa-prompt-only",
            permissions: { "pa-prompt-only": { filesystem: {}, network: { enabled: false } } },
          } });
          break;
        case "account/read":
          respond({ requiresOpenaiAuth: true, account });
          break;
        case "account/rateLimits/read":
          respond({
            accountId: identity.workspaceId, ordinaryUsageAllowed: true,
            rateLimits: { primary: { usedPercent: 43 }, credits: { hasCredits: false } },
          });
          break;
        case "thread/start":
        case "thread/resume":
          respond({
            thread: { id: threadId, status: { type: "idle" } }, cwd: options.cwd, approvalPolicy: "never",
            sandbox: { type: "readOnly", networkAccess: false }, modelProvider: "openai", instructionSources: [],
            activePermissionProfile: { id: "pa-prompt-only", extends: null },
          });
          break;
        case "turn/start":
          respond({ turn: { id: turnId, status: "inProgress" } });
          notify("turn/started", { threadId, turn: { id: turnId } });
          notify("item/completed", { threadId, turnId, item: { type: "agentMessage", phase: "commentary", text: "Private draft step" } });
          notify("thread/tokenUsage/updated", {
            threadId, turnId, tokenUsage: { last: { inputTokens: 9, outputTokens: 8 } },
          });
          notify("item/completed", { threadId, turnId, item: { type: "agentMessage", text: "Harmless fixture result" } });
          notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", items: [] } });
          break;
        case "turn/steer":
          respond({ turnId });
          break;
        case "turn/interrupt":
          respond({});
          notify("turn/completed", { threadId, turn: { id: turnId, status: "interrupted", items: [] } });
          break;
      }
    });
    return child;
  };
  return state;
}

function fixture(t, handle, { setup = true, automaticReloadOff = true } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "personal-agent-runner-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const accountFile = join(dataDir, "codex-account.json");
  if (setup) {
    writeFileSync(accountFile, JSON.stringify({ version: 1, ...identity, bindingId: randomUUID(), automaticReloadOff }), { mode: 0o600 });
  }
  const harness = transport(handle);
  const create = () => createCodexRunner({ dataDir, launch: harness.launch });
  return { ...harness, runner: create(), create, accountFile, dataDir };
}

const work = () => ({ taskId: randomUUID(), prompt: "Draft a greeting", allowExternal: true });

test("Codex requires separate consent and private account setup before starting any runner", async t => {
  const { runner, launches } = fixture(t, null, { setup: false });
  await assert.rejects(runner.run({ ...work(), allowExternal: false }), { code: "consent_required" });
  await assert.rejects(runner.run(work()), { code: "account_setup" });
  assert.deepEqual(await runner.status(), { status: "account_setup" });
  assert.equal(launches.length, 0);
});

test("Codex rejects policy drift and a different account before reserving a thread", async t => {
  const changedPolicy = fixture(t, ({ packet, respond }) => {
    if (packet.method !== "config/read") return false;
    respond({ config: { forced_login_method: "chatgpt", features: { shell_tool: true } } });
    return true;
  });
  await assert.rejects(changedPolicy.runner.run(work()), { code: "policy" });
  assert.ok(!changedPolicy.requests.some(packet => packet.method === "account/read"));

  const wrongAccount = fixture(t, ({ packet, respond }) => {
    if (packet.method !== "account/read") return false;
    respond({ account: { ...account, email: "different@example.invalid" }, requiresOpenaiAuth: true });
    return true;
  });
  await assert.rejects(wrongAccount.runner.run(work()), { code: "account_mismatch" });
  assert.ok(!wrongAccount.requests.some(packet => packet.method === "account/rateLimits/read"));
});

test("Codex rejects overages, absent usage evidence and a different workspace", async t => {
  const cases = [
    [{ accountId: randomUUID() }, "account_mismatch"],
    [{ accountId: identity.workspaceId, ordinaryUsageAllowed: false }, "usage_limit"],
    [{ rateLimits: { credits: { hasCredits: true, unlimited: true } } }, "usage_unverified"],
    [{ rateLimits: { primary: { usedPercent: 100 } } }, "usage_limit"],
    [{}, "usage_unverified"],
  ];
  for (const [response, code] of cases) {
    const { runner, requests } = fixture(t, ({ packet, respond }) => {
      if (packet.method !== "account/rateLimits/read") return false;
      respond(response);
      return true;
    });
    await assert.rejects(runner.run(work()), { code });
    assert.ok(!requests.some(packet => packet.method === "thread/start"));
  }
});

test("Codex accepts documented quota reports and uses verified existing credits only with automatic reload off", async t => {
  const response = rateLimits => ({ packet, respond }) => {
    if (packet.method !== "account/rateLimits/read") return false;
    respond({ rateLimits });
    return true;
  };
  const included = fixture(t, response({ limitId: "codex", primary: { usedPercent: 25 } }));
  assert.equal((await included.runner.run(work())).text, "Harmless fixture result");
  const credits = response({ limitId: "codex", primary: { usedPercent: 100 }, credits: { hasCredits: true } });
  const unverified = fixture(t, credits, { automaticReloadOff: false });
  await assert.rejects(unverified.runner.run(work()), { code: "usage_unverified" });
  assert.ok(!unverified.requests.some(packet => packet.method === "turn/start"));
  const authorized = fixture(t, credits);
  assert.equal((await authorized.runner.run(work())).text, "Harmless fixture result");
});

test("Codex returns the final answer and bounded progress, then resumes the same task after a runner restart", async t => {
  const { runner, create, launches, requests } = fixture(t);
  const events = [];
  const task = { ...work(), onEvent: event => events.push(event) };
  assert.deepEqual(await runner.run(task), {
    text: "Harmless fixture result", threadId, usage: { inputTokens: 9, outputTokens: 8, estimated: true },
  });
  assert.deepEqual(events, [
    { type: "thread", threadId }, { type: "progress", status: "started" },
    { type: "usage", usage: { inputTokens: 9, outputTokens: 8, estimated: true } },
  ]);
  const [{ options, args }] = launches;
  assert.deepEqual(Object.keys(options.env).sort(), ["CODEX_HOME", "PATH"]);
  assert.ok(args.includes('forced_login_method="chatgpt"'));
  assert.ok(args.includes("features.shell_tool=false"));
  const firstTurn = requests.find(packet => packet.method === "turn/start");
  assert.equal(firstTurn.params.permissions, "pa-prompt-only");
  assert.deepEqual(firstTurn.params.input, [{ type: "text", text: task.prompt, text_elements: [] }]);
  const restarted = create();
  await assert.rejects(restarted.run({ ...task, taskId: randomUUID(), threadId }), { code: "task_link" });
  assert.equal((await restarted.run({ ...task, threadId })).text, "Harmless fixture result");
  assert.equal(requests.filter(packet => packet.method === "turn/start").length, 1);
  await restarted.run({ ...task, threadId, prompt: "Continue with a second greeting" });
  assert.equal(requests.filter(packet => packet.method === "thread/start").length, 1);
  assert.equal(requests.find(packet => packet.method === "thread/resume").params.threadId, threadId);
});

test("Codex reconciles an already completed service turn before sending more task input", async t => {
  const harness = fixture(t, ({ packet, respond }) => {
    if (packet.method !== "thread/turns/list") return false;
    respond({ data: [{ id: turnId, status: "completed", items: [{ type: "agentMessage", text: "Recovered the verified answer" }] }] });
    return true;
  });
  const task = work();
  await harness.runner.run(task);
  const { bindingId } = JSON.parse(readFileSync(harness.accountFile, "utf8"));
  const file = join(harness.dataDir, "codex", bindingId, "tasks", task.taskId + ".turn.json");
  const { promptDigest } = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ promptDigest, threadId, turnId, phase: "running" }));
  const answer = await harness.create().run({ ...task, threadId });
  assert.equal(answer.text, "Recovered the verified answer");
  assert.equal(harness.requests.filter(packet => packet.method === "turn/start").length, 1);
  assert.equal(harness.requests.filter(packet => packet.method === "thread/turns/list").length, 1);
});

test("Codex passes only the explicitly selected image from a private temporary path and deletes its copy", async t => {
  const chunk = (type, payload) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(payload.length);
    header.write(type, 4);
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), payload])));
    return Buffer.concat([header, payload, check]);
  };
  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  const header = chunk("IHDR", Buffer.from("00000001000000010806000000", "hex"));
  const pixels = chunk("IDAT", deflateSync(Buffer.from([0, 120, 130, 140, 255])));
  const end = chunk("IEND", Buffer.alloc(0));
  const clean = Buffer.concat([signature, header, pixels, end]);
  const png = Buffer.concat([signature, header, chunk("tEXt", Buffer.from("Title\0local-only metadata")), pixels, end]).toString("base64");
  let attachment;
  const { runner, launches } = fixture(t, ({ packet }) => {
    if (packet.method === "turn/start") {
      const [, image] = packet.params.input;
      assert.equal(image.type, "localImage");
      attachment = image.path;
      assert.equal(statSync(attachment).mode & 0o777, 0o600);
      assert.deepEqual(readFileSync(attachment), clean);
    }
    return false;
  });
  await assert.rejects(runner.run({ ...work(), allowExternal: false, image: png }), { code: "consent_required" });
  await assert.rejects(runner.run({ ...work(), image: Buffer.from("not a PNG").toString("base64") }), { code: "context_invalid" });
  await assert.rejects(runner.run({ ...work(), image: Buffer.concat([clean, Buffer.from("trailing")]).toString("base64") }), { code: "context_invalid" });
  assert.equal(launches.length, 0);
  assert.equal((await runner.run({ ...work(), image: png })).text, "Harmless fixture result");
  assert.ok(attachment);
  assert.equal(existsSync(attachment), false);
});

test("Codex persists the thread ID when the turn runs out of included usage", async t => {
  const { runner } = fixture(t, ({ packet, respond, notify }) => {
    if (packet.method !== "turn/start") return false;
    respond({ turn: { id: turnId } });
    notify("turn/completed", {
      threadId, turn: { id: turnId, status: "failed", items: [], error: { codexErrorInfo: "usageLimitExceeded" } },
    });
    return true;
  });
  const events = [];
  await assert.rejects(runner.run({ ...work(), onEvent: event => events.push(event) }), {
    code: "usage_limit", threadId,
  });
  assert.deepEqual(events, [{ type: "thread", threadId }]);
});

test("Codex steers and interrupts the active turn using its exact ID", async t => {
  const { runner, requests } = fixture(t, ({ packet, respond, notify }) => {
    if (packet.method !== "turn/start") return false;
    respond({ turn: { id: turnId } });
    notify("turn/started", { threadId, turn: { id: turnId } });
    return true;
  });
  const stop = new AbortController();
  let started;
  const live = new Promise(resolve => { started = resolve; });
  const result = runner.run({ ...work(), signal: stop.signal, onEvent: event => {
    if (event.status === "started") started();
  } });
  await live;
  await assert.rejects(runner.steer({ threadId, prompt: "Use two sentences" }), { code: "consent_required" });
  const steering = { threadId, prompt: "Use two sentences", allowExternal: true };
  await assert.rejects(runner.steer({ ...steering, beforeSteer() { throw new Error("Grant expired"); } }), /Grant expired/);
  assert.equal(requests.some(packet => packet.method === "turn/steer"), false);
  await runner.steer(steering);
  stop.abort();
  await assert.rejects(result, { code: "cancelled", threadId });
  assert.equal(requests.find(packet => packet.method === "turn/steer").params.expectedTurnId, turnId);
  assert.deepEqual(requests.find(packet => packet.method === "turn/interrupt").params, { threadId, turnId });
});

test("Codex denies action requests from the app-server and stops the turn", async t => {
  const { runner, requests } = fixture(t, ({ packet, respond, notify, message }) => {
    if (packet.method !== "turn/start") return false;
    respond({ turn: { id: turnId } });
    notify("turn/started", { threadId, turn: { id: turnId } });
    message({ id: 900, method: "item/commandExecution/requestApproval", params: { threadId, turnId } });
    return true;
  });
  await assert.rejects(runner.run(work()), { code: "policy", threadId });
  assert.equal(requests.find(packet => packet.id === 900).error.code, -32601);
  assert.ok(requests.some(packet => packet.method === "turn/interrupt"));
});

test("Codex interrupts an unexpected action as soon as it is reported", async t => {
  const { runner, requests } = fixture(t, ({ packet, respond, notify }) => {
    if (packet.method !== "turn/start") return false;
    respond({ turn: { id: turnId } });
    notify("item/started", { threadId, turnId, item: { type: "fileChange" } });
    return true;
  });
  await assert.rejects(runner.run(work()), { code: "policy", threadId });
  assert.ok(requests.some(packet => packet.method === "turn/interrupt"));
});

test("Codex sign-in saves a private binding after the browser confirmation and matching account", async t => {
  const loginId = randomUUID();
  const url = "https://auth.openai.com/oauth/authorize";
  let confirm;
  const { runner, accountFile } = fixture(t, ({ packet, respond, notify }) => {
    if (packet.method !== "account/login/start") return false;
    assert.equal(packet.params.type, "chatgpt");
    respond({ type: "chatgpt", authUrl: url, loginId });
    confirm = () => notify("account/login/completed", { loginId, success: true });
    return true;
  }, { setup: false });
  await runner.login({ ...identity, openBrowser(address) {
    assert.equal(address, url);
    assert.equal(existsSync(accountFile), false);
    confirm();
  } });
  assert.equal(statSync(accountFile).mode & 0o777, 0o600);
  assert.deepEqual(await runner.status(), { status: "connected" });
  await assert.rejects(runner.login({ ...identity, workspaceId: randomUUID() }), { code: "account_exists" });
});

test("Codex sign-in accepts the current Business plan variants and explains rejected account types without exposing identity", async t => {
  const cases = [
    [{ ...account, planType: "self_serve_business_prolite" }],
    [{ ...account, planType: "self_serve_business_usage_based" }],
    [{ ...account, planType: "prolite" }, /did not report a ChatGPT Business plan/],
    [{ ...account, email: "private-returned@example.invalid" }, /does not match the email entered in Terminal/],
    [{ type: "apiKey" }, /did not return a ChatGPT account/],
  ];
  for (const [returnedAccount, mismatch] of cases) {
    const loginId = randomUUID();
    let confirm;
    const { runner, accountFile, requests } = fixture(t, ({ packet, respond, notify }) => {
      if (packet.method === "account/login/start") {
        respond({ type: "chatgpt", authUrl: "https://auth.openai.com/oauth/authorize", loginId });
        confirm = () => notify("account/login/completed", { loginId, success: true });
      } else if (packet.method === "account/read") {
        respond({ requiresOpenaiAuth: true, account: returnedAccount });
      } else return false;
      return true;
    }, { setup: false });
    const signIn = runner.login({ ...identity, openBrowser() { confirm(); } });
    if (mismatch) {
      await assert.rejects(signIn, error => {
        assert.equal(error.code, "account_mismatch");
        assert.match(error.message, mismatch);
        assert.doesNotMatch(error.message, /@example\.invalid/);
        return true;
      });
      assert.equal(existsSync(accountFile), false);
    } else {
      assert.deepEqual(await signIn, { status: "connected" });
      assert.equal(statSync(accountFile).mode & 0o777, 0o600);
    }
    assert.ok(!requests.some(packet => packet.method === "turn/start"));
  }
});

test("Codex sign-in never opens an unrelated browser URL or stores an unverified binding", async t => {
  const { runner, accountFile } = fixture(t, ({ packet, respond }) => {
    if (packet.method !== "account/login/start") return false;
    respond({ type: "chatgpt", authUrl: "https://example.invalid/sign-in", loginId: randomUUID() });
    return true;
  }, { setup: false });
  await assert.rejects(runner.login({ ...identity, openBrowser() { assert.fail("Unexpected browser request"); } }), {
    code: "account_url",
  });
  assert.equal(existsSync(accountFile), false);
});

test("the runner policy still rejects mcp_servers", async t => {
  const { runner, requests } = fixture(t, ({ packet, respond }) => {
    if (packet.method !== "config/read") return false;
    respond({ config: {
      approval_policy: "never", model_provider: "openai", sandbox_mode: null, web_search: "disabled",
      forced_login_method: "chatgpt", forced_chatgpt_workspace_id: identity.workspaceId, project_doc_max_bytes: 0,
      cli_auth_credentials_store: "keyring", chatgpt_base_url: "https://chatgpt.com/backend-api/",
      features: { apps: false, browser_use: false, computer_use: false, hooks: false, memories: false, multi_agent: false,
        plugins: false, remote_plugin: false, shell_tool: false, skill_mcp_dependency_install: false },
      // The only difference from an accepted configuration.
      mcp_servers: { mine: { command: "node" } },
      skills: { bundled: { enabled: false }, include_instructions: false },
      default_permissions: "pa-prompt-only", permissions: { "pa-prompt-only": { filesystem: {}, network: { enabled: false } } },
    } });
    return true;
  });
  await assert.rejects(runner.run(work()), { code: "policy" });
  assert.ok(!requests.some(packet => packet.method === "thread/start"));
});
