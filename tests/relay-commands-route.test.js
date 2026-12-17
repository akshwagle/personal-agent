import test from "node:test";
import assert from "node:assert/strict";
import { createRelayCommandHandler } from "../src/relay-commands.js";
import { routeCommand } from "../src/command-router.js";

const devices = { mac: { apps: ["Safari"] }, phone: { apps: ["Swiggy", "Zomato"] } };
const make = () => createRelayCommandHandler({
  understand: async ({ text }) => ({ intent: { kind: "task", prompt: text } }),
  submitChat: async () => { throw new Error("must not run"); },
  taskResult: () => null,
  route: ({ text }) => routeCommand({ text, origin: "phone", devices }),
});

test("an unclear read only command asks its questions and runs nothing", async () => {
  const out = await make()({ text: "deliver biryani" });
  assert.equal(out.state, "needs_input");
  assert.match(out.text, /Which app|delivered/);
});
test("a clear read only command returns its plan and still runs nothing", async () => {
  const out = await make()({ text: "search on all the food delivery apps for chicken biryani above 4.5 rating and compare the options (i do not have any card)" });
  assert.equal(out.state, "needs_input");
  assert.match(out.text, /Read only/);
});
test("a command that could change something keeps the old answer", async () => {
  const out = await make()({ text: "send the report to my boss" });
  assert.equal(out.state, "needs_mac");
});

test("a command with an order word never gets a plan from the phone", async () => {
  const out = await make()({ text: "order biryani" });
  assert.equal(out.state, "needs_mac");
});
