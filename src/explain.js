// Plain-language "why did you do that" for one task, built only from its own record: the request, where it ran,
// which permissions were checked and any stop. Audit rows for other tasks are ignored and only kind/reason are read.
export function explainTask(task, entries = []) {
  const mine = [];
  for (const row of entries) {
    let detail;
    try { detail = JSON.parse(row.detail); } catch { continue; }
    if (detail?.taskId === task.id) mine.push({ action: row.action, kind: String(detail.kind ?? ""), reason: String(detail.reason ?? "") });
  }
  const via = task.result?.via;
  const events = task.timeline ?? [];
  const cloudRequest = events.findLast(event => event.kind === "model-request" && event.runner === "cloud");
  const businessTurn = task.runner === "business" && events.some(event => event.kind === "runner-progress" &&
    ["started", "recovered", "interrupted"].includes(event.status));
  const providerDispatch = task.actionDispatched === true || task.batchSteps?.some(step => ["verified", "dispatched"].includes(step.state));
  const providerRead = task.state === "completed" && ["connection", "calendar"].includes(task.mode);
  const androidClaim = events.some(event => event.kind === "android-note-claimed");
  const leftDevice = Boolean(via?.leavesDevice || cloudRequest || businessTurn || providerDispatch || providerRead || androidClaim);
  const lines = [`You asked: ${task.title}`];
  if (via?.leavesDevice) lines.push(`Answered by ${via.label} (${via.model}). Your message left this Mac to get this answer.`);
  else if (cloudRequest) lines.push(`An external model request started for ${cloudRequest.provider}. Check the task status for the outcome.`);
  else if (businessTurn) lines.push("This task used the connected ChatGPT Business workspace.");
  else if (providerDispatch) lines.push("This task dispatched an action to the connected app. Check the receipt for its outcome.");
  else if (providerRead) lines.push("This task read from the connected app under the reviewed scope.");
  else if (androidClaim) lines.push("The selected Android phone received access to save the approved note. Check the receipt for its outcome.");
  else if (task.mode === "android-note") lines.push("This note is waiting for the selected Android phone.");
  else if (task.runner === "business" || task.runner === "cloud") lines.push("The selected runner is external. This task has no recorded dispatch.");
  else if (task.mode === "research") lines.push("This task uses the approved public sources and the selected runner.");
  else lines.push("Everything stayed on this Mac.");
  const used = [...new Set(mine.filter(item => item.action === "authorize" && item.kind).map(item => item.kind))];
  if (used.length) lines.push(`Permissions checked before acting: ${used.join(", ")}.`);
  const denied = mine.find(item => item.action === "authorize_denied");
  if (denied?.reason === "kill_switch" || task.reason === "kill_switch")
    lines.push("Work was stopped, so this task did not continue. Press Resume work on the Mac to continue.");
  else if (task.state === "blocked" && task.reason) lines.push(`It is waiting because: ${task.reason}.`);
  return { lines, leftDevice, taskId: task.id };
}
