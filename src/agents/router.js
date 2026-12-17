// Runs one step against one added agent. Nothing is contacted until `authorize` says this exact step may run.
import { createA2aClient } from "./a2a-client.js";
import { AgentError, digestOf, isPlainObject, limits } from "./limits.js";
import { createMcpClient } from "./mcp-client.js";

// A step is rebuilt from known fields, checked against what the agent had when the owner added it.
export function cleanStep(agent, step) {
  const invalid = () => new AgentError("That step does not match the agent.", "agent_step_invalid");
  if (!agent || !isPlainObject(step) || step.agentId !== agent.id) throw invalid();
  if (step.kind === "agent" && agent.kind === "a2a") {
    if (typeof step.message !== "string" || !step.message.trim() || step.message.length > limits.message) throw invalid();
    return { kind: "agent", agentId: agent.id, message: step.message };
  }
  if (step.kind === "tool" && agent.kind === "mcp") {
    const args = step.arguments ?? {};
    if (!agent.skills.some(skill => skill.id === step.tool) || !isPlainObject(args) || JSON.stringify(args).length > limits.message) throw invalid();
    return { kind: "tool", agentId: agent.id, tool: step.tool, arguments: JSON.parse(JSON.stringify(args)) };
  }
  throw invalid();
}

// What an approval is for: this agent as it was added, and exactly this content.
export const stepDigest = (agent, step) => digestOf({ added: agent.digest, ...cleanStep(agent, step) });

// "@Name words" typed by the owner. Returns null when it names no agent, so it stays an ordinary command.
export function agentCommand(prompt, registry) {
  const text = typeof prompt === "string" ? prompt.trim() : "";
  if (!text.startsWith("@") || !registry) return null;
  const lower = text.slice(1).toLowerCase();
  const agent = [...registry.enabled()].sort((a, b) => b.name.length - a.name.length)
    .find(item => lower.startsWith(item.name.toLowerCase()) && /^([\s,:]|$)/.test(lower.slice(item.name.length)));
  if (!agent) return null;
  const rest = text.slice(1 + agent.name.length).replace(/^[\s,:]+/, "").trim();
  if (!rest) return { error: `Write what you want ${agent.name} to do after its name.` };
  if (agent.kind === "a2a") return { agent, step: { kind: "agent", agentId: agent.id, message: rest } };
  const textField = skill => {
    const fields = Object.entries(skill?.inputSchema?.properties ?? {});
    return fields.length === 1 && fields[0][1]?.type === "string" ? fields[0][0] : null;
  };
  const [first] = rest.split(/\s+/, 1);
  const named = agent.skills.find(skill => skill.id === first);
  const tool = named ?? (agent.skills.length === 1 && textField(agent.skills[0]) ? agent.skills[0] : null);
  if (!tool) return { agent, plan: true };
  const words = named ? rest.slice(first.length).trim() : rest;
  const step = args => ({ agent, step: { kind: "tool", agentId: agent.id, tool: tool.id, arguments: args } });
  if (!words) return step({});
  if (words.startsWith("{")) {
    try {
      const args = JSON.parse(words);
      if (isPlainObject(args)) return step(args);
    } catch {
      return { error: "Those tool arguments are not valid JSON." };
    }
  }
  return textField(tool) ? step({ [textField(tool)]: words }) : { error: `Write the arguments of ${tool.id} as JSON, like {"name":"value"}.` };
}

export function createAgentRouter({ registry, authorize, current, audit, a2a = createA2aClient(), mcp = createMcpClient(), timeoutMs = 600_000 }) {
  return {
    async run(step, { taskId, signal }) {
      const agent = registry.get(step?.agentId);
      if (!agent?.enabled) throw new AgentError("That agent was removed or turned off.", "agent_missing");
      const checked = cleanStep(agent, step);
      const stopped = registry.signal(agent.id);
      const limit = AbortSignal.timeout(timeoutMs);
      const combined = AbortSignal.any([limit, stopped, ...(signal ? [signal] : [])]);
      combined.throwIfAborted();
      // The audit names the step, never its content. If it cannot be written, the step does not run.
      audit?.append({ actor: "worker", action: "agent_step", detail: { taskId, agentId: agent.id, kind: checked.kind, ...(checked.tool ? { tool: checked.tool } : {}) } });
      if (await authorize({ taskId, agent, step: checked, digest: stepDigest(agent, checked), signal: combined }) !== true) {
        throw new AgentError("This step needs your approval first.", "agent_approval");
      }
      try {
        function stillApproved() {
          if (combined.aborted) return false;
          try { return current?.() === true; } catch { return false; }
        }
        const target = await registry.target(agent, agent.hostedOAuth ? { authorize: stillApproved } : undefined);
        combined.throwIfAborted();
        if (agent.hostedOAuth && !stillApproved()) throw new AgentError("The reviewed tool no longer has approval.", "agent_approval");
        return checked.kind === "agent" ? await a2a.send(target, checked.message, { signal: combined })
          : await mcp.callTool(target, checked.tool, checked.arguments, { signal: combined });
      } catch (error) {
        if (error?.code === "agent_step_unknown") throw error;
        if (limit.aborted) throw new AgentError("The agent did not finish in time.", "agent_timeout");
        if (stopped.aborted) throw stopped.reason;
        throw error;
      }
    },
  };
}

// The task an "@name" command becomes. The grant names the exact step.
export function commandTask(prompt, registry) {
  const command = agentCommand(prompt, registry);
  if (!command?.step) return command;
  let step, digest;
  try {
    step = cleanStep(command.agent, command.step);
    digest = stepDigest(command.agent, step);
  } catch (error) {
    if (!(error instanceof AgentError)) throw error;
    return { error: `That is more than ${command.agent.name} can take in one command.` };
  }
  return { ...command, entry: { source: "direct", title: prompt.trim().split(/\r?\n/)[0].slice(0, 100), grant: { kind: "agent", scope: digest },
    input: { mode: "agent", runner: "local", prompt: prompt.trim(), allowExternal: false, attachments: [], agentStep: step, agentDigest: digest } } };
}
