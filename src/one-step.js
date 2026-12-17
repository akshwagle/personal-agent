// One sentence in, one plan out. The sentence is split into steps, each step finds its app from the connection records of both
// devices (or from what the owner said before), and every step that pays, sends, deletes or changes something is folded into ONE
// confirmation line. A question is asked only when something is truly unknown, and its answer is remembered so it is never asked twice.
import { appKeyFor } from "./connection-record.js";

const families = {
  food: ["swiggy", "zomato"], cab: ["uber", "ola", "rapido"], groceries: ["blinkit", "zepto", "instamart", "bigbasket"],
  message: ["whatsapp", "messages", "gmail", "slack"], calendar: ["calendar"], files: ["finder"], notes: ["notes"],
  shopping: ["amazon", "flipkart", "myntra"], train: ["irctc"], flight: ["makemytrip", "ixigo"],
};
const everyApp = new Set(Object.values(families).flat());
const needsCity = new Set(["food", "groceries", "cab"]);
const verbs = "tell|message|text|send|email|whatsapp|book|order|add|make|buy|find|delete|list|read|get|call";
const special = { whatsapp: "WhatsApp", irctc: "IRCTC", makemytrip: "MakeMyTrip" };
const titleOf = appKey => special[appKey] ?? appKey.split("-").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
const sentence = text => text.charAt(0).toUpperCase() + text.slice(1);

/** What one clause is asking for: the task (which app family), the tool, and how risky it is. */
function classify(clause) {
  const text = clause.trim();
  if (/^(?:please\s+)?(?:tell|message|text|send|email|whatsapp)\b/i.test(text)) return { task: "message", family: /^(?:please\s+)?email\b/i.test(text) ? ["gmail"] : families.message, tool: "send_message", kind: "sent" };
  if (/\b(cab|ride|taxi)\b/i.test(text) && /\b(book|get|call)\b/i.test(text)) return { task: "cab", tool: "book_ride", kind: "paid" };
  if (/\b(train|flight|ticket)s?\b/i.test(text)) {
    const task = /\bflights?\b/i.test(text) ? "flight" : "train";
    return /\b(book|buy)\b/i.test(text) ? { task, tool: "book_ticket", kind: "paid" } : { task, tool: "search_trains", kind: "read" };
  }
  if (/\b(calendar|appointment|meeting)\b/i.test(text)) return /\b(what|show|list|read)\b/i.test(text) ? { task: "calendar", tool: "read_events", kind: "read" } : { task: "calendar", tool: "create_event", kind: "act" };
  if (/\bnotes?\b/i.test(text)) return /\b(read|show|open)\b/i.test(text) ? { task: "notes", tool: "read_notes", kind: "read" } : { task: "notes", tool: "create_note", kind: "act" };
  if (/\b(files?|folder|desktop|downloads|screenshots)\b/i.test(text)) return /\b(delete|remove|trash)\b/i.test(text) ? { task: "files", tool: "delete_files", kind: "deleted" } : { task: "files", tool: "list_folder", kind: "read" };
  if (/\b(milk|eggs|bread|vegetables|fruits|grocer\w*)\b/i.test(text)) return { task: "groceries", tool: "place_order", kind: "paid" };
  if (/\b(biryani|thali|pizza|burger|food|meal|lunch|dinner|noodles|dosa)\b/i.test(text)) return { task: "food", tool: "place_order", kind: "paid" };
  if (/\b(buy|order|purchase)\b/i.test(text)) return { task: "shopping", tool: "place_order", kind: "paid" };
  return null;
}

// An app the owner named: after "from" always, after "on", "via" or "using" only when it is a known app.
function namedApp(clause, task) {
  const match = /\b(from|on|via|using)\s+([A-Z][\w']*(?:\s+[A-Z][\w']*)?)/.exec(clause);
  if (!match) return null;
  const known = everyApp.has(appKeyFor(match[2]));
  if (match[1].toLowerCase() === "from") return ["food", "groceries", "shopping", "cab"].includes(task) || known ? match[2] : null;
  return known ? match[2] : null;
}

export const tapsFor = plan => 1 + plan.questions.length + (plan.confirmation ? 1 : 0);

export function planCommand({ text, records = [], memory, answers = {} }) {
  for (const [key, value] of Object.entries(answers)) if (/^(city|contact\.[a-z0-9]+|pref\.[a-z]+)$/.test(key)) memory.set(key, value);
  const live = new Set(records.filter(item => item.status === "connected" && !item.revoked).map(item => item.appKey));
  const steps = [];
  const questions = [];
  const ask = question => { if (!questions.some(item => item.key === question.key)) questions.push(question); };
  const clauses = String(text).trim().split(new RegExp(`\\s+and\\s+(?=(?:${verbs})\\b)`, "i"));

  for (const clause of clauses) {
    const found = classify(clause);
    if (!found) { ask({ key: "command", ask: "I did not understand that. What should I do?", suggest: null }); continue; }
    const { task, tool, kind } = found;
    const family = found.family ?? families[task];
    const label = task === "flight" ? "flights" : task;

    if (needsCity.has(task) && !memory.get("city")) {
      const guess = String(memory.get("home") ?? "").split(",").map(part => part.trim()).filter(Boolean).at(-1) ?? null;
      ask({ key: "city", ask: "Which city are you in?", suggest: guess });
      continue;
    }
    const args = {};
    if (task === "message") {
      const match = /^(?:please\s+)?(?:tell|message|text|send|email|whatsapp)\s+(?:my\s+)?([A-Za-z]+)\s*(.*)$/i.exec(clause.trim());
      const name = match?.[1] ?? "";
      const person = memory.get(`contact.${name.toLowerCase()}`);
      if (!person) { ask({ key: `contact.${name.toLowerCase()}`, ask: `Who is ${name || "that"}? Say the name as it is in your contacts.`, suggest: name ? sentence(name) : null }); continue; }
      args.to = person;
      args.text = (match[2] ?? "").replace(/\b(?:on|via)\s+whatsapp\b/i, "").replace(/^\s*(?:a\s+message\s+)?(?:that\s+)?/i, "").trim();
    } else if (task === "cab" || task === "train" || task === "flight") {
      const match = /\bto\s+(.+?)(?:\s+on\s+(\w+))?$/i.exec(clause.trim());
      const destination = answers.destination ?? match?.[1]?.replace(/\s+on\s+\w+$/i, "") ?? null;
      if (kind !== "read" || task !== "cab") { /* trains and flights take their date from the sentence */ }
      if (!destination && tool !== "search_trains") { ask({ key: "destination", ask: task === "cab" ? "Where should the cab go?" : "Where to?", suggest: memory.get("work") ?? null }); continue; }
      args.destination = destination;
      if (match?.[2]) args.date = match[2];
      if (task === "cab") args.pickup = memory.get("home");
    } else if (task === "food" || task === "groceries" || task === "shopping") {
      args.item = clause.replace(new RegExp(`^(?:please\\s+)?(?:${verbs})\\s+(?:me\\s+)?`, "i"), "").replace(/\s+(?:from|on|via|using)\s+[A-Z][\w' ]*$/, "").trim();
      args.city = memory.get("city");
      args.address = memory.get("home");
    } else if (task === "calendar" || task === "notes") {
      args.title = clause.replace(new RegExp(`^(?:please\\s+)?(?:${verbs})\\s+`, "i"), "").trim();
    } else if (task === "files") {
      args.where = /\b(desktop|downloads|documents)\b/i.exec(clause)?.[1]?.toLowerCase() ?? "desktop";
    }

    // The app: the one the owner named, else the one they usually use, else the first connected one that does this task.
    const named = namedApp(clause, task);
    let appKey = null;
    if (named) {
      appKey = live.has(appKeyFor(named)) ? appKeyFor(named) : null;
      if (!appKey) { ask({ key: `pref.${task}`, ask: `${named} is not connected. Which app should I use, or connect it first?`, suggest: family.find(item => live.has(item)) ?? null }); continue; }
    } else {
      const usual = memory.get(`pref.${task}`);
      appKey = (usual && live.has(usual) ? usual : null) ?? family.find(item => live.has(item)) ?? null;
      if (!appKey) { ask({ key: `pref.${task}`, ask: `Which app should I use for ${label}?`, suggest: null }); continue; }
    }
    steps.push({ appKey, appName: titleOf(appKey), tool, kind, task, args });
  }

  const describe = step => {
    const { args } = step;
    if (step.tool === "book_ride") return `Book a ride to ${args.destination}`;
    if (step.tool === "book_ticket") return `Book a ticket to ${args.destination}`;
    if (step.tool === "place_order") return `Place the order for ${args.item}`;
    if (step.tool === "send_message") return `Send ${args.to} “${args.text}”`;
    if (step.tool === "create_event") return `Add “${args.title}” to the calendar`;
    if (step.tool === "create_note") return `Create the note “${args.title}”`;
    if (step.tool === "delete_files") return `Delete files in ${args.where}`;
    return step.tool;
  };
  const acting = steps.filter(step => step.kind !== "read");
  const confirmation = questions.length || !acting.length ? null : {
    paidOrSent: acting.map(step => ({ app: step.appName, action: describe(step), kind: step.kind })),
    line: `${acting.map(step => `${step.appName}: ${describe(step)}`).join("; ")}. Approve?`,
  };
  return { steps, questions, confirmation };
}

/** The planner the run executor uses: the sentence's plan, with each step kept only if the connected app really offers that tool. */
export function planForRun({ routed, tools, records, memory, recipes = null }) {
  const plan = planCommand({ text: routed.text, records, memory, answers: routed.answers ?? {} });
  const steps = [];
  const questions = [...plan.questions];
  for (const step of plan.steps) {
    if ((tools[step.appKey] ?? []).some(tool => tool.name === step.tool)) steps.push(step);
    else questions.push({ key: `unsupported.${step.appKey}.${step.tool}`, ask: `${step.appName} cannot do that yet. Which other app should I use?`, suggest: null });
  }
  const ready = Boolean(recipes) && !questions.length;
  if (ready) for (const step of steps) recipes.save(step.appKey, step.task, [{ tool: step.tool, slots: Object.keys(step.args).filter(key => step.args[key] != null) }]);
  // A use counts only when the whole run finished, so the executor calls finish() on completion and never on a stop or a wait for approval.
  const finish = () => {
    const shortcuts = [];
    if (ready) for (const step of steps) { recipes.use(step.appKey, step.task); if (recipes.offerShortcut(step.appKey, step.task)) shortcuts.push({ appKey: step.appKey, task: step.task }); }
    return shortcuts;
  };
  return { steps: questions.length ? [] : steps, questions, shortcuts: [], finish };
}
