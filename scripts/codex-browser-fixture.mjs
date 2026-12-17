// This process is used only by the isolated work and restart browser scenarios.
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const accountId = "05857328-fd8b-4f5c-9b81-8dce8d8c758c";
const thread = "thr_restart_browser_fixture";
const tasks = createInterface({ input: process.stdin });
let resumed = false;
let active;
const send = packet => process.stdout.write(JSON.stringify(packet) + "\n");
const notify = (method, params) => send({ method, params: { threadId: thread, ...params } });

for await (const line of tasks) {
  const { method, id, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  switch (method) {
    case "initialize": reply({ platformOs: "macos" }); break;
    case "config/read": reply({ config: {
      approval_policy: "never", model_provider: "openai", sandbox_mode: null, web_search: "disabled",
      forced_login_method: "chatgpt", forced_chatgpt_workspace_id: accountId, project_doc_max_bytes: 0,
      cli_auth_credentials_store: "keyring", chatgpt_base_url: "https://chatgpt.com/backend-api/",
      features: { apps: false, browser_use: false, computer_use: false, hooks: false, memories: false,
        multi_agent: false, plugins: false, remote_plugin: false, shell_tool: false, skill_mcp_dependency_install: false },
      mcp_servers: {}, skills: { bundled: { enabled: false }, include_instructions: false },
      default_permissions: "pa-prompt-only", permissions: { "pa-prompt-only": { filesystem: {}, network: { enabled: false } } },
    } }); break;
    case "account/read": reply({ requiresOpenaiAuth: true, account: { type: "chatgpt", email: "browser@example.invalid", planType: "business" } }); break;
    case "account/rateLimits/read": reply({ rateLimits: { limitId: "codex", primary: { usedPercent: 25 } } }); break;
    case "thread/start":
    case "thread/resume":
      resumed = method === "thread/resume";
      reply({ thread: { id: thread, status: { type: "idle" } }, cwd: process.cwd(), approvalPolicy: "never",
        sandbox: { type: "readOnly", networkAccess: false }, modelProvider: "openai", instructionSources: [],
        activePermissionProfile: { id: "pa-prompt-only", extends: null } });
      break;
    case "turn/start": {
      active = randomUUID();
      reply({ turn: { id: active, status: "inProgress" } });
      notify("turn/started", { turn: { id: active, status: "inProgress" } });
      if (!resumed && params.input[0].text.includes("hold")) break;
      if (!resumed && params.input[0].text.includes("usage limit")) {
        notify("turn/completed", { turn: { id: active, status: "failed", items: [], error: { codexErrorInfo: "usageLimitExceeded" } } });
        break;
      }
      const text = params.input[0].text.startsWith("Revise the one named file")
        ? JSON.stringify({ content: '{"verified":true}\n' })
        : "Resumed the original fixture conversation.";
      notify("item/completed", { turnId: active, item: { type: "agentMessage", text } });
      notify("turn/completed", { turn: { id: active, status: "completed", items: [] } });
      break;
    }
    case "turn/interrupt":
      reply({});
      notify("turn/completed", { turn: { id: active, status: "interrupted", items: [] } });
      break;
  }
}
