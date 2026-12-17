// Chooses which model answers. It never switches silently: every answer says who gave it and what was skipped,
// and a provider that costs money is used only with explicit approval.
import { redactSecrets } from "./secrets.js";

export class RouterError extends Error {
  constructor(code, message, detail = {}) { super(message); this.code = code; Object.assign(this, detail); }
}

// Simple commands try the local model first; hard ones try a key first. Business stays an owner-chosen option.
export function routeOrder(order, complexity = "simple") {
  const kinds = ["local", "free-key", "own-key", "business"];
  const base = (order ?? kinds).filter(kind => kinds.includes(kind));
  if (complexity !== "hard") return base;
  const hardFirst = ["free-key", "own-key", "business", "local"];
  return hardFirst.filter(kind => base.includes(kind));
}

export function createModelRouter({ providers, order, onSwitch = () => {} }) {
  const byKind = new Map(providers.map(provider => [provider.kind, provider]));
  return {
    status: async () => Promise.all(providers.map(async provider => ({
      id: provider.id, kind: provider.kind, costsMoney: provider.costsMoney === true, ready: await provider.available().catch(() => false),
    }))),
    async run(prompt, { complexity = "simple", approvePaid = false, signal } = {}) {
      const skipped = [];
      for (const kind of routeOrder(order, complexity)) {
        const provider = byKind.get(kind);
        if (!provider) continue;
        if (!(await provider.available().catch(() => false))) { skipped.push({ id: provider.id, reason: "not_ready" }); continue; }
        if (provider.costsMoney && !approvePaid) throw new RouterError("needs_approval", "This model costs money. Approve before it is used.", { provider: provider.id, skipped });
        try {
          const text = await provider.run(prompt, { signal });
          if (skipped.length) onSwitch({ to: provider.id, skipped });
          return { text, provider: provider.id, kind, skipped };
        } catch (error) {
          if (signal?.aborted) throw error;
          skipped.push({ id: provider.id, reason: error?.code === "rate_limited" ? "rate_limited" : "failed" });
        }
      }
      throw new RouterError("no_model", "No model is ready. Set up a free key, a local model or your own key.", { skipped });
    },
  };
}

// Any OpenAI-compatible endpoint: a free-tier key, an own key, or a self-hosted server.
export function createOpenAiCompatible({ id, kind, baseUrl, model, getKey, costsMoney = false, fetchFn = fetch, timeoutMs = 60_000 }) {
  return {
    id, kind, costsMoney,
    available: async () => Boolean(await getKey()),
    async run(prompt, { signal, beforeRequest } = {}) {
      const key = await getKey();
      if (!key) throw new RouterError("no_key", "No key is saved for this provider.");
      signal?.throwIfAborted();
      beforeRequest?.();
      const response = await fetchFn(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }] }),
        signal: signal ?? AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 429) throw new RouterError("rate_limited", "The provider's free allowance is used up for now.");
      if (!response.ok) throw new RouterError("provider_error", redactSecrets(`The provider answered ${response.status}.`, [key]));
      const body = await response.json();
      const text = body?.choices?.[0]?.message?.content;
      if (typeof text !== "string" || !text) throw new RouterError("empty", "The provider returned no text.");
      return text;
    },
  };
}

// A local Ollama server on this machine; nothing leaves the device.
export function createOllamaProvider({ model, baseUrl = "http://127.0.0.1:11434", fetchFn = fetch, timeoutMs = 120_000 }) {
  return {
    id: "ollama", kind: "local", costsMoney: false,
    available: async () => {
      if (!model) return false;
      try { return (await fetchFn(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
    },
    async run(prompt, { signal } = {}) {
      const response = await fetchFn(`${baseUrl}/api/chat`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, stream: false, keep_alive: "60s", messages: [{ role: "user", content: prompt }] }),
        signal: signal ?? AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new RouterError("provider_error", `The local model answered ${response.status}.`);
      const text = (await response.json())?.message?.content;
      if (typeof text !== "string" || !text) throw new RouterError("empty", "The local model returned no text.");
      return text;
    },
  };
}
