import test from "node:test";
import assert from "node:assert/strict";
import { createRelayCommandHandler } from "../src/relay-commands.js";
import { routeCommand } from "../src/command-router.js";
import { executeRun, formatOptions } from "../src/run-executor.js";

const devices = { mac: { apps: ["Safari"] }, phone: { apps: ["Swiggy"] } };
const swiggy = "search Swiggy for chicken biryani above 4.5 rating and compare the options (i do not have any card)";
const nonChat = { understand: () => ({ intent: { kind: "unknown", safe: false } }), submitChat: async () => { throw new Error("no chat"); }, taskResult: () => null };
const route = ({ text, confirmed, answers }) => routeCommand({ text, origin: "phone", devices, confirmed, answers });

test("a confirmed read only command runs through the executor and the answer comes back to the asking device", async () => {
  const seen = [];
  const handle = createRelayCommandHandler({ ...nonChat, route, execute: async routed => { seen.push(routed.via); return { options: [{ place: "Biryani House", item: "Chicken biryani", rating: 4.7, price: 320, source: "s" }], notes: [] }; } });
  const out = await handle({ text: swiggy, confirmed: true });
  assert.deepEqual(seen, ["mcp"]);
  assert.equal(out.state, "completed");
  assert.match(out.text, /Biryani House/);
});

test("without confirmation it only shows the plan and asks to start", async () => {
  let ran = false;
  const handle = createRelayCommandHandler({ ...nonChat, route, execute: async () => { ran = true; return { options: [], notes: [] }; } });
  const out = await handle({ text: swiggy });
  assert.equal(ran, false);
  assert.equal(out.state, "needs_input");
  assert.match(out.text, /Start\?/);
});

test("anything that could order or change something never runs from here", async () => {
  let ran = false;
  const handle = createRelayCommandHandler({ ...nonChat, route, execute: async () => { ran = true; return { options: [], notes: [] }; } });
  const out = await handle({ text: "order chicken biryani on Swiggy near HSR", confirmed: true });
  assert.equal(ran, false);
  assert.equal(out.state, "needs_mac");
});

test("an executor failure is a plain failed answer, not a crash", async () => {
  const handle = createRelayCommandHandler({ ...nonChat, route, execute: async () => { throw new Error("secret detail"); } });
  const out = await handle({ text: swiggy, confirmed: true });
  assert.equal(out.state, "failed");
  assert.ok(!out.text.includes("secret detail"));
});

test("formatOptions writes a short ranked list and names what needs sign-in", () => {
  const text = formatOptions({ options: [{ place: "A", item: "Chicken biryani", rating: 4.8, price: 300, source: "s" }, { place: "B", item: "Chicken biryani", rating: 4.6, price: null, source: "s" }], notes: ["Sign in to x once, then ask again."] });
  assert.match(text, /1\. A/);
  assert.match(text, /2\. B/);
  assert.match(text, /Sign in to x/);
  assert.match(formatOptions({ options: [], notes: [] }), /nothing/i);
});

test("executeRun searches the official services of a run route and returns options", async () => {
  const client = { listTools: async () => [{ name: "search_dishes" }], callReadOnly: async () => ({ ok: true, text: JSON.stringify([{ place: "P", item: "i", rating: 4.9, price: 10 }]) }) };
  const out = await executeRun({ routed: { via: "mcp", endpoints: ["e"], rewritten: { goal: "Compare options: search for chicken biryani above 4.5", filters: [{ field: "rating", op: ">", value: 4.5 }] } }, client });
  assert.equal(out.options.length, 1);
  await assert.rejects(() => executeRun({ routed: { via: "web" }, client }), /not available/i);
  const browser = { read: async () => "Place Z\n4.8\n" };
  const web = await executeRun({ routed: { via: "web", sites: ["https://s"], rewritten: { goal: "Compare options: search for pizza above 4.5", filters: [{ field: "rating", op: ">", value: 4.5 }] } }, client, browser });
  assert.deepEqual(web.options.map(option => option.place), ["Place Z"]);
});
