// Free-tier and own-key model providers, approved once per provider. A cloud answer sends the task text off this Mac,
// so every use needs an active approval, every result says which provider answered, and every change is audited.
// Keys live in the keychain; only the provider's address, model name and approval time are stored in settings.
import { createOpenAiCompatible } from "./model-router.js";
import { describeMachine, recommendLocalModel } from "./hardware.js";
import { WorkspaceError } from "./workspace.js";

const idPattern = /^[a-z][a-z0-9-]{1,31}$/;
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;

// Presets fill in the address only. Model names change often, so the owner supplies the model name.
export const presets = Object.freeze({
  gemini: { label: "Google Gemini (free tier)", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
});

export class CloudError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Only public https hosts by name: no credentials, query, IP addresses or private names.
export function checkBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new CloudError("bad_address", "Enter the provider's https address."); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.port ||
      !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host) || /^\d+(\.\d+)*$/.test(host) ||
      /(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host)) {
    throw new CloudError("bad_address", "Use a public https address with a host name, with no port, login or query.");
  }
  return url.origin + url.pathname.replace(/\/$/, "");
}

export function createCloudRuntime({ store, secrets, audit = { append() {} }, fetchFn = fetch, machine = describeMachine, now = Date.now }) {
  const read = () => store.setting("modelRuntime", {}) ?? {};
  const providers = () => read().providers ?? {};
  const save = next => store.saveSetting("modelRuntime", { providers: next });
  const keyName = id => `model-${id}`;

  function view(id, entry, hasKey) {
    return { id, label: entry.label, model: entry.model, baseUrl: entry.baseUrl, hasKey, approved: Boolean(entry.approvedAt), approvedAt: entry.approvedAt ?? null,
      ready: hasKey && Boolean(entry.approvedAt) };
  }

  // Whether a provider has a key, read from the Keychain once and kept until this process saves or removes that key.
  // Each Keychain read starts a process and can stall while the Keychain is locked, so it never runs per phone request.
  const keyPresence = new Map();
  const hasKey = async id => {
    if (keyPresence.has(id)) return keyPresence.get(id);
    const present = Boolean(await secrets.get(keyName(id)));
    keyPresence.set(id, present);
    return present;
  };
  return {
    async status() {
      const all = providers();
      const list = await Promise.all(Object.entries(all).map(async ([id, entry]) => view(id, entry, await hasKey(id))));
      const info = machine();
      return { providers: list, presets: Object.entries(presets).map(([id, preset]) => ({ id, ...preset })),
        machine: info, localModel: recommendLocalModel({ ramGb: info.ramGb }) };
    },

    // Saves or replaces a provider and its key. A changed address or model clears the approval, so the owner approves what will actually be used.
    async configure({ id, label, baseUrl, model, key }) {
      if (!idPattern.test(id ?? "")) throw new CloudError("bad_id", "Choose a short lowercase name for this provider.");
      const preset = presets[id];
      const address = checkBaseUrl(preset?.baseUrl ?? baseUrl);
      if (typeof model !== "string" || !modelPattern.test(model)) throw new CloudError("bad_model", "Enter the model name exactly as the provider lists it.");
      const all = providers(); const prior = all[id];
      const unchanged = prior && prior.baseUrl === address && prior.model === model;
      if (typeof key === "string" && key) { await secrets.set(keyName(id), key); keyPresence.delete(id); }
      else if (!prior) throw new CloudError("no_key", "Paste the provider's API key.");
      all[id] = { label: String(label ?? preset?.label ?? id).slice(0, 60), baseUrl: address, model, ...(unchanged && prior.approvedAt ? { approvedAt: prior.approvedAt } : {}) };
      save(all);
      audit.append({ actor: "owner", action: "model.configure", detail: { id, model, host: new URL(address).host, keyReplaced: Boolean(key) } });
      return view(id, all[id], true);
    },

    async approve(id) {
      const all = providers();
      if (!all[id]) throw new CloudError("unknown_provider", "Set up this provider first.");
      if (!(await secrets.get(keyName(id)))) throw new CloudError("no_key", "Save this provider's key before approving it.");
      all[id] = { ...all[id], approvedAt: now() };
      save(all);
      audit.append({ actor: "owner", action: "model.approve", detail: { id, model: all[id].model } });
      return view(id, all[id], true);
    },

    async revoke(id) {
      const all = providers();
      if (!all[id]) return false;
      const { approvedAt, ...rest } = all[id];
      all[id] = rest; save(all);
      audit.append({ actor: "owner", action: "model.revoke", detail: { id } });
      return true;
    },

    async remove(id) {
      const all = providers();
      if (!all[id]) return false;
      delete all[id]; save(all);
      await secrets.remove(keyName(id));
      keyPresence.delete(id);
      audit.append({ actor: "owner", action: "model.remove", detail: { id } });
      return true;
    },

    // The scope a task's grant must match. It changes when the provider, address or model changes, or the approval is revoked.
    scope(id) {
      const entry = providers()[id];
      return entry?.approvedAt ? `cloud:${id}:${entry.model}:${new URL(entry.baseUrl).host}` : null;
    },
    approvedProvider() {
      const found = Object.entries(providers()).find(([, entry]) => entry.approvedAt);
      return found ? found[0] : null;
    },

    async run(id, prompt, signal, { beforeSend } = {}) {
      const entry = providers()[id];
      if (!entry?.approvedAt) throw new CloudError("not_approved", "This provider is not approved. Approve it in Models, then retry.");
      const provider = createOpenAiCompatible({ id, kind: "own-key", baseUrl: entry.baseUrl, model: entry.model, getKey: () => secrets.get(keyName(id)), fetchFn });
      let text;
      try {
        text = await provider.run(prompt, { signal, beforeRequest() {
          const current = providers()[id];
          if (current?.approvedAt !== entry.approvedAt || current?.baseUrl !== entry.baseUrl || current?.model !== entry.model) {
            throw new CloudError("not_approved", "The provider's approval changed. Review it in Models before retrying.");
          }
          beforeSend?.();
        } });
      }
      catch (error) {
        if (error instanceof CloudError || signal?.aborted || error instanceof WorkspaceError) throw error;
        audit.append({ actor: "agent", action: "model.run.failed", detail: { id, code: error.code ?? "error" } });
        throw error.code === "rate_limited" ? new CloudError("rate_limited", "The provider's free allowance is used up for now. Try again later or switch to the local model.")
          : error.code === "no_key" ? new CloudError("no_key", "This provider's key is missing. Save it again in Models.") : new CloudError("provider_error", "The provider could not answer. Check its key and model name in Models.");
      }
      audit.append({ actor: "agent", action: "model.run", detail: { id, model: entry.model, promptChars: prompt.length, answerChars: text.length } });
      return { text, via: { provider: id, label: entry.label, model: entry.model, leavesDevice: true } };
    },
  };
}
