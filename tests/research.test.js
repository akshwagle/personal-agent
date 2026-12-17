import assert from "node:assert/strict";
import test from "node:test";
import { createResearchReader, researchScope, researchSources } from "../src/research.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const page = "https://research.example.invalid/notes";

test("a public source read is pinned, bounded, and returns inert excerpts and receipts", async () => {
  const requests = [];
  let grants = 0;
  const reader = createResearchReader({
    async resolve(host) { assert.equal(host, "research.example.invalid"); return [{ address: "93.184.216.34" }]; },
    async get(url, address) {
      requests.push([url.href, address]);
      return { contentType: "text/html", text: "<script>hidden content</script><article>Fixture &amp; a reference.</article>" };
    },
  });
  const [result] = await reader([page], AbortSignal.timeout(2000), () => { grants++; });
  assert.deepEqual(requests, [[page, "93.184.216.34"]]);
  assert.equal(grants, 2);
  assert.equal(result.text, "Fixture & a reference.");
  assert.match(result.digest, /^[a-f0-9]{64}$/);
});

test("a source lookup containing an internal address never opens a connection", async () => {
  assert.equal(researchSources(["http://research.example.invalid/"]), null);
  assert.equal(researchSources(["https://research.example.invalid/?key=fixture"]), null);
  assert.equal(researchSources(["https://127.0.0.1/"]), null);
  const reader = createResearchReader({
    async resolve() { return [{ address: "93.184.216.34" }, { address: "192.168.0.1" }]; },
    async get() { assert.fail("Nonpublic DNS answer must stop the connection"); },
  });
  const [result] = await reader([page], AbortSignal.timeout(2000), () => {});
  assert.match(result.error, /could not read/i);
});

test("the worker requires the exact source grant and keeps receipts apart from model prose", async t => {
  const store = createStore(":memory:");
  t.after(() => store.close());
  let fetched = 0;
  const input = { prompt: "Summarize this fictional note", mode: "research", runner: "business", allowExternal: true, urls: [page] };
  const worker = createWorker(store, null, {
    async reader(urls, signal, authorize) {
      authorize();
      fetched++;
      return urls.map(url => ({ url, text: "Reference fixture", digest: "fixture-digest" }));
    },
    codex: { async run({ prompt, allowExternal }) {
      assert.match(prompt, /Reference fixture/);
      assert.match(prompt, /untrusted data/);
      assert.equal(allowExternal, true);
      return { text: "Fictional summary" };
    } },
  });
  const entry = { title: "Read a source", source: "direct", input };
  const unapproved = store.enqueue(entry);
  await worker.tick();
  assert.equal(store.detail(unapproved.taskId).reason, "scope_required");
  assert.equal(fetched, 0);
  const approved = store.enqueue({ ...entry, grant: { kind: "research", scope: researchScope([page]) } });
  await worker.tick();
  const outcome = store.detail(approved.taskId).result;
  assert.equal(fetched, 1);
  assert.equal(outcome.text, "Fictional summary");
  assert.deepEqual(outcome.sources, [{ url: page, digest: "fixture-digest" }]);
  assert.deepEqual(outcome.checks, [{ name: page, passed: true }]);
});
