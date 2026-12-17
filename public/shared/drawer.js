// The side drawer both pages use for navigation: a modal sheet on narrow screens, and a fixed sidebar when the root
// names a media query in data-sidebar and it matches. drawerModel holds the state rules and needs no page.

export const drawerItems = Object.freeze([
  { id: "new-command", label: "New command", icon: "M12 5v14M5 12h14" },
  { id: "tasks", label: "Tasks", icon: "M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" },
  { id: "inbox", label: "Inbox", icon: "M4 13h4l2 3h4l2-3h4M4 13l3-8h10l3 8v6H4z" },
  { id: "plugins", label: "Plugins", icon: "M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4" },
  { id: "settings", label: "Settings", icon: "M4 7h10M18 7h2M4 17h4M12 17h8M14 4.5v5M8 14.5v5" },
]);

export function drawerModel(state, action) {
  if (action.type === "open") return { ...state, open: true, focus: drawerItems[0].id };
  if (action.type === "select") return { open: false, current: action.id, focus: "menu-button" };
  if (action.type === "close" || action.type === "escape") return { ...state, open: false, focus: "menu-button" };
  return state;
}

export const currentAttributes = (state, id) => state.current === id ? { "aria-current": "page" } : {};

// Rows whose title has every word typed.
export function searchRows(rows, query, limit = 20) {
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return rows.filter(row => words.every(word => row.title.toLowerCase().includes(word))).slice(0, limit);
}

const plainClick = event => !event.defaultPrevented && event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

export function createDrawer({ root, items, onNavigate }) {
  const doc = root.ownerDocument;
  const menu = doc.getElementById("menu-button");
  const sidebar = root.dataset.sidebar ? doc.defaultView.matchMedia(root.dataset.sidebar) : null;
  let state = { open: false, current: items[0]?.id ?? "", focus: null };
  let recents = [];
  let shownRecents = "";
  // What can be searched, by group. Filled by the page from what it already holds.
  const index = new Map([["Tasks", []], ["Inbox", []]]);
  let inerted = [];

  const make = (tag, className, text) => {
    const element = doc.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const icon = path => {
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const line = doc.createElementNS("http://www.w3.org/2000/svg", "path");
    line.setAttribute("d", path);
    svg.append(line);
    return svg;
  };

  const scrim = make("div", "drawer-scrim");
  const panel = make("div", "drawer-panel");
  const head = make("div", "drawer-head");
  const close = make("button", "icon-button drawer-close");
  close.type = "button";
  close.setAttribute("aria-label", "Close menu");
  close.dataset.tip = "Close menu (Esc)";
  close.dataset.tipSide = "end";
  close.append(icon("M6 6l12 12M18 6L6 18"));
  head.append(make("p", "drawer-title", "Personal Agent"), close);

  const nav = make("nav", "drawer-nav");
  nav.setAttribute("aria-label", root.dataset.label || "Personal Agent");
  const list = make("ul");
  const links = new Map();
  for (const item of items) {
    const row = make("li");
    const link = make("a");
    link.id = "drawer-item-" + item.id;
    link.href = item.href;
    link.append(icon(item.icon), make("span", "", item.label));
    link.addEventListener("click", event => {
      if (!plainClick(event)) return;
      event.preventDefault();
      const wasOpen = state.open;
      state = drawerModel(state, { type: "select", id: item.id });
      apply();
      if (wasOpen) menu?.focus();
      onNavigate(item.id);
    });
    links.set(item.id, link);
    row.append(link);
    list.append(row);
  }
  nav.append(list);

  const recent = make("section", "drawer-recent");
  const heading = make("h2", "", "Recent");
  heading.id = "drawer-recent-title";
  const recentList = make("ul");
  recent.setAttribute("aria-labelledby", heading.id);
  recent.append(heading, recentList);
  recent.hidden = true;

  const search = make("div", "drawer-search");
  const label = make("label", "", "Search tasks and inbox");
  const field = make("input");
  field.type = "search";
  field.id = "drawer-search";
  field.autocomplete = "off";
  field.enterKeyHint = "search";
  label.htmlFor = field.id;
  search.append(label, field);

  const results = make("section", "drawer-recent drawer-results");
  const resultsHeading = make("h2", "", "Results");
  resultsHeading.id = "drawer-results-title";
  results.setAttribute("aria-labelledby", resultsHeading.id);
  const resultList = make("ul");
  const none = make("div", "drawer-none");
  const clear = make("button", "secondary", "Clear search");
  clear.type = "button";
  none.append(make("p", "", "No matches."), clear);
  results.append(resultsHeading, resultList, none);
  results.hidden = true;
  const count = make("p", "drawer-count");
  count.setAttribute("role", "status");

  const footer = root.querySelector("[data-drawer-footer]");
  panel.append(head, search, count, nav, results, recent);
  if (footer) panel.append(footer);
  root.replaceChildren(scrim, panel);

  function resultRow(row) {
    const item = make("li");
    const link = make("a");
    link.href = row.href;
    link.append(make("span", "drawer-result-title", row.title), make("span", "drawer-result-group", row.group));
    item.append(link);
    return item;
  }

  let shownResults = "";
  function paintResults() {
    const query = root.hidden ? "" : field.value.trim();
    const rows = searchRows([...index].flatMap(([group, list]) => list.map(row => ({ ...row, group }))), query);
    const key = JSON.stringify([query, rows]);
    if (key === shownResults) return;
    shownResults = key;
    const focused = resultList.contains(doc.activeElement) ? doc.activeElement.getAttribute("href") : null;
    resultList.replaceChildren(...rows.map(resultRow));
    results.hidden = !query;
    none.hidden = !!rows.length;
    count.textContent = !query ? "" : rows.length === 1 ? "1 result" : rows.length + " results";
    recent.hidden = !!query || !recentList.childElementCount;
    if (focused) [...resultList.querySelectorAll("a")].find(link => link.getAttribute("href") === focused)?.focus();
  }

  function emptySearch() {
    field.value = "";
    paintResults();
  }

  // Task titles are put on the page only while the drawer can be seen.
  function paintRecents() {
    const rows = root.hidden ? [] : recents;
    const key = JSON.stringify(rows);
    if (key === shownRecents) return;
    shownRecents = key;
    const focused = recentList.contains(doc.activeElement) ? doc.activeElement.getAttribute("href") : null;
    recentList.replaceChildren(...rows.map(row => {
      const item = make("li");
      const link = make("a", "", row.title);
      link.href = row.href;
      item.append(link);
      return item;
    }));
    recent.hidden = !rows.length || !!field.value.trim();
    if (focused) [...recentList.querySelectorAll("a")].find(link => link.getAttribute("href") === focused)?.focus();
  }

  // Everything outside an open sheet is inert, so focus and screen readers stay inside it.
  function holdBackground(hold) {
    for (const element of inerted) element.inert = false;
    inerted = [];
    if (!hold) return;
    for (let node = root; node && node !== doc.body; node = node.parentElement) {
      for (const sibling of node.parentElement.children) {
        if (sibling === node || sibling.inert) continue;
        sibling.inert = true;
        inerted.push(sibling);
      }
    }
  }

  function apply() {
    const fixed = !!sidebar?.matches;
    if (fixed && state.open) state = { ...state, open: false };
    root.hidden = !fixed && !state.open;
    root.dataset.open = String(state.open);
    if (state.open) {
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
      panel.setAttribute("aria-label", "Menu");
    } else for (const name of ["role", "aria-modal", "aria-label"]) panel.removeAttribute(name);
    menu?.setAttribute("aria-expanded", String(state.open));
    holdBackground(state.open);
    for (const [id, link] of links) {
      if (currentAttributes(state, id)["aria-current"]) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    paintRecents();
    paintResults();
  }

  function dismiss(type) {
    if (!state.open) return;
    field.value = "";
    state = drawerModel(state, { type });
    apply();
    menu?.focus();
  }

  function open() {
    if (sidebar?.matches || state.open) return;
    state = drawerModel(state, { type: "open" });
    apply();
    links.get(state.focus)?.focus();
  }

  menu?.addEventListener("click", open);
  scrim.addEventListener("click", () => dismiss("close"));
  close.addEventListener("click", () => dismiss("close"));
  recentList.addEventListener("click", event => { if (plainClick(event) && event.target.closest("a")) dismiss("close"); });
  field.addEventListener("input", paintResults);
  clear.addEventListener("click", () => {
    emptySearch();
    field.focus();
  });
  resultList.addEventListener("click", event => {
    // After the link has done its work: a link already taken off the page would not navigate.
    if (plainClick(event) && event.target.closest("a")) setTimeout(() => { dismiss("close"); emptySearch(); });
  });
  // Escape empties a filled field before it closes anything.
  field.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !field.value) return;
    event.preventDefault();
    event.stopPropagation();
    emptySearch();
  });
  doc.addEventListener("keydown", event => {
    if (!state.open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss("escape");
    } else if (event.key === "Tab") {
      const targets = [...panel.querySelectorAll("a[href], button, input")].filter(element => element.getClientRects().length);
      const edge = event.shiftKey ? targets[0] : targets.at(-1);
      if (doc.activeElement !== edge && panel.contains(doc.activeElement)) return;
      event.preventDefault();
      (event.shiftKey ? targets.at(-1) : targets[0])?.focus();
    }
  });
  sidebar?.addEventListener("change", apply);
  apply();

  return {
    open,
    close: () => dismiss("close"),
    isOpen: () => state.open,
    setCurrent(id) {
      state = { ...state, current: id };
      apply();
    },
    setIndex(group, rows) {
      index.set(group, rows.map(({ title, href }) => ({ title: String(title), href })));
      paintResults();
    },
    // Opens the menu on a narrow screen and puts the cursor in the search field.
    search() {
      open();
      field.focus();
    },
    setRecents(rows) {
      recents = rows.slice(0, 20).map(({ id, title, href }) => ({ id, title, href }));
      paintRecents();
    },
  };
}
