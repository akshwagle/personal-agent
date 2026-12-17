import assert from "node:assert/strict";
import test from "node:test";
import { completeGoogleMcpWriteResult, googleApprovalEnvelope, googleApprovalState, googleMcpDenial } from "../src/google-mcp-approval.js";

const requestState = "opaque provider state";
const declined = "Action canceled. The user declined the confirmation request.";
const blocked = "Action could not be completed. Your administrator has blocked third-party agents from performing this action.";
const content = text => [{ type: "text", text }];
const errorInfo = reason => ({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "mcp.googleapis.com", reason });

function prompt(fields) {
  return { resultType: "input_required", requestState, inputRequests: { approval_choice: { method: "elicitation/create", params: {
    mode: "form", message: "Review the approved item.", requestedSchema: { type: "object", required: ["approval_choice"], properties: {
      approval_choice: { type: "string", title: "Choose", enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"] },
    } },
  } } }, ...fields };
}

function denial(fields) {
  return { resultType: "complete", isError: true, ...fields };
}

test("accepts a single ordinary approval form and tolerates omitted or empty response defaults", () => {
  for (const fields of [{}, { isError: false, content: [], structuredContent: null, _meta: { title: "Optional display hint" } }, { content: null }]) {
    const result = prompt(fields);
    assert.equal(googleApprovalEnvelope(result), true);
    assert.equal(googleApprovalState(result), requestState);
    assert.equal(completeGoogleMcpWriteResult(result), false);
  }
  for (const fields of [{ inputRequests: {} }, { requestState: " " }, { inputRequests: null }]) {
    assert.equal(googleApprovalState(prompt(fields)), null);
  }
  assert.equal(googleApprovalState(null), null);
});

test("keeps a prompt ambiguous when the provider also reports an error or possible completion", () => {
  for (const fields of [{ isError: true }, { isError: "false" }, { structuredContent: {} }, { structuredContent: { id: "known-item" } },
    { content: content("A tool result") }, { content: {} }, { _meta: { "google.com/error": { details: [errorInfo("UserDeniedAction")] } } }]) {
    const result = prompt(fields);
    assert.equal(googleApprovalEnvelope(result), false);
    assert.equal(googleApprovalState(result), null);
    assert.equal(googleMcpDenial(result, true), null);
  }
});

test("recognizes ordinary completed write envelopes and rejects contradictory request state", () => {
  for (const result of [{ resultType: "complete" }, { resultType: "complete", isError: false, structuredContent: {} },
    { resultType: "complete", requestState: "", inputRequests: {}, structuredContent: { id: "confirmed-item" } },
    { resultType: "complete", content: [] }, denial({ content: content(declined) })]) {
    assert.equal(completeGoogleMcpWriteResult(result), true);
  }
  for (const fields of [{ requestState }, { inputRequests: { approval_choice: {} } }, { inputRequests: [] }, { isError: "true" },
    { isError: false, _meta: { "google.com/error": {} } }, { isError: true, structuredContent: {} },
    { content: content(declined) }, { isError: false, structuredContent: { id: "confirmed-item" }, content: content(blocked) }]) {
    assert.equal(completeGoogleMcpWriteResult({ resultType: "complete", ...fields }), false);
  }
});

test("accepts known typed denials and the allowed exact fallback without parsing unrelated metadata", () => {
  const withReasons = (...details) => ({ "google.com/error": { details } });
  assert.equal(googleMcpDenial(denial({ _meta: withReasons(errorInfo("UserDeniedAction")) })), "denied");
  assert.equal(googleMcpDenial(denial({ _meta: withReasons(errorInfo("AdminPolicyBlock")), content: content("Localized policy denial") })), "policy");
  assert.equal(googleMcpDenial(denial({ _meta: withReasons(errorInfo("AdminPolicyBlock"), errorInfo("AdminPolicyBlock")) })), "policy");
  assert.equal(googleMcpDenial(denial({ content: content(declined) }), true), "denied");
  assert.equal(googleMcpDenial(denial({ content: content(blocked), _meta: { title: "Display hint" } }), true), "policy");
  assert.equal(googleMcpDenial(denial({ content: content(blocked) })), null);
  assert.equal(googleMcpDenial(denial({ content: content("Unknown error") }), true), null);
});

test("ambiguous denials cannot release duplicate protection", () => {
  const typed = { "google.com/error": { details: [errorInfo("UserDeniedAction")] } };
  for (const result of [
    denial({ _meta: typed, structuredContent: {} }),
    denial({ _meta: typed, structuredContent: { id: "confirmed-item" } }),
    denial({ _meta: typed, requestState }),
    denial({ _meta: typed, inputRequests: { approval_choice: {} } }),
    denial({ _meta: typed, content: content(blocked) }),
    denial({ _meta: typed, content: content(JSON.stringify({ id: "confirmed-item" })) }),
    denial({ _meta: typed, content: [...content(declined), ...content("Separate result")] }),
    denial({ _meta: { "google.com/error": { details: [errorInfo("UserDeniedAction"), errorInfo("AdminPolicyBlock")] } } }),
    denial({ _meta: { "google.com/error": { details: [errorInfo("UnknownReason")] } }, content: content(declined) }),
    denial({ _meta: { "google.com/error": { details: [errorInfo("UserDeniedAction")], message: blocked } } }),
    denial({ _meta: { "google.com/error": {} }, content: content(declined) }),
    { resultType: "complete", _meta: typed, content: content(declined) },
  ]) {
    assert.equal(googleMcpDenial(result), null);
    assert.equal(googleMcpDenial(result, true), null);
  }
});
