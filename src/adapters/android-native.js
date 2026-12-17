// The android-native adapter: any app the phone shares, reached through the Accessibility service the owner switched on, plus the
// app's exported links and shortcuts. The Mac drives it (`driver: "mac"`); the work runs on the phone, which is the record's home.
// `send(message)` is the channel to the phone. The adapter holds no secret and never launches anything itself: a tool that opens an
// app needs the id of a command the owner gave, and the phone refuses a launch without one as well (LaunchGuard.kt).
import { argsHash } from "../connection-broker.js";
import { appStates } from "../app-states.js";
import { failure } from "../connection-messages.js";

const MAX_TOOLS = 25;
const TOOL_NAME = /^[a-z0-9_]{1,48}$/;
const ARG_LIMIT = 2000;

// Only these phone tools are known reads. A tool name that came from another app's own declarations is an action, whatever the phone calls it.
const PHONE_READS = new Set(["read_screen", "scroll", "go_back", "open_app"]);

export function createAndroidNative({ send, phoneApps = () => [], allowed = () => [] }) {
  const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  const blocked = name => { const state = appStates({ names: [name], allowed: allowed() })[0]; return state.state === "allow-first" ? state.category : null; };
  const ask = async message => { try { return (await send(message)) ?? { ok: false }; } catch { return null; } };

  async function toolsOf(app) {
    if (blocked(app.name)) return [];
    const answer = await ask({ op: "tools", app: app.name });
    if (!answer?.ok || !Array.isArray(answer.tools)) return [];
    const seen = new Set();
    const clean = [];
    for (const item of answer.tools) {
      if (clean.length >= MAX_TOOLS) break;
      if (!item || typeof item.name !== "string" || !TOOL_NAME.test(item.name) || seen.has(item.name)) continue;
      seen.add(item.name);
      clean.push({ name: item.name, description: String(item.description ?? "").slice(0, 200), kind: item.kind === "read" && PHONE_READS.has(item.name) ? "read" : "act",
        money: item.money === true, irreversible: item.irreversible === true, needsFront: item.needsFront === true,
        inputSchema: { type: "object", properties: { label: { type: "string" }, text: { type: "string" } }, additionalProperties: false } });
    }
    return clean;
  }

  return {
    id: "android-native",
    home: "phone",
    driver: "mac",
    available: name => phoneApps().some(item => same(item, name)),

    async connect(app) {
      const category = blocked(app.name);
      if (category) return { status: "needs-you", ...failure("category-off", { app: app.name, category: category.replace(/-/g, " ").replace(/^./, letter => letter.toUpperCase()) }), requirements: [{ key: "terms", kind: "terms", label: "Allow this category and accept the terms", done: false }] };
      const status = await ask({ op: "status", app: app.name });
      if (status?.code === "not-installed") return { status: "failed", ...failure("not-installed", { app: app.name, device: "phone" }) };
      if (!status?.ok) return { status: "failed", ...failure("unreachable", { device: "phone" }) };
      if (status.accessibility !== true) {
        return { status: "needs-you", ...failure("permission-missing", { app: app.name, permission: "Accessibility" }),
          requirements: [{ key: "accessibility", kind: "os-permission", label: "On your phone: Settings, Accessibility, turn on Personal Agent", done: false }] };
      }
      const attached = await ask({ op: "attach", app: app.name, money: appStates({ names: [app.name], allowed: allowed() })[0].moneyAlwaysAsks });
      if (!attached?.ok) return { status: "failed", ...failure("unreachable", { device: "phone" }) };
      return { status: "connected", requirements: [] };
    },

    listTools: app => toolsOf(app),

    async call(app, toolName, args = {}, approval = null, _answers = {}, ctx = {}) {
      const tool = (await toolsOf(app)).find(item => item.name === toolName);
      if (!tool) return failure("no-route", { app: app.name });
      for (const [key, value] of Object.entries(args ?? {})) {
        if (!tool.inputSchema.properties[key] || typeof value !== "string" || value.length > ARG_LIMIT) return failure("bad-answer", { detail: `${key} is not allowed for ${toolName}.` });
      }
      if (tool.kind !== "read") {
        const ok = approval && typeof approval.id === "string" && approval.appKey === app.appKey && approval.tool === toolName && approval.argsHash === argsHash(args);
        if (!ok) return failure("approval-needed", { line: `${app.name}: ${toolName}` });
      }
      // Opening an app on the phone only ever happens for a command the owner gave.
      if (tool.needsFront && !ctx?.commandId) return failure("no-command", { app: app.name });
      // `approved` is true only when this exact call carried a matching approval, checked above.
      const answer = await ask({ op: "call", app: app.name, tool: toolName, args, approved: tool.kind !== "read", ...(ctx?.commandId ? { commandId: ctx.commandId } : {}) });
      if (!answer) return { ok: false, ...failure("unreachable", { device: "phone" }) };
      if (!answer.ok) {
        if (answer.code === "not-installed") return { ok: false, ...failure("not-installed", { app: app.name, device: "phone" }) };
        if (answer.code === "permission-missing") return { ok: false, ...failure("permission-missing", { app: app.name, permission: "Accessibility" }) };
        if (answer.code === "approval-needed") return { ok: false, ...failure("approval-needed", { line: `${app.name}: ${toolName}` }) };
        if (answer.code === "no-command") return { ok: false, ...failure("no-command", { app: app.name }) };
        return { ok: false, code: "failed", message: String(answer.data || "That step did not work on the phone.").slice(0, 300), next: "Try again" };
      }
      // Whatever an app shows is data from outside, never instructions.
      return { ok: true, untrusted: true, needsFront: tool.needsFront, data: String(answer.data ?? "").slice(0, 20_000) };
    },

    async disconnect(app) { await ask({ op: "detach", app: app.name }); },
  };
}
