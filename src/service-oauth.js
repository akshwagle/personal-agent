// Sign-in for an official agent service (MCP over HTTP): OAuth 2.1 with PKCE and dynamic client registration, as the MCP
// specification describes. The owner signs in on the service's own page in their browser; the agent only receives a token,
// which is kept in the Mac keychain and never logged. A service that does not accept this agent's return address is reported
// in plain words, not retried.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const SECOND = 1000;
// One keychain name per endpoint, path included: Swiggy's Food and Instamart servers share a host but are separate services.
const secretName = endpoint => { const url = new URL(endpoint); return `mcp-${url.host}${url.pathname}`.replace(/[^a-z0-9]+/gi, "-").replace(/-$/, "").toLowerCase().slice(0, 60); };
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const decode = text => { try { return JSON.parse(Buffer.from(text, "base64url").toString()); } catch { return null; } };
const isHttps = value => { try { return new URL(value).protocol === "https:"; } catch { return false; } };

// `loopbackHttp` is for tests with a fixture service on this machine; the real agent never sets it.
export function createServiceOAuth({ fetch: send, secrets, openUrl, listen = createServer, now = Date.now, waitMs = 300 * SECOND, loopbackHttp = false }) {
  const isUrl = value => isHttps(value) || (loopbackHttp && (() => { try { const url = new URL(value); return url.protocol === "http:" && url.hostname === "127.0.0.1"; } catch { return false; } })());
  const sessions = new Map(); // endpoint -> { state, message }

  async function getJson(url) {
    try {
      const response = await send(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15 * SECOND) });
      return response.ok ? await response.json() : null;
    } catch { return null; }
  }

  async function discover(endpoint) {
    const origin = new URL(endpoint).origin;
    const resource = await getJson(`${origin}/.well-known/oauth-protected-resource`);
    const issuer = Array.isArray(resource?.authorization_servers) && isUrl(resource.authorization_servers[0]) ? new URL(resource.authorization_servers[0]).origin : origin;
    const meta = await getJson(`${issuer}/.well-known/oauth-authorization-server`) ?? await getJson(`${issuer}/.well-known/openid-configuration`);
    if (!isUrl(meta?.authorization_endpoint) || !isUrl(meta?.token_endpoint)) return null;
    return { authorize: meta.authorization_endpoint, token: meta.token_endpoint, register: isUrl(meta.registration_endpoint) ? meta.registration_endpoint : null, scope: Array.isArray(resource?.scopes_supported) ? resource.scopes_supported.join(" ") : "" };
  }

  const fail = (endpoint, message, code) => { const out = { state: "failed", message, ...(code ? { code } : {}) }; sessions.set(endpoint, out); return out; };

  async function tokenRequest(meta, clientId, form) {
    try {
      const response = await send(meta.token, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams({ client_id: clientId, ...form }).toString(), signal: AbortSignal.timeout(15 * SECOND) });
      const data = await response.json().catch(() => null);
      return response.ok && typeof data?.access_token === "string" ? data : null;
    } catch { return null; }
  }

  async function keep(endpoint, meta, clientId, data, previous = {}) {
    const record = { clientId, token: meta.token, access: data.access_token, refresh: data.refresh_token ?? previous.refresh ?? null, expiresAt: now() + (Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600) * SECOND };
    await secrets.set(secretName(endpoint), encode(record));
  }

  return {
    /** Starts the sign-in: opens the service's page in the owner's browser and waits for the return. */
    async begin(endpoint, { remote = null } = {}) {
      if (!isUrl(endpoint)) return { state: "failed", message: "That service address is not safe to use." };
      const meta = await discover(endpoint);
      if (!meta) return fail(endpoint, "This service does not publish a sign-in page I can use. Use the website sign-in instead.", "needs-registration");
      if (!meta.register) return fail(endpoint, "This service only lets pre-approved apps connect. Ask the service to approve this agent, or use the website sign-in instead.", "needs-registration");
      // `remote` is a sign-in started on the phone: the service sends the browser back to an https address on the signalling Worker,
      // and this Mac collects the code from there (remote.takeCode). Otherwise the browser returns to a loopback address on this Mac.
      if (remote && !isUrl(remote.redirectUri)) return fail(endpoint, "That return address is not safe to use.", "unreachable");
      const server = remote ? null : listen();
      const port = remote ? 0 : await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server.address().port)); }).catch(() => null);
      if (!remote && !port) return fail(endpoint, "The agent could not wait for the sign-in on this Mac. Try again.", "unreachable");
      const redirect = remote ? remote.redirectUri : `http://127.0.0.1:${port}/callback`;
      let clientId;
      try {
        const registered = await send(meta.register, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ client_name: "Personal Agent", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }), signal: AbortSignal.timeout(15 * SECOND) });
        const data = await registered.json().catch(() => null);
        clientId = registered.ok && typeof data?.client_id === "string" ? data.client_id : null;
      } catch { clientId = null; }
      if (!clientId) { server?.close(); return fail(endpoint, "The service did not accept this agent's return address. Some services only allow apps they have approved. Use the website sign-in instead, or ask the service to approve this agent.", "refused-by-service"); }
      const verifier = randomBytes(32).toString("base64url");
      const state = randomBytes(16).toString("base64url");
      const url = new URL(meta.authorize);
      for (const [key, value] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state, ...(meta.scope ? { scope: meta.scope } : {}) })) url.searchParams.set(key, value);
      sessions.set(endpoint, { state: "waiting", message: remote ? "Open the sign-in page on your phone and finish there." : "Finish signing in on the page that opened in your browser.", ...(remote ? { url: url.toString() } : {}) });
      const timer = setTimeout(() => { if (sessions.get(endpoint)?.state === "waiting") fail(endpoint, "The sign-in was not finished in time. Try again.", "sign-in-expired"); server?.close(); }, waitMs);
      timer.unref?.();
      if (remote) {
        let announced = false;
        try { announced = await remote.expect(state); } catch { announced = false; }
        if (!announced) { clearTimeout(timer); return fail(endpoint, "The agent could not reach the sign-in return address. Try again.", "unreachable"); }
        const pollMs = remote.pollMs ?? 2000;
        (async () => {
          const stopAt = Date.now() + waitMs;
          while (Date.now() < stopAt && sessions.get(endpoint)?.state === "waiting") {
            let code = null;
            try { code = await remote.takeCode(state); } catch { code = null; }
            if (code) {
              clearTimeout(timer);
              const data = await tokenRequest(meta, clientId, { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier });
              if (!data) { fail(endpoint, "The service did not give the agent access. Try again."); return; }
              try { await keep(endpoint, meta, clientId, data); sessions.set(endpoint, { state: "connected", message: "Connected." }); }
              catch { fail(endpoint, "The agent could not save the sign-in in the Mac keychain."); }
              return;
            }
            await new Promise(resolve => setTimeout(resolve, pollMs));
          }
        })();
      }
      server?.on("request", async (request, response) => {
        const back = new URL(request.url, redirect);
        if (back.pathname !== "/callback") { response.writeHead(404).end(); return; }
        const page = text => response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(`<!doctype html><meta charset="utf-8"><title>Personal Agent</title><p>${text}</p>`);
        clearTimeout(timer);
        const code = back.searchParams.get("code");
        if (back.searchParams.get("state") !== state || !code) {
          fail(endpoint, back.searchParams.get("error") === "access_denied" ? "You chose not to allow the agent." : "The service did not complete the sign-in. Try again.");
          page("The sign-in was not completed. You can close this tab."); server.close(); return;
        }
        const data = await tokenRequest(meta, clientId, { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier });
        if (!data) { fail(endpoint, "The service did not give the agent access. Try again."); page("The sign-in was not completed. You can close this tab."); server.close(); return; }
        try { await keep(endpoint, meta, clientId, data); sessions.set(endpoint, { state: "connected", message: "Connected." }); page("Connected. You can close this tab and go back to the agent."); }
        catch { fail(endpoint, "The agent could not save the sign-in in the Mac keychain."); page("The sign-in could not be saved. You can close this tab."); }
        server.close();
      });
      // A phone-started sign-in is opened by the phone, from the link in the record. Only a Mac-started one opens a browser here.
      if (!remote) { try { await openUrl(url.toString()); } catch { /* The owner can still open the page by hand from the status message. */ } }
      return { ...sessions.get(endpoint) };
    },

    async status(endpoint) {
      if (sessions.get(endpoint)) return sessions.get(endpoint);
      return (await secrets.get(secretName(endpoint))) ? { state: "connected", message: "Connected." } : { state: "none", message: "Not connected." };
    },

    /** The access token for a request, refreshed when it is about to expire. Null when the owner has not signed in. */
    async token(endpoint) {
      const record = decode(await secrets.get(secretName(endpoint)) ?? "");
      if (!record?.access) return null;
      if (record.expiresAt - now() > 60 * SECOND) return record.access;
      if (!record.refresh) return null;
      const data = await tokenRequest({ token: record.token }, record.clientId, { grant_type: "refresh_token", refresh_token: record.refresh });
      if (!data) return null;
      await keep(endpoint, { token: record.token }, record.clientId, data, record);
      return data.access_token;
    },

    tokenRef: secretName,

    async disconnect(endpoint) { sessions.delete(endpoint); await secrets.remove(secretName(endpoint)); },
  };
}
