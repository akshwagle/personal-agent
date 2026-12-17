// Hosted MCP OAuth for configured providers with preregistered public clients and verifiable OIDC identities.
// Discovery constrains a reviewed configuration. It cannot add a new issuer, signing key endpoint or scope.
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";

const messages = {
  policy: "This hosted connector has no matching sign-in configuration.",
  metadata: "The connector's sign-in settings did not match the reviewed configuration.",
  unavailable: "The connector's sign-in service did not answer as expected.",
  expired: "That sign-in expired. Start again.",
  identity: "The connector did not verify the designated account.",
  scope: "The connector did not grant the reviewed permissions.",
  cancelled: "The connector sign-in or access was cancelled.",
  reconnect: "Sign in to this connector again.",
  busy: "Finish or cancel a pending connector sign-in before starting another.",
};

export class OAuthError extends Error {
  constructor(reason) {
    super(messages[reason]);
    this.name = "OAuthError";
    this.code = `oauth_${reason}`;
  }
}

const pendingMs = 10 * 60_000;
const maximumResponseBytes = 64 * 1024;
const refreshSkewMs = 30_000;
const idFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ownerFormat = /^[A-Za-z0-9_.:@-]{1,160}$/;
const printable = /^[\x21-\x7e]{1,255}$/;
const tokenFormat = /^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/;
const scopeFormat = /^[\x21\x23-\x5B\x5D-\x7E]{1,128}$/;
const codeFormat = /^[\x21-\x7e]{1,2048}$/;
const base64url = /^[A-Za-z0-9_-]+$/;
const publicHostname = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i;
const valid = (value, pattern) => typeof value === "string" && pattern.test(value);
const encode = value => Buffer.from(value).toString("base64url");
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);

function publicHttps(value) {
  let url;
  try { url = new URL(value); } catch { throw new OAuthError("policy"); }
  if (typeof value !== "string" || value.length > 2048 || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.port ||
      !publicHostname.test(url.hostname) ||
      /\.(?:local|internal|localhost)$/i.test(url.hostname) || (url.href !== value && `${value}/` !== url.href)) throw new OAuthError("policy");
  return url;
}

function scopeKey(value) {
  if (!Array.isArray(value) || value.length > 16 || !value.includes("openid") || value.some(scope => !valid(scope, scopeFormat)) || new Set(value).size !== value.length) {
    throw new OAuthError("scope");
  }
  return [...value].sort().join(" ");
}

function decodePart(part) {
  if (!valid(part, base64url) || encode(Buffer.from(part, "base64url")) !== part) throw new OAuthError("identity");
  return Buffer.from(part, "base64url");
}

function verifySubject(idToken, accessToken, keys, { issuer, clientId, nonce, subject }, time, refresh) {
  try {
    if (typeof idToken !== "string" || idToken.length > 16_384) throw new Error();
    const [head, body, signature, extra] = idToken.split(".");
    if (extra !== undefined) throw new Error();
    const header = JSON.parse(decodePart(head));
    const claims = JSON.parse(decodePart(body));
    if (!plain(header) || header.alg !== "RS256" || header.crit !== undefined || !valid(header.kid, printable) || !plain(claims) ||
        !Array.isArray(keys?.keys) || keys.keys.length > 32) throw new Error();
    const matching = keys.keys.filter(item => item?.kid === header.kid);
    const jwk = matching[0];
    if (matching.length !== 1 || jwk.kty !== "RSA" || (jwk.use !== undefined && jwk.use !== "sig") ||
        (jwk.alg !== undefined && jwk.alg !== "RS256")) throw new Error();
    const publicKey = createPublicKey({ key: jwk, format: "jwk" });
    if (publicKey.asymmetricKeyDetails.modulusLength < 2048 || !verify("RSA-SHA256", Buffer.from(`${head}.${body}`), publicKey, decodePart(signature))) throw new Error();
    const date = time / 1000;
    const audience = claims.aud === clientId || (Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === clientId);
    const accessHash = createHash("sha256").update(accessToken).digest().subarray(0, 16).toString("base64url");
    if (claims.iss !== issuer || !audience || (claims.azp !== undefined && claims.azp !== clientId) || claims.sub !== subject ||
        ((!refresh || claims.nonce !== undefined) && claims.nonce !== nonce) || (claims.at_hash !== undefined && claims.at_hash !== accessHash) ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= date || !Number.isSafeInteger(claims.iat) || claims.iat > date + 30 || claims.iat >= claims.exp ||
        (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > date))) throw new Error();
  } catch { throw new OAuthError("identity"); }
}

export function createMcpOAuth({ fetchFn = fetch, secrets, redirectUri, connectors = {}, now = Date.now } = {}) {
  const pending = new Map();
  const refreshing = new Map();
  const revoked = new Set();
  const name = id => `mcp-oauth-${id}`;

  function config(connectorId) {
    const entry = valid(connectorId, ownerFormat) && Object.hasOwn(connectors, connectorId) ? connectors[connectorId] : null;
    if (!entry || !valid(entry.clientId, printable)) throw new OAuthError("policy");
    publicHttps(entry.resource);
    const issuer = publicHttps(entry.issuer);
    if (publicHttps(entry.jwksUri).origin !== issuer.origin) throw new OAuthError("policy");
    return { connectorId, resource: entry.resource, issuer: entry.issuer, clientId: entry.clientId, jwksUri: entry.jwksUri, scope: scopeKey(entry.scopes) };
  }

  function account({ connectorId, ownerBinding, subject } = {}) {
    if (!valid(connectorId, ownerFormat) || !valid(ownerBinding, ownerFormat) || !valid(subject, printable)) throw new OAuthError("policy");
    return { connectorId, ownerBinding, subject };
  }

  function pin(options) {
    const identity = account(options);
    return { ...config(identity.connectorId), ...identity };
  }

  function check(allow) {
    if (typeof allow !== "function" || allow() !== true) throw new OAuthError("cancelled");
  }

  function assertPinned(previous) {
    if (Object.entries(pin(previous)).some(([key, value]) => previous[key] !== value)) throw new OAuthError("policy");
  }

  function callbackUri() {
    let url;
    try { url = new URL(redirectUri); } catch { throw new OAuthError("policy"); }
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.hash || url.search || url.username || url.password || url.pathname === "/") {
      throw new OAuthError("policy");
    }
    return url.href;
  }

  async function request(url, { form } = {}) {
    let response;
    try {
      response = await fetchFn(url, { redirect: "error", cache: "no-store", credentials: "omit",
        signal: AbortSignal.timeout(10_000),
        headers: { accept: "application/json", ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
        ...(form ? { method: "POST", body: new URLSearchParams(form).toString() } : {}) });
      if (!response.ok && response.status !== 400) {
        await response.body?.cancel();
        if (response.status === 404 && !form) return null;
        if (form && response.status === 401) throw new OAuthError("reconnect");
        throw new OAuthError("unavailable");
      }
      if (!/^application\/json(?:\s*;|$)/i.test(response.headers?.get("content-type") ?? "") || !response.body) throw new OAuthError("unavailable");
      let length = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > maximumResponseBytes) throw new OAuthError("unavailable");
        chunks.push(chunk);
      }
      const parsed = JSON.parse(Buffer.concat(chunks));
      if (!plain(parsed)) throw new OAuthError("unavailable");
      if (form && ["invalid_grant", "invalid_client"].includes(parsed.error)) throw new OAuthError("reconnect");
      if (!response.ok || parsed.error !== undefined) throw new OAuthError("unavailable");
      return parsed;
    } catch (error) {
      if (error instanceof OAuthError) throw error;
      throw new OAuthError("unavailable");
    }
  }

  async function discover(expected, authorize) {
    const resource = new URL(expected.resource);
    const path = resource.pathname === "/" ? "" : resource.pathname;
    const base = `${resource.origin}/.well-known/oauth-protected-resource`;
    let metadata = await request(base + path);
    check(authorize);
    if (metadata === null && path) metadata = await request(base);
    if (metadata?.resource !== expected.resource || !Array.isArray(metadata.authorization_servers) || !metadata.authorization_servers.includes(expected.issuer)) {
      throw new OAuthError("metadata");
    }
    check(authorize);
    const issuer = new URL(expected.issuer);
    const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
    let server = await request(`${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`);
    check(authorize);
    if (server === null) server = await request(`${issuer.origin}${issuerPath}/.well-known/openid-configuration`);
    if (server?.issuer !== expected.issuer || server.jwks_uri !== expected.jwksUri ||
        !Array.isArray(server.code_challenge_methods_supported) || !server.code_challenge_methods_supported.includes("S256") ||
        !Array.isArray(server.id_token_signing_alg_values_supported) || !server.id_token_signing_alg_values_supported.includes("RS256")) throw new OAuthError("metadata");
    const authorization = publicHttps(server.authorization_endpoint);
    const tokenEndpoint = publicHttps(server.token_endpoint);
    if (authorization.origin !== issuer.origin || tokenEndpoint.origin !== issuer.origin) throw new OAuthError("metadata");
    return { authorization, tokenEndpoint: tokenEndpoint.href, callbackIssuerRequired: server.authorization_response_iss_parameter_supported === true };
  }

  async function load(id, expected) {
    if (!valid(id, idFormat)) throw new OAuthError("reconnect");
    const raw = await secrets.get(name(id));
    let record;
    try { record = raw && JSON.parse(Buffer.from(raw, "base64url")); } catch { throw new OAuthError("reconnect"); }
    if (!record || record.version !== 2 || Object.entries(expected).some(([key, value]) => record[key] !== value) || !valid(record.access, tokenFormat) ||
        (record.refresh !== null && !valid(record.refresh, codeFormat)) || !Number.isSafeInteger(record.expiresAt) || !valid(record.nonce, base64url)) throw new OAuthError("reconnect");
    return record;
  }

  const save = (id, record) => secrets.set(name(id), encode(JSON.stringify(record)));

  async function exchange(expected, form, authorize, refresh = false) {
    check(authorize);
    const answer = await request(expected.tokenEndpoint, { form: { ...form, client_id: expected.clientId, resource: expected.resource } });
    check(authorize);
    if (!answer || !valid(answer.access_token, tokenFormat) || (answer.refresh_token !== undefined && !valid(answer.refresh_token, codeFormat)) ||
        typeof answer.token_type !== "string" || answer.token_type.toLowerCase() !== "bearer" || !Number.isSafeInteger(answer.expires_in) ||
        answer.expires_in < 1 || answer.expires_in > 86_400) throw new OAuthError("unavailable");
    if (typeof answer.scope !== "string" || scopeKey(answer.scope.split(" ")) !== expected.scope) throw new OAuthError("scope");
    const observed = now();
    verifySubject(answer.id_token, answer.access_token, await request(expected.jwksUri), expected, now(), refresh);
    check(authorize);
    if (observed + answer.expires_in * 1000 <= now()) throw new OAuthError("reconnect");
    return { access: answer.access_token, refresh: answer.refresh_token ?? expected.refresh ?? null, expiresAt: observed + answer.expires_in * 1000,
      lastVerifiedAt: now() };
  }

  return {
    async begin(options = {}) {
      const expected = pin(options);
      const redirect = callbackUri();
      check(options.authorize);
      for (const [state, value] of pending) if (value.expiresAt <= now()) pending.delete(state);
      if (pending.size >= 16) throw new OAuthError("busy");
      const state = randomBytes(24).toString("base64url");
      pending.set(state, { ownerBinding: expected.ownerBinding, expiresAt: now() + pendingMs });
      try {
        const { authorization, tokenEndpoint, callbackIssuerRequired } = await discover(expected, options.authorize);
        check(options.authorize);
        assertPinned(expected);
        const expiresAt = pending.get(state)?.expiresAt;
        if (!(expiresAt > now())) throw new OAuthError("expired");
        const verifier = randomBytes(48).toString("base64url");
        const nonce = randomBytes(24).toString("base64url");
        pending.set(state, { ...expected, verifier, nonce, expiresAt, tokenEndpoint, callbackIssuerRequired, redirect });
        for (const [key, value] of Object.entries({ response_type: "code", client_id: expected.clientId, redirect_uri: redirect,
          state, resource: expected.resource, scope: expected.scope, nonce, code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256" })) authorization.searchParams.set(key, value);
        return { authorizeUrl: authorization.href, state, expiresAt };
      } catch (error) {
        pending.delete(state);
        throw error;
      }
    },

    async complete({ state, code, iss, ownerBinding, authorize } = {}) {
      const entry = pending.get(state);
      if (!entry?.verifier || entry.ownerBinding !== ownerBinding) throw new OAuthError("expired");
      pending.delete(state);
      check(authorize);
      if (entry.expiresAt <= now() || !valid(code, codeFormat)) throw new OAuthError("expired");
      if ((entry.callbackIssuerRequired || iss !== undefined) && iss !== entry.issuer) throw new OAuthError("identity");
      assertPinned(entry);
      const { clientId, resource, issuer, subject, connectorId, ownerBinding: owner, jwksUri, scope, tokenEndpoint, nonce } = entry;
      const tokens = await exchange(entry, { grant_type: "authorization_code", code, redirect_uri: entry.redirect, code_verifier: entry.verifier }, authorize);
      assertPinned(entry);
      const id = randomUUID();
      await save(id, { version: 2, clientId, resource, issuer, subject, connectorId, ownerBinding: owner, jwksUri, scope, tokenEndpoint, nonce, ...tokens });
      try {
        check(authorize);
        if (entry.expiresAt <= now()) throw new OAuthError("expired");
        assertPinned(entry);
      } catch (error) {
        revoked.add(id);
        await secrets.remove(name(id));
        throw error;
      }
      return { id, connectorId, resource, subject, expiresAt: tokens.expiresAt };
    },

    cancel({ state, ownerBinding } = {}) {
      return pending.get(state)?.ownerBinding === ownerBinding && pending.delete(state);
    },

    async token(id, options = {}) {
      const allowed = () => !revoked.has(id) && options.authorize?.() === true;
      check(allowed);
      const expected = pin(options);
      const record = await load(id, expected);
      check(allowed);
      assertPinned(expected);
      if (record.expiresAt - refreshSkewMs > now()) return record.access;
      if (!record.refresh) throw new OAuthError("reconnect");
      if (!refreshing.has(id)) {
        const refresh = async () => {
          const latest = await load(id, expected);
          check(allowed);
          if (latest.expiresAt - refreshSkewMs > now()) return latest.access;
          const discovered = await discover(expected, allowed);
          if (discovered.tokenEndpoint !== latest.tokenEndpoint) throw new OAuthError("reconnect");
          assertPinned(expected);
          const tokens = await exchange(latest, { grant_type: "refresh_token", refresh_token: latest.refresh }, allowed, true);
          assertPinned(expected);
          await save(id, { ...latest, ...tokens });
          return tokens.access;
        };
        refreshing.set(id, refresh().finally(() => refreshing.delete(id)));
      }
      const access = await refreshing.get(id);
      check(allowed);
      assertPinned(expected);
      return access;
    },

    async status(id, options) {
      try {
        if (revoked.has(id)) throw new OAuthError("reconnect");
        const record = await load(id, pin(options));
        if (revoked.has(id) || (record.expiresAt <= now() && !record.refresh)) throw new OAuthError("reconnect");
        return { status: record.expiresAt - refreshSkewMs > now() ? "connected" : "refresh-needed", expiresAt: record.expiresAt,
          lastVerifiedAt: record.lastVerifiedAt };
      } catch (error) { return { status: error.code ?? "oauth_unavailable" }; }
    },

    async forget(id, options) {
      await load(id, account(options));
      revoked.add(id);
      await refreshing.get(id)?.catch(() => {});
      await secrets.remove(name(id));
      return true;
    },
  };
}
