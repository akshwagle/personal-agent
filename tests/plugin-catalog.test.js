import test from "node:test";
import assert from "node:assert/strict";
import { catalogApps, questionsFor, checkAnswers, catalogRoute } from "../src/plugin-catalog.js";

const macNames = ["Safari", "Messages", "System Settings", "Safari"];
const phoneNames = ["Swiggy", "YONO SBI", "Swiggy"];
const memory = () => {
  const data = {};
  return { data, setting: (key, fallback) => data[key] ?? fallback, saveSetting: (key, value) => { data[key] = value; } };
};

test("every installed app on every device is a row, once per device, with its device and category", () => {
  const rows = catalogApps({ macNames, phoneNames });
  assert.deepEqual(rows.map(row => `${row.device}:${row.name}`).sort(), ["mac:Messages", "mac:Safari", "mac:System Settings", "phone:Swiggy", "phone:YONO SBI"]);
  const bank = rows.find(row => row.name === "YONO SBI");
  assert.equal(bank.state, "allow-first");
  assert.equal(bank.moneyAlwaysAsks, true);
  assert.equal(bank.source, "Phone app");
  assert.ok(rows.every(row => row.id === `${row.device}:${row.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}` && row.about && row.kinds.length));
  assert.deepEqual(catalogApps({ macNames: [" ", 4, "x".repeat(81)] }), []);
});

test("starting an add asks what the agent needs, plus the terms for a sensitive app", () => {
  const rows = catalogApps({ macNames, phoneNames });
  const plain = questionsFor(rows.find(row => row.name === "Safari"));
  assert.deepEqual(plain.questions.map(question => question.key), ["use", "mode"]);
  assert.equal(plain.signIn, null);
  const bank = questionsFor(rows.find(row => row.name === "YONO SBI"));
  assert.deepEqual(bank.questions.map(question => question.key), ["use", "mode", "terms"]);
  assert.match(bank.signIn, /always asks/i);
});

test("answers are checked: required, known keys, listed choices, a ticked box, no keys or passwords", () => {
  const row = catalogApps({ phoneNames: ["YONO SBI"] })[0];
  const good = { use: "Check my balance", mode: "Read only", terms: "yes" };
  assert.equal(checkAnswers(row, good).ok, true);
  assert.deepEqual(Object.keys(checkAnswers(row, {}).errors).sort(), ["mode", "terms", "use"]);
  assert.ok(checkAnswers(row, { ...good, terms: "no" }).errors.terms);
  assert.ok(checkAnswers(row, { ...good, mode: "Do anything" }).errors.mode);
  assert.ok(checkAnswers(row, { ...good, extra: "x" }).errors.extra);
  assert.match(checkAnswers(row, { ...good, use: "my password is hunter2" }).errors.use, /keys or passwords/i);
  assert.ok(checkAnswers(row, { ...good, use: "x".repeat(301) }).errors.use);
});

test("adding attaches the app, saves the answers, and a rejected answer saves nothing", () => {
  const store = memory();
  const call = input => catalogRoute({ method: "POST", input, store, macNames, phoneNames });
  assert.equal(catalogRoute({ method: "GET", store, macNames, phoneNames })[1].plugins.length, 5);
  const bad = call({ op: "add", id: "mac:safari", answers: {} });
  assert.equal(bad[0], 400);
  assert.ok(bad[1].errors.use);
  assert.equal(store.data["plugins:added"], undefined);
  const ok = call({ op: "add", id: "mac:safari", answers: { use: "Compare prices", mode: "Read only" } });
  assert.equal(ok[0], 200);
  assert.equal(ok[1].plugins.find(row => row.id === "mac:safari").added, true);
  assert.ok(!JSON.stringify(ok[1]).includes("Compare prices"));
  assert.deepEqual(store.data.appPlugins, [{ device: "mac", name: "Safari" }]);
  call({ op: "add", id: "mac:safari", answers: { use: "Other", mode: "Read only" } });
  assert.equal(store.data["plugins:added"].length, 1, "adding again replaces, never duplicates");
  assert.equal(call({ op: "remove", id: "mac:safari" })[1].plugins.find(row => row.id === "mac:safari").added, false);
  assert.deepEqual(store.data.appPlugins, []);
  assert.equal(call({ op: "add", id: "mac:nothing", answers: {} })[0], 404);
  assert.equal(call({ op: "wipe" })[0], 400);
});

test("a sensitive app is added only with the terms ticked, which also allows its category", () => {
  const store = memory();
  const call = input => catalogRoute({ method: "POST", input, store, phoneNames });
  const answers = { use: "Check my balance", mode: "Read only" };
  assert.equal(call({ op: "add", id: "phone:yono-sbi", answers })[0], 400);
  assert.equal(store.data["apps:allowed"], undefined);
  const ok = call({ op: "add", id: "phone:yono-sbi", answers: { ...answers, terms: "yes" } });
  assert.equal(ok[0], 200);
  assert.deepEqual(store.data["apps:allowed"], ["banking"]);
  assert.equal(store.data["apps:terms"][0].category, "banking");
  assert.equal(ok[1].plugins.find(row => row.id === "phone:yono-sbi").state, "ready");
  assert.equal(ok[1].plugins.find(row => row.id === "phone:yono-sbi").moneyAlwaysAsks, true);
});

test("sign-in opens only a known website, only for an installed app, and never from a typed address", async () => {
  const { signInRoute } = await import("../src/plugin-catalog.js");
  const opened = [];
  const signIn = async url => { opened.push(url); return { opened: true }; };
  const [ok, body] = await signInRoute({ input: { id: "phone:zomato" }, phoneNames: ["Zomato"], signIn });
  assert.equal(ok, 200);
  assert.equal(body.url, "https://www.zomato.com");
  assert.deepEqual(opened, ["https://www.zomato.com"]);
  assert.equal((await signInRoute({ input: { id: "phone:zomato" }, phoneNames: [], signIn }))[0], 404, "not installed");
  assert.equal((await signInRoute({ input: { id: "phone:notes" }, phoneNames: ["Notes"], signIn }))[0], 404, "no known site");
  assert.equal((await signInRoute({ input: { id: "phone:zomato", url: "https://evil.example" }, phoneNames: ["Zomato"], signIn }))[1].url, "https://www.zomato.com");
  assert.equal((await signInRoute({ input: { id: "phone:zomato" }, phoneNames: ["Zomato"] }))[0], 400, "phones cannot open it");
  assert.equal((await signInRoute({ input: { id: "phone:zomato" }, phoneNames: ["Zomato"], signIn: async () => null }))[0], 503, "no browser installed");
});

test("connecting uses only a known official service address and passes the owner's browser sign-in through", async () => {
  const { connectRoute } = await import("../src/plugin-catalog.js");
  const seen = [];
  const oauth = { begin: async endpoint => { seen.push(["begin", endpoint]); return { state: "waiting", message: "Finish signing in." }; }, status: async endpoint => { seen.push(["status", endpoint]); return { state: "connected", message: "Connected." }; }, disconnect: async endpoint => { seen.push(["disconnect", endpoint]); } };
  assert.deepEqual((await connectRoute({ input: { op: "connect", id: "phone:zomato" }, phoneNames: ["Zomato"], oauth }))[1].state, "waiting");
  assert.equal((await connectRoute({ input: { op: "connection", id: "phone:zomato" }, phoneNames: ["Zomato"], oauth }))[1].state, "connected");
  await connectRoute({ input: { op: "disconnect", id: "phone:zomato" }, phoneNames: ["Zomato"], oauth });
  assert.deepEqual(seen.map(item => item[1]), Array(3).fill("https://mcp-server.zomato.com/mcp"));
  assert.equal((await connectRoute({ input: { op: "connect", id: "phone:eatsure", endpoint: "https://evil.example" }, phoneNames: ["Eatsure"], oauth }))[0], 404, "no official service for it");
  assert.equal((await connectRoute({ input: { op: "connect", id: "phone:zomato" }, phoneNames: ["Zomato"] }))[0], 400, "phones cannot connect");
  assert.equal((await connectRoute({ input: { op: "connect", id: "phone:zomato" }, phoneNames: [], oauth }))[0], 404);
});
