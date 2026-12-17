// A2A 1.0, JSON-RPC binding. https://a2a-protocol.org/latest/specification/
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { agentUrl, open, parseJson, readText } from "./http.js";
import { AgentError, cleanText, isPlainObject, limits } from "./limits.js";
import { collector } from "./result.js";

const wellKnown = "/.well-known/agent-card.json";
const finished = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED",
  "TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"]);

export function createA2aClient({ pollMs = 1000 } = {}) {
  async function rpc({ endpoint, tenant, token }, method, params, signal) {
    const id = randomUUID();
    const response = await open(endpoint, { token, signal, headers: { "a2a-version": "1.0", accept: "application/json" },
      body: { jsonrpc: "2.0", id, method, params: { ...(tenant ? { tenant } : {}), ...params } } });
    const body = await readText(response, signal);
    if (response.statusCode === 401 || response.statusCode === 403) throw new AgentError("The agent refused the access token.", "agent_auth");
    const message = parseJson(body);
    if (message?.error) throw new AgentError(`The agent answered with an error: ${cleanText(message.error.message, 300, { lines: false }) || "no message"}`, "agent_error");
    if (message?.id !== id || !isPlainObject(message.result)) throw new AgentError("The agent did not follow A2A.", "agent_protocol");
    return message.result;
  }

  function parts(into, list) {
    for (const part of Array.isArray(list) ? list : []) {
      if (typeof part?.text === "string") {
        if (part.filename) into.file(part.filename, part.mediaType, Buffer.from(part.text));
        else into.text(part.text);
      } else if (typeof part?.raw === "string") into.file(part.filename, part.mediaType, Buffer.from(part.raw, "base64"));
      else if (part?.data !== undefined) into.text(JSON.stringify(part.data));
      // A link is never fetched.
      else if (typeof part?.url === "string") into.text(`Link from the agent: ${cleanText(part.url, 500, { lines: false })}`);
    }
  }

  return {
    // Returns null when the link has no Agent Card, so the caller can try it as an MCP server.
    async card(link, { token, signal } = {}) {
      const url = agentUrl(link);
      const cardUrl = url.pathname.endsWith(".json") ? url : new URL(url.pathname.replace(/\/$/, "") + wellKnown, url);
      const response = await open(cardUrl, { method: "GET", token, signal, headers: { accept: "application/json" } });
      if (response.statusCode !== 200) {
        response.destroy();
        return null;
      }
      let card;
      try { card = parseJson(await readText(response, signal)); }
      catch (error) { if (error.code !== "agent_protocol") throw error; return null; }
      if (!isPlainObject(card) || typeof card.name !== "string" || !Array.isArray(card.skills)) return null;
      const interfaces = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : [];
      const found = interfaces.find(item => item?.protocolBinding === "JSONRPC" && /^1\./.test(item.protocolVersion ?? ""));
      if (!found) throw new AgentError("This agent does not offer A2A 1.0 over JSON-RPC.", "agent_protocol");
      const endpoint = agentUrl(found.url);
      if (endpoint.origin !== cardUrl.origin) throw new AgentError("The agent's card sends messages to a different site, so it was not added.", "agent_origin");
      return { name: card.name, description: card.description, endpoint: endpoint.href,
        ...(typeof found.tenant === "string" && found.tenant.length <= 200 ? { tenant: found.tenant } : {}),
        skills: card.skills.slice(0, limits.skills).map(skill => ({ id: skill?.id, name: skill?.name, description: skill?.description })) };
    },

    async send(target, text, { signal } = {}) {
      const result = await rpc(target, "SendMessage", { message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text }] } }, signal);
      const into = collector();
      if (result.message) {
        parts(into, result.message.parts);
        return into.done();
      }
      let task = result.task;
      while (isPlainObject(task) && !finished.has(task.status?.state)) {
        if (typeof task.id !== "string") break;
        await wait(pollMs, undefined, { signal }).catch(() => { throw signal.reason; });
        const next = await rpc(target, "GetTask", { id: task.id }, signal);
        task = next.task ?? next;
      }
      const state = task?.status?.state;
      if (!finished.has(state)) throw new AgentError("The agent did not follow A2A.", "agent_protocol");
      for (const artifact of Array.isArray(task.artifacts) ? task.artifacts.slice(0, 50) : []) parts(into, artifact?.parts);
      parts(into, task.status.message?.parts);
      const done = into.done();
      if (state === "TASK_STATE_COMPLETED") return done;
      if (state === "TASK_STATE_INPUT_REQUIRED" || state === "TASK_STATE_AUTH_REQUIRED") {
        return { ...done, text: `The agent stopped to ask for more. Send a new command to answer.\n\n${done.text}` };
      }
      throw new AgentError(`The agent could not finish the task. ${cleanText(done.text, 300)}`, "agent_error");
    },
  };
}
