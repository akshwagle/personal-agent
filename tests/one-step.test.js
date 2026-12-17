import test from "node:test";
import assert from "node:assert/strict";
import { planCommand, tapsFor } from "../src/one-step.js";
import { createAnswerMemory } from "../src/answer-memory.js";

const fakeStore = () => { const data = {}; return { setting: (key, fallback) => data[key] ?? fallback, saveSetting: (key, value) => { data[key] = value; } }; };
const connected = names => names.map(appKey => ({ appKey, device: "mac", adapter: "official-mcp", status: "connected", revoked: false }));
const records = connected(["swiggy", "zomato", "uber", "whatsapp", "calendar"]);
const warm = () => { const memory = createAnswerMemory(fakeStore()); memory.set("city", "Pune"); memory.set("home", "12 Park Road, Pune"); memory.set("contact.dhiraj", "Dhiraj"); return memory; };

test("one sentence across two apps gives one plan and one combined confirmation", () => {
  const plan = planCommand({ text: "book a cab to the airport and tell Dhiraj the time", records, memory: warm() });
  assert.deepEqual(plan.steps.map(step => [step.appKey, step.tool, step.kind]), [["uber", "book_ride", "paid"], ["whatsapp", "send_message", "sent"]]);
  assert.deepEqual(plan.questions, []);
  assert.equal(plan.confirmation.paidOrSent.length, 2);
  assert.match(plan.confirmation.line, /^Uber: Book a ride to the airport; WhatsApp: Send Dhiraj “the time”\. Approve\?$/);
  assert.equal(tapsFor(plan), 2, "the sentence and one confirmation");
});

test("a read only command has no confirmation and takes one tap", () => {
  const plan = planCommand({ text: "what is on my calendar today", records, memory: warm() });
  assert.equal(plan.confirmation, null);
  assert.equal(plan.steps[0].kind, "read");
  assert.equal(tapsFor(plan), 1);
});

test("a missing city asks one short question with a suggestion, and the answer is stored and not asked again", () => {
  const memory = createAnswerMemory(fakeStore());
  memory.set("home", "12 Park Road, Pune");
  const first = planCommand({ text: "order a chicken biryani from Swiggy", records, memory });
  assert.deepEqual(first.questions, [{ key: "city", ask: "Which city are you in?", suggest: "Pune" }]);
  assert.equal(first.confirmation, null, "nothing to confirm until the question is answered");
  assert.equal(tapsFor(first), 2, "a question costs a tap");
  const second = planCommand({ text: "order a chicken biryani from Swiggy", records, memory, answers: { city: "Pune" } });
  assert.deepEqual(second.questions, []);
  assert.equal(memory.get("city"), "Pune");
  assert.deepEqual(planCommand({ text: "get a veg thali from Zomato", records, memory }).questions, [], "asked once, then reused");
});

test("an app that is not connected is asked about, not guessed", () => {
  const plan = planCommand({ text: "order biryani from Rebel Foods", records, memory: warm() });
  assert.equal(plan.questions[0].key, "pref.food");
  assert.match(plan.questions[0].ask, /Rebel Foods is not connected/);
  assert.deepEqual(plan.steps, []);
});

test("a remembered preference picks the app, and an unknown contact is asked once", () => {
  const memory = warm();
  memory.set("pref.cab", "ola");
  const withOla = planCommand({ text: "book a cab to the station", records: connected(["uber", "ola"]), memory });
  assert.equal(withOla.steps[0].appKey, "ola");
  const unknown = planCommand({ text: "send Anita a message that I am late", records, memory });
  assert.equal(unknown.questions[0].key, "contact.anita");
});

test("a step whose tool the connected app does not offer becomes a plain question, not a guessed call", async () => {
  const { planForRun } = await import("../src/one-step.js");
  const memory = warm();
  const out = planForRun({ routed: { text: "book a cab to the airport", answers: {} }, tools: { uber: [{ name: "get_price", kind: "read" }] }, records, memory });
  assert.deepEqual(out.steps, []);
  assert.match(out.questions[0].ask, /Uber cannot do that yet/);
  const ok = planForRun({ routed: { text: "book a cab to the airport", answers: {} }, tools: { uber: [{ name: "book_ride", kind: "act" }] }, records, memory });
  assert.equal(ok.steps[0].tool, "book_ride");
  assert.equal(ok.questions.length, 0);
});

test("each planned step is saved as a route of tool and slot names, and the third use offers a one-tap shortcut", async () => {
  const { planForRun } = await import("../src/one-step.js");
  const { createRecipes } = await import("../src/recipes.js");
  const recipes = createRecipes(fakeStore());
  const tools = { uber: [{ name: "book_ride", kind: "act" }] };
  const go = () => planForRun({ routed: { text: "book a cab to the airport", answers: {} }, tools, records, memory: warm(), recipes });
  assert.deepEqual(go().finish(), []);
  assert.deepEqual(go().finish(), []);
  go(); // planned but never finished: not a use
  assert.deepEqual(go().finish(), [{ appKey: "uber", task: "cab" }]);
  assert.deepEqual(recipes.find("uber", "cab"), [{ tool: "book_ride", slots: ["destination", "pickup"] }]);
  assert.doesNotMatch(JSON.stringify(recipes.find("uber", "cab")), /airport|Park Road/);
});
