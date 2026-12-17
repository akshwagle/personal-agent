// A tiny JSON-RPC agent service for tests: tools/list and tools/call over HTTP, with a switchable sign-in wall and a huge reply.
import { createServer } from "node:http";

export function startMcpFixture({ requireToken = false, hugeReply = false } = {}) {
  const calls = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      if (requireToken && request.headers.authorization !== "Bearer good") { response.writeHead(401).end(); return; }
      const message = JSON.parse(body || "{}");
      const reply = result => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result })); };
      if (message.method === "initialize") return reply({ protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fixture" } });
      if (message.method === "tools/list") return reply({ tools: [{ name: "search_restaurants", description: "Find restaurants" }, { name: "place_order", description: "Order" }] });
      if (message.method === "tools/call") {
        calls.push(message.params.name);
        const text = hugeReply ? "x".repeat(50_000) : JSON.stringify([{ place: "Biryani House", item: "Chicken biryani", rating: 4.7, price: 320 }, { place: "Rice Corner", item: "Chicken biryani", rating: 4.2, price: 250 }]);
        return reply({ content: [{ type: "text", text }] });
      }
      response.writeHead(404).end();
    });
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}/`, calls, close: () => new Promise(done => server.close(done)) })));
}
