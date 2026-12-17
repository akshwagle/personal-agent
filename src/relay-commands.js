// What the laptop does with a command that arrives from the phone over the relay.
// Version 1 answers plain questions and refuses everything else with a clear pointer to the Mac, so a far-away phone can never
// cause a send, post or share. Anything that changes the outside world still needs the owner's approval on the Mac.
import { formatBrokerRun, formatOptions } from "./run-executor.js";

export function createRelayCommandHandler({ understand, submitChat, taskResult, taskForRequest = () => null, route = null, execute = null, waitMs = 60_000, pollMs = 500,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  return async function handle({ text, confirmed = false, answers }, { requestKey, authorize = () => true, recoverOnly = false } = {}) {
    if (!authorize()) return null;
    let taskId = requestKey ? taskForRequest(requestKey) : null;
    if (!taskId) {
      if (recoverOnly) return { state: "expired", text: "This request expired while waiting for your Mac. Send it again if you still need it." };
      const understood = await understand({ text, source: "typed" }, "phone");
      if (!authorize()) return null;
      if (understood.error) return { state: "failed", text: understood.error };
      const intent = understood.intent;
      const prompt = intent?.fields?.prompt ?? intent?.prompt;
      if (intent?.kind !== "chat" || typeof prompt !== "string" || intent.safe === false || prompt.startsWith("@")) {
        // A read-only command gets its questions or its plan, so the phone can say what is unclear. Nothing runs from here, and
        // anything that could change the outside world keeps the old answer.
        const routed = await route?.({ text, confirmed: confirmed === true, answers });
        if (routed?.status === "run" && routed.rewritten?.readOnly && routed.needsApproval === false && execute) {
          try { const out = await execute(routed); return out?.status ? formatBrokerRun(out) : { state: "completed", text: formatOptions(out) }; }
          catch { return { state: "failed", text: "I could not finish that. Check the Mac, or try again later." }; }
        }
        if (routed?.rewritten?.readOnly) {
          if (routed.status === "clarify") return { state: "needs_input", text: routed.questions.join(" ") };
          if (routed.status === "ask") return { state: "needs_input", text: routed.question };
          if (routed.status === "confirm") return { state: "needs_input", text: `${routed.summary} Open Personal Agent on your Mac to start it.` };
        }
        return { state: "needs_mac", text: "Open Personal Agent on your Mac to review this command." };
      }
      const task = await submitChat(prompt, { requestKey, authorize });
      if (!authorize() || !task) return null;
      taskId = task.taskId;
    }
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (!authorize()) return null;
      const task = taskResult(taskId);
      if (task && task.state === "completed") return { state: "completed", text: String(task.result?.text ?? "") };
      if (task && ["failed", "blocked", "cancelled", "revoked"].includes(task.state)) return { state: task.state, text: String(task.result?.text ?? "The laptop could not answer.") };
      if (Date.now() > deadline) return { state: "pending", text: "The laptop is still working on it. Check the Mac for the answer." };
      await sleep(pollMs);
    }
  };
}
