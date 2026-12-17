import { googleJson, validateGoogleEmail, verifyGoogleIdentity } from "./calendar.js";
import { calendarMcpWriteScope } from "./calendar-mcp-writer.js";
import { callGoogleMcp, googleMcpContinuation } from "./google-mcp-transport.js";

const endpoint = "https://calendarmcp.googleapis.com/mcp/v1";
const primaryEndpoint = "https://www.googleapis.com/calendar/v3/users/me/calendarList/primary?fields=id%2Cprimary%2CaccessRole";
export const calendarMcpScopes = `openid email ${calendarMcpWriteScope} https://www.googleapis.com/auth/calendar.calendarlist.readonly`;

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const invalid = () => new Error("Google Calendar did not return usable verification.");

export function validMcpCalendarId(value) {
  if (!matches(/^[a-z0-9._%+@-]{1,254}$/, value)) return false;
  try { return validateGoogleEmail(value) === value; } catch { return false; }
}

export async function verifyCalendarMcpPrimary(fetcher, token, signal) {
  const calendar = await googleJson(fetcher, primaryEndpoint, {
    method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
  }, signal);
  if (calendar?.primary !== true || calendar.accessRole !== "owner" || !validMcpCalendarId(calendar.id)) throw invalid();
  return calendar.id;
}

export function createCalendarMcpTransport({ fetcher, readGrant }) {
  // This transport instance is leased to one approved action. Each provider
  // call consumes the most recent ownership check for that exact binding.
  let proof;
  let started = false;
  let pending;
  function current(bindingId, signal) {
    if (signal?.aborted) throw invalid();
    const grant = readGrant(bindingId);
    if (grant?.bindingId !== bindingId || grant.scopes !== calendarMcpScopes || grant.standardTier !== true ||
        !matches(/^[A-Za-z0-9._~+/=-]{16,4096}$/, grant.token) || !matches(/^[A-Za-z0-9_-]{16,128}$/, grant.credentialVersion)) throw invalid();
    const { actor, subject, calendarId, scopes, token, credentialVersion } = grant;
    return { bindingId, actor, subject, calendarId, scopes, token, credentialVersion };
  }

  const sameGrant = (a, b) => Object.keys(a).every(key => a[key] === b[key]);

  async function verify({ bindingId, actor, subject, calendarId, signal }) {
    proof = undefined;
    const grant = current(bindingId, signal);
    if (grant.actor !== actor || grant.subject !== subject || grant.calendarId !== calendarId) throw invalid();
    const verifiedSubject = await verifyGoogleIdentity(fetcher, grant.token, actor, signal);
    if (verifiedSubject !== subject || !sameGrant(grant, current(bindingId, signal))) throw invalid();
    const observedCalendarId = await verifyCalendarMcpPrimary(fetcher, grant.token, signal);
    if (observedCalendarId !== calendarId || !sameGrant(grant, current(bindingId, signal))) throw invalid();
    proof = grant;
    return { bindingId, actor, subject, calendarId, credentialVersion: grant.credentialVersion,
      primary: true, accessRole: "owner", scope: calendarMcpWriteScope, standardTier: true };
  }

  async function call({ bindingId, credentialVersion, params, signal }) {
    const grant = current(bindingId, signal);
    if (!proof || !sameGrant(grant, proof) || credentialVersion !== grant.credentialVersion || params?.name !== "create_event" ||
        !object(params.arguments) || params.arguments.calendarId !== grant.calendarId) throw invalid();
    const followUp = googleMcpContinuation(params);
    const argumentsJson = JSON.stringify(params.arguments);
    if (started ? !pending || pending.requestState !== followUp.requestState || pending.argumentsJson !== argumentsJson
      : followUp.requestState !== undefined) throw invalid();
    proof = undefined;
    pending = undefined;
    started = true;
    try {
      const result = await callGoogleMcp({ fetcher, endpoint, token: grant.token, signal,
        params: { name: "create_event", arguments: params.arguments, ...followUp } });
      if (followUp.requestState === undefined && result.resultType === "input_required" &&
          typeof result.requestState === "string" && result.requestState.length <= 8192) {
        pending = { argumentsJson, requestState: result.requestState };
      }
      return result;
    } catch {
      throw invalid();
    }
  }

  return { verify, call };
}
