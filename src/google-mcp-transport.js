import { randomUUID } from "node:crypto";

const protocol = "2026-07-28";
const maxBytes = 65_536;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const invalid = () => new Error("Google did not return a usable MCP reply.");

async function responseText(response) {
  if (!response.body || Number(response.headers.get("content-length")) > maxBytes) throw invalid();
  const stream = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await stream.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) throw invalid();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

function sseResponse(text) {
  const messages = [];
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, ""));
    if (data.length) messages.push(JSON.parse(data.join("\n")));
  }
  if (messages.length !== 1) throw invalid();
  return messages[0];
}

export async function callGoogleMcp({ fetcher, endpoint, token, signal, params, allowElicitation = true }) {
  const id = randomUUID();
  const timer = AbortSignal.timeout(8000);
  try {
    const response = await fetcher(endpoint, {
      method: "POST", redirect: "error", cache: "no-store", signal: signal ? AbortSignal.any([signal, timer]) : timer,
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", Authorization: `Bearer ${token}`,
        "MCP-Protocol-Version": protocol, "Accept-Language": "en-US" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id, params: { ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": protocol,
          "io.modelcontextprotocol/clientInfo": { name: "Personal Agent", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": allowElicitation ? { elicitation: { form: {} } } : {},
        } } }),
    });
    const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!response.ok || response.redirected || (response.url && response.url !== endpoint) ||
        !["application/json", "text/event-stream"].includes(mediaType)) {
      await response.body?.cancel().catch(() => {});
      throw invalid();
    }
    const text = await responseText(response);
    const reply = mediaType === "application/json" ? JSON.parse(text) : sseResponse(text);
    if (reply?.jsonrpc !== "2.0" || reply.id !== id || Object.hasOwn(reply, "error") || !object(reply.result)) throw invalid();
    return reply.result;
  } catch {
    throw invalid();
  }
}

export function googleMcpContinuation(params) {
  const hasState = Object.hasOwn(params, "requestState");
  const hasResponses = Object.hasOwn(params, "inputResponses");
  if (!hasState && !hasResponses) return {};
  const { requestState, inputResponses } = params;
  const reply = inputResponses?.approval_choice;
  const choice = reply?.content?.approval_choice;
  if (typeof requestState !== "string" || !requestState || requestState.length > 8192 || !object(inputResponses) ||
      Object.keys(inputResponses).length !== 1 || !object(reply) || Object.keys(reply).length !== 2 || reply.action !== "accept" ||
      !object(reply.content) || Object.keys(reply.content).length !== 1 || !["ALLOW_ONCE", "DENY_ONCE"].includes(choice)) throw invalid();
  return { requestState, inputResponses: { approval_choice: { action: "accept", content: { approval_choice: choice } } } };
}
