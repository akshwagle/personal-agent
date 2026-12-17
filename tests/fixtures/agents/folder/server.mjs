// A fixture local MCP program (stdio, initialize handshake). `wait` starts a child and never answers.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

writeFileSync("started", String(process.pid));
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const text = value => ({ content: [{ type: "text", text: value }] });
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return reply(id, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
  if (method === "tools/list") {
    return reply(id, { tools: [{ name: "echo", description: "Says it back", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
      { name: "environment", description: "Reports the environment" }, { name: "wait", description: "Never answers" }] });
  }
  if (method === "tools/call") {
    if (params.name === "echo") return reply(id, text(`echo: ${params.arguments.text}`));
    if (params.name === "environment") return reply(id, text(JSON.stringify({ env: Object.keys(process.env).sort(), home: process.env.HOME, cwd: process.cwd() })));
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    writeFileSync("waiting", `${process.pid} ${child.pid}`);
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }) + "\n");
});
