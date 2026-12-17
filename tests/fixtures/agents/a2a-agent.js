// A fixture A2A 1.0 agent on loopback. It echoes, and records what reached it.
import { once } from "node:events";
import { createServer } from "node:http";

export async function startA2aFixture({ card = {}, reply = text => `Fixture agent heard: ${text}`, task = false, delayMs = 0 } = {}) {
  const requests = [];
  const state = { card, redirect: null };
  let origin;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({ method: request.method, path: request.url, headers: request.headers, body: body ? JSON.parse(body) : null });
    const json = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (state.redirect) { response.writeHead(302, { location: state.redirect }); return response.end(); }
    if (request.url === "/.well-known/agent-card.json") {
      return json(200, { name: "Fixture agent", description: "Says hello back", version: "1.0.0", capabilities: {},
        defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
        supportedInterfaces: [{ url: `${origin}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
        skills: [{ id: "hello", name: "Say hello", description: "Replies to a greeting" }], ...state.card });
    }
    if (request.url !== "/rpc" || request.method !== "POST") return json(404, {});
    const { id, method, params } = JSON.parse(body);
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs).unref());
    const answer = reply(params.message?.parts?.[0]?.text ?? "");
    if (method === "SendMessage" && task) return json(200, { jsonrpc: "2.0", id, result: { task: { id: "t1", status: { state: "TASK_STATE_WORKING" } } } });
    if (method === "SendMessage") return json(200, { jsonrpc: "2.0", id, result: { message: { messageId: "m1", role: "ROLE_AGENT", parts: [{ text: answer }] } } });
    if (method === "GetTask") {
      return json(200, { jsonrpc: "2.0", id, result: { id: "t1", status: { state: "TASK_STATE_COMPLETED" },
        artifacts: [{ artifactId: "a1", parts: [{ text: "done" }, { text: "a,b", filename: "../../etc/out.csv" }] }] } });
    }
    return json(200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
  return { url: origin, requests, state, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}
