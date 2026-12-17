export const googleOneTimeChoices = Object.freeze(["ALLOW_ONCE", "DENY_ONCE"]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const noContent = value => value == null || (Array.isArray(value) && value.length === 0);
const soleText = content => Array.isArray(content) && content.length === 1 && content[0]?.type === "text" ? content[0].text : null;
const googleError = result => result._meta?.["google.com/error"];
const denialReasons = new Map([["UserDeniedAction", "denied"], ["AdminPolicyBlock", "policy"]]);
const denialMessages = new Map([
  ["Action canceled. The user declined the confirmation request.", "denied"],
  ["Action could not be completed. Your administrator has blocked third-party agents from performing this action.", "policy"],
]);

export function googleApprovalEnvelope(result) {
  return object(result) && result.resultType === "input_required" && (result.isError === undefined || result.isError === false) &&
    noContent(result.content) && result.structuredContent == null && googleError(result) == null;
}

export function completeGoogleMcpWriteResult(result) {
  if (!object(result) || result.resultType !== "complete" ||
      (result.requestState != null && result.requestState !== "") ||
      (result.inputRequests != null && (!object(result.inputRequests) || Object.keys(result.inputRequests).length !== 0))) return false;
  if (result.isError === true) return result.structuredContent == null;
  return (result.isError === undefined || result.isError === false) && googleError(result) == null &&
    !denialMessages.has(soleText(result.content));
}

export function googleApprovalState(result) {
  if (!googleApprovalEnvelope(result)) return null;
  const { inputRequests, requestState } = result;
  const request = inputRequests?.approval_choice;
  const schema = request?.params?.requestedSchema;
  const choice = schema?.properties?.approval_choice;
  const details = request?.params?.message;
  if (!object(inputRequests) || Object.keys(inputRequests).length !== 1 || request?.method !== "elicitation/create" ||
      request.params?.mode !== "form" || schema?.type !== "object" || !Array.isArray(schema.required) || schema.required.length !== 1 ||
      schema.required[0] !== "approval_choice" || !object(schema.properties) || Object.keys(schema.properties).length !== 1 ||
      choice?.type !== "string" || !Array.isArray(choice.enum) || !googleOneTimeChoices.every(value => choice.enum.includes(value)) ||
      typeof choice.title !== "string" || !choice.title.trim() || choice.title.length > 500 || typeof details !== "string" ||
      !details.trim() || details.length > 4000 || typeof requestState !== "string" || !requestState.trim() || requestState.length > 8192) {
    return null;
  }
  return requestState;
}

export function googleMcpDenial(result, allowLegacyText = false) {
  if (!completeGoogleMcpWriteResult(result) || result.isError !== true) return null;
  const { content } = result;
  const text = soleText(content);
  // An error may use prose or omit content. A structured result rendered as text is ambiguous.
  if (!noContent(content) && (typeof text !== "string" || /^\s*[\[{]/u.test(text))) return null;
  const textDenial = denialMessages.get(text);
  const error = googleError(result);
  if (error == null) return allowLegacyText ? textDenial ?? null : null;
  if (!Array.isArray(error.details)) return null;
  const reasons = new Set(error.details.filter(item => item?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
    item.domain === "mcp.googleapis.com").map(item => item.reason));
  if (reasons.size !== 1) return null;
  const denial = denialReasons.get(reasons.values().next().value);
  const errorDenial = denialMessages.get(error.message);
  if (!denial || (textDenial && textDenial !== denial) || (errorDenial && errorDenial !== denial)) return null;
  return denial;
}
