// The only way this app talks to a URL agent. Node's http client follows no redirect and keeps no cookie, and the
// headers are built here from nothing, so no Personal Agent token can travel with a request.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { AgentError, limits } from "./limits.js";

const loopback = new Set(["127.0.0.1", "[::1]", "localhost"]);

export function agentUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new AgentError("Paste a full link, starting with https://.", "agent_url"); }
  if (typeof value !== "string" || value.length > 2000 || url.username || url.password || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && loopback.has(url.hostname)))) {
    throw new AgentError("Use an https link without a user name. http works only for this Mac (127.0.0.1).", "agent_url");
  }
  return url;
}

export function validToken(token) {
  return typeof token === "string" && token.length <= limits.token && /^[!#-\[\]-~]+$/.test(token);
}

export function open(url, { method = "POST", headers = {}, token, body, signal } = {}) {
  const target = agentUrl(String(url));
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const unreachable = () => reject(signal?.aborted ? signal.reason : new AgentError("The agent could not be reached.", "agent_unreachable"));
    if (signal?.aborted) return unreachable();
    const request = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, { method, signal, agent: false,
      headers: { "accept-encoding": "identity", ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
        ...headers, ...(token ? { authorization: "Bearer " + token } : {}) } }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.destroy();
        return reject(new AgentError("The agent answered with a redirect. Paste its final link.", "agent_redirect"));
      }
      resolve(response);
    });
    request.on("error", unreachable);
    request.end(payload);
  });
}

const tooLarge = () => new AgentError("The agent sent more than 8 MB.", "agent_too_large");

export async function readText(response, signal) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limits.responseBytes) throw tooLarge();
      chunks.push(chunk);
    }
  } catch (error) {
    response.destroy();
    if (signal?.aborted) throw signal.reason;
    throw error instanceof AgentError ? error : new AgentError("The connection to the agent ended early.", "agent_unreachable");
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function parseJson(text) {
  try { return JSON.parse(text); }
  catch { throw new AgentError("The agent did not answer with JSON.", "agent_protocol"); }
}

// Reads a server-sent event stream until `pick` returns a value for one of its messages.
export async function readEvents(response, pick, signal) {
  let size = 0;
  let buffer = "";
  let data = [];
  response.setEncoding("utf8");
  try {
    for await (const chunk of response) {
      size += Buffer.byteLength(chunk);
      if (size > limits.responseBytes) throw tooLarge();
      buffer += chunk;
      const lines = buffer.split(/\r\n|\r|\n/);
      buffer = lines.pop();
      for (const line of lines) {
        if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
        else if (line === "" && data.length) {
          const found = pick(parseJson(data.join("\n")));
          data = [];
          if (found !== undefined) return found;
        }
      }
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw error instanceof AgentError ? error : new AgentError("The connection to the agent ended early.", "agent_unreachable");
  } finally {
    response.destroy();
  }
  throw new AgentError("The agent closed the stream without an answer.", "agent_protocol");
}
