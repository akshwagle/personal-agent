import { createServer } from "node:http";
import { createCommandUnderstanding } from "./intent.js";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { agentDecision, BadRequest, readBody } from "./server.js";
import { agentRoute } from "./agents/routes.js";
import { commandTask } from "./agents/router.js";
import { batchWriterCurrent, externalActionBatchMode, externalActionBatchTask, prepareExternalActionBatch } from "./action-batch.js";
import { MobileError } from "./mobile-store.js";
import { mcpFor, siteFor } from "./execution-ladder.js";
import { catalogRoute } from "./plugin-catalog.js";
import { connectionsRoute } from "./connections-route.js";
import { reminderTitle } from "./engagement.js";
import { ExternalActionError, calendarActionView, driveFolderView, externalActionScope, gmailMessageView, mobileActionAvailable } from "./external-actions.js";
import { calendarEventLink } from "./calendar-mcp-writer.js";
import { DriveBlobRevisionError, driveBlobRevisionOperation } from "./drive-blob-revision.js";
import { driveFileId, driveLimitedFolderOperation } from "./drive-limited-folder.js";
import { DriveMcpAccountError } from "./drive-mcp-account.js";
import { driveRevisionView } from "./drive-revision-approval.js";
import { DriveTextUploadError, driveTextUploadOperation } from "./drive-text-upload.js";
import { driveTextUploadView } from "./drive-text-upload-approval.js";
import { DriveFileShareError, driveFileShareOperation } from "./drive-file-share.js";
import { driveFileShareProposal, driveFileShareView } from "./drive-file-share-approval.js";
import { GitHubDraftReleaseError, githubDraftReleaseOperation, githubDraftReleaseProposal, githubDraftReleaseView } from "./github-draft-release.js";
import { fileGrant, promptContext, validateOperation, verifyContent, WorkspaceError } from "./workspace.js";
import { ConnectionError } from "./connections.js";
import { explainTask } from "./explain.js";
import { phoneRows, pluginCatalog, pluginView } from "./plugins.js";
import { createConnectOffers, createOfferDesk } from "./connect-offers.js";
import { slackChannelDirectoryCursor, slackRange } from "./slack-connection.js";
import { syncSections } from "./sync.js";
import { PhoneFileTransferError, phoneFileChunkBytes } from "./phone-file-transfer.js";
import { AndroidNoteError } from "./android-note-dispatch.js";

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/relay.js", ["relay.js", "text/javascript; charset=utf-8"]],
  ["/relay-ui.js", ["relay-ui.js", "text/javascript; charset=utf-8"]],
  ["/local-store.js", ["local-store.js", "text/javascript; charset=utf-8"]],
  ["/link-frames.js", ["link-frames.js", "text/javascript; charset=utf-8"]],
  ["/direct-link.js", ["direct-link.js", "text/javascript; charset=utf-8"]],
  ["/app.css", ["app.css", "text/css; charset=utf-8"]],
  ["/drawer.js", ["../shared/drawer.js", "text/javascript; charset=utf-8"]],
  ["/drawer.css", ["../shared/drawer.css", "text/css; charset=utf-8"]],
  ["/plugins-view.js", ["../shared/plugins-view.js", "text/javascript; charset=utf-8"]],
  ["/connect-view.js", ["../shared/connect-view.js", "text/javascript; charset=utf-8"]],
  ["/conversation.js", ["../shared/conversation.js", "text/javascript; charset=utf-8"]],
  ["/conversation.css", ["../shared/conversation.css", "text/css; charset=utf-8"]],
  ["/plugins.css", ["../shared/plugins.css", "text/css; charset=utf-8"]],
  ["/reach.js", ["../shared/reach.js", "text/javascript; charset=utf-8"]],
  ["/completion-notice.js", ["../shared/completion-notice.js", "text/javascript; charset=utf-8"]],
  ...pluginCatalog.map(({ logo }) => [logo, [".." + logo, "image/svg+xml"]]),
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json"]],
  ["/sw.js", ["sw.js", "text/javascript; charset=utf-8"]],
  ["/icon.svg", ["icon.svg", "image/svg+xml"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
]);
const headers = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
// The phone page's policy. `connect` lists the only other origins it may reach: the relay, and on the WebView asset origin
// the signaling Worker (its https and wss origins), so the page can open the direct link and fetch TURN details.
export function mobilePagePolicy(connect = []) {
  const origin = value => { try { return new URL(value).origin; } catch { return "null"; } };
  const extra = connect.filter(Boolean).map(origin).filter(value => value !== "null");
  return headers["Content-Security-Policy"].replace("connect-src 'self';", `connect-src ${["'self'", ...new Set(extra)].join(" ")};`);
}
const idPattern = /^[A-Za-z0-9_-]{12,90}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const taskRoute = /^\/api\/tasks\/([a-f0-9-]{36})(?:\/(pause|resume|cancel|file|provider-approval|agent-step|why))?$/;
const phoneTransferRoute = /^\/api\/phone-transfers\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/(chunk|finalize|cancel))?$/;
const slackReplyHandoffRoute = /^\/api\/slack-reply-handoffs(?:\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))?$/;
const reminderRoute = /^\/api\/reminders\/([a-f0-9-]{36})\/(calendar|cancel)$/;
const driveOperations = [driveLimitedFolderOperation, driveBlobRevisionOperation, driveTextUploadOperation, driveFileShareOperation];
const phoneOperations = ["slack.reply", "slack.post", "slack.dm", "calendar.create", "gmail.send", githubDraftReleaseOperation, ...driveOperations];
const phoneGmailFields = ["operation", "bindingId", "actor", "to", "cc", "bcc", "subject", "body"];
const phoneSlackDirectFields = ["operation", "bindingId", "userId", "channelLink", "recipientId", "text"];
const exactSlackReplyFields = ["operation", "bindingId", "userId", "threadLink", "text"];
const slackReadFields = ["requestId", "mode", "runner", "bindingId", "query", "timeMin", "timeMax"];
const slackBindingPattern = /^[a-f0-9]{48}$/;
const slackWorkspacePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.slack\.com$/;
const slackChannelPattern = /^[CG][A-Z0-9]{5,32}$/;
const syncHavePattern = /^([a-z]{1,16}):([0-9a-f]{16})$/;

function slackChannelPage(page, bindingId) {
  if (page?.bindingId !== bindingId || !Array.isArray(page.channels) || page.channels.length > 10 ||
      (page.cursor !== null && !slackChannelDirectoryCursor(page.cursor)) || page.channels.some(channel =>
        typeof channel?.id !== "string" || !slackChannelPattern.test(channel.id) || typeof channel.name !== "string" ||
        !/^[a-z0-9_-]{1,120}$/.test(channel.name) || !["public", "private"].includes(channel.visibility))) {
    throw new MobileError(502, "Slack did not return a valid channel directory page.");
  }
  return { bindingId, channels: page.channels.map(({ id, name, visibility }) => ({ id, name, visibility })), cursor: page.cursor };
}

function slackReadView(connection, workspace) {
  const range = slackRange(connection);
  if (!range || !workspace || connection.bindingId !== workspace.bindingId || connection.allChannels !== true ||
      connection.service !== "slack" || typeof connection.channelId !== "string" || !slackChannelPattern.test(connection.channelId)) return null;
  return { bindingId: workspace.bindingId, workspaceLabel: workspace.workspaceLabel, channelId: connection.channelId, ...range };
}

function slackDirectView(action) {
  if (action?.operation !== "slack.dm" || !/^T[A-Z0-9]{5,32}$/.test(action.teamId) || !/^D[A-Z0-9]{5,32}$/.test(action.channelId) ||
      !/^[UW][A-Z0-9]{5,32}$/.test(action.userId) || !/^[UW][A-Z0-9]{5,32}$/.test(action.recipientId) || action.userId === action.recipientId) return null;
  return { channelLink: `https://app.slack.com/client/${action.teamId}/${action.channelId}`, recipientId: action.recipientId, userId: action.userId };
}

// Every answer, including page files and downloads, carries its exact length, so nothing between here and the phone
// (the Mac link's loopback fetch included) has to guess where a body ends.
function send(response, status, value, extra) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  response.writeHead(status, { ...headers, ...extra, "Content-Length": body.length });
  response.end(body);
}

function sendFile(response, name, content) {
  return send(response, 200, Buffer.from(content), {
    "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
}

function mobileText(value, max) {
  if (typeof value !== "string" || value.length > max || !value.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return null;
  return value.trim();
}

async function prepare(body, deviceId, now, actions, hasActionAccess, gmailReplyTarget, cloud, agents) {
  if (typeof body.requestId !== "string" || !idPattern.test(body.requestId)) throw new MobileError(400, "Create a new command review.");
  if (body.mode === externalActionBatchMode) {
    if (body.runner !== "local" || Object.keys(body).length !== 4 || !Object.hasOwn(body, "actions")) throw new MobileError(400, "Review the exact Slack batch.");
    return prepareExternalActionBatch(body.actions, actions, { mobileDeviceId: deviceId, authorize: action => hasActionAccess(action.bindingId, action.operation) });
  }
  if (body.mode === "external-action" && body.runner === "local") {
    if (!phoneOperations.includes(body.action?.operation)) throw new MobileError(403, "This action is unavailable on the phone.");
    if (body.action.operation === "gmail.send" && Object.hasOwn(body.action, "replyAccessId")) {
      const { replyAccessId, body: text } = body.action;
      if (Object.keys(body.action).length !== 3 || typeof replyAccessId !== "string" || typeof text !== "string" ||
          Object.keys(body).length !== 4) throw new MobileError(400, "Choose one approved Gmail reply and enter the exact plain-text body.");
      const target = gmailReplyTarget(replyAccessId, deviceId);
      if (!target || !actions) throw new MobileError(403, "Allow this exact Gmail reply for this phone on the Mac first.");
      const { bindingId, actor, to, subject, threadId } = target;
      const { action, grant, preview } = actions.prepare({ operation: "gmail.send", bindingId, actor, to: [to], cc: [], bcc: [], subject, body: text, replyThreadId: threadId });
      const input = { prompt: preview.summary, mobileDeviceId: deviceId, gmailReplyAccessId: replyAccessId, mode: body.mode, runner: "local", action };
      return [{ source: "direct", title: preview.summary, input, grant }, preview];
    }
    if (body.action.operation === "gmail.send" && Object.keys(body.action).some(key => !phoneGmailFields.includes(key))) {
      throw new MobileError(400, "Use the Mac to send a Gmail reply or include attachments.");
    }
    if (body.action.operation === "slack.dm" && Object.keys(body.action).some(key => !phoneSlackDirectFields.includes(key))) {
      throw new MobileError(400, "Approve the exact existing Slack conversation, sender, recipient and message.");
    }
    if (!actions) throw new MobileError(503, "Link the provider action on your Mac first.");
    if (body.action.operation === githubDraftReleaseOperation) {
      const { bindingId, ...fields } = body.action;
      const proposal = githubDraftReleaseProposal(fields);
      if (Object.keys(body).length !== 4 || !proposal) throw new GitHubDraftReleaseError("github_release_scope");
      if (!actions.reviewMobileGitHubRelease) throw new GitHubDraftReleaseError("github_release_setup");
      const { action, review } = await actions.reviewMobileGitHubRelease(proposal, { bindingId, deviceId, requestId: body.requestId, signal: AbortSignal.timeout(45_000),
        authorize: () => hasActionAccess(bindingId, githubDraftReleaseOperation) });
      if (action.bindingId !== bindingId) throw new GitHubDraftReleaseError("github_release_scope");
      const summary = "Create GitHub draft release";
      return [{ source: "direct", title: summary, grant: { kind: "external-action", scope: externalActionScope(action) },
        input: { prompt: summary, mobileDeviceId: deviceId, mode: body.mode, runner: "local", action } },
        { summary, scope: "One unpublished draft release visible to people with repository push access",
          destination: `${review.owner}/${review.repo} as ${review.actor.appSlug}[bot]`, githubRelease: review,
          checks: ["Verify the linked repository and exact tag and commit before saving", "Verify the saved draft by its release ID"] }];
    }
    if (body.action.operation === driveFileShareOperation) {
      const { operation, ...fields } = body.action;
      const proposal = driveFileShareProposal(fields);
      if (Object.keys(body).length !== 4 || !proposal) throw new DriveFileShareError("drive_share_scope");
      if (!actions.reviewMobileDriveShare) throw new DriveFileShareError("drive_share_setup");
      const { bindingId } = proposal;
      const { action, review } = await actions.reviewMobileDriveShare(proposal, { bindingId, deviceId, requestId: body.requestId,
        signal: AbortSignal.timeout(45_000), authorize: () => hasActionAccess(bindingId, operation) });
      if (action.bindingId !== bindingId || action.fileId !== proposal.fileId || action.recipientEmail !== proposal.recipientEmail) {
        throw new DriveFileShareError("drive_share_scope");
      }
      const summary = "Share a Google Drive file as Viewer";
      return [{ source: "direct", title: summary, grant: { kind: "external-action", scope: externalActionScope(action) },
        input: { prompt: summary, mobileDeviceId: deviceId, mode: body.mode, runner: "local", action } },
        { summary, scope: "Viewer access to one selected Drive file for the approved user or group email address",
          destination: `${review.recipientEmail} · ${review.name} as ${review.actor}`, driveShare: review,
          checks: ["Check the approved file version and owner-only access before sharing", "Verify the exact Viewer permission and unchanged text in Drive"] }];
    }
    if (body.action.operation === driveBlobRevisionOperation) {
      const { operation, ...fields } = body.action;
      if (!actions.reviewDriveRevision) throw new DriveBlobRevisionError("drive_revision_setup");
      const { action: pin, review } = await actions.reviewDriveRevision({ ...fields, review: true }, AbortSignal.timeout(45_000),
        { deviceId, authorize: () => hasActionAccess(fields.bindingId, driveBlobRevisionOperation) });
      if (!hasActionAccess(fields.bindingId, driveBlobRevisionOperation)) throw new DriveBlobRevisionError("drive_revision_scope");
      const action = actions.prepareMobileDriveRevision(pin, deviceId);
      const summary = "Replace Google Drive text";
      return [{ source: "direct", title: summary, grant: { kind: "external-action", scope: externalActionScope(action) },
        input: { prompt: summary, mobileDeviceId: deviceId, mode: body.mode, runner: "local", action: { ...pin, bindingId: action.bindingId } } },
        { summary, scope: "One private plain-text file and its reviewed version", destination: `${action.name} as ${action.actor}`, driveText: review,
          checks: ["Drive checks the reviewed file version before saving", "Read back the saved bytes and verify observed owner-only access"] }];
    }
    if (body.action.operation === driveTextUploadOperation) {
      const { operation, ...fields } = body.action;
      if (Object.keys(body).length !== 4 || Object.hasOwn(fields, "review")) throw new DriveTextUploadError("drive_upload_scope");
      if (!actions.reviewDriveUpload || !actions.prepareMobileDriveUpload) throw new DriveTextUploadError("drive_upload_setup");
      const { approval } = await actions.reviewDriveUpload({ ...fields, review: true }, AbortSignal.timeout(45_000),
        { deviceId, hasActionAccess: bindingId => hasActionAccess(bindingId, operation) });
      const pin = { operation, approvalId: approval.approvalId, contentSha256: approval.contentSha256 };
      const action = actions.prepareMobileDriveUpload(pin, deviceId);
      const summary = "Upload Google Drive text";
      return [{ source: "direct", title: summary, grant: { kind: "external-action", scope: externalActionScope(action) },
        input: { prompt: summary, mobileDeviceId: deviceId, mode: body.mode, runner: "local", action: { ...pin, bindingId: action.bindingId } } },
      { summary, scope: "One new plain-text file in the selected private Drive folder", destination: `${action.parentName} as ${action.actor}`,
        driveUpload: { ...driveTextUploadView(action), content: action.content },
        checks: ["Check the reviewed folder version and owner-only access before uploading", "Verify the new file, exact bytes, and owner-only access after uploading"] }];
    }
    const { action, grant, preview } = actions.prepare(body.action);
    const input = { prompt: preview.summary, mobileDeviceId: deviceId, mode: body.mode, runner: "local", action };
    const slackDirect = slackDirectView(action);
    return [{ source: "direct", title: preview.summary, input, grant }, slackDirect ? { ...preview, slackDirect } : preview];
  }
  const prompt = mobileText(body.prompt, 3000);
  if (!prompt) throw new MobileError(400, "Enter a command of 1 to 3,000 characters.");
  const input = { prompt, mobileDeviceId: deviceId };
  const entry = { source: "direct", title: prompt.split(/\r?\n/)[0].slice(0, 100), input };
  const command = body.mode === "chat" ? commandTask(prompt, agents) : null;
  if (command?.error) throw new MobileError(400, command.error);
  if (command?.entry) {
    const { agent, step } = command;
    const where = agent.local ? `${agent.name}, a program on your Mac` : `${agent.name} at ${agent.where}`;
    return [{ ...command.entry, input: { ...command.entry.input, mobileDeviceId: deviceId } }, { summary: prompt,
      scope: step.tool ? `Run ${step.tool} with ${JSON.stringify(step.arguments)}` : `Send this message: ${step.message}`, destination: where,
      checks: ["Send exactly this to that agent and nothing else", "Record its answer or why it failed"] }];
  }
  if (command) {
    if (body.runner !== "business") throw new MobileError(400, `Name a tool after @${command.agent.name}, or choose ChatGPT Business so it can pick one.`);
    input.agentOnly = command.agent.id;
  }
  if (body.mode === "chat" && body.runner === "cloud") {
    // The Mac approved this provider once; the phone still reviews each message, and the answer names who gave it.
    const ready = typeof body.cloudProvider === "string" ? (await cloud?.status())?.providers?.find(item => item.id === body.cloudProvider && item.ready) : null;
    const scope = ready && cloud.scope(ready.id);
    if (!scope) throw new MobileError(400, "Approve this provider on the Mac under Connections, Models first.");
    Object.assign(input, { mode: "chat", runner: "cloud", cloudProvider: ready.id, allowExternal: false });
    entry.grant = { kind: "cloud", scope };
    return [entry, { summary: prompt, scope: "This command text only", destination: `${ready.label} (${ready.model}). Your message leaves the Mac.`, checks: ["Record the provider's reply and who gave it, or a reason action is required"] }];
  }
  if (body.mode === "chat" && ["business", "ollama"].includes(body.runner)) {
    input.mode = "chat";
    input.runner = body.runner;
    input.allowExternal = input.runner === "business";
    promptContext(input);
    if (input.allowExternal) entry.grant = { kind: "business", scope: "Selected task context" };
    return [entry, { summary: prompt, scope: "This command text", destination: input.allowExternal ? "Designated ChatGPT Business workspace" : "On-device Ollama", checks: ["Record the runner's reply or a reason action is required"] }];
  }
  if (body.mode === "file" && body.runner === "local") {
    const operation = validateOperation(body.operation);
    if (!operation || operation.previous !== undefined) throw new MobileError(400, "Choose a new filename with matching text, JSON, or JavaScript checks.");
    await verifyContent(operation);
    Object.assign(input, { mode: "workspace", runner: "local", operation });
    entry.grant = fileGrant(input);
    return [entry, { summary: `Create ${operation.path}`, scope: "Exact filename and contents from this command", destination: "Isolated task workspace on the agent host", checks: [operation.check, "Saved bytes match the approved contents"] }];
  }
  if (body.mode === "reminder" && body.runner === "local") {
    const title = reminderTitle(body.reminder?.title);
    const at = body.reminder?.at;
    if (!title || !Number.isSafeInteger(at) || at <= now() || at > now() + 366 * 86_400_000) {
      throw new MobileError(400, "Choose a reminder title and a time in the next year.");
    }
    Object.assign(input, { mode: "reminder", runner: "local", reminder: { title, at } });
    entry.title = title.slice(0, 100);
    entry.grant = { kind: "reminder", scope: new Date(at).toISOString() };
    return [entry, { summary: title, scope: "One reminder at " + entry.grant.scope, destination: "Private phone inbox", checks: ["Save one durable reminder"] }];
  }
  throw new MobileError(400, "Choose a supported command and runner.");
}

function slackMessageUrl(value) {
  const link = typeof value === "string" && value.length <= 320 ? URL.parse(value) : null;
  if (!link || link.href !== value || link.protocol !== "https:" || link.port || link.username || link.password || link.hash ||
      !/^[a-z0-9-]+\.slack\.com$/.test(link.hostname) || !/^\/archives\/[CG][A-Z0-9]{5,32}\/p\d{16}$/.test(link.pathname)) return;
  return link;
}

function draftReleaseReceipt(approved, result) {
  const receipt = result?.receipt;
  const { operation, owner, repo, repositoryId, tag, tagObjectSha, commitSha, title, prerelease, actor } = approved;
  const url = `https://github.com/${owner}/${repo}/releases`;
  const expected = { provider: "github", operation, owner, repo, repositoryId, tag, tagObjectSha, commitSha, title, prerelease, draft: true, url };
  if (result?.verified !== true || !receipt || !Number.isSafeInteger(receipt.releaseId) || receipt.releaseId < 1 ||
      !Object.entries(expected).every(([key, value]) => receipt[key] === value) || !isDeepStrictEqual(receipt.actor, actor)) return null;
  return { ...expected, releaseId: receipt.releaseId, actor };
}

function driveShareReceipt(action, result) {
  const receipt = result?.receipt;
  const { operation, fileId, parentId, recipientEmail, role, contentSha256, bytes, ownerPermissionId } = action;
  const expected = { provider: "drive", operation, fileId, parentId, recipientEmail, role, contentSha256, bytes };
  if (result?.verified !== true || !receipt || !driveFileId(fileId) || !driveFileId(parentId) || fileId === parentId || role !== "reader" ||
      !["user", "group"].includes(receipt.recipientType) || typeof receipt.permissionId !== "string" ||
      !/^[A-Za-z0-9_-]{1,255}$/.test(receipt.permissionId) || ["anyoneWithLink", ownerPermissionId].includes(receipt.permissionId) ||
      !Object.entries(expected).every(([key, value]) => receipt[key] === value)) return null;
  return { ...expected, recipientType: receipt.recipientType, permissionId: receipt.permissionId };
}

function taskView(task, providerApproval) {
  const { id, title, state, reason, created_at, updated_at, mode, runner, result, action, actionDispatched } = task;
  const actionOperation = phoneOperations.includes(action?.operation) ? action.operation : undefined;
  const isCalendar = actionOperation === "calendar.create";
  const isGmail = actionOperation === "gmail.send";
  const isDrive = actionOperation === driveLimitedFolderOperation;
  const isDriveText = actionOperation === driveBlobRevisionOperation;
  const isDriveUpload = actionOperation === driveTextUploadOperation;
  const share = actionOperation === driveFileShareOperation ? driveFileShareView(action) : null;
  const release = actionOperation === githubDraftReleaseOperation ? githubDraftReleaseView(action) : null;
  const slackDirect = slackDirectView(action);
  const safeDestination = actionOperation?.startsWith("slack.") && /^[a-z0-9-]+\.slack\.com$/.test(action.workspaceLabel) && /^C[A-Z0-9]{5,32}$/.test(action.channelId);
  const channel = safeDestination ? `https://${action.workspaceLabel}/archives/${action.channelId}` : null;
  const actionThread = channel && actionOperation === "slack.reply" && /^\d{10}\.\d{6}$/.test(action.threadTs) &&
    `${channel}/p${action.threadTs.replace(".", "")}`;
  const actionDestination = slackDirect?.channelLink || actionThread || (actionOperation === "slack.post" && channel);
  const receipt = result?.receipt;
  const acknowledged = channel && result?.verified === true && receipt?.provider === "slack" && receipt.channelId === action.channelId &&
    /^\d{10}\.\d{6}$/.test(receipt.timestamp);
  const link = acknowledged && slackMessageUrl(receipt.permalink);
  const matchingMessage = link && link.origin + link.pathname === `${channel}/p${receipt.timestamp.replace(".", "")}`;
  const matchingQuery = link && (actionOperation === "slack.post" ? !link.search : [...link.searchParams].length === 2 &&
    link.searchParams.get("thread_ts") === action.threadTs && link.searchParams.get("cid") === action.channelId);
  const permalink = matchingMessage && matchingQuery ? link.href : undefined;
  const directAcknowledged = slackDirect && result?.verified === true && receipt?.provider === "slack" && receipt.channelId === action.channelId &&
    receipt.recipientId === slackDirect.recipientId && typeof receipt.timestamp === "string" && /^\d{10}\.\d{6}$/.test(receipt.timestamp);
  const directPermalink = directAcknowledged && /^[a-z0-9-]+\.slack\.com$/.test(action.workspaceLabel) &&
    `https://${action.workspaceLabel}/archives/${action.channelId}/p${receipt.timestamp.replace(".", "")}`;
  const directReceipt = directAcknowledged ? { provider: "slack", channelId: action.channelId, recipientId: slackDirect.recipientId, timestamp: receipt.timestamp,
    ...(directPermalink && receipt.permalink === directPermalink ? { permalink: directPermalink } : {}) } : null;
  const calendarReceipt = isCalendar && result?.verified === true && receipt?.provider === "calendar" && receipt.calendarId === action.calendarId &&
    typeof receipt.eventId === "string" && /^[A-Za-z0-9._@-]{1,1024}$/.test(receipt.eventId) ? { provider: "calendar", calendarId: receipt.calendarId, eventId: receipt.eventId,
      url: calendarEventLink(receipt.url) ?? undefined, start: action.start, end: action.end, timeZone: action.timeZone, allDay: action.allDay,
      requestedNotifications: action.notificationLevel } : null;
  const gmailReceipt = isGmail && result?.verified === true && receipt?.provider === "gmail" &&
    [receipt.messageId, receipt.threadId].every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(id)) &&
    (action.replyThreadId === undefined || receipt.threadId === action.replyThreadId)
    ? { provider: "gmail", messageId: receipt.messageId, threadId: receipt.threadId } : null;
  const driveReceipt = isDrive && result?.verified === true && receipt?.provider === "drive" && driveFileId(action.parentId) &&
    receipt.parentId === action.parentId && driveFileId(receipt.folderId) && receipt.folderId !== action.parentId
    ? { provider: "drive", folderId: receipt.folderId, parentId: receipt.parentId } : null;
  const driveTextReceipt = isDriveText && result?.verified === true && receipt?.provider === "drive" && receipt.operation === actionOperation &&
    receipt.fileId === action.fileId && receipt.parentId === action.parentId && driveFileId(receipt.revisionId) &&
    !["head", "latest"].includes(receipt.revisionId) && receipt.sha256 === action.contentSha256 &&
    receipt.previousSha256 === action.previousSha256 && receipt.bytes === Buffer.byteLength(action.content) && receipt.approvedAudience === "owner-only"
    ? { provider: "drive", operation: actionOperation, fileId: receipt.fileId, parentId: receipt.parentId, revisionId: receipt.revisionId,
      sha256: receipt.sha256, previousSha256: receipt.previousSha256, bytes: receipt.bytes, approvedAudience: receipt.approvedAudience } : null;
  const driveUploadReceipt = isDriveUpload && result?.verified === true && receipt?.provider === "drive" && receipt.operation === actionOperation &&
    driveFileId(action.parentId) && receipt.parentId === action.parentId && driveFileId(receipt.fileId) && receipt.fileId !== action.parentId &&
    receipt.sha256 === action.contentSha256 && receipt.bytes === Buffer.byteLength(action.content) && receipt.approvedAudience === "owner-only"
    ? { provider: "drive", operation: actionOperation, fileId: receipt.fileId, parentId: receipt.parentId, sha256: receipt.sha256,
      bytes: receipt.bytes, approvedAudience: receipt.approvedAudience } : null;
  const checkedShare = share && driveShareReceipt(action, result);
  const checkedReceipt = calendarReceipt || gmailReceipt || directReceipt || driveReceipt || driveTextReceipt || driveUploadReceipt || checkedShare ||
    (release && draftReleaseReceipt(release, result));
  return { id, title, state, reason, created_at, updated_at, mode, runner,
    ...(mode === externalActionBatchMode ? { ...externalActionBatchTask(task), actionDispatched: task.batchSteps.some(step => step.state === "dispatched") } : {}),
    ...(mode === "external-action" ? { actionDispatched: !!actionDispatched, actionOperation,
      ...(actionDestination ? { actionDestination } : {}), ...(actionThread ? { actionThread } : {}) } : {}),
    ...(isCalendar ? { approvedCalendar: calendarActionView(action) } : {}),
    ...(isGmail ? { approvedGmail: gmailMessageView(action) } : {}),
    ...(isDrive ? { approvedDrive: driveFolderView(action) } : {}),
    ...(isDriveText ? { approvedDriveText: driveRevisionView(action) } : {}),
    ...(isDriveUpload ? { approvedDriveUpload: { ...driveTextUploadView(action), content: action.content } } : {}),
    ...(share ? { driveShare: share } : {}),
    ...(release ? { approvedGitHubRelease: release } : {}),
    ...(slackDirect ? { approvedSlackDirect: slackDirect } : {}),
    ...((isCalendar || isGmail || isDrive || isDriveText || isDriveUpload || share) && providerApproval ? { providerApproval } : {}),
    result: result && { text: result.text, ...(result.via ? { via: result.via } : {}), ...(result.agentSteps ? { agentSteps: result.agentSteps } : {}),
      ...(result.fileImport ? { fileImport: result.fileImport } : {}),
      ...(result.androidNote ? { androidNote: result.androidNote } : {}),
      ...(result.agentApproval ? { agentApproval: result.agentApproval } : {}), verified: share && !checkedShare ? undefined : result.verified, checks: result.checks, files: result.artifacts?.map(item => item.name) ?? [],
      ...(acknowledged ? { receipt: { provider: "slack", channelId: receipt.channelId, timestamp: receipt.timestamp,
        ...(permalink ? { permalink } : {}) } } : checkedReceipt ? { receipt: checkedReceipt } : {}) } };
}

function calendarFile({ id, title, at }) {
  const stamp = time => new Date(time).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const escape = value => value.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/[;,]/g, "\\$&");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Personal Agent//Reminders//EN", "BEGIN:VEVENT",
    `UID:${id}@personal-agent.local`, `DTSTAMP:${stamp(at)}`, `DTSTART:${stamp(at)}`, `SUMMARY:${escape(title)}`,
    "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:PT0S", "DESCRIPTION:Personal Agent reminder", "END:VALARM", "END:VEVENT", "END:VCALENDAR"];
  return Buffer.from(lines.map(line => {
    let folded = "";
    let bytes = 0;
    for (const char of line) {
      const size = Buffer.byteLength(char);
      if (bytes + size > 75) { folded += "\r\n "; bytes = 1; }
      folded += char;
      bytes += size;
    }
    return folded;
  }).join("\r\n") + "\r\n");
}

export function createMobileServer({ store, worker, connectionBroker = null, oauthRemote = undefined, origin, port, push, androidPush, actions, connections, cloud, suggestions, audit, relayOrigin = () => null, workerAvailable = () => true, batteryLow = () => false, voice, agents, sleepStuck = () => false, now = Date.now, understand = createCommandUnderstanding(), onPaired = () => {}, onOffer = () => {} }) {
  // Which cloud provider is ready. Key presence is cached by the cloud runtime; a slow answer never holds a phone request past 1 s.
  const cloudReady = async () => {
    if (!cloud) return null;
    const timeout = new Promise(resolve => setTimeout(resolve, 1_000, null));
    const state = await Promise.race([cloud.status().catch(() => null), timeout]);
    return state?.providers?.find(item => item.ready) ?? null;
  };
  const publicOrigin = new URL(origin);
  if (publicOrigin.protocol !== "https:" || publicOrigin.origin !== origin) throw new Error("Set the exact private HTTPS mobile origin.");
  const knownHosts = new Set([publicOrigin.host, `127.0.0.1:${port}`, `localhost:${port}`]);
  const { mobile, mobileFiles, engagement } = store;
  const slackWorkspaces = () => (connections?.slackReadWorkspaces?.() ?? []).filter(workspace =>
    typeof workspace.bindingId === "string" && slackBindingPattern.test(workspace.bindingId) &&
    typeof workspace.workspaceLabel === "string" && slackWorkspacePattern.test(workspace.workspaceLabel));
  const slackWorkspace = bindingId => slackWorkspaces().find(workspace => workspace.bindingId === bindingId);
  const linkedSlackRead = ({ connection }) => slackReadView(connection, slackWorkspace(connection?.bindingId));
  const slackReadLinked = input => !!linkedSlackRead(input);
  const visibleSlackRead = input => input.taskGrantActive === true && mobile.slackReadCurrent(input) && linkedSlackRead(input);
  const slackTaskVisible = (deviceId, taskId) => {
    const input = mobile.slackReadTask(deviceId, taskId);
    return !input || !!visibleSlackRead(input);
  };
  const slackReadDenied = () => new MobileError(403, "Allow Slack history for this phone and workspace on your Mac first.");
  const writerAvailable = (bindingId, operation, batchStep) => batchStep ? batchWriterCurrent(actions, batchStep) : mobileActionAvailable(actions, bindingId, operation);
  const slackHandoffWriter = (bindingId, action) => writerAvailable(bindingId, "slack.reply", action);
  const taskVisible = (deviceId, taskId) => slackTaskVisible(deviceId, taskId) && mobile.slackReplyHandoffTaskVisible(deviceId, taskId, slackHandoffWriter);
  const canReviewProvider = (deviceId, action) => !driveOperations.includes(action?.operation) ||
    (mobile.hasActionAccess(deviceId, action.bindingId, action.operation) && writerAvailable(action.bindingId, action.operation));
  // What the phone reads on a refresh. Each GET route and /api/sync share these, so they are gated and shaped the same way.
  const todayTasks = deviceId => [...mobile.tasks(deviceId).filter(task => taskVisible(deviceId, task.id)), ...mobileFiles.tasks(deviceId)]
    .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id)).slice(0, 50);
  const workerState = async () => {
    const ready = await cloudReady();
    return { online: workerAvailable(), ...(batteryLow() ? { batteryLow: true } : {}), ...(sleepStuck() ? { sleepStuck: true } : {}), ...(ready ? { cloud: { id: ready.id, label: ready.label, model: ready.model } } : {}) };
  };
  const inboxView = deviceId => ({ items: engagement.inbox({ deviceId }).filter(item => !item.taskId || taskVisible(deviceId, item.taskId))
    .map(({ id, kind, title, body, source, taskId, at, digest, slackReplyHandoffId }) => ({ id, kind, title, body, source, taskId, createdAt: at,
      ...(digest ? { digest } : {}), ...(slackReplyHandoffId ? { slackReplyHandoffId } : {}) })) });
  const routinesView = deviceId => ({ items: store.mobileRoutines.list(deviceId) });
  // Only the suggestions go to the phone while the Mac is learning. Patterns and their evidence stay on the Mac.
  // GET /api/habits (the command screen) may show new suggestions; /api/sync only reads what was already shown today.
  const habitsView = ({ show = true } = {}) => {
    const status = !show && suggestions?.today ? suggestions.today() : suggestions?.status();
    return { suggestions: status?.observing ? status.suggestions : [] };
  };
  const offers = createConnectOffers({ store, now });
  const offerDesk = createOfferDesk({ offers, connections });
  const pluginsView = deviceId => {
    const prefs = engagement.settings(deviceId);
    const notify = Object.fromEntries(pluginCatalog.map(item => [item.id, prefs.sources === undefined || prefs.sources.includes(item.id)]));
    const rows = connections?.status?.() ?? [];
    offerDesk.settle(rows);
    return { plugins: pluginView(phoneRows(rows), notify, offerDesk.waiting()) };
  };
  const notificationsView = deviceId => {
    const subscription = engagement.subscription(deviceId);
    return { ...engagement.settings(deviceId), subscribed: !!subscription,
      ...(androidPush ? { androidPush: true } : {}), ...(subscription?.kind === "fcm" ? { transport: "fcm" } : {}) };
  };
  let nextPairAttempt = 0;
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    try {
      const { method } = request;
      if (!knownHosts.has(request.headers.host) || !/^\/(?!\/)/.test(request.url) || request.url.includes("\\")) {
        throw new MobileError(403, "Open the configured private mobile URL.");
      }
      const url = new URL(request.url, origin);
      const path = url.pathname;
      if (method === "GET" && assets.has(path)) {
        const [file, type] = assets.get(path);
        // Once the Mac is paired with a relay, the page may also reach that one relay (nothing else) so it can still send commands when the Mac is off the network.
        const relay = (() => { try { const value = new URL(relayOrigin() ?? ""); return /^https?:$/.test(value.protocol) && !value.username && !value.password ? value.origin : null; } catch { return null; } })();
        return send(response, 200, readFileSync(new URL("../public/mobile/" + file, import.meta.url)), { "Content-Type": type, "Content-Security-Policy": mobilePagePolicy([relay]) });
      }
      if ((method === "POST" || method === "DELETE") && request.headers.origin !== origin) throw new MobileError(403, "Use the paired private mobile site.");
      if (method === "POST" && path === "/api/pair") {
        if (now() < nextPairAttempt) throw new MobileError(429, "Wait a moment before trying again.");
        nextPairAttempt = now() + 750;
        const body = await readBody(request, 1024);
        const paired = mobile.pair(body.code, mobileText(body.name, 80) ?? "Mobile device");
        if (!paired) throw new MobileError(401, "Pairing code is invalid, expired, or already used.");
        onPaired(paired.deviceId);
        return send(response, 201, paired);
      }
      const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? "")?.[1];
      const deviceId = mobile.authenticate(token);
      if (!deviceId) throw new MobileError(401, "Pair this device from the Mac.");
      const requireCurrentDevice = () => {
        if (mobile.authenticate(token) !== deviceId) throw new MobileError(401, "Pair this device again.");
      };
      const withCurrentDevice = async work => {
        requireCurrentDevice();
        try { return await work(); }
        finally { requireCurrentDevice(); }
      };
      const readDeviceBody = (input, limit) => withCurrentDevice(() => readBody(input, limit));

      if (path === "/api/phone-transfers" && method === "POST") {
        return send(response, 200, store.phoneTransfers.start(deviceId, await readDeviceBody(request, 1600)));
      }
      if (path === "/api/android-notes" && method === "GET") return send(response, 200, { notes: store.androidNotes.list(deviceId) });
      const noteRequest = /^\/api\/android-notes\/([a-f0-9-]{36})\/(claim|ack)$/.exec(path);
      if (noteRequest && method === "POST") {
        const body = await readDeviceBody(request, 384);
        if (noteRequest[2] === "ack") return send(response, 200, store.androidNotes.acknowledge(deviceId, noteRequest[1], body));
        if (Object.keys(body).length) throw new MobileError(400, "Review the exact note on this phone.");
        return send(response, 200, store.androidNotes.claim(deviceId, noteRequest[1]));
      }
      const transfer = phoneTransferRoute.exec(path);
      if (transfer) {
        const [, transferId, action] = transfer;
        if (method === "GET" && !action) return send(response, 200, store.phoneTransfers.status(deviceId, transferId));
        if (method === "POST" && action) {
          if (action === "chunk") {
            const { offset, content } = await readDeviceBody(request, Math.ceil(phoneFileChunkBytes * 4 / 3) + 128);
            if (typeof content !== "string" || content.length > Math.ceil(phoneFileChunkBytes * 4 / 3)) {
              throw new MobileError(400, "Send one selected file chunk.");
            }
            const bytes = Buffer.from(content, "base64");
            if (bytes.toString("base64") !== content) throw new MobileError(400, "Send one selected file chunk.");
            return send(response, 200, store.phoneTransfers.append(deviceId, transferId, offset, bytes));
          }
          const body = await readDeviceBody(request, 64);
          if (Object.keys(body).length !== 0) throw new MobileError(400, "Review the exact selected transfer.");
          return send(response, 200, store.phoneTransfers[action](deviceId, transferId));
        }
      }

      const slackHandoff = slackReplyHandoffRoute.exec(path);
      if (slackHandoff && method === "GET") {
        const [, requestId] = slackHandoff;
        return send(response, 200, requestId ? mobile.slackReplyHandoff(deviceId, requestId, slackHandoffWriter) :
          { items: mobile.slackReplyHandoffs(deviceId, slackHandoffWriter) });
      }

      if (path === "/api/slack-reads" && method === "GET") {
        const workspaces = slackWorkspaces().filter(({ bindingId }) => mobile.slackReadPolicy(deviceId, bindingId))
          .map(({ bindingId, workspaceLabel }) => ({ bindingId, workspaceLabel }));
        return send(response, 200, { workspaces });
      }
      if (path === "/api/slack-reads/channels" && method === "POST") {
        const body = await readDeviceBody(request, 1024);
        const { bindingId, cursor } = body;
        if (Object.keys(body).length !== 2 || typeof bindingId !== "string" || !slackBindingPattern.test(bindingId) ||
            (cursor !== null && !slackChannelDirectoryCursor(cursor))) {
          throw new MobileError(400, "Choose one allowed Slack workspace and a valid directory page.");
        }
        const generation = mobile.slackReadPolicy(deviceId, bindingId);
        const workspace = slackWorkspace(bindingId);
        if (!generation || !workspace) throw slackReadDenied();
        const current = () => mobile.slackReadPolicy(deviceId, bindingId) === generation &&
          slackWorkspace(bindingId)?.workspaceLabel === workspace.workspaceLabel;
        let page;
        try {
          page = await connections.slackChannelDirectory({ bindingId, cursor }, AbortSignal.timeout(20_000));
        } catch (error) {
          requireCurrentDevice();
          if (!current()) throw slackReadDenied();
          const status = error instanceof ConnectionError && [409, 429, 504].includes(error.status) ? error.status : 502;
          throw new MobileError(status, "Slack’s channel directory is unavailable for this workspace. Refresh and try again.");
        }
        requireCurrentDevice();
        if (!current()) throw slackReadDenied();
        return send(response, 200, slackChannelPage(page, bindingId));
      }
      if (path === "/api/today" && method === "GET") {
        const { online, ...cloudState } = await workerState();
        requireCurrentDevice();
        return send(response, 200, { online, tasks: todayTasks(deviceId), ...cloudState });
      }
      if (path === "/api/sync" && method === "GET") {
        const have = url.searchParams.get("have") ?? "";
        if (have.length > 512) throw new MobileError(400, "Refresh the page to sync again.");
        const state = await workerState();
        requireCurrentDevice();
        const sections = { today: todayTasks(deviceId), inbox: inboxView(deviceId), routines: routinesView(deviceId),
          habits: habitsView({ show: false }), plugins: pluginsView(deviceId), notifications: notificationsView(deviceId) };
        const held = Object.fromEntries(have.split(",").flatMap(item => {
          const match = syncHavePattern.exec(item);
          return match ? [[match[1], match[2]]] : [];
        }));
        return send(response, 200, { ...state, ...syncSections(sections, held) });
      }
      if (path === "/api/inbox" && method === "GET") return send(response, 200, inboxView(deviceId));
      if (path === "/api/digest/settings") {
        if (method === "GET") return send(response, 200, engagement.digestSchedule(deviceId));
        if (method === "POST") {
          const body = await readDeviceBody(request, 2048);
          const settings = mobile.withDevice(deviceId, () => engagement.digestSchedule(deviceId, body));
          if (!settings) throw new MobileError(400, "Choose supported digest settings.");
          return send(response, 200, settings);
        }
      }
      if (path === "/api/suggestions") {
        if (method === "GET") {
          const items = engagement.suggestions({ deviceId }).map(({ id, title, reason, evidence }) => ({ id, title, reason,
            taskIds: evidence.map(item => item.taskId).filter(id => mobile.ownsTask(deviceId, id) && taskVisible(deviceId, id)) }));
          return send(response, 200, { items });
        }
        if (method === "POST") {
          const { id, action, until } = await readDeviceBody(request, 2048);
          const updated = mobile.withDevice(deviceId, () => engagement.updateSuggestion(id, { action, until, deviceId }));
          if (!updated) throw new MobileError(409, "Refresh your suggestions before changing this one.");
          return send(response, 200, updated);
        }
      }
      if (path === "/api/habits" && method === "GET") return send(response, 200, habitsView());
      if (path === "/api/habits/respond" && method === "POST") {
        const { id, answer, requestId } = await readDeviceBody(request, 512);
        if (!suggestions || typeof id !== "string" || id.length > 200 || !["accept", "dismiss", "never"].includes(answer) ||
            (requestId !== undefined && (typeof requestId !== "string" || !idPattern.test(requestId)))) {
          throw new MobileError(400, "Choose accept, dismiss or never for a listed suggestion.");
        }
        // A phone may resend an answer it queued while the Mac was away; the request ID makes it count once.
        mobile.withDevice(deviceId, () => suggestions.respond(id, answer, requestId));
        return send(response, 200, { ok: true });
      }
      if (path === "/api/routines" && method === "GET") return send(response, 200, routinesView(deviceId));
      if (path === "/api/external-actions" && method === "GET") {
        const calendar = actions?.calendarStatus?.();
        const gmail = actions?.gmailStatus?.();
        const gmailReplies = store.gmailReplyTargets(deviceId).map(({ id, actor, threadId, to, subject, expiresAt }) => ({ id, actor, threadId, to, subject, expiresAt }));
        const drive = actions?.driveStatus?.();
        const driveText = actions?.driveRevisionStatus?.();
        const driveShare = actions?.driveShareStatus?.();
        const githubRelease = actions?.githubReleaseMobileStatus?.();
        const destinations = (actions?.destinations() ?? []).flatMap(({ bindingId, workspaceLabel, teamId, userId, channelPost, dm }) => {
          const reply = mobile.hasActionAccess(deviceId, bindingId, "slack.reply");
          const post = channelPost === true && mobile.hasActionAccess(deviceId, bindingId, "slack.post");
          const direct = dm === true && mobile.hasActionAccess(deviceId, bindingId, "slack.dm");
          const exactReply = reply && mobile.exactSlackReplyPolicy(deviceId, bindingId);
          return reply || post || direct ? [{ bindingId, workspaceLabel, teamId, userId, ...(reply ? { reply: true } : {}), ...(post ? { channelPost: true } : {}),
            ...(exactReply ? { exactReply: true } : {}),
            ...(direct ? { dm: true } : {}) }] : [];
        });
        return send(response, 200, { destinations, ...(calendar?.status === "connected" && mobile.hasActionAccess(deviceId, calendar.bindingId,
          "calendar.create") ? { calendar } : {}), ...(gmail?.status === "connected" && mobile.hasActionAccess(deviceId, gmail.bindingId, "gmail.send")
          ? { gmail: { status: gmail.status, bindingId: gmail.bindingId, actor: gmail.actor } } : {}),
          ...(gmailReplies.length ? { gmailReplies } : {}),
        ...(drive?.status === "connected" && mobile.hasActionAccess(deviceId, drive.bindingId, driveLimitedFolderOperation)
          ? { drive: { status: drive.status, bindingId: drive.bindingId, actor: drive.actor, parentId: drive.parentId, parentName: drive.parentName } } : {}),
        ...(driveText?.status === "connected" && mobile.hasActionAccess(deviceId, driveText.bindingId, driveBlobRevisionOperation) ? { driveText } : {}),
        ...(driveShare?.status === "connected" && actions.reviewMobileDriveShare && mobile.hasActionAccess(deviceId, driveShare.bindingId, driveFileShareOperation)
          ? { driveShare: { status: driveShare.status, bindingId: driveShare.bindingId, actor: driveShare.actor,
            fileId: driveShare.fileId, parentId: driveShare.parentId, fileName: driveShare.fileName } } : {}),
        ...(githubRelease?.status === "connected" && mobile.hasActionAccess(deviceId, githubRelease.bindingId, githubDraftReleaseOperation) ? { githubRelease } : {}),
        ...(drive?.status === "connected" && actions.prepareMobileDriveUpload && mobile.hasActionAccess(deviceId, drive.bindingId, driveTextUploadOperation)
          ? { driveUpload: { status: drive.status, bindingId: drive.bindingId, actor: drive.actor, parentId: drive.parentId, parentName: drive.parentName } } : {}) });
      }
      const routine = /^\/api\/routines\/([a-f0-9-]{36})\/run$/.exec(path);
      if (routine && method === "POST") {
        const body = await readDeviceBody(request, 1024);
        const receipt = store.mobileRoutines.run(deviceId, routine[1], body.requestId);
        return send(response, receipt.created ? 201 : 200, receipt);
      }
      if (path === "/api/commands/understand" && method === "POST") {
        const body = await readDeviceBody(request, 16_384);
        if (!understand) throw new MobileError(503, "Command understanding is unavailable.");
        const result = await withCurrentDevice(() => understand(body, "phone"));
        requireCurrentDevice();
        if (result.error) throw new MobileError(400, result.error);
        return send(response, 200, result);
      }
      if (path === "/api/commands/preview" && method === "POST") {
        const body = await readDeviceBody(request, 160_000);
        if (body.mode === "slack-read") {
          const { requestId, bindingId, query, timeMin, timeMax } = body;
          if (Object.keys(body).length !== slackReadFields.length || !slackReadFields.every(field => Object.hasOwn(body, field)) ||
              body.runner !== "local" || typeof requestId !== "string" || !idPattern.test(requestId) ||
              typeof bindingId !== "string" || !slackBindingPattern.test(bindingId) || !mobileText(query, 320) || !slackRange({ timeMin, timeMax })) {
            throw new MobileError(400, "Choose one Slack channel and a date range of up to seven days.");
          }
          const policy = mobile.slackReadPolicy(deviceId, bindingId);
          const workspace = slackWorkspace(bindingId);
          if (!policy || !workspace) throw slackReadDenied();
          let approved;
          try {
            approved = connections.approve({ service: "slack", bindingId, query, timeMin, timeMax });
          } catch (error) {
            if (!(error instanceof ConnectionError)) throw error;
            if (error.status === 409) throw slackReadDenied();
            throw new MobileError(400, "Enter a channel link or ID from the selected Slack workspace.");
          }
          const slackRead = slackReadView(approved.input, workspace);
          if (!slackRead || approved.grant?.kind !== "connection-read") throw slackReadDenied();
          const title = "Read Slack channel history";
          const entry = { source: "direct", title, grant: approved.grant,
            input: { prompt: title, mode: "connection", runner: "local", mobileDeviceId: deviceId, slackReadPolicy: policy, connection: approved.input } };
          const preview = { summary: title, scope: "One channel and the approved time range", destination: workspace.workspaceLabel, slackRead,
            checks: ["Verify the linked workspace and approved channel", "Limit messages to the approved time range"] };
          const view = mobile.preview(deviceId, requestId, entry, preview);
          if (view.taskId && !slackTaskVisible(deviceId, view.taskId)) throw slackReadDenied();
          return send(response, 200, view);
        }
        const gmailReply = body.action?.operation === "gmail.send" && Object.hasOwn(body.action, "replyAccessId");
        if (body.mode === "external-action" && !gmailReply && (!body.action?.operation ||
            !mobile.hasActionAccess(deviceId, body.action.bindingId, body.action.operation))) {
          throw new MobileError(403, "Allow this provider action for the selected phone and account on your Mac first.");
        }
        const preparePreview = async (hasActionAccess, current = () => true) => {
          const [entry, preview] = await prepare(body, deviceId, now, actions, hasActionAccess, store.gmailReplyTarget, cloud, agents);
          if (!current()) throw new MobileError(403, "Allow this provider action for the selected phone and account on your Mac first.");
          return mobile.preview(deviceId, body.requestId, entry, preview);
        };
        const { operation, bindingId } = body.action ?? {};
        const result = await withCurrentDevice(() => body.mode === "external-action" &&
          [driveBlobRevisionOperation, driveTextUploadOperation, githubDraftReleaseOperation, driveFileShareOperation].includes(operation)
          ? mobile.withActionReviewAccess(deviceId, bindingId, operation, current => preparePreview(
            (id, operationName) => id === bindingId && operationName === operation && current(), current))
          : preparePreview((bindingId, operation) => mobile.hasActionAccess(deviceId, bindingId, operation)));
        requireCurrentDevice();
        return send(response, 200, result);
      }
      if (path === "/api/commands/exact-slack-reply" && method === "POST") {
        const body = await readDeviceBody(request, 16_384);
        const proposal = body.action;
        if (Object.keys(body).length !== 4 || body.mode !== "external-action" || body.runner !== "local" ||
            typeof body.requestId !== "string" || !idPattern.test(body.requestId) || proposal?.operation !== "slack.reply" ||
            Object.keys(proposal).length !== exactSlackReplyFields.length || !exactSlackReplyFields.every(field => Object.hasOwn(proposal, field))) {
          throw new MobileError(400, "Enter one exact Slack thread reply with its sender, parent link, and final text.");
        }
        const policy = mobile.exactSlackReplyPolicy(deviceId, proposal.bindingId);
        if (!policy || !actions) throw new MobileError(403, "Enable one-tap Slack replies for this phone and account on the Mac first.");
        const { action, grant, preview } = actions.prepare(proposal);
        const { operation, bindingId, channelId, threadTs, userId, workspaceLabel, text } = action;
        const threadLink = `https://${workspaceLabel}/archives/${channelId}/p${threadTs.replace(".", "")}`;
        if (operation !== "slack.reply" || bindingId !== proposal.bindingId || userId !== proposal.userId || text !== proposal.text ||
            (proposal.threadLink !== threadLink && proposal.threadLink !== threadLink + "/")) {
          throw new MobileError(409, "The Slack account or parent link changed. Review the exact reply before approving.");
        }
        const input = { prompt: preview.summary, mobileDeviceId: deviceId, mode: body.mode, runner: "local", action, exactSlackReplyPolicy: policy };
        const review = { ...preview, exactSlackReply: true, slackThread: { threadLink, workspaceLabel, userId } };
        return send(response, 200, mobile.preview(deviceId, body.requestId, { source: "direct", title: preview.summary, input, grant }, review));
      }
      if (path === "/api/commands/approve" && method === "POST") {
        const body = await readDeviceBody(request, 1024);
        if (typeof body.requestId !== "string" || !idPattern.test(body.requestId) ||
            typeof body.digest !== "string" || !digestPattern.test(body.digest)) {
          throw new MobileError(400, "Choose an active approval preview.");
        }
        if (mobile.hasSlackReplyHandoff(deviceId, body.requestId)) {
          if (Object.keys(body).length !== 2) throw new MobileError(400, "Choose the exact Slack reply review.");
          const receipt = mobile.slackReplyHandoffReceipt(deviceId, body.requestId, body.digest, slackHandoffWriter, true);
          return send(response, receipt.created ? 201 : 200, receipt);
        }
        const receipt = mobile.approve(deviceId, body.requestId, body.digest, writerAvailable, ({ bindingId, ...pin }, scope) => {
          const action = pin.operation === driveTextUploadOperation
            ? actions?.prepareMobileDriveUpload?.(pin, deviceId) : actions?.prepareMobileDriveRevision?.(pin, deviceId);
          if (!action || action.bindingId !== bindingId || externalActionScope(action) !== scope) {
            throw new MobileError(409, "Review the current Drive text before approving again.");
          }
          return action;
        }, slackReadLinked);
        return send(response, receipt.created ? 201 : 200, receipt);
      }
      if (path === "/api/commands/receipt" && method === "POST") {
        const body = await readDeviceBody(request, 1024);
        const { requestId, digest, routineId } = body;
        if (typeof requestId !== "string" || !idPattern.test(requestId)) throw new MobileError(400, "Choose a request to check.");
        if (typeof routineId === "string" && digest === undefined) {
          return send(response, 200, store.mobileRoutines.receipt(deviceId, routineId, requestId));
        }
        if (typeof digest !== "string" || !digestPattern.test(digest) || routineId !== undefined) {
          throw new MobileError(400, "Choose one approval or routine request to check.");
        }
        if (mobile.hasSlackReplyHandoff(deviceId, requestId)) {
          if (Object.keys(body).length !== 2) throw new MobileError(400, "Choose the exact Slack reply review.");
          return send(response, 200, mobile.slackReplyHandoffReceipt(deviceId, requestId, digest, slackHandoffWriter, false));
        }
        return send(response, 200, mobile.receipt(deviceId, requestId, digest, writerAvailable, slackReadLinked));
      }
      if (path === "/api/reminders" && method === "GET") {
        const items = engagement.reminders({ deviceId }).map(({ id, title, at }) => ({ id, title, at }));
        return send(response, 200, { items });
      }
      const reminder = reminderRoute.exec(path);
      if (reminder) {
        const item = engagement.reminders({ deviceId }).find(({ id }) => id === reminder[1]);
        if (!item) throw new MobileError(404, "Reminder unavailable.");
        if (method === "GET" && reminder[2] === "calendar") {
          return send(response, 200, calendarFile(item), { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'attachment; filename="reminder.ics"' });
        }
        if (method === "POST" && reminder[2] === "cancel") return send(response, 200, { changed: engagement.cancelReminder(item.id, { deviceId }) });
      }
      if (path === "/api/notifications/key" && method === "GET") {
        if (!push) throw new MobileError(503, "Web Push is not configured on the Mac.");
        return send(response, 200, { publicKey: push.publicKey });
      }
      if (path === "/api/notifications/settings") {
        if (method === "GET") return send(response, 200, notificationsView(deviceId));
        if (method === "POST") {
          const body = await readDeviceBody(request, 2048);
          const settings = mobile.withDevice(deviceId, () => engagement.settings(deviceId, body));
          if (!settings) throw new MobileError(400, "Choose supported notification settings.");
          return send(response, 200, settings);
        }
      }
      // The owner tapped "Show my phone apps on my Mac": only names, kept per phone, replaced each time.
      if (path === "/api/phone-apps" && method === "POST") {
        const body = await readDeviceBody(request, 40_000);
        const names = Array.isArray(body.apps) && body.apps.length <= 300 && body.apps.every(name => typeof name === "string" && name.length >= 1 && name.length <= 60)
          ? [...new Set(body.apps)] : null;
        if (!names || Object.keys(body).length !== 1) throw new MobileError(400, "Send up to 300 app names.");
        mobile.withDevice(deviceId, () => {
          const saved = store.setting("phoneApps", {});
          store.saveSetting("phoneApps", { ...saved, [deviceId]: { names, at: new Date(now()).toISOString() } });
        });
        return send(response, 200, { count: names.length });
      }
      // The apps this phone shared, and which of them the owner attached as plugins. Only a shared name can be attached.
      const sharedApps = () => {
        const attached = store.setting("appPlugins", []).filter(item => item.device === "phone").map(item => item.name);
        return (store.setting("phoneApps", {})[deviceId]?.names ?? []).map(name => ({ name, attached: attached.includes(name), route: mcpFor(name) ? "service" : siteFor(name) ? "site" : "phone" }));
      };
      if (path === "/api/app-connections" && (method === "GET" || method === "POST")) {
        const [status, body] = await connectionsRoute({ method, input: method === "POST" ? await readBody(request, 4096) : {}, broker: connectionBroker, viewer: "phone", remote: oauthRemote });
        return send(response, status, body);
      }
      if (path === "/api/plugin-catalog" && (method === "GET" || method === "POST")) {
        // The phone lists the apps it shared. Mac apps are added from the Mac.
        const [status, body] = catalogRoute({ method, input: method === "POST" ? await readBody(request, 4096) : {}, store, phoneNames: store.setting("phoneApps", {})[deviceId]?.names ?? [] });
        return send(response, status, body);
      }
      if (path === "/api/phone-apps" && method === "GET") return send(response, 200, { apps: sharedApps() });
      if (path === "/api/phone-apps/attach" && method === "POST") {
        const body = await readDeviceBody(request, 512);
        if (Object.keys(body).length !== 2 || !["attach", "detach"].includes(body.op) || typeof body.name !== "string") throw new MobileError(400, "Choose an app to attach or detach.");
        if (body.op === "attach" && !sharedApps().some(app => app.name === body.name)) throw new MobileError(400, "Share your phone apps first, then choose one of them.");
        mobile.withDevice(deviceId, () => {
          const kept = store.setting("appPlugins", []).filter(item => !(item.device === "phone" && item.name === body.name));
          store.saveSetting("appPlugins", body.op === "attach" ? [...kept, { device: "phone", name: body.name }] : kept);
        });
        return send(response, 200, { apps: sharedApps() });
      }
      if (path === "/api/mac-listener") {
        if (!voice) throw new MobileError(503, "Hey Baby on the Mac is unavailable.");
        if (method === "GET") return send(response, 200, voice.listener.view());
        if (method === "POST") {
          const body = await readDeviceBody(request, 128);
          if (Object.keys(body).length !== 1 || typeof body.enabled !== "boolean") throw new MobileError(400, "Choose on or off.");
          return send(response, 200, mobile.withDevice(deviceId, () => voice.listener.save(body.enabled)));
        }
      }
      const agentReply = await withCurrentDevice(() => agentRoute({ registry: agents, method, path, request, readBody: readDeviceBody, phone: true,
        commit: work => mobile.withDevice(deviceId, work), fail: (status, message) => new MobileError(status, message) }));
      requireCurrentDevice();
      if (agentReply) return send(response, ...agentReply);
      if (path === "/api/plugins" && method === "GET") return send(response, 200, pluginsView(deviceId));
      // The phone signs in to nothing: this asks the Mac to. Nothing in the request names the account.
      const connect = /^\/api\/plugins\/([a-z0-9-]{1,40})\/connect$/.exec(path);
      if (connect && method === "POST") {
        await readDeviceBody(request, 256);
        const [, id] = connect;
        if (!pluginCatalog.some(item => item.id === id)) throw new MobileError(404, "Choose an app from Plugins.");
        if (pluginsView(deviceId).plugins.find(item => item.id === id).connected) throw new MobileError(409, "This app is already connected on your Mac.");
        const asked = offerDesk.waiting().has(id);
        const offer = mobile.withDevice(deviceId, () => offers.create({ pluginId: id, from: "phone" }));
        if (!offer) throw new MobileError(401, "Pair this device from the Mac.");
        if (!asked) onOffer(offer);
        return send(response, 202, { id, waiting: true });
      }
      if (path === "/api/connect-offers" && method === "GET") return send(response, 200, offerDesk.list("phone"));
      const offerAnswer = /^\/api\/connect-offers\/([a-f0-9-]{36})\/answer$/.exec(path);
      if (offerAnswer && method === "POST") {
        const { answer } = await readDeviceBody(request, 256);
        if (answer !== "yes" && answer !== "no") throw new MobileError(400, "Choose Yes or Not now.");
        const result = mobile.withDevice(deviceId, () => offerDesk.answer("phone", offerAnswer[1], answer));
        if (!result) throw new MobileError(404, "That question is no longer open.");
        return send(response, 200, result);
      }
      if (path === "/api/plugins/notifications" && method === "POST") {
        const body = await readDeviceBody(request, 512);
        const prefs = engagement.settings(deviceId);
        const allSources = ["slack", "calendar", "drive", "gmail", "github", "chat", "files", "system"];
        const current = Object.fromEntries(allSources.map(id => [id, prefs.sources === undefined || prefs.sources.includes(id)]));
        const next = allSources.includes(body.id) && typeof body.notify === "boolean" ? { ...current, [body.id]: body.notify } : null;
        if (!next) throw new MobileError(400, "Choose a plugin and turn notifications on or off.");
        const sources = allSources.filter(id => next[id]);
        const saved = mobile.withDevice(deviceId, () => engagement.settings(deviceId, { ...prefs, sources }));
        if (!saved) throw new MobileError(400, "Those notification settings could not be saved.");
        return send(response, 200, { id: body.id, notify: body.notify });
      }
      if ((path === "/api/notifications/subscribe" || path === "/api/notifications/refresh") && method === "POST") {
        const proposal = await readDeviceBody(request, 4096);
        const refreshFcm = path === "/api/notifications/refresh";
        if (refreshFcm && proposal?.kind !== "fcm") throw new MobileError(400, "A native Android subscription is required.");
        const adapter = proposal.kind === "fcm" ? androidPush : push;
        if (!adapter) throw new MobileError(503, proposal.kind === "fcm" ? "Android push is not configured on the Mac." : "Web Push is not configured on the Mac.");
        const subscription = adapter.validate(proposal);
        if (!subscription) throw new MobileError(400, "This push subscription is unsupported.");
        if (!mobile.withDevice(deviceId, () => engagement.subscription(deviceId, subscription, { refreshFcm }))) {
          throw new MobileError(409, refreshFcm ? "Native alerts for this device must be enabled in Settings." : "This subscription is assigned to another device.");
        }
        return send(response, 200, { subscribed: true });
      }
      if (path === "/api/notifications/unsubscribe" && method === "POST") {
        return send(response, 200, mobile.withDevice(deviceId, () => engagement.subscription(deviceId, null)));
      }
      const task = taskRoute.exec(path);
      if (task && mobile.ownsTask(deviceId, task[1])) {
        const [, id, action] = task;
        if (!mobile.slackReplyHandoffTaskVisible(deviceId, id, slackHandoffWriter)) throw new MobileError(404, "This Slack reply receipt is unavailable.");
        const scopedRead = mobile.slackReadTask(deviceId, id);
        const slackRead = scopedRead && visibleSlackRead(scopedRead);
        if (scopedRead && !slackRead) throw new MobileError(404, "This Slack history receipt is unavailable.");
        if (method === "GET" && action === "why") return send(response, 200, explainTask(store.detail(id), audit?.recent(500) ?? []));
        if (method === "GET" && !action) {
          const detail = store.detail(id);
          const approval = canReviewProvider(deviceId, detail.action) && worker.providerApproval?.(id);
          const approvedSlackReply = mobile.isSlackReplyHandoffTask(deviceId, id) && detail.action?.operation === "slack.reply" &&
            { userId: detail.action.userId, workspaceLabel: detail.action.workspaceLabel, channelId: detail.action.channelId,
              threadTs: detail.action.threadTs, text: detail.action.text };
          return send(response, 200, { ...taskView(detail, approval), ...(slackRead ? { slackRead } : {}), ...(approvedSlackReply ? { approvedSlackReply } : {}) });
        }
        if (method === "POST" && action === "provider-approval") {
          if (scopedRead) throw new MobileError(404, "This mobile action is unavailable.");
          const { reference, decision } = await readDeviceBody(request, 1024);
          if (!canReviewProvider(deviceId, store.detail(id)?.action) || !worker.chooseProviderApproval?.(id, reference, decision, deviceId)) {
            throw new MobileError(409, "This provider confirmation is no longer active.");
          }
          return send(response, 200, { ok: true });
        }
        if (method === "POST" && action === "agent-step") {
          const decision = agentDecision(await readDeviceBody(request, 512));
          if (!decision) throw new MobileError(400, "Approve or decline the step shown.");
          if (!store.decideAgentStep(id, decision.digest, decision.approve, deviceId)) throw new MobileError(409, "This step changed or expired. Refresh the task.");
          return send(response, 200, { ok: true });
        }
        if (method === "GET" && action === "file") {
          if (scopedRead) throw new MobileError(404, "File unavailable.");
          const file = store.detail(id)?.result?.artifacts?.find(item => item.name === url.searchParams.get("name"));
          if (!file) throw new MobileError(404, "File unavailable.");
          return sendFile(response, file.name, file.text);
        }
        if (method === "POST" && ["pause", "resume", "cancel"].includes(action)) {
          if (!store.transition(id, action, deviceId)) throw new MobileError(409, "The task state changed. Refresh the receipt.");
          if (action !== "resume") worker.abort(id);
          return send(response, 200, { changed: true });
        }
      }
      if (task && method === "GET") {
        const [, id, action] = task;
        if (!action) {
          const shared = mobileFiles.task(deviceId, id);
          if (shared) return send(response, 200, shared);
        }
        if (action === "file") {
          const file = mobileFiles.download(deviceId, id, url.searchParams.get("name"));
          if (file) return sendFile(response, file.name, file.content);
        }
      }
      return send(response, 404, { error: "This mobile action is unavailable." });
    } catch (error) {
      if (error instanceof DriveBlobRevisionError || error instanceof DriveMcpAccountError || error instanceof DriveTextUploadError || error instanceof DriveFileShareError) {
        return send(response, ["drive_revision_scope", "drive_upload_scope", "drive_share_scope"].includes(error.code) ? 400 : 409, { error: error.message });
      }
      if (error instanceof GitHubDraftReleaseError) return send(response, error.code === "github_release_scope" ? 400 : 409, { error: error.message });
      if (error instanceof MobileError || error instanceof BadRequest || error instanceof WorkspaceError || error instanceof ExternalActionError ||
          error instanceof PhoneFileTransferError || error instanceof AndroidNoteError) {
        return send(response, error.status ?? 400, { error: error.message });
      }
      return send(response, 500, { error: "The Mac could not complete this request." });
    }
  });
}
