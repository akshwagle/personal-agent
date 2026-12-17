import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { lookupApp } from "../src/mcp-registry.js";

const directory = JSON.parse(readFileSync(new URL("../src/mcp-directory.json", import.meta.url), "utf8"));
const registryReply = servers => ({ ok: true, json: async () => ({ servers }) });

test("every directory entry names an https endpoint and the vendor documentation that gives it", () => {
  for (const entry of directory.entries) {
    assert.match(entry.endpoint, /^https:\/\//, entry.key);
    assert.match(entry.sourceUrl, /^https:\/\//, entry.key);
    assert.ok(entry.names.length && entry.title && entry.publisher, entry.key);
  }
  const keys = directory.entries.map(entry => entry.key);
  for (const key of ["swiggy", "instamart", "dineout", "zomato", "github", "slack", "gmail", "drive", "calendar"]) assert.ok(keys.includes(key), key);
  assert.equal(directory.entries.find(entry => entry.key === "instamart").endpoint, "https://mcp.swiggy.com/im");
});

test("a directory app is found without any network request", async () => {
  let requests = 0;
  const found = await lookupApp("Swiggy", { fetch: async () => { requests += 1; return registryReply([]); } });
  assert.equal(found.source, "directory");
  assert.equal(found.endpoint, "https://mcp.swiggy.com/food");
  assert.equal(requests, 0);
});

test("a registry hit carries its publisher and address, and only the registry was asked", async () => {
  const urls = [];
  const fetch = async url => { urls.push(String(url)); return registryReply([
    { server: { name: "com.example/fooapp", title: "FooApp", websiteUrl: "https://fooapp.example", remotes: [{ type: "streamable-http", url: "https://mcp.fooapp.example/mcp" }] } },
    { server: { name: "io.other/fooapp-sse", remotes: [{ type: "sse", url: "https://old.example/sse" }] } },
  ]); };
  const found = await lookupApp("FooApp", { fetch });
  assert.deepEqual(found, { source: "registry", endpoint: "https://mcp.fooapp.example/mcp", publisher: "com.example/fooapp", title: "FooApp", sourceUrl: "https://fooapp.example" });
  assert.equal(urls.length, 1);
  assert.match(urls[0], /^https:\/\/registry\.modelcontextprotocol\.io\/v0\.1\/servers\?search=FooApp/);
});

test("a registry remote that is not https, or a name that does not match, is ignored", async () => {
  const plain = async () => registryReply([{ server: { name: "com.example/fooapp", remotes: [{ type: "streamable-http", url: "http://mcp.fooapp.example/mcp" }] } }]);
  assert.equal(await lookupApp("FooApp", { fetch: plain }), null);
  const other = async () => registryReply([{ server: { name: "com.example/barapp", remotes: [{ type: "streamable-http", url: "https://bar.example/mcp" }] } }]);
  assert.equal(await lookupApp("FooApp", { fetch: other }), null);
  assert.equal(await lookupApp("FooApp", { fetch: async () => { throw new Error("offline"); } }), null);
});
