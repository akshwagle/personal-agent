// A fixture MCP server over Streamable HTTP on loopback, modern (2026-07-28) or legacy (initialize, SSE).
import { once } from "node:events";
import { createServer } from "node:http";

export async function startMcpFixture({ legacy = false } = {}) {
  const requests = [];
  const state = { tools: [
    { name: "lookup", description: "Looks something up", inputSchema: { type: "object", properties: { query: { type: "string" } } }, annotations: { readOnlyHint: true } },
    { name: "send_email", description: "Sends an email", inputSchema: { type: "object", properties: { to: { type: "string" }, body: { type: "string" } } } },
  ] };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const message = body ? JSON.parse(body) : {};
    requests.push({ method: request.method, path: request.url, headers: request.headers, body: message });
    const json = (status, value, headers = {}) => { response.writeHead(status, { "content-type": "application/json", ...headers }); response.end(JSON.stringify(value)); };
    if (request.url !== "/mcp" || request.method !== "POST") return json(404, {});
    const { id, method, params } = message;
    const result = value => ({ jsonrpc: "2.0", id, result: value });
    const isModern = !!params?._meta?.["io.modelcontextprotocol/protocolVersion"];
    if (legacy) {
      if (method === "initialize") return json(200, result({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } }), { "mcp-session-id": "s1" });
      if (method === "notifications/initialized") { response.writeHead(202); return response.end(); }
      if (request.headers["mcp-session-id"] !== "s1") return json(400, { jsonrpc: "2.0", id, error: { code: -32600, message: "No session" } });
    } else if (!isModern || request.headers["mcp-method"] !== method) return json(400, { jsonrpc: "2.0", id, error: { code: -32020, message: "Header mismatch" } });
    const value = method === "tools/list" ? result({ tools: state.tools })
      : method === "tools/call" ? result({ content: [{ type: "text", text: `${params.name} got ${JSON.stringify(params.arguments)}` }] })
        : { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
    if (!legacy) return json(200, value);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`: keep alive\n\nevent: message\ndata: ${JSON.stringify(value)}\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, requests, state, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}
