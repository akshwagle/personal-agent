// A stand-in adapter for the connect screens' browser checks. It exists only when AGENT_CONNECT_FIXTURE is set, and it answers
// only to the app names that variable maps to a behaviour, so no other app is touched. The variable is "1" (apps named
// "Fixture Ready", "Fixture Ask" and so on) or JSON such as {"Calculator":"ready","Stickies":"ask"}.
// Behaviours: ready, ask (questions, then a sign-in), permission, refused, failed. A counter moves a waiting sign-in or
// permission forward after a few checks, the way a person finishing a step would.
const defaults = { "fixture ready": "ready", "fixture ask": "ask", "fixture permission": "permission", "fixture refused": "refused", "fixture failed": "failed" };
const known = new Set(["ready", "ask", "permission", "refused", "failed"]);

/** The fixture switches on only for "1" or a JSON map. "0", "false" and empty text leave the real adapters in place. */
export const fixtureEnabled = value => typeof value === "string" && (value === "1" || value.trim().startsWith("{"));

export function parseFixtureMap(text) {
  if (text === "1") return defaults;
  try {
    const map = JSON.parse(text);
    return Object.fromEntries(Object.entries(map).filter(([name, kind]) => known.has(kind) && name.length < 80).map(([name, kind]) => [name.toLowerCase(), kind]));
  } catch { return {}; }
}

export function createFixtureConnect({ map = defaults, checksBeforeDone = 3 } = {}) {
  const checks = new Map();
  const bump = name => { checks.set(name, (checks.get(name) ?? 0) + 1); return checks.get(name); };
  return {
    id: "official-mcp",
    home: "mac",
    available: name => Object.hasOwn(map, String(name).toLowerCase()),
    async connect(app, answers) {
      const key = app.name.toLowerCase();
      const kind = map[key];
      const question = (done = false) => ({ key: "city", kind: "question", label: "Which city should it use?", done });
      const terms = (done = false) => ({ key: "terms", kind: "terms", label: `I accept the ${app.name} terms.`, done });
      const signIn = (done = false) => ({ key: "signin", kind: "sign-in", label: `Sign in to ${app.name}`, done, url: "https://fixture.example/signin" });
      const permission = (done = false) => ({ key: "automation", kind: "os-permission", label: `Allow Automation for ${app.name} in System Settings`, done });
      if (kind === "ready") return { status: "connected", requirements: [] };
      if (kind === "ask") {
        if (!answers.city || !answers.terms) return { status: "needs-you", requirements: [question(), terms()] };
        const done = bump(key) >= checksBeforeDone;
        return { status: done ? "connected" : "connecting", requirements: [question(true), terms(true), signIn(done)] };
      }
      if (kind === "permission") return bump(key) >= checksBeforeDone ? { status: "connected", requirements: [permission(true)] } : { status: "needs-you", requirements: [permission()] };
      if (kind === "refused") return { status: "refused", code: "refused-by-service" };
      throw new Error("fixture failure");
    },
    async disconnect(app) { checks.delete(app.name.toLowerCase()); },
    async listTools() { return []; },
    async call() { return { ok: true }; },
  };
}
