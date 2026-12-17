// "What I remember": the plain answers the agent kept so it never asks twice. Each row can be forgotten. Text only, never HTML.
export function renderMemory(root, items, api, doc = document) {
  const make = (tag, text) => { const node = doc.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
  if (!items.length) { root.replaceChildren(make("p", "Nothing remembered yet. Answers you give are kept here, and you can forget any of them.")); return; }
  const list = make("ul");
  for (const item of items) {
    const row = make("li");
    const button = make("button", "Forget");
    button.setAttribute("type", "button");
    button.setAttribute("aria-label", `Forget ${item.label}`);
    button.addEventListener("click", async () => { await api.forget(item.key); });
    row.append(make("span", `${item.label}: ${item.value} `), button);
    list.append(row);
  }
  root.replaceChildren(list);
}
