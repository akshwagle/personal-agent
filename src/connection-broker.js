// The connection broker: one place that knows which apps are connected, through which adapter, and whether a call may run.
// It never holds a secret. An adapter keeps its own token (in the keychain) and hands back only the keychain name.
import { createHash } from "node:crypto";
import { appKeyFor, makeRecord, validateRecord } from "./connection-record.js";
import { appStates } from "./app-states.js";
import { failure } from "./connection-messages.js";

const moves = {
  none: ["needs-you", "connecting"],
  "needs-you": ["connecting", "none"],
  connecting: ["connected", "refused", "failed", "needs-you", "none"],
  connected: ["none", "failed", "connecting"],
  refused: ["connecting", "none"],
  failed: ["connecting", "none", "needs-you"],
};
export const canMove = (from, to) => from === to || (moves[from] ?? []).includes(to);
const refusals = new Set(["refused-by-service", "needs-registration"]);
const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
export const argsHash = args => createHash("sha256").update(stable(args ?? {})).digest("hex");
// Adapters know an app by its display name. A record keeps only the key, so the name is read back from it (swiggy-food becomes swiggy food).
// A record keeps only the app key, so the display name is rebuilt from it: "photo-booth" reads "Photo Booth".
const appOf = appKey => ({ appKey, name: appKey.split("-").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ") });
const words = category => category.replace(/-/g, " ").replace(/^./, letter => letter.toUpperCase());

/** The winner of two copies of the same record. A higher generation wins; at the same generation a revoke wins; then the later write; then the Mac. */
export function mergeRecords(a, b) {
  if (a.generation !== b.generation) return a.generation > b.generation ? a : b;
  if (a.revoked !== b.revoked) return a.revoked ? a : b;
  const timeA = Date.parse(a.updatedAt); const timeB = Date.parse(b.updatedAt);
  if (timeA !== timeB) return timeA > timeB ? a : b;
  if (a.updatedBy !== b.updatedBy) return a.updatedBy === "mac" ? a : b;
  return stable(a) <= stable(b) ? a : b;
}

const APPROVAL_MINUTES = 10;
export function createBroker({ store, device, adapters = [], allowed = () => [], now = () => new Date().toISOString(), audit = null }) {
  const spent = new Set(); // approval ids already used: an OK covers one call, once
  const note = (action, detail) => { try { audit?.append({ actor: "broker", action, detail }); } catch { /* best effort */ } };
  const adapterFor = id => adapters.find(item => item.id === id);
  const stateOf = name => appStates({ names: [name], allowed: allowed() })[0];
  const write = record => { if (!store.put(record)) throw new Error("A connection record failed its own check."); return record; };

  return {
    records: () => store.list(),

    /** Merge records from the other device. Returns the ids that changed here. Anything that fails the record check is dropped. */
    apply(remote) {
      const changed = [];
      for (const item of Array.isArray(remote) ? remote : []) {
        if (!validateRecord(item).ok) continue;
        const mine = store.get(item.id);
        let incoming = item;
        if (item.device === device) {
          // A record homed here is this device's own truth. The other device may revoke it or ask to connect; nothing else.
          if (item.revoked) incoming = item;
          else if (item.status === "connecting" && !(mine && mine.status === "connected" && !mine.revoked)) {
            incoming = { ...(mine ?? makeRecord({ appKey: item.appKey, device, now })), status: "connecting", answers: item.answers, generation: item.generation, revoked: false, updatedAt: item.updatedAt, updatedBy: item.updatedBy };
          } else continue;
        }
        const winner = mine ? mergeRecords(mine, incoming) : incoming;
        if (!mine || winner !== mine) {
          if (store.put(winner)) {
            changed.push(item.id);
            // A revoke from the other device must also close the sign-in held here.
            if (winner.revoked && mine && !mine.revoked && winner.device === device) void Promise.resolve(adapterFor(mine.adapter)?.disconnect?.(appOf(mine.appKey), mine)).catch(() => {});
          }
        }
      }
      return changed;
    },

    /** Press Connect. Tries the adapters in order; a service's refusal is stored and the next adapter takes over. */
    async begin({ name, answers = {}, adapterId = null, remote = null }) {
      const appKey = appKeyFor(name);
      const state = stateOf(name);
      if (state.state === "allow-first") return failure("category-off", { app: name, category: words(state.category) });
      let last = null; let tried = false;
      for (const adapter of adapters) {
        if ((adapterId && adapter.id !== adapterId) || !(await adapter.available(name))) continue;
        tried = true;
        const home = adapter.home ?? device;
        const id = `${appKey}@${home}`;
        let base = store.get(id) ?? makeRecord({ appKey, device: home, now });
        if (adapterId) base = { ...base, requirements: base.requirements.filter(item => item.key !== `refused:${adapter.id}`) };
        else if (base.requirements.some(item => item.key === `refused:${adapter.id}` && !item.done)) continue;
        const generation = base.revoked ? base.generation + 1 : base.generation;
        if (!canMove(base.status, "connecting")) return failure("unreachable", { device: home });
        const start = { ...base, adapter: adapter.id, status: "connecting", answers: { ...base.answers, ...answers }, generation, revoked: false, updatedAt: now(), updatedBy: device };
        const checked = validateRecord(start);
        if (!checked.ok) return failure("bad-answer", { detail: checked.error });
        write(start);
        let result;
        try { result = await adapter.connect({ name, appKey }, start.answers, { device, remote }); }
        catch { result = { status: "failed", code: "unreachable" }; }
        if (result.status === "refused" || refusals.has(result.code)) {
          const mark = { key: `refused:${adapter.id}`, kind: "sign-in", label: failure(result.code ?? "refused-by-service", { app: name }).message, done: false, code: result.code ?? "refused-by-service" };
          const kept = start.requirements.filter(item => item.key !== mark.key);
          last = write({ ...start, status: "refused", requirements: [...kept, mark], updatedAt: now() });
          note("connection_connect", { app: appKey, adapter: adapter.id, status: "refused" });
          continue;
        }
        // A revoke (or a newer request) that landed while the adapter was working wins: close what it opened and stop.
        const now_ = store.get(id);
        if (!now_ || now_.revoked || now_.generation !== start.generation) {
          try { await adapter.disconnect?.(appOf(appKey), start); } catch { /* nothing more to close */ }
          return { ...failure("not-connected", { app: name }), ok: false, status: "none" };
        }
        const status = canMove("connecting", result.status) ? result.status : "failed";
        let done;
        try { done = write({ ...start, status, tokenRef: result.tokenRef ?? start.tokenRef, requirements: result.requirements ?? start.requirements, updatedAt: now() }); }
        catch {
          write({ ...start, status: "failed", updatedAt: now() });
          note("connection_connect", { app: appKey, adapter: adapter.id, status: "failed" });
          return { ...failure("unreachable", { device: home }), ok: false, status: "failed" };
        }
        note("connection_connect", { app: appKey, adapter: adapter.id, status });
        return { ok: status === "connected" || status === "connecting" || status === "needs-you", status, code: result.code, message: result.message ?? "", record: done };
      }
      if (!tried) return failure("no-route", { app: name });
      const code = last?.requirements.find(item => item.key.startsWith("refused:"))?.code ?? "refused-by-service";
      return { ...failure(code, { app: name }), ok: false, status: "refused", record: last };
    },

    /** The phone asks the Mac to connect an app. Only a request is written; the Mac does the connecting (and keeps the token). */
    request({ name, answers = {}, home = "mac" }) {
      const appKey = appKeyFor(name);
      const base = store.get(`${appKey}@${home}`) ?? makeRecord({ appKey, device: home, now });
      if (!canMove(base.status, "connecting")) return failure("unreachable", { device: home });
      return write({ ...base, status: "connecting", answers: { ...base.answers, ...answers }, generation: base.revoked ? base.generation + 1 : base.generation, revoked: false, updatedAt: now(), updatedBy: device });
    },

    /** Moves every connection that is waiting on this device forward: starts a requested one, or notices that a sign-in has finished. */
    async settle({ remote = null } = {}) {
      // Waiting on a macOS permission is re-checked here too: the owner flips the switch in System Settings and the next pass notices.
      const waitingOnOs = entry => entry.status === "needs-you" && entry.requirements.some(item => item.kind === "os-permission" && !item.done);
      for (const item of store.list().filter(entry => (entry.status === "connecting" || waitingOnOs(entry)) && !entry.revoked && (entry.device === device || adapterFor(entry.adapter)?.driver === device))) {
        const out = await this.begin({ name: appOf(item.appKey).name, answers: item.answers, adapterId: item.adapter, remote });
        const now_ = store.get(item.id);
        if (out && out.ok === false && out.code && now_ && now_.status === "connecting" && !now_.revoked) {
          // begin stopped before it wrote anything (category off, no route, a bad answer): say so instead of waiting forever.
          const mark = { key: "refused:broker", kind: "sign-in", label: String(out.message ?? "").slice(0, 200), done: false, code: out.code };
          write({ ...now_, status: "refused", requirements: [...now_.requirements.filter(entry => entry.key !== mark.key), mark], updatedAt: now(), updatedBy: device });
        }
      }
    },

    /** Forget a connection on every device that holds a record for it. A revoke wins over any older or equal write. */
    async revoke(appKey) {
      for (const item of store.list().filter(entry => entry.appKey === appKey)) {
        try { await adapterFor(item.adapter)?.disconnect?.(appOf(appKey), item); } catch { /* the record is revoked either way */ }
        write({ ...item, status: "none", revoked: true, tokenRef: null, updatedAt: now(), updatedBy: device });
        note("connection_revoke", { app: appKey, device: item.device });
      }
    },

    /** The generation of the live connected record, so an approval can be bound to it. */
    generationOf(appKey) {
      return store.list().find(item => item.appKey === appKey && item.status === "connected" && !item.revoked)?.generation ?? null;
    },

    async tools(appKey) {
      const record = store.list().find(item => item.appKey === appKey && item.status === "connected" && !item.revoked);
      const adapter = record && adapterFor(record.adapter);
      return adapter ? adapter.listTools(appOf(appKey), record.answers) : [];
    },

    /** Run one tool. Reads run freely. Anything else, anything flagged money or irreversible, an unknown tool and every call
     *  in a money category needs an approval that names this app, this tool and these exact arguments. */
    async call(appKey, tool, args, approval, ctx = {}) {
      const record = store.list().find(item => item.appKey === appKey && item.status === "connected" && !item.revoked);
      if (!record) return failure("not-connected", { app: appKey });
      const adapter = adapterFor(record.adapter);
      if (!adapter) return failure("unreachable", { device: record.device });
      const listed = (await adapter.listTools(appOf(appKey), record.answers)).find(item => item.name === tool);
      const kind = listed?.kind === "read" ? "read" : "act";
      const asks = kind !== "read" || listed?.money === true || listed?.irreversible === true || stateOf(appKey.replace(/-/g, " ")).moneyAlwaysAsks;
      const age = Date.parse(now()) - Date.parse(approval?.issuedAt);
      const approved = Boolean(approval) && typeof approval.id === "string" && !spent.has(approval.id) && approval.appKey === appKey && approval.tool === tool && approval.argsHash === argsHash(args)
        && (approval.commandId ?? null) === (ctx.commandId ?? null) && approval.generation === record.generation
        && Number.isFinite(age) && age >= -60_000 && age <= APPROVAL_MINUTES * 60_000;
      if (asks && !approved) { note("connection_call", { app: appKey, tool, kind, approvalId: null, state: "approval-needed" }); return failure("approval-needed", { line: `${appKey}: ${tool}` }); }
      if (approved && asks) spent.add(approval.id);
      let out;
      try { out = await adapter.call(appOf(appKey), tool, args, approval, record.answers, ctx); }
      catch { out = { ok: false, code: "unreachable" }; }
      note("connection_call", { app: appKey, tool, kind, approvalId: approved ? approval.id : null, state: out.ok ? "ok" : String(out.code ?? "failed") });
      return out;
    },
  };
}
