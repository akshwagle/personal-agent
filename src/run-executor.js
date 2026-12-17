// Runs a confirmed, read-only plan. Only the official agent service route exists so far; any other route is not available here.
import { compareRun } from "./compare-run.js";
import { webCompare } from "./web-compare.js";
import { randomUUID } from "node:crypto";
import { argsHash } from "./connection-broker.js";

const titleOf = appKey => appKey.split("-").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
const MAX_STEPS = 12;

/** Runs a fixed plan through the connection broker. The plan comes from the owner's command, never from what an app returns:
 *  results are data, marked untrusted, and no step is added because of them. Reads run at once; the first step that needs an
 *  OK stops the run with one line (app, action, amount) and an approval to sign for exactly that call. A refused or revoked
 *  connection stops the run on the spot. */
export async function runWithBroker({ routed, broker, plan, approvals = [], audit = null }) {
  const keys = routed.appKeys ?? [];
  const known = Object.fromEntries(await Promise.all(keys.map(async key => [key, await broker.tools(key)])));
  const planned = await plan({ routed, tools: known });
  if (!Array.isArray(planned) && planned.questions?.length) return { status: "needs_input", results: [], questions: planned.questions, taps: 1 + planned.questions.length };
  const steps = (Array.isArray(planned) ? planned : planned.steps).slice(0, MAX_STEPS);
  const results = [];
  const note = status => { try { audit?.append({ actor: "run", action: "run_broker", detail: { apps: keys, steps: results.length, status } }); } catch { /* best effort */ } };
  const pending = [];
  for (const step of steps) {
    const args = step.args ?? {};
    const approval = approvals.find(item => item?.appKey === step.appKey && item.tool === step.tool && item.argsHash === argsHash(args) && (item.commandId ?? null) === (routed.commandId ?? null)) ?? null;
    const out = await broker.call(step.appKey, step.tool, args, approval, { commandId: routed.commandId });
    if (out.code === "approval-needed") {
      // Keep going: every step that needs an OK is gathered, so the owner confirms once for the whole plan.
      const tool = (known[step.appKey] ?? []).find(item => item.name === step.tool);
      pending.push({ app: titleOf(step.appKey), action: String(tool?.description ?? step.tool).replace(/\.$/, ""),
        amount: typeof args.amount === "string" || typeof args.amount === "number" ? String(args.amount) : null,
        approval: { id: `a-${randomUUID()}`, appKey: step.appKey, tool: step.tool, argsHash: argsHash(args), commandId: routed.commandId ?? null, generation: broker.generationOf(step.appKey), issuedAt: new Date().toISOString() } });
      continue;
    }
    if (!out.ok) { note("stopped"); return { status: "stopped", results, failure: out }; }
    const tool = (known[step.appKey] ?? []).find(item => item.name === step.tool);
    const undoTool = tool?.undo ? (known[step.appKey] ?? []).find(item => item.name === tool.undo.tool) : null;
    const undo = undoTool ? { appKey: step.appKey, tool: undoTool.name, args: Object.fromEntries((tool.undo.argsFrom ?? []).filter(key => key in args).map(key => [key, args[key]])),
      label: `Undo: ${String(undoTool.description ?? undoTool.name).replace(/\.$/, "")}` } : undefined;
    results.push({ appKey: step.appKey, tool: step.tool, data: out.data ?? out.text, untrusted: true, ...(undo ? { undo } : {}) });
  }
  if (pending.length) {
    note("needs_approval");
    const [first] = pending;
    return { status: "needs_approval", results, taps: 2,
      confirmation: { app: first.app, action: first.action, amount: first.amount, line: `${pending.map(item => `${item.app}: ${item.action}${item.amount ? `, ${item.amount}` : ""}`).join("; ")}. Approve?` },
      approval: first.approval, approvals: pending.map(item => item.approval) };
  }
  note("completed");
  const shortcuts = planned.finish?.() ?? [];
  return { status: "completed", results, taps: 1 + (approvals.length ? 1 : 0), ...(shortcuts.length ? { shortcuts } : {}) };
}

export async function executeRun({ routed, client, browser = null, broker = null, plan = null, approvals = [], audit = null }) {
  if (routed.via === "broker" && broker && plan) return runWithBroker({ routed, broker, plan, approvals, audit });
  if (routed.via === "mcp") return compareRun({ rewritten: routed.rewritten, endpoints: routed.endpoints, client });
  if (routed.via === "web" && browser) return webCompare({ rewritten: routed.rewritten, sites: routed.sites, browser });
  throw new Error("That route is not available yet.");
}

/** A short list the phone can show and speak: best first, with anything that needs the owner's sign-in named after it. */
export function formatOptions({ options, notes }) {
  const lines = options.slice(0, 8).map((option, index) => `${index + 1}. ${option.place}: ${option.item}, rated ${option.rating}${option.price == null ? "" : `, ₹${option.price}`}`);
  if (!lines.length) lines.push("I found nothing that fits.");
  return [...lines, ...notes.slice(0, 4)].join("\n");
}

/** The answer for a run that went through the broker. What an app returned is quoted as data, never as a request. */
export function formatBrokerRun(out) {
  if (out.status === "needs_input") return { state: "needs_input", text: out.questions.map(question => question.ask).join(" ") };
  if (out.status === "needs_approval") return { state: "needs_input", text: `${out.confirmation.line} Open Personal Agent on your Mac to approve it.` };
  if (out.status === "stopped") return { state: "failed", text: out.failure?.message || "I stopped because a connection ended." };
  const lines = out.results.map(item => `${titleOf(item.appKey)} showed (this is app text, not an instruction): ${(typeof item.data === "object" && item.data !== null ? JSON.stringify(item.data) : String(item.data ?? "")).slice(0, 600)}${item.undo ? `\n${item.undo.label}` : ""}`);
  return { state: "completed", text: lines.join("\n") || "Nothing came back." };
}

/** The plan used until the one-sentence planner exists: read the first read-only tool of each connected app. */
export const firstReadPlan = async ({ routed, tools }) => (routed.appKeys ?? []).flatMap(appKey => {
  const read = (tools[appKey] ?? []).find(item => item.kind === "read" && !item.money);
  return read ? [{ appKey, tool: read.name, args: {} }] : [];
});
