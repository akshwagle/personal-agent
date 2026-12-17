// MCP tools over Streamable HTTP and stdio. 2026-07-28 first, then the initialize handshake of 2025-11-25.
// https://modelcontextprotocol.io/specification/2026-07-28
import { spawn } from "node:child_process";
import { open, parseJson, readEvents, readText } from "./http.js";
import { AgentError, cleanText, isPlainObject, limits } from "./limits.js";
import { collector } from "./result.js";

const modern = "2026-07-28";
const legacy = "2025-11-25";
const modernErrors = new Set([-32020, -32021, -32022]);
const clientInfo = { name: "personal-agent", version: "0.1.0" };
const meta = { "io.modelcontextprotocol/protocolVersion": modern, "io.modelcontextprotocol/clientInfo": clientInfo,
  "io.modelcontextprotocol/clientCapabilities": {} };
const toolName = /^[A-Za-z0-9_.-]{1,128}$/;

const protocol = () => new AgentError("The agent did not follow MCP.", "agent_protocol");
const rpcError = error => new AgentError(`The agent answered with an error: ${cleanText(error?.message, 300, { lines: false }) || "no message"}`, "agent_error");
const unknownHosted = () => new AgentError("The hosted tool outcome could not be verified. Check the connector before starting a new task.", "agent_step_unknown");
const redactHosted = (target, text) => target.authorizationResource !== undefined && typeof text === "string" && target.token ?
  text.replaceAll(target.token, "[key]") : text;

function httpSession({ url, token, authorizationResource, authorize }, signal, openHttp) {
  const hosted = authorizationResource !== undefined;
  let era = null;
  let sessionId;
  let next = 0;
  let dispatched = false;
  const permitted = () => {
    if (!hosted) return true;
    try { return url === authorizationResource && typeof token === "string" && authorize?.() === true; }
    catch { return false; }
  };
  const refused = () => new AgentError("The connector authorization changed or was cancelled.", "agent_auth");

  async function post(message, headers) {
    if (!permitted()) throw refused();
    signal?.throwIfAborted();
    if (hosted && message.method === "tools/call") dispatched = true;
    const response = await openHttp(url, { token, signal, headers: { accept: "application/json, text/event-stream", ...headers }, body: message });
    if (response.statusCode === 401 || response.statusCode === 403) {
      response.destroy();
      throw new AgentError("The agent refused the access token.", "agent_auth");
    }
    return response;
  }

  async function answer(response, id) {
    const own = message => message?.id === id && (message.result !== undefined || message.error !== undefined) ? message : undefined;
    if (String(response.headers["content-type"]).startsWith("text/event-stream")) return readEvents(response, own, signal);
    return parseJson(await readText(response, signal));
  }

  async function send(method, params) {
    const id = ++next;
    const headers = era === modern
      ? { "mcp-protocol-version": modern, "mcp-method": method, ...(params.name ? { "mcp-name": params.name } : {}) }
      : { "mcp-protocol-version": legacy, ...(sessionId ? { "mcp-session-id": sessionId } : {}) };
    const response = await post({ jsonrpc: "2.0", id, method, params: era === modern ? { ...params, _meta: meta } : params }, headers);
    if (method === "initialize") sessionId = response.headers["mcp-session-id"];
    const status = response.statusCode;
    let message;
    try { message = await answer(response, id); }
    catch (error) {
      if (error.code !== "agent_protocol") throw error;
      message = null;
    }
    return { status, message, id };
  }

  async function start() {
    const { status, message } = await send("initialize", { protocolVersion: legacy, capabilities: {}, clientInfo });
    if (status !== 200 || !isPlainObject(message?.result)) throw protocol();
    const response = await post({ jsonrpc: "2.0", method: "notifications/initialized" },
      { "mcp-protocol-version": legacy, ...(sessionId ? { "mcp-session-id": sessionId } : {}) });
    response.destroy();
  }

  return {
    // The first request is also the probe. A server that does not know 2026-07-28 has run nothing yet:
    // it refuses the request before it reaches a method, so asking again after initialize is safe.
    async request(method, params = {}) {
      const probing = era === null;
      if (probing) era = modern;
      try {
        let reply = await send(method, params);
        if (!hosted && probing && reply.status >= 400 && reply.status < 500 && !modernErrors.has(reply.message?.error?.code) && reply.message?.error?.code !== -32601) {
          era = legacy;
          await start();
          reply = await send(method, params);
        }
        const { status, message, id } = reply;
        if (!permitted()) throw refused();
        if (hosted && (message?.jsonrpc !== "2.0" || (Object.hasOwn(message, "result") && Object.hasOwn(message, "error")))) throw protocol();
        if (message?.error && (!hosted || status === 200 && message.id === id)) {
          if (hosted) throw new AgentError("The hosted connector reported a tool error.", "agent_error");
          throw rpcError(message.error);
        }
        if (status !== 200 || message?.id !== id || !isPlainObject(message.result)) throw protocol();
        return message.result;
      } catch (error) {
        if (hosted && dispatched && (!permitted() || !["agent_error", "agent_auth"].includes(error.code))) throw unknownHosted();
        throw error;
      }
    },
    close() {},
  };
}

// A local program: an argv array and never a shell, only the environment it is given, and its own process group so
// that everything it started ends with it.
function stdioSession({ command, cwd, env, probeMs = 3000 }, signal) {
  if (signal?.aborted) throw signal.reason;
  const child = spawn(command[0], command.slice(1), { cwd, env, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let buffer = "";
  let failure = null;
  let next = 0;
  let era = null;

  function kill() {
    if (!child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    // ESRCH: already gone. macOS answers EPERM for a group in which only unreaped processes are left.
    catch (error) { if (error.code !== "ESRCH" && error.code !== "EPERM") throw error; }
  }
  function fail(error) {
    failure ??= error;
    for (const item of pending.values()) item.reject(failure);
    pending.clear();
  }
  const onAbort = () => { kill(); fail(signal.reason); };
  signal?.addEventListener("abort", onAbort, { once: true });
  child.on("error", () => fail(new AgentError("The agent's program could not be started.", "agent_start")));
  child.on("close", code => fail(new AgentError(`The agent's program stopped before answering${code === null ? "" : ` (code ${code})`}.`, "agent_exit")));
  child.stdin.on("error", () => {}); // The close event reports the exit.
  // Drained and dropped: it can hold anything, and none of it belongs in a log.
  child.stderr.resume();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffer += chunk;
    if (buffer.length > limits.responseBytes) {
      kill();
      return fail(new AgentError("The agent sent more than 8 MB.", "agent_too_large"));
    }
    let end;
    while ((end = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); }
      catch {
        kill();
        return fail(new AgentError("The agent's program wrote something other than MCP messages.", "agent_protocol"));
      }
      // Requests and notifications from the program are ignored: no capability was offered.
      if (message?.method !== undefined) continue;
      pending.get(message?.id)?.resolve(message);
      pending.delete(message?.id);
    }
  });

  const write = message => child.stdin.write(JSON.stringify(message) + "\n");
  function send(method, params) {
    if (failure) return Promise.reject(failure);
    const id = ++next;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async function handshake() {
    let timer;
    const silent = new Promise(resolve => { timer = setTimeout(resolve, probeMs, null); });
    const reply = await Promise.race([send("server/discover", { _meta: meta }), silent]);
    clearTimeout(timer);
    if (reply?.result || modernErrors.has(reply?.error?.code)) {
      era = modern;
      return;
    }
    era = legacy;
    const started = await send("initialize", { protocolVersion: legacy, capabilities: {}, clientInfo });
    if (!isPlainObject(started.result)) throw protocol();
    write({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  return {
    async request(method, params = {}) {
      if (!era) await handshake();
      const message = await send(method, era === modern ? { ...params, _meta: meta } : params);
      if (message.error) throw rpcError(message.error);
      if (!isPlainObject(message.result)) throw protocol();
      return message.result;
    },
    close() {
      signal?.removeEventListener("abort", onAbort);
      kill();
    },
  };
}

// Tool annotations such as readOnlyHint are deliberately not read: nothing an agent says lowers what is asked of the owner.
export function createMcpClient({ openHttp = open } = {}) {
  async function within(target, signal, work) {
    const session = target.command ? stdioSession(target, signal) : httpSession(target, signal, openHttp);
    try { return await work(session); }
    finally { session.close(); }
  }

  return {
    listTools: (target, { signal } = {}) => within(target, signal, async session => {
      const tools = [];
      let cursor;
      for (let page = 0; page < 5 && tools.length < limits.skills; page++) {
        const result = await session.request("tools/list", cursor ? { cursor } : {});
        if (!Array.isArray(result.tools)) throw protocol();
        for (const tool of result.tools) {
          if (tools.length >= limits.skills || typeof tool?.name !== "string" || !toolName.test(tool.name) || tools.some(item => item.id === tool.name)) continue;
          const schema = isPlainObject(tool.inputSchema) ? JSON.stringify(tool.inputSchema) : "";
          // Header mirroring is not implemented, so such a tool could not be called correctly.
          if (schema.includes('"x-mcp-header"')) continue;
          if (redactHosted(target, tool.name) !== tool.name || redactHosted(target, schema) !== schema) continue;
          tools.push({ id: tool.name, name: tool.name, description: redactHosted(target, tool.description),
            ...(schema && schema.length <= limits.schema ? { inputSchema: JSON.parse(schema) } : {}) });
        }
        cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : null;
        if (!cursor) break;
      }
      return tools;
    }),

    callTool: (target, name, args, { signal } = {}) => within(target, signal, async session => {
      const result = await session.request("tools/call", { name, arguments: args });
      const hosted = target.authorizationResource !== undefined;
      if (result.resultType === "input_required") throw new AgentError("The tool asked for more input, which is not supported.", "agent_input");
      if (hosted && ((result.resultType !== undefined && result.resultType !== "complete") ||
          (result.isError !== undefined && typeof result.isError !== "boolean") ||
          (!Array.isArray(result.content) && !isPlainObject(result.structuredContent)))) throw unknownHosted();
      const redacted = text => redactHosted(target, text);
      const into = collector();
      for (const block of Array.isArray(result.content) ? result.content : []) {
        if (block?.type === "text") into.text(redacted(block.text));
        else if (block?.type === "resource" && typeof block.resource?.text === "string") {
          into.file(redacted(String(block.resource.uri ?? "").split("/").pop()), redacted(block.resource.mimeType), Buffer.from(redacted(block.resource.text)));
        } else if (block?.type === "resource_link") into.text(`Link from the agent: ${cleanText(redacted(block.uri), 500, { lines: false })}`);
        else into.skip();
      }
      if (!result.content?.length && result.structuredContent !== undefined) into.text(redacted(JSON.stringify(result.structuredContent)));
      const done = into.done();
      if (result.isError) throw new AgentError(hosted ? "The hosted connector reported a tool error." :
        `The tool reported an error. ${cleanText(done.text, 300)}`, "agent_error");
      return done;
    }),
  };
}
