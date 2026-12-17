import assert from "node:assert/strict";
import test from "node:test";
import { createLocalModels, LocalModelError, modelsByTier, parseOllamaList } from "../src/local-models.js";

const list = "NAME            ID            SIZE      MODIFIED\nllama3.2:3b     abc123        2.0 GB    2 days ago\nqwen3:14b       def456        9.3 GB    1 day ago\n";

function setup(ramGb, over = {}) {
  const calls = []; let release; const gate = new Promise(resolve => { release = resolve; });
  const run = async (command, args, options) => {
    calls.push([command, ...args]);
    if (args[0] === "list") { if (over.noOllama) throw new Error("ENOENT"); return { code: 0, output: list }; }
    options.onLine?.("\u001b[1Gpulling manifest");
    options.onLine?.("pulling abc: 45% ▕████    ▏ 0.9 GB/2.0 GB");
    await gate;
    return { code: over.pullCode ?? 0, output: "" };
  };
  return { models: createLocalModels({ machine: () => ({ ramGb }), run }), calls, release };
}

test("an 8 GB machine is offered the small model and an installed model that fits is reported ready", async () => {
  const s = setup(8);
  const status = await s.models.status();
  assert.equal(status.model.name, modelsByTier.small.name);
  assert.equal(status.recommendation.tier, "small");
  assert.equal(status.ollama, true);
  assert.equal(status.ready, "llama3.2:3b", "The 14B model is installed but does not fit an 8 GB machine.");
});

test("only the recommended model is ever pulled, one at a time, with progress and an honest ending", async () => {
  const s = setup(8);
  const first = await s.models.install();
  assert.equal(first.model, "llama3.2:3b");
  await assert.rejects(s.models.install(), error => error instanceof LocalModelError && error.code === "busy");
  assert.deepEqual(s.calls.filter(call => call[1] === "pull"), [["ollama", "pull", "llama3.2:3b"]]);
  assert.match((await s.models.status()).job.line, /45%/);
  s.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await s.models.status()).job.state, "done");

  const failing = setup(16, { pullCode: 1 });
  await failing.models.install(); failing.release();
  await new Promise(resolve => setImmediate(resolve));
  const done = (await failing.models.status()).job;
  assert.equal(done.state, "failed");
  assert.match(done.line, /did not finish/);
});

test("a machine that is too small or has no Ollama gets a plain reason and nothing is downloaded", async () => {
  const tiny = setup(4);
  await assert.rejects(tiny.models.install(), { code: "too_small" });
  const none = setup(8, { noOllama: true });
  await assert.rejects(none.models.install(), { code: "no_ollama" });
  assert.equal((await none.models.status()).ollama, false);
  assert.equal(none.calls.some(call => call[1] === "pull"), false);
});

test("ollama list output is parsed into names and byte sizes", () => {
  assert.deepEqual(parseOllamaList(list), [{ name: "llama3.2:3b", sizeBytes: 2_000_000_000 }, { name: "qwen3:14b", sizeBytes: 9_300_000_000 }]);
  assert.deepEqual(parseOllamaList(""), []);
});

test("the dashboard routes need a session, report the local model and refuse a second download", async t => {
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"); const { join } = await import("node:path"); const { Readable } = await import("node:stream");
  const { createAgentServer } = await import("../src/server.js"); const { createStore } = await import("../src/store.js");
  const { createWorker } = await import("../src/worker.js"); const { workflowInput } = await import("../src/workspace.js");
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-local-")));
  const store = createStore(join(dataDir, "tasks.sqlite"), Date.now, { validateWorkflow: workflowInput });
  const s = setup(8);
  const server = createAgentServer({ store, worker: createWorker(store, null, { dataDir }), token: "fixture-only", dataDir, localModels: s.models });
  server.address = () => ({ port: 4103 });
  const [handler] = server.listeners("request");
  t.after(() => { store.close(); rmSync(dataDir, { force: true, recursive: true }); });
  const host = "127.0.0.1:4103";
  async function send(method, url, body, headers = {}) {
    const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers: { host, ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) } });
    const response = { writeHead(status, h) { Object.assign(this, { status, headers: h }); }, end(raw) { this.raw = String(raw); } };
    await handler(request, response);
    return { ...response, get data() { return JSON.parse(response.raw); } };
  }
  const cookie = (await send("GET", "/")).headers["Set-Cookie"].split(";")[0];
  const browser = (m, u, b) => send(m, u, b, { cookie, origin: "http://" + host });
  assert.equal((await send("GET", "/api/local-model")).status, 401);
  assert.equal((await browser("GET", "/api/local-model")).data.model.name, "llama3.2:3b");
  assert.equal((await browser("POST", "/api/local-model/install", { model: "evil:latest" })).data.model, "llama3.2:3b", "The request cannot choose the model.");
  assert.equal((await browser("POST", "/api/local-model/install", {})).status, 409);
  s.release();
});

test("the local runner frees the model after an idle minute, and at once when memory is short", async t => {
  const { createServer } = await import("node:http");
  const { createLocalDraftRunner } = await import("../src/worker.js");
  const seen = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/api/tags") return response.end(JSON.stringify({ models: [{ name: "fixture", size: 123, details: { format: "gguf" } }] }));
      seen.push(JSON.parse(Buffer.concat(chunks)).keep_alive);
      response.end(JSON.stringify({ done: true, done_reason: "stop", message: { role: "assistant", content: "ok" } }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await createLocalDraftRunner("fixture", server.address().port, { freeGb: () => 6 })("hi", AbortSignal.timeout(5000));
  await createLocalDraftRunner("fixture", server.address().port, { freeGb: () => 0.8 })("hi", AbortSignal.timeout(5000));
  assert.deepEqual(seen, ["60s", 0]);
});
