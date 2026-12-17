// The plugin catalog: every app installed on the owner's devices, listed so it can be added as a plugin.
// Adding asks the questions the agent needs. Sensitive categories (banking, payments, passwords, settings and so on) also need the
// owner's tick on the terms, and paying or moving money still asks every time. Keys and passwords are never typed here.
import { appStates } from "./app-states.js";
import { attachApp } from "./app-plugins.js";
import { defaultOffLimits } from "./permissions.js";
import { appTerms } from "./app-terms.js";
import { mcpFor, siteFor } from "./execution-ladder.js";

const slug = name => String(name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
const idFor = (device, name) => `${device}:${slug(name)}`;
const label = category => category === "other" ? "App" : category.replace(/-/g, " ").replace(/^./, letter => letter.toUpperCase());
const modes = ["Read only", "Read and act, asking before anything is sent, paid or deleted"];
export const secretLike = /(sk-[a-z0-9]{16,}|gh[pousr]_[a-z0-9]{20,}|xox[abp]-[a-z0-9-]{10,}|akia[a-z0-9]{12,}|passw(or)?d|passcode|\botp\b|api[ _-]?key|secret|token)/i;

/** Every app on the given devices, one row each. Duplicates within a device collapse; the same name on two devices is two rows. */
export function catalogApps({ macNames = [], phoneNames = [], allowed = [], added = [] } = {}) {
  const rows = [];
  for (const [device, names] of [["mac", macNames], ["phone", phoneNames]]) {
    const seen = new Set();
    for (const name of names) {
      if (typeof name !== "string" || !name.trim() || name.length > 80 || seen.has(name)) continue;
      seen.add(name);
      const [state] = appStates({ names: [name], allowed });
      const waiting = state.state === "allow-first";
      rows.push({ id: idFor(device, name), name, device, category: state.category, state: state.state, moneyAlwaysAsks: state.moneyAlwaysAsks,
        kinds: [label(state.category)], source: device === "mac" ? "Mac app" : "Phone app",
        canSignIn: Boolean(siteFor(name)),
        canConnect: Boolean(mcpFor(name)),
        about: waiting ? `Off until you allow ${label(state.category).toLowerCase()} apps. Adding asks you to accept the terms.` : `Lets your agent open ${name} and work in it for your commands.`,
        added: added.some(item => item.id === idFor(device, name)) });
    }
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.device.localeCompare(b.device));
}

/** What the agent needs to ask before this app can be added. */
export function questionsFor(row) {
  const questions = [
    { key: "use", label: `What should the agent use ${row.name} for?`, kind: "text", required: true, help: "For example: find the best option and compare ratings." },
    { key: "mode", label: "How much may it do?", kind: "choice", options: modes, required: true, help: "" },
  ];
  if (row.state === "allow-first") questions.push({ key: "terms", label: `I have read the terms and allow ${label(row.category).toLowerCase()} apps`, kind: "confirm", required: true, help: appTerms.text });
  return { id: row.id, name: row.name, device: row.device, questions,
    signIn: row.moneyAlwaysAsks ? "Paying or moving money always asks you first, every time, whatever you answer here." : null };
}

export function checkAnswers(row, answers) {
  const input = answers && typeof answers === "object" && !Array.isArray(answers) ? answers : {};
  const { questions } = questionsFor(row);
  const errors = {};
  const clean = {};
  for (const key of Object.keys(input)) if (!questions.some(question => question.key === key)) errors[key] = "That question is not part of this app.";
  for (const question of questions) {
    const value = typeof input[question.key] === "string" ? input[question.key].trim() : "";
    if (!value) { if (question.required) errors[question.key] = question.kind === "confirm" ? "Tick the box to continue." : "This answer is needed."; continue; }
    if (value.length > 300) errors[question.key] = "Keep this under 300 characters.";
    else if (question.kind === "text" && secretLike.test(value)) errors[question.key] = "Do not type keys or passwords here. The agent asks you to sign in on the device instead.";
    else if (question.kind === "choice" && !question.options.includes(value)) errors[question.key] = "Choose one of the listed options.";
    else if (question.kind === "confirm" && value !== "yes") errors[question.key] = "Tick the box to continue.";
    else clean[question.key] = value;
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, answers: clean };
}

/** The shared handler behind the Mac and phone servers. Returns [status, body]. */
export function catalogRoute({ method, input = {}, store, macNames = [], phoneNames = [] }) {
  const added = () => store.setting("plugins:added", []);
  const allowed = () => store.setting("apps:allowed", []);
  const rows = () => catalogApps({ macNames, phoneNames, allowed: allowed(), added: added() });
  const view = () => ({ plugins: rows(), terms: { version: appTerms.version, text: appTerms.text } });
  if (method === "GET") return [200, view()];
  if (!["start", "add", "remove"].includes(input?.op)) return [400, { error: "Choose to start, add or remove an app." }];
  const row = typeof input.id === "string" ? rows().find(item => item.id === input.id) : null;
  if (!row) return [404, { error: "That app is not installed on a device I can see." }];
  if (input.op === "start") return [200, questionsFor(row)];
  if (input.op === "remove") {
    store.saveSetting("plugins:added", added().filter(item => item.id !== row.id));
    store.saveSetting("appPlugins", store.setting("appPlugins", []).filter(item => !(item.device === row.device && item.name === row.name)));
    return [200, view()];
  }
  const checked = checkAnswers(row, input.answers);
  if (!checked.ok) return [400, { error: "Some answers are missing or not allowed.", errors: checked.errors }];
  if (row.state === "allow-first" && defaultOffLimits.includes(row.category)) {
    store.saveSetting("apps:allowed", [...allowed().filter(item => item !== row.category), row.category]);
    store.saveSetting("apps:terms", [...store.setting("apps:terms", []).filter(item => item.category !== row.category), { category: row.category, version: appTerms.version, at: new Date().toISOString() }]);
  }
  const attached = attachApp({ device: row.device, name: row.name, allowed: allowed() });
  const kept = store.setting("appPlugins", []).filter(item => !(item.device === row.device && item.name === row.name));
  store.saveSetting("appPlugins", [...kept, { device: row.device, name: row.name }]);
  store.saveSetting("plugins:added", [...added().filter(item => item.id !== row.id), { id: row.id, device: row.device, name: row.name, answers: checked.answers, at: new Date().toISOString() }]);
  return [200, { ...view(), attached: attached.id }];
}

/** Opens the app's website sign-in in the agent's own browser window on the Mac. Only a known website is opened, never a typed address. */
export async function signInRoute({ input = {}, macNames = [], phoneNames = [], signIn }) {
  const row = typeof input.id === "string" ? catalogApps({ macNames, phoneNames }).find(item => item.id === input.id) : null;
  if (!row) return [404, { error: "That app is not installed on a device I can see." }];
  const url = siteFor(row.name);
  if (!url) return [404, { error: `I do not know a sign-in page for ${row.name} yet.` }];
  if (typeof signIn !== "function") return [400, { error: "Sign in from the agent on your Mac." }];
  try {
    const result = await signIn(url);
    if (!result) return [503, { error: "The agent's browser is not installed on this Mac yet. Install Playwright, then try again." }];
    return [200, { url, opened: result.opened !== false, alreadyOpen: Boolean(result.alreadyOpen) }];
  } catch { return [503, { error: "The sign-in window could not open. Try again." }]; }
}

/** Connects an app to its official agent service (MCP): "connect" opens the service's sign-in in the owner's browser,
 *  "connection" reports how it is going, "disconnect" forgets the saved sign-in. Only a known service address is used. */
export async function connectRoute({ input = {}, macNames = [], phoneNames = [], oauth }) {
  const row = typeof input.id === "string" ? catalogApps({ macNames, phoneNames }).find(item => item.id === input.id) : null;
  if (!row) return [404, { error: "That app is not installed on a device I can see." }];
  const endpoint = mcpFor(row.name);
  if (!endpoint) return [404, { error: `${row.name} has no official agent service I know of. Use the website sign-in instead.` }];
  if (!oauth) return [400, { error: "Connect from the agent on your Mac." }];
  if (input.op === "connect") return [200, await oauth.begin(endpoint)];
  if (input.op === "disconnect") { await oauth.disconnect(endpoint); return [200, { state: "none", message: "Disconnected." }]; }
  return [200, await oauth.status(endpoint)];
}
