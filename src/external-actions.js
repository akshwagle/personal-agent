import { createHash } from "node:crypto";
import { slackChannelId } from "./slack-connection.js";
import { safeText } from "./workspace.js";
import { createGmailMcpWriter, gmailMcpSendAction } from "./gmail-mcp-writer.js";
import { calendarMcpCreateAction, createCalendarMcpWriter } from "./calendar-mcp-writer.js";
import { driveLimitedFolderAction, driveLimitedFolderOperation, createDriveLimitedFolderWriter } from "./drive-limited-folder.js";
import { driveBlobRevisionOperation, DriveBlobRevisionError } from "./drive-blob-revision.js";
import { driveTextUploadOperation } from "./drive-text-upload.js";
import { driveFileShareOperation, DriveFileShareError } from "./drive-file-share.js";
import { createDriveTextUploadApproval } from "./drive-text-upload-approval.js";
import { githubPublicationOperation, GitHubPublicationError } from "./github-publication.js";
import { githubIssueCommentOperation, GitHubIssueCommentError } from "./github-issue-comment.js";
import { githubPrCommentOperation } from "./github-pr-comment.js";
import { githubDraftPrOperation, GitHubPrError } from "./github-pr-writer.js";
import { githubPrMergeOperation, GitHubPrMergeError } from "./github-pr-merge.js";
import { githubDraftReleaseOperation, GitHubDraftReleaseError } from "./github-draft-release.js";
import { githubRepositoryDescriptionOperation, GitHubRepositoryDescriptionError } from "./github-repository-description.js";
import { githubIssueActionType } from "./github-issue-approval.js";

export class ExternalActionError extends Error {
  constructor(message, { status = 400, code = "action_setup" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const actionOutcomeUnknown = "The external action may have reached the provider. Check its destination before starting a new task.";
export const providerReviewOperations = new Set(["gmail.send", "calendar.create", driveLimitedFolderOperation, driveBlobRevisionOperation,
  driveTextUploadOperation, driveFileShareOperation]);
export const providerDenialCodes = new Set(["gmail_mcp_denied", "gmail_mcp_policy", "calendar_mcp_denied", "calendar_mcp_policy",
  "drive_folder_denied", "drive_folder_policy", "drive_revision_denied", "drive_revision_policy", "drive_upload_denied", "drive_upload_policy",
  "drive_share_denied", "drive_share_policy", "github_release_denied", "github_description_denied"]);

export function calendarActionView({ operation, subject, ...visible }) {
  return visible;
}

export function gmailMessageView({ bindingId, actor, to, cc, bcc, subject, body, replyThreadId }) {
  return { bindingId, actor, to, cc, bcc, subject, body, ...(replyThreadId ? { replyThreadId } : {}) };
}

export function driveFolderView({ actor, parentId, name, acceptParentMetadataVisibility }) {
  return { actor, parentId, name, acceptParentMetadataVisibility };
}

export function driveFileShareResult(action, receipt, outcome = "shared") {
  if (receipt?.outcome !== outcome || receipt.fileId !== action.fileId || receipt.parentId !== action.parentId ||
      receipt.recipientEmail !== action.recipientEmail || !["user", "group"].includes(receipt.recipientType) || receipt.role !== "reader" ||
      typeof receipt.permissionId !== "string" || !/^[A-Za-z0-9_-]{1,255}$/.test(receipt.permissionId) ||
      ["anyoneWithLink", action.ownerPermissionId].includes(receipt.permissionId) ||
      receipt.contentSha256 !== action.contentSha256 || receipt.bytes !== action.bytes) throw new DriveFileShareError("drive_share_unknown");
  const { fileId, parentId, recipientEmail, recipientType, permissionId, role, contentSha256, bytes } = receipt;
  return { text: outcome === "observed" ? "Google Drive currently shows Viewer access for the approved address."
    : "Google Drive confirmed Viewer access for the approved address.", verified: true,
  receipt: { provider: "drive", operation: driveFileShareOperation, fileId, parentId, recipientEmail, recipientType, permissionId, role, contentSha256, bytes },
  checks: [{ name: "Drive returned the exact address and Viewer access on the reviewed file, and the reviewed text matched at readback", passed: true }] };
}

export function mobileActionAvailable(actions, bindingId, operation) {
  if (operation === githubDraftReleaseOperation) {
    const release = actions?.githubReleaseMobileStatus?.();
    return release?.status === "connected" && release.bindingId === bindingId;
  }
  if (operation === "calendar.create") {
    const calendar = actions?.calendarStatus?.();
    return calendar?.status === "connected" && calendar.bindingId === bindingId;
  }
  if (operation === "gmail.send") {
    const gmail = actions?.gmailStatus?.();
    return gmail?.status === "connected" && gmail.bindingId === bindingId;
  }
  if (operation === driveLimitedFolderOperation || operation === driveTextUploadOperation) {
    const drive = actions?.driveStatus?.();
    return drive?.status === "connected" && drive.bindingId === bindingId;
  }
  if (operation === driveBlobRevisionOperation) {
    const driveText = actions?.driveRevisionStatus?.();
    return driveText?.status === "connected" && driveText.bindingId === bindingId;
  }
  if (operation === driveFileShareOperation) {
    const driveShare = actions?.driveShareStatus?.();
    return driveShare?.status === "connected" && driveShare.bindingId === bindingId;
  }
  return actions?.destinations().some(item => item.bindingId === bindingId &&
    (operation === "slack.reply" || (operation === "slack.post" && item.channelPost === true) || (operation === "slack.dm" && item.dm === true))) === true;
}

export function externalActionScope(action) {
  return createHash("sha256").update(JSON.stringify(action)).digest("hex");
}

export function externalActionEffect({ bindingId, ...action }) {
  if (action.operation === githubPublicationOperation) {
    return externalActionScope({ operation: action.operation, repositoryId: action.scope.repositoryId, branch: action.scope.branch });
  }
  if (action.operation === githubDraftPrOperation) {
    const { operation, repositoryId, head, base } = action;
    return externalActionScope({ operation, repositoryId, head, base });
  }
  if (action.operation === githubDraftReleaseOperation) {
    const { operation, repositoryId, tag } = action;
    return externalActionScope({ operation, repositoryId, tag });
  }
  if (action.operation === githubRepositoryDescriptionOperation) {
    return externalActionScope({ operation: action.operation, repositoryId: action.repositoryId });
  }
  if ([githubIssueCommentOperation, githubPrCommentOperation].includes(action.operation)) {
    const { operation, repositoryId, issueId, pullRequestId, bodySha256 } = action;
    return externalActionScope({ operation, repositoryId, issueId, pullRequestId, bodySha256 });
  }
  if (action.operation === driveBlobRevisionOperation) {
    const { operation, subject, fileId, etag, contentSha256 } = action;
    return externalActionScope({ operation, subject, fileId, etag, contentSha256 });
  }
  if (action.operation === driveTextUploadOperation) {
    const { operation, subject, parentId, name } = action;
    return externalActionScope({ operation, subject, parentId, name });
  }
  if (action.operation === driveFileShareOperation) {
    const { operation, subject, fileId } = action;
    return externalActionScope({ operation, subject, fileId });
  }
  if (action.operation === "slack.reply") {
    const { operation, teamId, userId, channelId, threadTs, text } = action;
    return externalActionScope({ operation, teamId, userId, channelId, threadTs, text });
  }
  if (action.operation === "slack.post") {
    const { operation, teamId, userId, channelId, visibility, text } = action;
    return externalActionScope({ operation, teamId, userId, channelId, visibility, text });
  }
  if (action.operation === "slack.dm") {
    const { operation, teamId, userId, channelId, recipientId, text } = action;
    return externalActionScope({ operation, teamId, userId, channelId, recipientId, text });
  }
  return externalActionScope(action);
}

export function slackReplyResult(receipt) {
  return { text: "Slack confirmed the reply in the approved thread.", verified: true, receipt: { provider: "slack", ...receipt },
    checks: [{ name: "Workspace, channel, thread, and sender matched the approved reply", passed: true }] };
}

function slackPostResult(receipt, action) {
  const { channelId, timestamp, permalink } = receipt ?? {};
  if (channelId !== action.channelId || typeof timestamp !== "string" || !/^\d{10}\.\d{6}$/.test(timestamp) ||
      (permalink !== undefined && permalink !== `https://${action.workspaceLabel}/archives/${channelId}/p${timestamp.replace(".", "")}`)) {
    throw new ExternalActionError(actionOutcomeUnknown);
  }
  return { text: "Slack confirmed the post in the approved public channel.", verified: true,
    receipt: { provider: "slack", channelId, timestamp, ...(permalink ? { permalink } : {}) },
    checks: [{ name: "Workspace, public channel, sender, and exact text matched the approved post", passed: true }] };
}

function postChannel(link, account) {
  if (typeof link !== "string" || link.length > 240) return null;
  const url = link.trim();
  const archive = /^https:\/\/([a-z0-9-]+\.slack\.com)\/archives\/(C[A-Z0-9]{5,32})\/?$/.exec(url);
  const client = /^https:\/\/app\.slack\.com\/client\/(T[A-Z0-9]{5,32})\/(C[A-Z0-9]{5,32})\/?$/.exec(url);
  if (!((archive && archive[1] === account.workspaceLabel) || (client && client[1] === account.teamId))) return null;
  return slackChannelId(url, account);
}

function directConversation(link, account) {
  if (typeof link !== "string" || link.length > 240) return null;
  const exact = /^https:\/\/app\.slack\.com\/client\/(T[A-Z0-9]{5,32})\/(D[A-Z0-9]{5,32})\/?$/.exec(link.trim());
  return exact?.[1] === account.teamId ? exact[2] : null;
}

function slackDirectResult(receipt, action) {
  const { channelId, recipientId, timestamp, permalink } = receipt ?? {};
  if (channelId !== action.channelId || recipientId !== action.recipientId || typeof timestamp !== "string" || !/^\d{10}\.\d{6}$/.test(timestamp) ||
      (permalink !== undefined && permalink !== `https://${action.workspaceLabel}/archives/${channelId}/p${timestamp.replace(".", "")}`)) {
    throw new ExternalActionError(actionOutcomeUnknown);
  }
  return { text: "Slack confirmed the approved direct message.", verified: true,
    receipt: { provider: "slack", channelId, recipientId, timestamp, ...(permalink ? { permalink } : {}) },
    checks: [{ name: "Workspace, direct conversation, recipient, sender, and exact text matched", passed: true }] };
}

export function createExternalActions({ slackWriter, gmailAccount, calendarAccount, driveAccount, driveRevision, driveShare, githubPublication,
  githubIssue, githubDraftPr, githubMerge, githubRelease, githubDescription, fetcher = fetch } = {}) {
  const driveUpload = createDriveTextUploadApproval({ account: driveAccount, fetcher });
  const destinations = () => (slackWriter?.list() ?? []).map(({ bindingId, workspaceLabel, teamId, userId, channelPost, dm }) =>
    ({ bindingId, workspaceLabel, teamId, userId, ...(channelPost === true && typeof slackWriter.post === "function" ? { channelPost } : {}),
      ...(dm === true && typeof slackWriter.dm === "function" ? { dm } : {}) }));

  function gmailStatus() {
    return gmailAccount?.status() ?? { status: "gmail_mcp_setup" };
  }

  function calendarStatus() {
    const { status, bindingId, actor, calendarId } = calendarAccount?.status() ?? { status: "calendar_mcp_setup" };
    return status === "connected" ? { status, bindingId, actor, calendarId } : { status };
  }

  function driveStatus() {
    const { status, bindingId, actor, parentId, parentName } = driveAccount?.status() ?? { status: "drive_mcp_setup" };
    return status === "connected" ? { status, bindingId, actor, parentId, parentName } : { status };
  }

  async function startGmail(action, { signal, authorize, authorizeBinding, begin }) {
    if (!gmailAccount) throw new ExternalActionError("Link a Gmail send connection on the Mac before trying again.");
    const { readGrant } = await gmailAccount.prepareGrant(action.bindingId, { signal, authorize: authorizeBinding });
    return createGmailMcpWriter({ fetcher, readGrant }).start({ ...action, signal, authorize, begin });
  }

  async function startCalendar(action, { signal, authorize, authorizeBinding, begin }) {
    if (!calendarAccount) throw new ExternalActionError("Link the Calendar write connection on the Mac before trying again.");
    const { transport } = await calendarAccount.prepareTransport(action.bindingId, { signal, authorize: authorizeBinding });
    const { operation, ...input } = action;
    const reply = await createCalendarMcpWriter({ transport }).start(input, { signal, authorize, begin });
    return reply.prompt ? { prompt: reply.prompt, async confirm(decision) { return (await reply.confirm(decision)).receipt; } } : reply;
  }

  async function startDrive(action, { signal, authorize, authorizeBinding, begin }) {
    if (!driveAccount) throw new ExternalActionError("Link a Google Drive parent on the Mac before trying again.");
    const { transport } = await driveAccount.prepareTransport(action.bindingId, { signal, authorize: authorizeBinding });
    return createDriveLimitedFolderWriter({ transport }).start(action, { signal, authorize, begin });
  }

  function prepare(value) {
    if (value?.operation === githubRepositoryDescriptionOperation) {
      if (!githubDescription) throw new GitHubRepositoryDescriptionError("github_description_setup");
      const action = githubDescription.prepare(value);
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) }, preview: { summary: "Update reviewed GitHub repository description" } };
    }
    if (value?.operation === githubDraftReleaseOperation) {
      if (!githubRelease) throw new GitHubDraftReleaseError("github_release_setup");
      const action = githubRelease.prepare(value);
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) }, preview: { summary: "Create reviewed GitHub draft release" } };
    }
    if (value?.operation === githubPrMergeOperation) {
      if (!githubMerge) throw new GitHubPrMergeError("github_merge_setup");
      const action = githubMerge.prepare(value);
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) }, preview: { summary: "Verify reviewed GitHub pull request merge" } };
    }
    if (value?.operation === githubDraftPrOperation) {
      if (!githubDraftPr) throw new GitHubPrError("github_pr_setup");
      const action = githubDraftPr.prepare(value);
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) }, preview: { summary: "Create GitHub draft pull request" } };
    }
    if (value?.operation === githubPublicationOperation) {
      if (!githubPublication) throw new GitHubPublicationError("Link the GitHub App on the Mac before reviewing a branch.");
      const action = githubPublication.prepare(value);
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) }, preview: { summary: "Publish reviewed GitHub branch" } };
    }
    const issue = githubIssueActionType(value?.operation);
    if (issue) {
      if (!githubIssue) throw new issue.ErrorType(issue.code + "setup");
      const action = githubIssue.prepare(value);
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) }, preview: { summary: issue.title } };
    }
    if (value?.operation === driveLimitedFolderOperation) {
      const link = driveAccount?.status();
      if (link?.status !== "connected" || value.bindingId !== link.bindingId || value.actor !== link.actor || value.parentId !== link.parentId) {
        throw new ExternalActionError("Link or refresh Drive access and review the selected parent again.", { status: 409 });
      }
      const action = value.subject === undefined && driveLimitedFolderAction({ ...value, subject: link.subject });
      if (!action) throw new ExternalActionError("Approve the exact folder name and acknowledge its potential visibility.");
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) },
        preview: { summary: "Create a limited-access Google Drive folder", scope: "One empty folder with inherited access disabled",
          destination: `${link.parentName} (${action.parentId}) as ${action.actor}`, text: action.name, drive: driveFolderView(action),
          checks: ["People with access to the parent may see the new folder’s name and existence",
            "Drive verifies ownership, the approved name and parent, and limited contents access after creation"] } };
    }
    if (value?.operation === driveBlobRevisionOperation) {
      if (!driveRevision) throw new DriveBlobRevisionError("drive_revision_setup");
      const action = driveRevision.prepare(value);
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) }, preview: { summary: "Replace Google Drive text" } };
    }
    if (value?.operation === driveTextUploadOperation) {
      const action = driveUpload.prepare(value);
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) }, preview: { summary: "Create a Google Drive text file" } };
    }
    if (value?.operation === driveFileShareOperation) {
      if (!driveShare) throw new DriveFileShareError("drive_share_setup");
      const action = driveShare.prepare(value);
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) }, preview: { summary: "Share reviewed Google Drive file" } };
    }
    if (value?.operation === "calendar.create") {
      const { operation, ...fields } = value;
      const link = calendarAccount?.status();
      if (link?.status !== "connected" || fields.bindingId !== link.bindingId || fields.actor !== link.actor || fields.calendarId !== link.calendarId) {
        throw new ExternalActionError("Link or refresh Calendar write access and review the current calendar again.", { status: 409 });
      }
      const event = calendarMcpCreateAction({ ...fields, subject: link.subject });
      if (!event || !safeText(event.summary, 2_000)) {
        throw new ExternalActionError("Review the event title, dates, time zone, guests, reminders, and notification choice. Remove credentials from the title.");
      }
      const action = { operation, ...event };
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) },
        preview: { summary: "Create a Google Calendar event", scope: "One private event on the primary calendar", destination: event.calendarId,
          text: event.summary, calendar: calendarActionView(action), checks: ["Calendar, dates, guests, and reminders match the exact event"] } };
    }
    if (value?.operation === "gmail.send") {
      const email = gmailMcpSendAction(value);
      if (!email || !safeText(email.subject, 240) || !safeText(email.body, 12_000)) {
        throw new ExternalActionError("Review Gmail sender, recipients, subject, and plain text. Remove credentials from the message.");
      }
      const link = gmailStatus();
      if (link.status !== "connected" || email.bindingId !== link.bindingId || email.actor !== link.actor) {
        throw new ExternalActionError("Link or refresh your Gmail send connection and review the exact sender again.", { status: 409 });
      }
      const action = { operation: "gmail.send", ...email };
      return { action, grant: { kind: "external-action", scope: externalActionScope(action) },
        preview: { summary: email.replyThreadId ? "Reply in a Gmail thread" : "Send a Gmail message", scope: "One exact plain-text message",
          destination: email.actor, gmail: gmailMessageView(email), checks: ["Gmail confirms the send and returns message and thread IDs"] } };
    }
    const posting = value?.operation === "slack.post";
    const direct = value?.operation === "slack.dm";
    if (!posting && !direct && value?.operation !== "slack.reply") throw new ExternalActionError("Choose a supported external action.");
    const account = destinations().find(item => item.bindingId === value.bindingId);
    if (!account || (posting && account.channelPost !== true) || (direct && account.dm !== true)) {
      throw new ExternalActionError(direct ? "Link Slack direct-message access on the Mac and select the workspace again."
        : posting ? "Link Slack channel-post access on the Mac and select the workspace again."
        : "Link Slack reply access on the Mac and select the workspace again.", { status: 409 });
    }
    const { workspaceLabel, teamId, userId, bindingId } = account;
    let channelId, threadTs, recipientId;
    if (posting || direct) {
      if (value.userId !== userId) throw new ExternalActionError("The selected Slack sender changed. Review the current sender and approve again.", { status: 409 });
      channelId = direct ? directConversation(value.channelLink, account) : postChannel(value.channelLink, account);
      if (!channelId || value.threadLink !== undefined) throw new ExternalActionError(direct
        ? "Enter the app.slack.com link for an existing direct conversation in this workspace."
        : "Enter the full Slack public channel link from the selected workspace.");
      if (direct) {
        recipientId = value.recipientId;
        if (typeof recipientId !== "string" || !/^[UW][A-Z0-9]{5,32}$/.test(recipientId) || recipientId === userId) {
          throw new ExternalActionError("Enter the exact Slack member ID for the other person in this direct conversation.");
        }
      }
    } else {
      const link = value.threadLink;
      const match = typeof link === "string" && link.length <= 240 &&
        /^https:\/\/([a-z0-9-]+\.slack\.com)\/archives\/(C[A-Z0-9]{5,32})\/p(\d{10})(\d{6})\/?$/.exec(link.trim());
      if (!match || match[1] !== workspaceLabel || !slackChannelId(link, account)) {
        throw new ExternalActionError("Enter the parent Slack message link from the selected workspace.");
      }
      channelId = match[2];
      threadTs = `${match[3]}.${match[4]}`;
    }
    const text = value.text;
    if (typeof text !== "string" || !text.trim() || text.length > 3000 || !text.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
      throw new ExternalActionError("Enter a final message of 1 to 3,000 characters.");
    }
    if (!safeText(text, 12_000)) throw new ExternalActionError("Remove credentials and private key material from the message.");
    const action = { operation: value.operation, workspaceLabel, teamId, userId, bindingId, channelId,
      ...(direct ? { recipientId } : posting ? { visibility: "workspace-public" } : { threadTs }), text };
    return {
      action,
      grant: { kind: "external-action", scope: externalActionScope(action) },
      preview: {
        summary: direct ? "Send a Slack direct message" : posting ? "Post in a public Slack channel" : "Reply to a Slack thread",
        scope: direct ? `Existing conversation ${channelId} with member ${recipientId}`
          : posting ? `One top-level message in public channel ${channelId} of this workspace` : `Channel ${channelId}, parent message ${threadTs}`,
        destination: `${workspaceLabel} as ${userId}`,
        text,
        checks: direct ? ["One literal message in the approved existing direct conversation", "Slack verifies the account and recipient"]
          : posting ? ["One literal post in the approved public channel", "Slack verifies the author and post"]
          : ["One reply in the approved thread", "Slack verifies the author and reply"],
      },
    };
  }

  async function execute(action, { signal, authorize, authorizeSlackReply, begin, recordReceipt }) {
    if (action.operation === githubRepositoryDescriptionOperation) {
      if (!githubDescription) throw new GitHubRepositoryDescriptionError("github_description_setup");
      return githubDescription.execute(action, { signal, authorize, begin, recordReceipt });
    }
    if (action.operation === githubDraftReleaseOperation) {
      if (!githubRelease) throw new GitHubDraftReleaseError("github_release_setup");
      return githubRelease.execute(action, { signal, authorize, begin, recordReceipt });
    }
    if (action.operation === githubPrMergeOperation) {
      if (!githubMerge) throw new GitHubPrMergeError("github_merge_setup");
      return githubMerge.execute(action, { signal, authorize });
    }
    if (action.operation === githubDraftPrOperation) {
      if (!githubDraftPr) throw new GitHubPrError("github_pr_setup");
      return githubDraftPr.execute(action, { signal, authorize, begin, recordReceipt });
    }
    const issue = githubIssueActionType(action.operation);
    if (issue) {
      if (!githubIssue) throw new issue.ErrorType(issue.code + "setup");
      return githubIssue.execute(action, { signal, authorize, begin, recordReceipt });
    }
    if (action.operation === githubPublicationOperation) {
      if (!githubPublication) throw new GitHubPublicationError("Link the GitHub App on the Mac before publishing a branch.");
      return githubPublication.execute(action, { signal, authorize, begin, recordReceipt });
    }
    const posting = action.operation === "slack.post";
    const direct = action.operation === "slack.dm";
    const { workspaceLabel, bindingId, teamId, userId, channelId, threadTs, recipientId, text } = action;
    const linked = destinations().some(item => item.bindingId === bindingId && item.teamId === teamId &&
      item.workspaceLabel === workspaceLabel && item.userId === userId && (!posting || item.channelPost === true) && (!direct || item.dm === true));
    if ((!posting && !direct && action.operation !== "slack.reply") || !linked || (posting && (action.visibility !== "workspace-public" ||
        threadTs !== undefined || typeof slackWriter.post !== "function")) || (direct && (threadTs !== undefined || typeof slackWriter.dm !== "function"))) {
      throw new ExternalActionError("The approved Slack write connection changed. Review the current link and approve a new task.", { code: "action_connection_changed" });
    }
    if (!safeText(text, 12_000)) throw new ExternalActionError("Remove credentials and private key material and approve a new task.");
    const result = receipt => direct ? slackDirectResult(receipt, action) : posting ? slackPostResult(receipt, action) : slackReplyResult(receipt);
    const input = { workspaceLabel, bindingId, teamId, userId, channelId, text, signal, begin,
      recordPosted: receipt => recordReceipt?.(result(receipt)) };
    try {
      const receipt = direct ? await slackWriter.dm({ ...input, recipientId }) : posting ? await slackWriter.post(input) :
        await slackWriter.reply({ ...input, threadTs, ...(authorizeSlackReply ? { authorize: authorizeSlackReply } : {}) });
      return result(receipt);
    } catch {
      throw new ExternalActionError(direct ? "Slack could not verify this direct conversation and recipient. Check the exact link and the member ID."
        : posting ? "Slack could not verify the account or public channel. Check channel membership and the exact channel link."
        : "Slack could not verify the account or thread. Check the write connection and the parent message link.");
    }
  }

  return { destinations, gmailStatus, calendarStatus, driveStatus, prepare, execute, startGmail, startCalendar, startDrive,
    githubDescriptionStatus: () => githubDescription?.status() ?? { status: "setup" },
    reviewGitHubDescription(input, signal) {
      if (!githubDescription) throw new GitHubRepositoryDescriptionError("github_description_setup");
      return githubDescription.review(input, signal);
    },
    reconcileGitHubDescription(action, options) {
      if (!githubDescription) throw new GitHubRepositoryDescriptionError("github_description_setup");
      return githubDescription.reconcile(action, options);
    },
    githubReleaseStatus: () => githubRelease?.status() ?? { status: "setup" },
    githubReleaseMobileStatus: () => githubRelease?.mobileStatus?.() ?? { status: "setup" },
    reviewGitHubRelease(input, signal) {
      if (!githubRelease) throw new GitHubDraftReleaseError("github_release_setup");
      return githubRelease.review(input, signal);
    },
    reviewMobileGitHubRelease(input, options) {
      if (!githubRelease?.reviewMobile) throw new GitHubDraftReleaseError("github_release_setup");
      return githubRelease.reviewMobile(input, options);
    },
    githubMergeStatus: () => githubMerge?.status() ?? { status: "setup" },
    reviewGitHubMerge(input, signal) {
      if (!githubMerge) throw new GitHubPrMergeError("github_merge_setup");
      return githubMerge.review(input, signal);
    },
    githubDraftPrStatus: () => githubDraftPr?.status() ?? { status: "setup" },
    reviewGithubDraftPr(publicationTaskId, input, signal) {
      if (!githubDraftPr) throw new GitHubPrError("github_pr_setup");
      return githubDraftPr.review(publicationTaskId, input, signal);
    },
    reviewDriveUpload: driveUpload.review,
    prepareMobileDriveUpload(pin, deviceId) {
      return driveUpload.prepare(pin, deviceId);
    },
    startDriveUpload: driveUpload.start,
    driveShareStatus: () => driveShare?.status() ?? { status: "drive_mcp_setup" },
    reviewDriveShare(input, signal) {
      if (!driveShare) throw new DriveFileShareError("drive_share_setup");
      return driveShare.review(input, signal);
    },
    reviewMobileDriveShare(input, options) {
      if (!driveShare?.reviewMobile) throw new DriveFileShareError("drive_share_setup");
      return driveShare.reviewMobile(input, options);
    },
    startDriveShare(action, options) {
      if (!driveShare) throw new DriveFileShareError("drive_share_setup");
      return driveShare.start(action, options);
    },
    async reconcileDriveShare(action, options) {
      if (!driveShare) throw new DriveFileShareError("drive_share_setup");
      const { status, receipt } = await driveShare.reconcile(action, options);
      return status === "verified" ? { status, result: driveFileShareResult(action, receipt, "observed") } : { status: "unconfirmed" };
    },
    driveRevisionStatus: () => driveRevision?.status() ?? { status: "drive_mcp_setup" },
    reviewDriveRevision(input, signal, options) {
      if (!driveRevision) throw new DriveBlobRevisionError("drive_revision_setup");
      return driveRevision.review(input, signal, options);
    },
    prepareMobileDriveRevision(pin, deviceId) {
      if (!driveRevision) throw new DriveBlobRevisionError("drive_revision_setup");
      return driveRevision.prepare(pin, deviceId);
    },
    startDriveRevision(action, options) {
      if (!driveRevision) throw new DriveBlobRevisionError("drive_revision_setup");
      return driveRevision.start(action, options);
    },
    githubIssueStatus: () => githubIssue?.status() ?? { status: "setup" },
    githubIssueReview(input, signal, operation) {
      const type = githubIssueActionType(operation ?? githubIssueCommentOperation);
      if (!type) throw new GitHubIssueCommentError("github_comment_scope");
      if (!githubIssue) throw new type.ErrorType(type.code + "setup");
      return githubIssue.review(input, signal, operation);
    },
    githubStatus: () => githubPublication?.status() ?? { status: "setup" },
    githubReview(input, options) {
      if (!githubPublication) throw new GitHubPublicationError("Link the GitHub App on the Mac before reviewing a branch.");
      return githubPublication.review(input, options);
    },
    githubReconcile(action, options) {
      if (!githubPublication) throw new GitHubPublicationError("The saved GitHub connection is unavailable.");
      return githubPublication.reconcile(action, options);
    },
  };
}
