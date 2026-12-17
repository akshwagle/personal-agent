import { ExternalActionError, externalActionEffect, externalActionScope } from "./external-actions.js";

export const externalActionBatchMode = "external-action-batch";
export const batchStepUnknown = "One Slack message may have been sent. Check that destination before approving any remaining messages.";
const maximumSize = 5;
const minimumSize = 2;
const draftFields = {
  "slack.reply": ["operation", "bindingId", "threadLink", "text"],
  "slack.post": ["operation", "bindingId", "userId", "channelLink", "text"],
  "slack.dm": ["operation", "bindingId", "userId", "channelLink", "recipientId", "text"],
};

export function externalActionBatchScope(batch) {
  return externalActionScope({ mode: externalActionBatchMode, batch });
}

export function externalActionBatchResult(count) {
  return { text: `Slack confirmed all ${count} messages in the approved batch.`, verified: true,
    checks: [{ name: "Every message matched its approved Slack destination and sender", passed: true }] };
}

export function externalActionBatchView(batch) {
  return batch.map(({ operation, workspaceLabel, teamId, userId, channelId, threadTs, recipientId, text }) =>
    ({ operation, workspaceLabel, teamId, userId, channelId, ...(threadTs ? { threadTs } : {}), ...(recipientId ? { recipientId } : {}), text }));
}

export function batchReceiptFor(action, result) {
  const { receipt } = result ?? {};
  const { channelId, workspaceLabel, operation, threadTs, recipientId } = action ?? {};
  if (result?.verified !== true || receipt?.provider !== "slack" || !Object.hasOwn(draftFields, operation) ||
      receipt.channelId !== channelId || !/^[CD][A-Z0-9]{5,32}$/.test(channelId) || !/^[a-z0-9-]+\.slack\.com$/.test(workspaceLabel) ||
      typeof receipt.timestamp !== "string" || !/^\d{10}\.\d{6}$/.test(receipt.timestamp) ||
      (operation === "slack.dm" && receipt.recipientId !== recipientId)) return null;
  const messageUrl = `https://${workspaceLabel}/archives/${channelId}/p${receipt.timestamp.replace(".", "")}`;
  const link = typeof receipt.permalink === "string" && receipt.permalink.length <= 320 ? URL.parse(receipt.permalink) : null;
  const query = operation === "slack.reply" ? link?.searchParams.get("thread_ts") === threadTs && link?.searchParams.get("cid") === channelId &&
    [...link.searchParams].length === 2 : link?.search === "";
  const permalink = link && link.href === receipt.permalink && !link.username && !link.password && !link.hash && query &&
    link.origin + link.pathname === messageUrl ? link.href : undefined;
  return { provider: "slack", channelId, timestamp: receipt.timestamp, ...(operation === "slack.dm" ? { recipientId } : {}), ...(permalink ? { permalink } : {}) };
}

export function externalActionBatchTask(task) {
  return { batch: externalActionBatchView(task.batch), batchSteps: task.batchSteps.map(({ index, state, result }) => {
    const receipt = state === "verified" && batchReceiptFor(task.batch[index], result);
    return { index, state, ...(receipt ? { receipt } : {}) };
  }) };
}

function currentBatchStep(destinations, action) {
  return Object.hasOwn(draftFields, action?.operation) && destinations.some(link =>
    ["bindingId", "teamId", "userId", "workspaceLabel"].every(field => link[field] === action[field]) &&
    (action.operation === "slack.reply" || (action.operation === "slack.post" && link.channelPost === true) ||
      (action.operation === "slack.dm" && link.dm === true)));
}

export function batchWriterCurrent(actions, action) {
  return currentBatchStep(actions?.destinations() ?? [], action);
}

export function batchWritersCurrent(actions, batch) {
  if (!Array.isArray(batch) || batch.length < minimumSize || batch.length > maximumSize) return false;
  const destinations = actions?.destinations() ?? [];
  return batch.every(action => currentBatchStep(destinations, action));
}

export function prepareExternalActionBatch(values, actions, { mobileDeviceId, authorize } = {}) {
  if (!Array.isArray(values) || values.length < minimumSize || values.length > maximumSize || !actions) {
    throw new ExternalActionError("Choose two to five exact Slack messages to review together.");
  }
  const batch = values.map(value => {
    const fields = Object.hasOwn(draftFields, value?.operation) && draftFields[value.operation];
    if (!fields || Object.keys(value).length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) {
      throw new ExternalActionError("Review the exact Slack action, destination, sender and message for each step.");
    }
    if (authorize && authorize(value) !== true) {
      throw new ExternalActionError("Allow each Slack action for this phone and workspace on the Mac first.", { status: 403 });
    }
    return actions.prepare(value).action;
  });
  const effects = new Set(batch.map(externalActionEffect));
  if (effects.size !== batch.length) throw new ExternalActionError("Remove repeated messages to the same Slack destination.");
  const summary = "Send a Slack batch";
  return [{ source: "direct", title: summary,
    input: { prompt: summary, mode: externalActionBatchMode, runner: "local", batch, ...(mobileDeviceId ? { mobileDeviceId } : {}) },
    grant: { kind: externalActionBatchMode, scope: externalActionBatchScope(batch) } },
  { summary, scope: `${batch.length} exact Slack messages in the order shown`, destination: "The approved Slack workspaces and conversations",
    checks: ["Slack verifies each message at its exact destination", "The batch stops if a result cannot be verified"], batch: externalActionBatchView(batch) }];
}
