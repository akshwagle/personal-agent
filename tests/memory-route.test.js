import test from "node:test";
import assert from "node:assert/strict";
import { memoryRoute } from "../src/memory-route.js";
import { createAnswerMemory } from "../src/answer-memory.js";
import { renderMemory } from "../public/shared/memory-view.js";

const fakeStore = () => { const data = {}; return { setting: (key, fallback) => data[key] ?? fallback, saveSetting: (key, value) => { data[key] = value; } }; };

test("the list shows each remembered answer with a plain label, and forget removes just that one", () => {
  const memory = createAnswerMemory(fakeStore());
  memory.set("city", "Pune"); memory.set("contact.dhiraj", "Dhiraj");
  const [status, body] = memoryRoute({ method: "GET", memory });
  assert.equal(status, 200);
  assert.deepEqual(body.items.map(item => [item.key, item.label, item.value]), [["contact.dhiraj", "Contact: dhiraj", "Dhiraj"], ["city", "Your city", "Pune"]]);
  const [after, left] = memoryRoute({ method: "POST", input: { op: "forget", key: "city" }, memory });
  assert.equal(after, 200);
  assert.deepEqual(left.items.map(item => item.key), ["contact.dhiraj"]);
  assert.equal(memoryRoute({ method: "POST", input: { op: "forget", key: "nope" }, memory })[0], 404);
  assert.equal(memoryRoute({ method: "POST", input: { op: "rm" }, memory })[0], 400);
});

test("the screen draws one row per item with a Forget button named for the item, and an empty message when nothing is kept", () => {
  const made = [];
  const el = (tag) => { const node = { tag, children: [], attrs: {}, set textContent(v) { this.text = v; }, get textContent() { return this.text ?? ""; }, append(...kids) { this.children.push(...kids); }, replaceChildren(...kids) { this.children = kids; }, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(type, fn) { this.on = { ...this.on, [type]: fn }; } }; made.push(node); return node; };
  const doc = { createElement: el };
  const root = el("div");
  renderMemory(root, [], { forget: async () => {} }, doc);
  assert.match(JSON.stringify(root.children.map(child => child.text)), /Nothing remembered yet/);
  renderMemory(root, [{ key: "city", label: "Your city", value: "Pune" }], { forget: async () => {} }, doc);
  const button = made.find(node => node.tag === "button");
  assert.equal(button.attrs["aria-label"], "Forget Your city");
  assert.equal(button.text, "Forget");
});
