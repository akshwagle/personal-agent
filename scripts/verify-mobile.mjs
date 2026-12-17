import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, realpath, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { batchWriterCurrent } from "../src/action-batch.js";
import { createExternalActions } from "../src/external-actions.js";
import { createConnections } from "../src/connections.js";
import { calendarMcpWriteScope } from "../src/calendar-mcp-writer.js";
import { gmailSendScope } from "../src/gmail-writer.js";
import { driveLimitedFolderOperation, driveFolderMime } from "../src/drive-limited-folder.js";
import { driveBlobRevisionOperation } from "../src/drive-blob-revision.js";
import { createDriveRevisionApproval } from "../src/drive-revision-approval.js";
import { createDriveFileShareApproval } from "../src/drive-file-share-approval.js";
import { driveFileShareOperation } from "../src/drive-file-share.js";
import { driveTextUploadOperation } from "../src/drive-text-upload.js";
import { driveWriteScope } from "../src/drive-writer.js";
import { createGitHubDraftReleaseApproval } from "../src/github-draft-release-approval.js";
import { githubDraftReleaseOperation } from "../src/github-draft-release.js";
import { validateFcmSubscription } from "../src/fcm-push.js";
import { createDirectLink } from "../src/direct-link.js";
import { createLinkPairing } from "../src/link-pairing.js";
import { createMobileServer, mobilePagePolicy } from "../src/mobile-server.js";
import { createVoiceRoute } from "../src/voice-route.js";
import { createRelay } from "../src/relay.js";
import { createRelayLink } from "../src/relay-client.js";
import { createRelayPairing } from "../src/relay-pairing.js";
import { createAgentServer, directTask } from "../src/server.js";
import { createDashboardOwnerSession, issueDashboardOwnerTicket, readDashboardOwnerCredentials } from "../src/dashboard-owner-session.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";
import { workflowInput } from "../src/workspace.js";
import { startSignalDev } from "./signal-dev.mjs";
import { createAgentRegistry } from "../src/agents/registry.js";
import { startA2aFixture } from "../tests/fixtures/agents/a2a-agent.js";
import { startMcpFixture } from "../tests/fixtures/agents/mcp-server.js";

import { checkTooltip, checkView } from "./text-size-checks.mjs";
import { createFixtureConnect } from "../src/adapters/fixture-connect.js";
import { createBroker } from "../src/connection-broker.js";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.AGENT_PLAYWRIGHT || "playwright");
const [scenario, ...extraArgs] = process.argv.slice(2);
assert.ok(!extraArgs.length && [undefined, "android-notifications", "android-note", "github-draft-release", "drive-file-share", "always-on-host", "slack-exact-reply", "slack-reply-handoff", "slack-read", "mac-file-share", "convenience", "relay", "offline-first", "direct-link", "drawer", "plugins", "connect-offer", "conversation", "share", "search", "first-run", "text-size", "your-agents", "connect-screens"].includes(scenario),
  "Choose the full mobile suite or a named mobile scenario.");
const evidence = process.env.AGENT_GOAL_EVIDENCE ?? fileURLToPath(new URL("../.goal-evidence/", import.meta.url));
const dataDir = await realpath(await mkdtemp(join(tmpdir(), "personal-agent-mobile-browser-")));
const content = '{"mobile":true}\n';
const errors = [];
let relayOriginValue = null;
const habitAnswers = [];
let habitOpen = true;
const habitFixture = { status: () => ({ observing: true, suggestions: habitOpen ? [{ id: "weekly report@1", label: "Draft the weekly report", reason: "You asked this on 3 Mondays" }] : [] }),
  respond: (id, answer) => { habitAnswers.push([id, answer]); habitOpen = false; return { kept: true }; } };
let httpsServer;
let desktopServer;
let agentRegistry;
let desktopOwnerSession;
let store;
let browser;
let timeOffset = 0;
const now = () => Date.now() + timeOffset;
let workerHealthy = true;
let batteryLow = false;
let sleepStuck = false;
const weeklyStyle = "Use the headings Decisions and Next steps, in that order.";
const weeklyDraft = "# Decisions\nApproved the fixture recap.\n\n# Next steps\nCheck the next revision.\n";
const slackAccount = { bindingId: "a".repeat(48), teamId: "T123456", workspaceLabel: "fixture.slack.com", userId: "U123456", channelPost: true, dm: true };
const slackChannel = "https://fixture.slack.com/archives/C123456";
const slackThread = `${slackChannel}/p1733300000123456`;
const slackPermalink = `${slackChannel}/p1733300010123456`;
const slackDirectLink = `https://app.slack.com/client/${slackAccount.teamId}/D123456`;
const slackDirectPermalink = "https://fixture.slack.com/archives/D123456/p1733300010123456";
const slackRecipient = "W123456";
const unknownSlackBatchPost = "  Fixture Slack batch post with no provider confirmation. ";
const slackWrites = [];
const slackDirectWrites = [];
const calendarActor = "calendar-owner@example.invalid";
const calendarBinding = { bindingId: "b".repeat(48), actor: calendarActor, calendarId: calendarActor, subject: "calendar-fixture-subject" };
const calendarReceiptLink = "https://calendar.google.com/calendar/event?eid=fixtureevent";
const calendarCalls = [];
const gmailLink = { status: "connected", bindingId: "c".repeat(48), actor: "gmail-owner@example.invalid" };
const gmailSubject = "gmail-browser-fixture-subject";
const gmailState = "opaque-gmail-browser-fixture";
const gmailCalls = [];
const gmailReadBinding = { status: "connected", bindingId: "f".repeat(48), actor: gmailLink.actor, subject: gmailSubject };
const gmailReplyThread = "browser-fixture-reply-thread";
const gmailReplyReceipt = "browser-fixture-reply-message";
const gmailOtherThread = "browser-fixture-other-thread";
const gmailInbox = [
  { threadId: gmailOtherThread, from: "other-inbox@example.invalid", subject: "Unselected fixture thread", date: "2026-12-03T08:00:00Z" },
  { threadId: gmailReplyThread, from: "metadata-only@example.invalid", subject: "Original fixture thread", date: "2026-12-03T09:00:00Z" },
];
const readSlackWorkspace = { status: "connected", bindingId: "7".repeat(48), teamId: "T567890", workspaceLabel: "phone-fixture.slack.com", allChannels: true };
const readSlackChannel = "G567890";
const readSlackMessage = "Private message from the isolated Slack test";
const readSlackCalls = [];
const connections = createConnections({ slack: scenario === "slack-read" ? {
  list: () => [readSlackWorkspace],
  status: bindingId => bindingId === readSlackWorkspace.bindingId ? readSlackWorkspace : null,
  listChannels({ bindingId, cursor }) {
    assert.equal(bindingId, readSlackWorkspace.bindingId);
    return { bindingId, channels: cursor ? [{ id: readSlackChannel, name: "fixture-private", visibility: "private" }]
      : [{ id: "C567891", name: "fixture-public", visibility: "public" }], cursor: cursor ? null : "fixture-next-page" };
  },
  async read({ bindingId, teamId, channelId, timeMin, authorize }) {
    assert.equal(bindingId, readSlackWorkspace.bindingId);
    assert.equal(teamId, readSlackWorkspace.teamId);
    assert.equal(channelId, readSlackChannel);
    authorize();
    readSlackCalls.push(channelId);
    return { messages: [{ ts: `${Date.parse(timeMin) / 1000}.000000`, text: readSlackMessage }], truncated: false };
  },
} : undefined, google: {
  status: service => service === "gmail" ? gmailReadBinding : { status: "google_setup" },
  async read({ service, bindingId, includeThreadRefs, authorize }) {
    assert.equal(service, "gmail");
    assert.equal(bindingId, gmailReadBinding.bindingId);
    authorize();
    return { items: gmailInbox.map(({ threadId, ...message }) => ({ ...message, ...(includeThreadRefs ? { threadId } : {}) })), truncated: false };
  },
} });
const fixtureStoreOptions = { validateWorkflow: workflowInput,
  gmailReplyBindings: () => [gmailReadBinding, { ...gmailLink, subject: gmailSubject }],
  slackReplyHandoffWriterCurrent: (_bindingId, action) => batchWriterCurrent(actions, action) };
const driveLink = { status: "connected", bindingId: "d".repeat(48), actor: "drive-owner@example.invalid",
  subject: "private-drive-browser-subject", parentId: "phone-selected-parent", parentName: "Fixture Drive parent" };
const driveState = "opaque-drive-browser-fixture";
const driveFolderId = "verified-phone-folder";
const driveCalls = [];
const driveUploadState = "opaque-drive-phone-upload-state";
const driveUploadToken = "synthetic-drive-phone-upload-token";
const driveUploadOwner = "private-drive-phone-upload-permission";
const driveUploadId = "verified-phone-uploaded-file";
const driveUploadName = "Exact fixture phone upload.txt";
const driveUploadUnknownName = "Unconfirmed fixture phone upload.txt";
const driveUploadText = "\uFEFFExact private phone upload 🪶\n  <sample>Literal text</sample>\n";
const driveUploadCalls = [];
const driveUploadReads = [];
let driveUploadParentVersion = "fixture-private-parent-before";
let driveUploaded;
let driveUploadWrites = 0;
const driveAccount = {
  status: () => driveLink,
  async prepareGrant(bindingId, { authorize }) {
    assert.equal(bindingId, driveLink.bindingId);
    assert.equal(authorize(), true);
    return { readGrant(expected) {
      assert.equal(expected, bindingId);
      assert.equal(authorize(), true);
      return { ...driveLink, token: driveUploadToken, ownerPermissionId: driveUploadOwner, credentialVersion: bindingId,
        scope: driveWriteScope, standardTier: true, consumerAccount: true, parentAccess: "user-selected" };
    } };
  },
  async prepareTransport(bindingId, { authorize }) {
    assert.equal(bindingId, driveLink.bindingId);
    assert.ok(authorize());
    const base = { owner: driveLink.actor, mimeType: driveFolderMime, trashed: false, etag: "folder-verified" };
    const reply = structuredContent => ({ resultType: "complete", structuredContent });
    let folder;
    return { transport: {
      verify: () => ({ ...driveLink, scope: driveWriteScope, standardTier: true, consumerAccount: true,
        parentAccess: "user-selected", credentialVersion: "drive-browser-credential" }),
      call({ params }) {
        assert.ok(authorize());
        if (params.name === "get_file_metadata") {
          return reply(params.arguments.fileId === driveLink.parentId
            ? { ...base, id: driveLink.parentId, canAddChildren: true } : folder);
        }
        if (params.name === "get_file_permissions") {
          assert.equal(params.arguments.fileId, driveFolderId);
          return reply({ permissions: [{ id: "owner-fixture", type: "user", role: "owner", emailAddress: driveLink.actor }] });
        }
        assert.equal(params.name, "create_file");
        driveCalls.push(params);
        if (!params.inputResponses) return { resultType: "input_required", requestState: driveState, inputRequests: {
          approval_choice: { method: "elicitation/create", params: { mode: "form", message: driveState,
            requestedSchema: { type: "object", required: ["approval_choice"], properties: { approval_choice: {
              title: "Review Drive folder", type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"],
            } } } } },
        } };
        assert.equal(params.requestState, driveState);
        assert.equal(params.inputResponses.approval_choice.content.approval_choice, "ALLOW_ONCE");
        folder = { ...base, id: driveFolderId, parentId: params.arguments.parentId, title: params.arguments.title, inheritedPermissionsDisabled: true };
        return reply(folder);
      },
    } };
  },
};

async function driveUploadFetch(url, request) {
  assert.equal(String(url), "https://drivemcp.googleapis.com/mcp/v1");
  assert.equal(request.headers.Authorization, "Bearer " + driveUploadToken);
  const rpc = JSON.parse(request.body);
  const { params } = rpc;
  const args = params.arguments;
  const complete = structuredContent => ({ resultType: "complete", structuredContent });
  let result;
  switch (params.name) {
    case "get_file_metadata":
      assert.deepEqual(args, { fileId: args.fileId, includeRichMetadata: true, excludeContentSnippets: true });
      driveUploadReads.push([params.name, args.fileId]);
      if (args.fileId === driveLink.parentId) {
        result = complete({ id: driveLink.parentId, title: driveLink.parentName, owner: driveLink.actor, mimeType: driveFolderMime,
          etag: driveUploadParentVersion, visibility: "PRIVATE", trashed: false, inheritedPermissionsDisabled: true, capabilities: { canAddChildren: true } });
      } else {
        assert.equal(args.fileId, driveUploadId);
        assert.ok(driveUploaded);
        result = complete(driveUploaded);
      }
      break;
    case "get_file_permissions":
      assert.ok([driveLink.parentId, driveUploadId].includes(args.fileId));
      driveUploadReads.push([params.name, args.fileId]);
      result = complete({ permissions: [{ id: driveUploadOwner, type: "user", role: "owner", emailAddress: driveLink.actor }] });
      break;
    case "download_file_content":
      assert.equal(args.fileId, driveUploadId);
      driveUploadReads.push([params.name, args.fileId]);
      result = complete({ id: driveUploadId, title: driveUploaded.title, mimeType: driveUploaded.mimeType, content: Buffer.from(driveUploadText).toString("base64") });
      break;
    case "create_file": {
      const title = args.title;
      assert.ok([driveUploadName, driveUploadUnknownName].includes(title));
      assert.deepEqual(args, { title, contentMimeType: "text/plain", base64Content: Buffer.from(driveUploadText).toString("base64"),
        parentId: driveLink.parentId, disableConversionToGoogleType: true });
      driveUploadCalls.push(params);
      if (params.requestState === undefined) {
        result = { resultType: "input_required", requestState: driveUploadState, inputRequests: { approval_choice: {
          method: "elicitation/create", params: { mode: "form", message: driveUploadState, requestedSchema: { type: "object", required: ["approval_choice"],
            properties: { approval_choice: { type: "string", title: driveUploadState, enum: ["ALLOW_ONCE", "DENY_ONCE"] } } } },
        } } };
        break;
      }
      assert.equal(params.requestState, driveUploadState);
      assert.equal(params.inputResponses.approval_choice.content.approval_choice, "ALLOW_ONCE");
      driveUploadWrites++;
      if (title === driveUploadUnknownName) throw new Error("Fixture lost the Google upload response after the provider accepted it.");
      driveUploaded = { id: driveUploadId, title, owner: driveLink.actor, parentId: driveLink.parentId, mimeType: "text/plain", etag: "fixture-uploaded-version",
        fileSize: String(Buffer.byteLength(driveUploadText)), visibility: "PRIVATE", trashed: false };
      result = complete({ ...driveUploaded, visibility: undefined });
      break;
    }
    default: assert.fail("Unexpected Drive upload MCP tool");
  }
  return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
}
const driveTextLink = { status: "connected", bindingId: "e".repeat(48), actor: driveLink.actor, subject: "private-drive-text-subject",
  parentId: driveLink.parentId, fileId: "phone-selected-text-file", fileName: "Fixture plain text.txt" };
const driveTextBefore = "\uFEFFFixture old text 🪶\r\nSecond line.\n";
const driveTextAfter = "Fixture new text 🪶\n<em>Literal markup</em>\n";
const driveTextState = "opaque-drive-text-provider-state";
const driveTextToken = "synthetic-drive-phone-edit-token";
const driveTextOwner = "private-drive-text-permission";
const driveTextRevisionId = "verified-phone-text-revision";
const driveTextOldEtag = '"phone-text-etag/before"';
const driveTextMime = "text/plain";
const driveTextCalls = [];
const driveTextDownloads = [];
let driveTextCurrent = driveTextBefore;
let driveTextEtag = driveTextOldEtag;
let driveTextWrites = 0;
const hashText = content => createHash("sha256").update(content, "utf8").digest("hex");
const driveRevision = createDriveRevisionApproval({ now, account: {
  status: () => driveTextLink,
  async prepareGrant(bindingId, { authorize }) {
    assert.equal(bindingId, driveTextLink.bindingId);
    return { readGrant(id) {
      assert.equal(id, bindingId);
      assert.equal(authorize(), true);
      return { ...driveTextLink, mimeType: driveTextMime, token: driveTextToken, ownerPermissionId: driveTextOwner,
        fileAccess: "user-selected", scope: driveWriteScope, credentialVersion: "phone-text-credential", consumerAccount: true, standardTier: true };
    } };
  },
}, async fetcher(url, request) {
  assert.equal(url, "https://drivemcp.googleapis.com/mcp/v1");
  assert.equal(request.headers.Authorization, "Bearer " + driveTextToken);
  const rpc = JSON.parse(request.body);
  const { params } = rpc;
  const { fileId, fileName, actor, parentId } = driveTextLink;
  assert.equal(params.arguments.fileId, fileId);
  const complete = structuredContent => ({ resultType: "complete", structuredContent });
  let result;
  switch (params.name) {
    case "get_file_metadata":
      assert.equal(params.arguments.includeRichMetadata, true);
      result = complete({ id: fileId, title: fileName, owner: actor, parentId, mimeType: driveTextMime, etag: driveTextEtag,
        visibility: "PRIVATE", trashed: false, capabilities: { canEdit: true }, fileSize: String(Buffer.byteLength(driveTextCurrent)) });
      break;
    case "get_file_permissions":
      result = complete({ permissions: [{ id: driveTextOwner, type: "user", role: "owner", emailAddress: actor }] });
      break;
    case "download_file_content":
      driveTextDownloads.push(params.arguments.revisionId);
      result = complete({ id: fileId, title: fileName, mimeType: driveTextMime, content: Buffer.from(driveTextCurrent).toString("base64") });
      break;
    case "upload_file_revision":
      driveTextCalls.push(params);
      assert.deepEqual(params.arguments, { fileId, etag: driveTextOldEtag, contentMimeType: driveTextMime,
        base64Content: Buffer.from(driveTextAfter).toString("base64") });
      if (params.requestState === undefined) {
        result = { resultType: "input_required", requestState: driveTextState, inputRequests: { approval_choice: {
          method: "elicitation/create", params: { mode: "form", message: driveTextState,
            requestedSchema: { type: "object", required: ["approval_choice"], properties: { approval_choice: {
              type: "string", title: driveTextState, enum: ["ALLOW_ONCE", "DENY_ONCE"],
            } } } },
        } } };
        break;
      }
      assert.equal(params.requestState, driveTextState);
      assert.equal(params.inputResponses.approval_choice.content.approval_choice, "ALLOW_ONCE");
      driveTextWrites++;
      driveTextCurrent = Buffer.from(params.arguments.base64Content, "base64").toString("utf8");
      driveTextEtag = '"phone-text-etag/after"';
      result = complete({ id: driveTextRevisionId, mimeType: driveTextMime, fileEtag: driveTextEtag });
      break;
    default: assert.fail("Unexpected Drive text MCP tool");
  }
  return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
} });
const driveShareLink = { status: "connected", bindingId: "9".repeat(48), actor: driveLink.actor, subject: "private-phone-share-subject",
  parentId: "phone-share-parent", fileId: "phone-share-file", fileName: "Fixture viewer notes <literal>.txt" };
const driveShareContent = "\ufeffPrivate phone sharing fixture 🪶\r\n";
const driveShareToken = "synthetic-drive-phone-share-token";
const driveShareState = "opaque-phone-share-state";
const driveShareVersion = "private-phone-share-credential";
const driveShareRecipient = "reviewed-fixture-viewer@example.invalid";
const driveShareLostRecipient = "unconfirmed-fixture-viewer@example.invalid";
const driveSharePermissionId = "phone-fixture-viewer-permission";
const driveShareOwner = { id: "private-phone-sharing-owner", type: "user", role: "owner", emailAddress: driveShareLink.actor };
const driveShareCalls = [];
let driveSharePermissions = [driveShareOwner];
let driveShareEtag = '"private-phone-share-initial-etag"';
const driveShare = createDriveFileShareApproval({ now, account: {
  status: () => driveShareLink,
  async prepareGrant(bindingId, { authorize }) {
    assert.equal(bindingId, driveShareLink.bindingId);
    return { readGrant(id) {
      assert.equal(id, bindingId);
      assert.equal(authorize(), true);
      return { ...driveShareLink, mimeType: "text/plain", token: driveShareToken, ownerPermissionId: driveShareOwner.id,
        scope: driveWriteScope, credentialVersion: driveShareVersion, consumerAccount: true, standardTier: true, parentAccess: "user-selected" };
    } };
  },
}, async fetcher(url, request) {
  assert.equal(url, "https://drivemcp.googleapis.com/mcp/v1");
  assert.equal(request.redirect, "error");
  assert.equal(request.headers.Authorization, `Bearer ${driveShareToken}`);
  const { id, method, params } = JSON.parse(request.body);
  const { fileId, fileName, actor, parentId } = driveShareLink;
  assert.equal(method, "tools/call");
  assert.equal(params.arguments.fileId, fileId);
  driveShareCalls.push(params);
  const complete = structuredContent => ({ resultType: "complete", structuredContent });
  const mimeType = "text/plain";
  let result;
  switch (params.name) {
    case "get_file_metadata":
      result = complete({ id: fileId, title: fileName, owner: actor, parentId, mimeType, etag: driveShareEtag, visibility: "PRIVATE", trashed: false,
        fileSize: String(Buffer.byteLength(driveShareContent)) });
      break;
    case "get_file_permissions":
      result = complete({ permissions: driveSharePermissions });
      break;
    case "download_file_content":
      result = complete({ id: fileId, title: fileName, mimeType, content: Buffer.from(driveShareContent).toString("base64") });
      break;
    case "share_file": {
      const { emailAddress } = params.arguments;
      assert.ok([driveShareRecipient, driveShareLostRecipient].includes(emailAddress));
      assert.deepEqual(params.arguments, { fileId, emailAddress, role: "reader" });
      if (params.requestState === undefined) {
        result = { resultType: "input_required", requestState: driveShareState, inputRequests: { approval_choice: {
          method: "elicitation/create", params: { mode: "form", message: driveShareState, requestedSchema: { type: "object", required: ["approval_choice"],
            properties: { approval_choice: { type: "string", title: "Confirm viewer", enum: ["ALLOW_ONCE", "DENY_ONCE"] } } } },
        } } };
        break;
      }
      assert.equal(params.requestState, driveShareState);
      assert.deepEqual(params.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
      driveSharePermissions = [driveShareOwner, { id: driveSharePermissionId, type: "group", role: "reader", emailAddress }];
      driveShareEtag = '"private-phone-share-after-etag"';
      if (emailAddress === driveShareLostRecipient) throw new Error("Fixture lost the Google sharing reply after accepting access.");
      result = complete({});
      break;
    }
    default: assert.fail(`Unexpected Drive viewer MCP tool ${params.name}`);
  }
  return Response.json({ jsonrpc: "2.0", id, result });
} });
const gmailAccount = {
  status: () => gmailLink,
  async prepareGrant(bindingId, { authorize }) {
    assert.equal(bindingId, gmailLink.bindingId);
    assert.ok(authorize());
    return { readGrant: () => ({ kind: "gmail-mcp-send", bindingId, actor: gmailLink.actor, subject: gmailSubject, token: "fixture-only-token-value",
      scope: gmailSendScope, standardTier: true }) };
  },
};
async function gmailFetch(url, request) {
  if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo") {
    return Response.json({ sub: gmailSubject, email: gmailLink.actor, email_verified: true });
  }
  assert.equal(String(url), "https://gmailmcp.googleapis.com/mcp/v1");
  const rpc = JSON.parse(request.body);
  const { params } = rpc;
  gmailCalls.push(params);
  const result = params.requestState === undefined ? { resultType: "input_required", requestState: gmailState, inputRequests: { approval_choice: {
    method: "elicitation/create", params: { mode: "form", message: `Provider text ${gmailState}`, requestedSchema: { type: "object",
      required: ["approval_choice"], properties: { approval_choice: { title: `Provider question ${gmailState}`, type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } } } },
  } } } : { resultType: "complete", structuredContent: params.arguments.replyThreadId ? { id: gmailReplyReceipt, threadId: gmailReplyThread }
    : { id: "browser-fixture-message", threadId: "browser-fixture-thread" } };
  return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
}
const calendarAccount = {
  status: () => ({ ...calendarBinding, status: "connected" }),
  async prepareTransport(bindingId, { authorize }) {
    assert.equal(bindingId, calendarBinding.bindingId);
    assert.equal(authorize(), true);
    return { transport: {
      verify: () => ({ ...calendarBinding, scope: calendarMcpWriteScope, primary: true, accessRole: "owner", standardTier: true,
        credentialVersion: "calendar-fixture-credential" }),
      call({ params }) {
        calendarCalls.push(params);
        if (!params.inputResponses) return { resultType: "input_required", requestState: "opaque-calendar-fixture", inputRequests: {
          approval_choice: { method: "elicitation/create", params: { mode: "form", message: "Check the exact event and guest list.",
            requestedSchema: { type: "object", required: ["approval_choice"], properties: {
              approval_choice: { title: "Allow Calendar event creation?", type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] },
            } } } },
        } };
        const event = params.arguments;
        return { resultType: "complete", structuredContent: {
          id: "fixture-event", htmlLink: calendarReceiptLink, summary: event.summary, visibility: event.visibility,
          creator: { email: event.calendarId }, organizer: { email: event.calendarId, self: true }, attendees: event.attendees,
          start: { date: event.startTime.slice(0, 10), timeZone: event.timeZone }, end: { date: event.endTime.slice(0, 10), timeZone: event.timeZone },
          overrideReminders: event.overrideReminders, useDefaultReminders: event.useDefaultReminders, guestPermissions: event.guestPermissions,
        } };
      },
    } };
  },
};
const releaseScope = Object.freeze({ kind: "github-app-draft-release", owner: "fixture-owner", repo: "fixture-mobile-release",
  repositoryId: 721, visibility: "private", bindingId: "7".repeat(48), appId: 731, appSlug: "fixture-release-app", installationId: 22,
  accountId: 123, accountType: "Organization" });
const releaseActor = { type: "github-app", appId: releaseScope.appId, appSlug: releaseScope.appSlug, installationId: releaseScope.installationId };
const releaseTag = "v1.2.3";
const pendingReleaseTag = "v1.2.4";
const releaseTagSha = "1".repeat(40);
const releaseCommitSha = "2".repeat(40);
const releaseId = 8392;
const releaseToken = "ghs_fixture-mobile-draft-release-token";
const releaseProviderOrigin = "https://api.github.com";
const releaseRepoPath = `/repos/${releaseScope.owner}/${releaseScope.repo}`;
const releaseProviderPath = `${releaseRepoPath}/releases/${releaseId}`;
const releaseBot = { id: 1092, type: "Bot", login: releaseScope.appSlug + "[bot]" };
const releaseWrites = [];
const releaseReads = [];
let savedDraftRelease;
const githubRelease = createGitHubDraftReleaseApproval({
  now,
  account: {
    status: () => ({ status: "connected", ...releaseScope }),
    async mintRead(bindingId, options) { return releaseCredential(bindingId, options, "read"); },
    async mint(bindingId, options) { return releaseCredential(bindingId, options, "write"); },
  },
  async fetcher(url, request) {
    assert.equal(url.origin, releaseProviderOrigin);
    assert.equal(url.search, "");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.Authorization, "Bearer " + releaseToken);
    assert.equal(request.headers["X-GitHub-Api-Version"], "2026-03-10");
    const { pathname } = url;
    if (request.method === "POST") {
      assert.equal(pathname, releaseRepoPath + "/releases");
      assert.equal(releaseWrites.length, 0, "This fixture approves only one release.");
      const payload = JSON.parse(request.body);
      releaseWrites.push(payload);
      savedDraftRelease = { id: releaseId, url: releaseProviderOrigin + releaseProviderPath, tag_name: payload.tag_name, name: payload.name,
        body: payload.body, draft: payload.draft, prerelease: payload.prerelease, published_at: null, assets: [], author: releaseBot };
      return Response.json(savedDraftRelease, { status: 201 });
    }
    assert.equal(request.method, "GET");
    releaseReads.push(pathname);
    if (pathname === releaseRepoPath) return Response.json({ id: releaseScope.repositoryId, full_name: `${releaseScope.owner}/${releaseScope.repo}`,
      owner: { id: releaseScope.accountId, login: releaseScope.owner }, visibility: releaseScope.visibility, archived: false, disabled: false });
    if (pathname === `/users/${releaseScope.appSlug}%5Bbot%5D`) return Response.json(releaseBot);
    if (pathname === `${releaseRepoPath}/git/ref/tags/${releaseTag}`) {
      return Response.json({ ref: `refs/tags/${releaseTag}`, object: { type: "tag", sha: releaseTagSha } });
    }
    if (pathname === `${releaseRepoPath}/git/ref/tags/${pendingReleaseTag}`) {
      return Response.json({ ref: `refs/tags/${pendingReleaseTag}`, object: { type: "commit", sha: releaseCommitSha } });
    }
    if (pathname === `${releaseRepoPath}/git/tags/${releaseTagSha}`) {
      return Response.json({ sha: releaseTagSha, tag: releaseTag, object: { type: "commit", sha: releaseCommitSha } });
    }
    if (pathname === `${releaseRepoPath}/git/commits/${releaseCommitSha}`) return Response.json({ sha: releaseCommitSha });
    assert.equal(pathname, releaseProviderPath);
    assert.ok(savedDraftRelease, "Read back the draft after the single provider dispatch.");
    return Response.json(savedDraftRelease);
  },
});

function releaseCredential(bindingId, { signal, authorize }, contents) {
  assert.equal(bindingId, releaseScope.bindingId);
  assert.ok(!signal?.aborted);
  assert.equal(authorize(releaseScope), true);
  return { scope: releaseScope, actor: releaseActor, permissions: { contents, metadata: "read" }, token: releaseToken,
    expiresAt: now() + 60_000, isCurrent: () => authorize(releaseScope) === true };
}

const actions = createExternalActions({ calendarAccount, gmailAccount, driveAccount, driveRevision, driveShare, githubRelease, fetcher(url, request) {
  return String(url) === "https://drivemcp.googleapis.com/mcp/v1" ? driveUploadFetch(url, request) : gmailFetch(url, request);
}, slackWriter: {
  list: () => [slackAccount],
  async post({ channelId, text, begin }) {
    assert.ok(begin());
    slackWrites.push(text);
    if (text === "Fixture unconfirmed Slack post" || text === unknownSlackBatchPost) throw new Error("Fixture lost the Slack response after dispatch");
    return { channelId, timestamp: "1733300010.123456", permalink: slackPermalink };
  },
  async reply({ channelId, threadTs, text, begin }) {
    assert.ok(begin());
    slackWrites.push(text);
    return { channelId, timestamp: "1733300010.123456", permalink: `${slackPermalink}?thread_ts=${threadTs}&cid=${channelId}` };
  },
  async dm({ channelId, recipientId, text, begin }) {
    assert.equal(channelId, "D123456");
    assert.equal(recipientId, slackRecipient);
    assert.ok(begin());
    slackDirectWrites.push(text);
    return { channelId, recipientId, timestamp: "1733300010.123456", permalink: slackDirectPermalink };
  },
} });

// The typed-form fixtures keep the manual task picker: automatic understanding off and More options open.
function manualPhoneDefaults() {
  try { localStorage.setItem("personal-agent.mobile.auto", "false"); } catch { /* Storage can be unavailable. */ }
  document.addEventListener("DOMContentLoaded", () => {
    const options = document.getElementById("command-options");
    if (options) options.open = true;
  });
}

function openMacComposerOptions() {
  document.addEventListener("DOMContentLoaded", () => {
    document.documentElement.dataset.layout = "all";
    const options = document.getElementById("composer-options");
    if (options) options.open = true;
  });
}

const greetingName = /^Good (morning|afternoon|evening)$/;

// Every screen is reached through the side drawer.
async function openFromMenu(page, name) {
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("dialog", { name: "Menu" }).getByRole("link", { name, exact: true }).click();
}

// The Mac's window is wide, so its drawer is a sidebar that is always there.
async function openOnMac(page, name) {
  await page.getByRole("navigation", { name: "Dashboard sections" }).getByRole("link", { name, exact: true }).click();
}

async function pair(context, name, origin, { auto = false } = {}) {
  if (!auto) await context.addInitScript(manualPhoneDefaults);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  const { code } = store.mobile.createPairing();
  await page.goto(origin);
  await page.locator("#pair-code").fill(code);
  await page.locator("#device-name").fill(name);
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/pair") && response.status() === 201),
    page.getByRole("button", { name: "Pair device" }).click(),
  ]);
  await page.getByRole("heading", { name: greetingName }).waitFor();
  return page;
}

async function api(page, path, body) {
  return page.evaluate(async ({ path, body }) => {
    const { token } = JSON.parse(localStorage.getItem("personal-agent.mobile.device"));
    const headers = { Authorization: "Bearer " + token };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(path, body === undefined ? { headers } : { headers, method: "POST", body: JSON.stringify(body) });
    const data = await response.json();
    return { status: response.status, data };
  }, { path, body });
}

async function signInMac(page, url) {
  const origin = `http://127.0.0.1:${desktopServer.address().port}`;
  const target = new URL(url);
  assert.equal(target.origin, origin, "The owner ticket is only for the fixture Mac dashboard.");
  const credentials = readDashboardOwnerCredentials({ dataDir });
  const ticket = issueDashboardOwnerTicket({ credentials, audience: "browser", origin });
  await page.addInitScript(openMacComposerOptions);
  await page.goto(target.href);
  await page.locator("#owner-ticket").fill(JSON.stringify(ticket));
  const [exchange] = await Promise.all([
    page.waitForResponse(response => response.url() === origin + "/api/owner/session" && response.request().method() === "POST"),
    page.locator("#owner-submit").click(),
  ]);
  assert.equal(exchange.status(), 200, "The fixture Mac dashboard accepted its one-time owner ticket.");
  await page.locator("#dashboard-layout").waitFor({ state: "visible" });
}

async function macTask(page, body) {
  const origin = `http://127.0.0.1:${desktopServer.address().port}`;
  assert.equal(new URL(page.url()).origin, origin);
  return page.evaluate(async ({ expectedOrigin, body }) => {
    if (location.origin !== expectedOrigin) throw new Error("The fixture Mac page changed origin.");
    const session = JSON.parse(sessionStorage.getItem("personal-agent.owner-session.v1"));
    if (!/^[a-f0-9]{64}$/.test(session?.token ?? "") || !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= Date.now()) {
      throw new Error("The fixture Mac owner session is unavailable.");
    }
    const response = await fetch("/api/tasks", { method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
      headers: { Authorization: "Bearer " + session.token, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }, { expectedOrigin: origin, body });
}

async function checkWidth(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "mobile screen has no horizontal scrolling");
}

let connectionBroker;
async function launchGateway(worker, androidPush) {
  const keyPath = join(dataDir, "fixture-key.pem");
  const certPath = join(dataDir, "fixture-cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  let handleRequest;
  httpsServer = createServer({ key, cert }, (request, response) => handleRequest(request, response));
  await new Promise((resolve, reject) => {
    httpsServer.once("error", reject);
    httpsServer.listen(0, "127.0.0.1", resolve);
  });
  const { port } = httpsServer.address();
  const origin = "https://127.0.0.1:" + port;
  [handleRequest] = createMobileServer({ store, worker, port, origin, now, actions, connections, androidPush, relayOrigin: () => relayOriginValue, suggestions: scenario === "relay" ? habitFixture : undefined, workerAvailable: () => workerHealthy, batteryLow: () => batteryLow, sleepStuck: () => sleepStuck, voice: createVoiceRoute({ store, secrets: { get: async () => null } }), agents: agentRegistry, connectionBroker: scenario === "connect-screens" ? connectionBroker = createBroker({ store: store.connectionRecords, device: "mac", adapters: [createFixtureConnect({ map: { "fixture ready": "ready", "fixture ask": "ask", "fixture ask two": "ask", "fixture permission": "permission", "fixture refused": "refused", "fixture failed": "failed" } })] }) : undefined }).listeners("request");
  const spki = createPublicKey(cert).export({ format: "der", type: "spki" });
  const fixtureCert = createHash("sha256").update(spki).digest("base64");
  return { origin, fixtureCert };
}

async function launchDesktop(worker) {
  if (desktopServer) return `http://127.0.0.1:${desktopServer.address().port}`;
  desktopOwnerSession = createDashboardOwnerSession({ dataDir });
  desktopServer = createAgentServer({ store, worker, token: "isolated-browser-fixture", dataDir, actions, connections, ownerSession: desktopOwnerSession, agents: agentRegistry });
  desktopServer.listen(0, "127.0.0.1");
  await once(desktopServer, "listening");
  return `http://127.0.0.1:${desktopServer.address().port}`;
}

async function verifyAlwaysOnHost(worker, origin, emulation) {
  const laptopData = join(dataDir, "laptop");
  await mkdir(laptopData, { mode: 0o700 });
  const filename = "always-on-check.json";
  const laptopBytes = '{"laptopOnly":true}\n';
  await writeFile(join(laptopData, filename), laptopBytes, { mode: 0o600 });
  const laptop = createStore(join(laptopData, "tasks.sqlite"));
  const laptopWorker = createWorker(laptop, () => assert.fail("The laptop worker must stay idle."), { dataDir: laptopData });
  const laptopOwnerSession = createDashboardOwnerSession({ dataDir: laptopData });
  const laptopServer = createAgentServer({ store: laptop, worker: laptopWorker, token: "isolated-laptop-fixture", dataDir: laptopData, ownerSession: laptopOwnerSession });
  let laptopOrigin;
  try {
    laptopServer.listen(0, "127.0.0.1");
    await once(laptopServer, "listening");
    laptopOrigin = `http://127.0.0.1:${laptopServer.address().port}`;
    const response = await fetch(laptopOrigin);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  } finally {
    laptopOwnerSession.close();
    laptopWorker.shutdown();
    if (laptopServer.listening) {
      const closed = once(laptopServer, "close");
      laptopServer.close();
      laptopServer.closeAllConnections();
      await closed;
    }
    laptop.close();
  }
  await assert.rejects(fetch(laptopOrigin, { signal: AbortSignal.timeout(3000) }), TypeError);

  const phone = await browser.newContext(emulation);
  try {
    const page = await pair(phone, "Always-on host fixture phone", origin);
    assert.equal((await api(page, "/api/access")).status, 404, "The mobile listener cannot serve the desktop controls.");
    assert.equal((await api(page, "/tasks", {})).status, 404, "The mobile listener cannot serve the ReelMind receiver.");
    assert.equal((await api(page, "/api/commands/preview", { requestId: randomUUID(), prompt: "Open a laptop window", mode: "native", runner: "local" })).status, 400);
    assert.equal(store.list().tasks.length, 0);

    await page.locator("#mode").selectOption("file");
    assert.equal(await page.locator('#runner option:checked').textContent(), "On the agent host");
    await page.locator("#prompt").fill("Verify work on the always-on host");
    await page.locator("#file-path").fill(filename);
    await page.locator("#file-content").fill(content);
    await page.locator("#file-check").selectOption("json");
    await page.getByRole("button", { name: "Review command" }).click();
    await page.locator("#review-title").waitFor();
    assert.match(await page.locator("#review").innerText(), /Isolated task workspace on the agent host/);
    let approvedRequest;
    let taskId;
    await page.route("**/api/commands/approve", async route => {
      approvedRequest = route.request().postDataJSON();
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      ({ taskId } = await response.json());
      await route.abort("failed");
    }, { times: 1 });
    await page.getByRole("button", { name: "Approve and run" }).click();
    await page.locator("#command-error").filter({ hasText: "Your Mac did not respond" }).waitFor();
    await page.reload();
    await page.getByRole("button", { name: "Recover receipt" }).click();
    await page.locator("#receipt-message").filter({ hasText: "Recovered the existing task." }).waitFor();
    assert.equal(await page.locator("#receipt-link").getAttribute("href"), "/?task=" + taskId);
    assert.deepEqual(await api(page, "/api/commands/approve", approvedRequest), { status: 200, data: { taskId, created: false } });
    await worker.tick();
    await page.getByRole("link", { name: "View task" }).click();
    await page.locator('#task-state[data-state="completed"]').waitFor();
    const { status, data: task } = await api(page, "/api/tasks/" + taskId);
    assert.equal(status, 200);
    assert.equal(task.id, taskId);
    assert.equal(task.result.verified, true);
    assert.deepEqual(task.result.files, [filename]);
    assert.deepEqual(store.list().tasks.map(row => row.id), [taskId]);
    assert.equal(await readFile(join(dataDir, "workspaces", taskId, filename), "utf8"), content);
    assert.equal(await readFile(join(laptopData, filename), "utf8"), laptopBytes);
    const laptopDb = new DatabaseSync(join(laptopData, "tasks.sqlite"), { readOnly: true });
    try { assert.equal(laptopDb.prepare("SELECT count(*) AS total FROM tasks").get().total, 0); }
    finally { laptopDb.close(); }
    assert.deepEqual(errors, [], "no browser application errors");
  } finally {
    await phone.close();
  }

  const id = "always-on-host-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs always-on-host", observations: {
      "laptop-offline": "Started and then shut down the laptop simulation's separate worker and dashboard listener before pairing. Its listener stayed unavailable and its database remained empty.",
      "host-task": "The Android-sized Chromium session paired over HTTPS and the host worker saved and verified the approved JSON bytes in its own workspace.",
      receipt: "Dropping the HTTPS approval response and replaying the exact approved request recovered one task and its checked receipt.",
      "scope-isolation": "The mobile route denied desktop and ReelMind endpoints and the laptop-native command. The laptop-only file remained untouched. Both isolated workers used this test machine, so the fixture does not verify a physical shutdown, a remote tunnel or a separate host's availability.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS always-on-host-browser [fixture]");
}

async function verifyConvenience(worker, origin, emulation) {
  const phone = await browser.newContext(emulation);
  let fileTask;
  let voiceTask;
  try {
    const page = await pair(phone, "Convenience fixture phone", origin, { auto: true });
    assert.equal(await page.locator("#command-options").evaluate(details => details.open), false, "More options starts collapsed");
    assert.equal(await page.locator("#mode").isVisible(), false, "the task type picker is tucked away");
    assert.equal(await page.locator("#auto-understand").isChecked(), true, "automatic understanding is the default");
    await page.setViewportSize({ width: 360, height: 740 });
    await checkWidth(page);

    const before = store.list().tasks.length;
    await page.locator("#prompt").fill("make a file convenience.txt saying hello phone");
    const [understood] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/commands/understand") && response.request().method() === "POST"),
      page.getByRole("button", { name: "Send", exact: true }).click(),
    ]);
    assert.equal(understood.status(), 200);
    const { intent } = await understood.json();
    assert.equal(intent.kind, "file");
    assert.equal(intent.safe, true);
    await page.locator("#receipt-message").filter({ hasText: "Your Mac saved the command." }).waitFor();
    assert.equal(await page.locator("#mode").inputValue(), "chat", "the form returns to automatic mode after the receipt");
    const fileTaskId = new URL(await page.locator("#receipt-link").getAttribute("href"), origin).searchParams.get("task");
    assert.equal(store.list().tasks.length, before + 1, "one automatic task");
    await worker.tick();
    ({ data: fileTask } = await api(page, "/api/tasks/" + fileTaskId));
    assert.equal(fileTask.state, "completed");
    assert.equal(fileTask.result.verified, true);
    assert.deepEqual(fileTask.result.files, ["convenience.txt"]);
    assert.match(await readFile(join(dataDir, "workspaces", fileTaskId, "convenience.txt"), "utf8"), /hello phone/);

    await page.getByRole("button", { name: "New command" }).click();
    const tasksBeforeSend = store.list().tasks.length;
    const previews = [];
    page.on("request", request => { if (request.url().endsWith("/api/commands/preview")) previews.push(request.url()); });
    await page.locator("#prompt").fill("send an email to test@example.com saying hi");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#understood-title").waitFor();
    assert.ok((await page.locator("#understood-summary").textContent()).trim(), "the confirmation card shows what the agent understood");
    assert.equal(await page.locator("#mode").inputValue(), "gmail-send");
    assert.equal(await page.locator("#gmail-to").inputValue(), "test@example.com");
    assert.deepEqual(previews, [], "a send command is not previewed or run before confirmation");
    assert.equal(store.list().tasks.length, tasksBeforeSend, "the send command created no task");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await page.locator("#understood").isVisible(), false);
    assert.equal(await page.locator("#prompt").inputValue(), "");
    assert.equal(store.list().tasks.length, tasksBeforeSend);

    assert.equal(await page.evaluate(() => window.personalAgentWake("listening")), true);
    await page.locator("#wake-indicator").filter({ hasText: "Hey Baby" }).waitFor({ state: "attached" });
    assert.equal(await page.locator("#wake-indicator").isVisible(), false, "the top bar stays quiet");
    const voice = await page.evaluate(() => window.personalAgentVoice("make a file voice.txt saying from the wake word", { source: "android-wake" }));
    assert.equal(voice.status, "started", "the voice hook runs a safe command");
    await page.locator("#receipt-message").filter({ hasText: "Your Mac saved the command." }).waitFor();
    const voiceTaskId = new URL(await page.locator("#receipt-link").getAttribute("href"), origin).searchParams.get("task");
    await worker.tick();
    ({ data: voiceTask } = await api(page, "/api/tasks/" + voiceTaskId));
    assert.equal(voiceTask.state, "completed");
    assert.deepEqual(voiceTask.result.files, ["voice.txt"]);

    await page.getByRole("button", { name: "New command" }).click();
    let understandCalls = 0;
    let captured;
    await page.route("**/api/commands/understand", route => {
      understandCalls += 1;
      captured = route.request().postDataJSON();
      const future = new Date(Date.now() + 86_400_000);
      future.setUTCHours(18, 15, 0, 0);
      return route.fulfill({ json: { intent: { kind: "calendar-create", safe: false, fields: {
        title: "Calendar time-zone fixture", start: future.toISOString(), end: new Date(+future + 1_800_000).toISOString(),
        timeZone: "Asia/Kolkata",
      }, missing: [], summary: "Review Calendar time-zone fixture" } } });
    });
    const long = `send email ${"fixture text ".repeat(260)}`.trim();
    const review = await page.evaluate(longText => window.personalAgentVoice(longText, { review: true, utteranceId: crypto.randomUUID() }), long);
    assert.equal(review.status, "error");
    assert.equal(await page.locator("#prompt").inputValue(), long, "The complete transcript is available to edit.");
    assert.equal(understandCalls, 0, "A truncated prefix never reaches command understanding.");
    const spokenAt = Date.now() - 180_000;
    const calendar = await page.evaluate(at => window.personalAgentVoice("schedule the calendar fixture tomorrow", {
      review: true, utteranceId: crypto.randomUUID(), saidAt: at, heardAt: at, timeZone: "Asia/Kolkata",
    }), spokenAt);
    assert.equal(calendar.status, "confirm");
    assert.equal(captured.saidAt, spokenAt);
    assert.equal(captured.heardAt, spokenAt);
    assert.equal(await page.locator("#calendar-zone").inputValue(), "Asia/Kolkata");
    assert.match(await page.locator("#calendar-start").inputValue(), /T23:45(?::00)?$/);
    assert.match(await page.locator("#calendar-end").inputValue(), /T00:15(?::00)?$/);
    const beforeCancel = store.list().tasks.length;
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(store.list().tasks.length, beforeCancel, "The voice review created no calendar action.");
    await page.unroute("**/api/commands/understand");
    const stagedId = randomUUID();
    const stage = ({ text, id, at, other }) => {
      const { deviceId } = JSON.parse(localStorage.getItem("personal-agent.mobile.device"));
      return window.personalAgentVoiceReview(text, { deviceId: other ? "some-other-device" : deviceId,
        utteranceId: id, saidAt: at, heardAt: at, open: true });
    };
    assert.equal(await page.evaluate(stage, { text: long, id: stagedId, at: spokenAt, other: true }), "retry");
    assert.equal(await page.evaluate(stage, { text: long, id: stagedId, at: spokenAt }), "accepted");
    assert.equal(await page.evaluate(stage, { text: long, id: stagedId, at: spokenAt }), "accepted");
    await page.reload();
    await page.getByRole("heading", { name: "Spoken requests to review" }).waitFor();
    assert.equal(await page.locator("#voice-review-list li").count(), 1);
    assert.equal(await page.locator("#prompt").inputValue(), "", "Saved voice requests never enter the composer on reload.");
    await page.getByRole("button", { name: /^Review spoken request from/ }).click();
    assert.equal(await page.locator("#prompt").inputValue(), long);
    assert.equal(store.list().tasks.length, beforeCancel, "No task is dispatched by staging or opening the transcript.");
    await page.getByRole("button", { name: /^Dismiss spoken request from/ }).click();
    assert.equal(await page.evaluate(stage, { text: long, id: stagedId, at: spokenAt }), "accepted");
    assert.equal(await page.locator("#voice-reviews").isVisible(), false, "A late retry cannot reopen the dismissed review.");
    await page.evaluate(() => window.personalAgentWake("off"));
    assert.equal(await page.locator("#wake-indicator").isVisible(), false);
    assert.equal(store.list().tasks.length, tasksBeforeSend + 1);

    const sample = { name: "from-phone.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(230_000, 42) };
    const chunkUrl = "**/api/phone-transfers/*/chunk";
    let acceptedChunk;
    await page.route(chunkUrl, async route => {
      if (acceptedChunk) return route.continue();
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      acceptedChunk = (await response.json()).received;
      return route.abort();
    });
    const choose = async () => {
      await page.locator("#phone-file-panel > summary").click();
      await page.locator("#phone-file-picker").setInputFiles(sample);
      await page.locator("#phone-file-status").filter({ hasText: "The file is selected" }).waitFor();
    };
    await choose();
    assert.equal(store.list().tasks.length, tasksBeforeSend + 1, "selecting a file makes no Mac task");
    await page.locator("#phone-file-send").click();
    await page.locator("#phone-file-status").filter({ hasText: "File transfer paused" }).waitFor();
    assert.equal(acceptedChunk, 192 * 1024);
    await page.unroute(chunkUrl);
    await page.reload();
    await choose();
    const resumedChunks = [];
    await page.route(chunkUrl, route => {
      resumedChunks.push(route.request().postDataJSON().offset);
      return route.continue();
    });
    await page.locator("#phone-file-send").click();
    await page.locator("#phone-file-receipt").waitFor();
    assert.deepEqual(resumedChunks, [acceptedChunk]);
    const importId = new URL(await page.locator("#phone-file-receipt").getAttribute("href"), origin).searchParams.get("task");
    assert.equal(store.list().tasks.length, tasksBeforeSend + 2, "the resumed upload created one task");
    await worker.tick();
    const { data: imported } = await api(page, "/api/tasks/" + importId);
    assert.equal(imported.state, "completed");
    assert.equal(imported.result.fileImport.sha256, createHash("sha256").update(sample.buffer).digest("hex"));
    assert.deepEqual(await readFile(join(dataDir, "workspaces", importId, sample.name)), sample.buffer);
    assert.deepEqual(errors, [], "no browser application errors");
  } finally {
    await phone.close();
  }

  const id = "mobile-convenience-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs convenience", observations: {
      "collapsed-picker": "A newly paired 360-pixel phone opened with automatic understanding on, More options collapsed and no visible task type picker, without horizontal scrolling.",
      "auto-file": "Typing 'make a file convenience.txt saying hello phone' and pressing Send was understood as a safe file command, auto-approved through the pinned preview digest, and produced one checked task with the saved bytes.",
      "confirm-send": "An email command filled the Gmail form behind a confirmation card, made no preview request and created no task, and Cancel cleared it.",
      "voice-hook": "The voice hook ran a safe file task, preserved oversized review drafts and capture time through a reload, denied the wrong device, and opened Calendar review at the exact cross-day wall time in its selected zone. The staged command made no task and an acknowledgment retry could not reopen the dismissed draft.",
      "file-upload": "An interrupted picker upload resumed at the stored chunk after a page reload. The phone and Mac task agreed on the exact SHA-256, and the saved file matched the selected bytes.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-convenience-browser [fixture] collapsed-picker, auto-file, confirm-send, voice-hook, file-upload");
}

async function verifyAndroidNote(worker, origin, emulation) {
  const context = await browser.newContext(emulation);
  const macContext = await browser.newContext({ viewport: { width: 920, height: 820 } });
  try {
    await context.addInitScript(() => {
      const notes = new Map();
      window.fixtureNativeNoteCount = () => notes.size;
      window.PersonalAgentAndroidDevice = { async postMessage(raw) {
        const { id, action, taskId, digest, deviceId, title, text } = JSON.parse(raw);
        const reply = data => this.onmessage?.({ data: JSON.stringify({ id, ...data }) });
        if (action === "save-note") {
          const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([taskId, deviceId, title, text]))));
          const expected = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
          if (expected !== digest || (notes.has(taskId) && notes.get(taskId).digest !== digest)) return reply({ ok: false });
          notes.set(taskId, { taskId, digest, title, text });
          reply({ ok: true, receipt: { taskId, digest, saved: true } });
        } else if (action === "read-note") {
          const note = notes.get(taskId);
          reply(note?.digest === digest ? { ok: true, note } : { ok: false });
        } else queueMicrotask(() => reply({ ok: true, apps: [], wake: {} }));
      } };
    });
    const page = await pair(context, "Android note fixture", origin, { auto: true });
    const mac = await macContext.newPage();
    const macOrigin = await launchDesktop(worker);
    await signInMac(mac, macOrigin + "/#connections");
    const note = { title: "Android note fixture", text: "Private note text\nSaved on this Android." };
    await mac.getByText("Send a private note to Android", { exact: true }).click();
    const form = mac.locator("#android-note-form");
    await form.locator("#android-note-device option").filter({ hasText: note.title }).waitFor({ state: "attached" });
    await form.getByLabel("Paired Android device").selectOption({ label: note.title });
    await form.getByLabel("Note title").fill(note.title);
    await form.getByLabel("Exact note text").fill(note.text);
    const approve = form.getByRole("checkbox", { name: /Approve saving/ });
    await approve.check();
    await form.getByLabel("Note title").fill(note.title + " editing");
    assert.equal(await approve.isChecked(), false, "edits invalidate the approval");
    await form.getByLabel("Note title").fill(note.title);
    await approve.check();
    const [created] = await Promise.all([mac.waitForResponse(response => response.url() === macOrigin + "/api/mobile/android-notes"),
      form.getByRole("button", { name: "Send approved note to Android" }).click()]);
    assert.equal(created.status(), 201);
    const { taskId } = await created.json();
    assert.equal(store.detail(taskId).state, "blocked");
    await page.route(`**/api/android-notes/${taskId}/ack`, async route => {
      assert.equal((await route.fetch()).status(), 200);
      await route.abort();
    });
    await page.getByText("Notes from your Mac", { exact: true }).click();
    await page.getByRole("button", { name: "Save Android note fixture on this phone" }).click();
    await page.getByRole("link", { name: "Open note receipt" }).click();
    await page.getByRole("button", { name: "Open saved note on this phone" }).click();
    assert.equal(await page.getByLabel("Saved note text").textContent(), note.text);
    assert.equal(await page.evaluate(() => window.fixtureNativeNoteCount()), 1);
    assert.equal(store.detail(taskId).state, "completed");
    await mac.getByRole("link", { name: "Open task receipt", exact: true }).click();
    await mac.locator("#task-checks").getByText("Passed · Android reported the exact saved note digest", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    const id = "android-note-browser";
    const proof = { id, status: "passed", kind: "fixture", observedAt: new Date().toISOString(), method: "node scripts/verify-mobile.mjs android-note",
      observations: { "paired-device": "Selected one paired phone in the Mac dashboard and approved the exact note. Edits cleared the approval. The Android shell bound its save to the task and paired identity.",
        "checked-note": "Exactly one simulated native note was saved and read back. The Mac and Android showed the same verified task ID.",
        "receipt-recovery": "Dropped the final acknowledgement after the server committed. The Android queried the checked task and showed the original receipt.",
        layout: "The Android viewport fit the note and receipt without horizontal scrolling." } };
    await mkdir(evidence, { recursive: true, mode: 0o700 });
    await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
    console.log("PASS android-note-browser [fixture] paired-device, checked-note, receipt-recovery, layout");
  } finally { await Promise.all([context.close(), macContext.close()]); }
}

// Stops and restarts the HTTPS fixture gateway on the same port, as if the Mac went to sleep and woke up.
async function stopGateway() {
  const closed = once(httpsServer, "close");
  httpsServer.close();
  httpsServer.closeAllConnections();
  await closed;
}

async function startGateway(port) {
  await new Promise((resolve, reject) => {
    httpsServer.once("error", reject);
    httpsServer.listen(port, "127.0.0.1", () => {
      httpsServer.off("error", reject);
      resolve();
    });
  });
}

async function verifyOfflineFirst(worker, origin, emulation) {
  const context = await browser.newContext({ ...emulation, serviceWorkers: "allow" });
  const { port } = httpsServer.address();
  let stopped = false;
  try {
    const page = await pair(context, "Offline-first fixture phone", origin, { auto: true });
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 10_000 });
    const deviceId = await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId);
    const outboxKeys = () => page.evaluate(id => Object.keys(localStorage).filter(key => key.startsWith(`pa.${id}.outbox.`)), deviceId);
    const visibleAlerts = () => page.locator("[role=alert]:visible").count();

    const before = store.list().tasks.length;
    await page.locator("#prompt").fill("make a file offline-first.txt saying saved before the Mac went away");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#receipt-message").filter({ hasText: "Your Mac saved the command." }).waitFor();
    const savedTaskId = new URL(await page.locator("#receipt-link").getAttribute("href"), origin).searchParams.get("task");
    assert.equal(store.list().tasks.length, before + 1);
    await worker.tick();
    await openFromMenu(page, "Tasks");
    const savedRow = page.locator(`#task-list a[href="/?task=${savedTaskId}"]`);
    await savedRow.waitFor();
    await page.waitForFunction(({ key, id }) => (localStorage.getItem(key) ?? "").includes(id),
      { key: `pa.${deviceId}.section.today`, id: savedTaskId }, { timeout: 20_000 });

    await stopGateway();
    stopped = true;
    await page.reload();
    await savedRow.waitFor({ timeout: 5_000 });
    await page.locator("#connection").filter({ hasText: "Mac unreachable" }).waitFor();
    assert.equal(await visibleAlerts(), 0, "an unreachable Mac shows no error");

    await openFromMenu(page, "New command");
    const queuedBefore = store.list().tasks.length;
    const command = "make a file queued-offline.txt saying sent once the Mac came back";
    await page.locator("#prompt").fill(command);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#command-status").filter({ hasText: "Your Mac is offline. Commands will send when it is back." }).waitFor();
    assert.equal(await page.locator("#main").getByText("Your Mac is offline. Commands will send when it is back.", { exact: true }).isVisible(), true);
    assert.equal(await visibleAlerts(), 0, "a queued command shows no error");
    assert.equal(await page.locator("#prompt").inputValue(), "", "the queued command leaves the composer");
    assert.equal((await outboxKeys()).length, 1);
    await page.reload();
    await page.locator("#prompt").waitFor();
    assert.equal((await outboxKeys()).length, 1, "the outbox survives closing and reopening the page");
    assert.equal(store.list().tasks.length, queuedBefore);

    await startGateway(port);
    stopped = false;
    await page.locator("#receipt-message").filter({ hasText: "Your Mac saved the command." }).waitFor({ timeout: 40_000 });
    assert.equal(store.list().tasks.length, queuedBefore + 1, "the queued command ran once");
    await page.waitForFunction(id => !Object.keys(localStorage).some(key => key.startsWith(`pa.${id}.outbox.`)), deviceId);
    const queuedTaskId = new URL(await page.locator("#receipt-link").getAttribute("href"), origin).searchParams.get("task");
    await worker.tick();
    const { data: queuedTask } = await api(page, "/api/tasks/" + queuedTaskId);
    assert.equal(queuedTask.state, "completed");
    assert.deepEqual(queuedTask.result.files, ["queued-offline.txt"]);

    await Promise.all([page.waitForResponse(response => response.url().includes("/api/sync") && response.ok()), page.reload()]);
    await page.waitForTimeout(500);
    assert.equal(store.list().tasks.length, queuedBefore + 1, "nothing is sent again after the outbox emptied");
    assert.equal(await visibleAlerts(), 0);

    // Inbox notifications: with the Android device bridge, only an item that arrives after the first look is posted, once.
    const { data: alertSettings } = await api(page, "/api/notifications/settings");
    const { subscribed, androidPush: _push, transport, ...choices } = alertSettings;
    assert.equal((await api(page, "/api/notifications/settings", { ...choices, quietStart: "00:00", quietEnd: "00:00" })).status, 200);
    await page.addInitScript(() => {
      window.PersonalAgentAndroidDevice = { onmessage: null, postMessage(raw) {
        const request = JSON.parse(raw);
        if (request.action !== "notify") return;
        const posted = JSON.parse(sessionStorage.getItem("posted-notices") ?? "[]");
        sessionStorage.setItem("posted-notices", JSON.stringify([...posted, request]));
      } };
    });
    const synced = async () => {
      await Promise.all([page.waitForResponse(response => response.url().includes("/api/sync") && response.ok()), page.reload()]);
      await page.waitForTimeout(500);
      return page.evaluate(() => JSON.parse(sessionStorage.getItem("posted-notices") ?? "[]"));
    };
    assert.deepEqual(await synced(), [], "the first look announces nothing old");
    store.engagement.scheduleReminder({ title: "Fixture reminder", at: Date.now(), deviceId });
    store.engagement.tick();
    const posted = await synced();
    assert.deepEqual(posted.map(({ id, ...rest }) => rest), [{ action: "notify", source: "system", title: "Fixture reminder" }]);
    assert.equal((await synced()).length, 1, "a reload does not announce the same item again");

    // "Turn off on this device" also stops these notices, for an owner who never enabled push.
    const remind = title => { store.engagement.scheduleReminder({ title, at: Date.now(), deviceId }); store.engagement.tick(); };
    await openFromMenu(page, "Settings");
    await page.getByRole("button", { name: "Turn off on this device", exact: true }).click();
    await page.locator("#notification-status").filter({ hasText: "Off on this device." }).waitFor();
    remind("Private fixture reminder while off");
    assert.equal((await synced()).length, 1, "nothing is posted after the owner turns notices off");
    await page.getByRole("button", { name: "Enable notifications", exact: true }).click();
    await page.getByRole("button", { name: "Turn off on this device", exact: true }).waitFor();
    assert.equal((await synced()).length, 1, "what arrived while off is not announced later");
    remind("Fixture reminder after turning on");
    assert.equal((await synced()).at(-1).title, "Fixture reminder after turning on");
    // The Mac's "Hey Baby" listener can be switched from the phone.
    const macSwitch = page.getByLabel("Listen for “Hey Baby” on this Mac");
    await page.locator("#mac-voice-panel").getByText(/only with the lid open/).waitFor();
    assert.equal(await macSwitch.isChecked(), true);
    await macSwitch.uncheck();
    await page.waitForFunction(() => document.getElementById("mac-listener-state").hidden);
    for (let i = 0; i < 40 && store.setting("macListener", {}).enabled !== false; i++) await page.waitForTimeout(100);
    assert.equal(store.setting("macListener", {}).enabled, false);
    await openFromMenu(page, "New command");

    // A queued command that needs the owner waits on its card; nothing but Run, Edit or Cancel removes it.
    const offlineLine = page.locator("#command-status").filter({ hasText: "Your Mac is offline. Commands will send when it is back." });
    const card = page.locator("#understood");
    const cardShown = () => page.waitForFunction(() => !document.getElementById("understood").hidden &&
      document.getElementById("understood-summary").textContent.trim() !== "", undefined, { timeout: 40_000 });
    await stopGateway();
    stopped = true;
    await page.locator("#prompt").fill("send an email to test@example.com saying the queued hello");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await offlineLine.waitFor();
    await openFromMenu(page, "Tasks");
    const heldBefore = store.list().tasks.length;
    await startGateway(port);
    stopped = false;
    await cardShown();
    assert.equal((await outboxKeys()).length, 1);
    const savedNote = "You saved this while your Mac was offline. Run it only if you still need it.";
    const cardNote = () => page.locator("#understood-note").textContent();
    assert.equal(await cardNote(), savedNote, "the saved command's card says why it is shown");
    await page.evaluate(() => window.personalAgentVoice("make a file voice-offline.txt saying spoken while a card waited", {}));
    await page.locator("#receipt-message").filter({ hasText: "Your Mac saved the command." }).waitFor();
    assert.equal(store.list().tasks.length, heldBefore + 1, "the spoken command ran");
    assert.equal((await outboxKeys()).length, 1, "the spoken command did not delete the queued email");
    await cardShown();
    assert.equal(await page.locator("#mode").inputValue(), "gmail-send");
    await page.locator("#mode").evaluate(select => {
      select.value = "chat";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    assert.equal(await card.isVisible(), false);
    assert.equal((await outboxKeys()).length, 1, "changing the task type keeps the queued email");
    await cardShown();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.deepEqual(await outboxKeys(), [], "Cancel removes it");
    assert.equal(store.list().tasks.length, heldBefore + 1, "the queued email was never run");

    // A time that passed while the command waited is shown to the owner, not run.
    await stopGateway();
    stopped = true;
    await page.locator("#prompt").fill("remind me in 1 minute to stretch");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await offlineLine.waitFor();
    await page.evaluate(id => {
      const key = Object.keys(localStorage).find(name => name.startsWith(`pa.${id}.outbox.`));
      const item = JSON.parse(localStorage.getItem(key));
      if (typeof item.body.saidAt !== "number") throw new Error("the queued command does not say when it was made");
      item.body.saidAt = Date.now() - 10 * 60_000;
      localStorage.setItem(key, JSON.stringify(item));
    }, deviceId);
    const pastBefore = store.list().tasks.length;
    await startGateway(port);
    stopped = false;
    await cardShown();
    assert.match(await page.locator("#understood-note").textContent(), /already passed/);
    assert.equal(store.list().tasks.length, pastBefore, "the late reminder was not run");

    // The owner changes the held command in the form and reviews it: the saved one stays and is offered again.
    assert.match(await cardNote(), new RegExp(savedNote));
    const settledReload = async () => {
      await Promise.all([page.waitForResponse(response => response.url().includes("/api/sync") && response.ok()), page.reload()]);
    };
    await page.locator("#reminder-at").fill(await page.evaluate(() => {
      const later = new Date(Date.now() + 2 * 3_600_000);
      return new Date(later.getTime() - later.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    }));
    await page.getByRole("button", { name: "Review command", exact: true }).click();
    await page.locator("#review-title").waitFor();
    assert.equal((await outboxKeys()).length, 1, "the owner's reviewed edit keeps the saved reminder");
    await page.getByRole("button", { name: "Edit command", exact: true }).click();
    await settledReload();
    await cardShown();
    assert.match(await cardNote(), /already passed/);
    assert.match(await cardNote(), new RegExp(savedNote));
    assert.equal(store.list().tasks.length, pastBefore);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.deepEqual(await outboxKeys(), [], "Cancel removes the saved reminder");

    // An unrelated typed command never removes the saved one, whether it runs at once or has to wait for the Mac.
    await stopGateway();
    stopped = true;
    await page.locator("#prompt").fill("send an email to test@example.com saying the kept hello");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await offlineLine.waitFor();
    await startGateway(port);
    stopped = false;
    await cardShown();
    // In one step, so the saved card cannot be offered again between leaving it and typing.
    const typeUnrelated = async text => {
      await page.evaluate(value => {
        const mode = document.getElementById("mode");
        mode.value = "chat";
        mode.dispatchEvent(new Event("change", { bubbles: true }));
        const prompt = document.getElementById("prompt");
        prompt.value = value;
        prompt.dispatchEvent(new Event("input", { bubbles: true }));
      }, text);
      await page.getByRole("button", { name: "Send", exact: true }).click();
    };
    await typeUnrelated("make a file unrelated-online.txt saying a separate note");
    await page.locator("#receipt-message").filter({ hasText: "Your Mac saved the command." }).waitFor();
    assert.equal(store.list().tasks.length, pastBefore + 1, "the unrelated command ran");
    assert.equal((await outboxKeys()).length, 1, "an unrelated typed command did not remove the saved email");
    await cardShown();
    assert.equal(await page.locator("#mode").inputValue(), "gmail-send");
    assert.equal(await cardNote(), savedNote);

    await stopGateway();
    stopped = true;
    await typeUnrelated("make a file unrelated-offline.txt saying another separate note");
    await offlineLine.waitFor();
    assert.equal((await outboxKeys()).length, 2, "an unrelated command that waits for the Mac keeps the saved email");
    await startGateway(port);
    stopped = false;
    await cardShown();
    assert.equal(await page.locator("#mode").inputValue(), "gmail-send");
    assert.equal(store.list().tasks.length, pastBefore + 1, "nothing ran past the saved email");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator("#receipt-message").filter({ hasText: "Your Mac saved the command." }).waitFor({ timeout: 40_000 });
    assert.equal(store.list().tasks.length, pastBefore + 2, "the unrelated command ran once the email was decided");
    await page.waitForFunction(id => !Object.keys(localStorage).some(key => key.startsWith(`pa.${id}.outbox.`)), deviceId);
    const staleBefore = store.list().tasks.length;
    await settledReload();

    // A queued command more than a week old, or with no readable time, never runs by itself.
    await stopGateway();
    stopped = true;
    for (const name of ["week-old", "no-time"]) {
      await page.locator("#prompt").fill(`make a file ${name}.txt saying queued long ago`);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await offlineLine.waitFor();
    }
    await page.evaluate(id => {
      const keys = Object.keys(localStorage).filter(name => name.startsWith(`pa.${id}.outbox.`)).sort();
      const [old, unknown] = keys.map(key => [key, JSON.parse(localStorage.getItem(key))]);
      old[1].body.saidAt = Date.now() - 8 * 86_400_000;
      delete unknown[1].body.saidAt;
      for (const [key, item] of [old, unknown]) localStorage.setItem(key, JSON.stringify(item));
    }, deviceId);
    await startGateway(port);
    stopped = false;
    for (const name of ["week-old", "no-time"]) {
      await cardShown();
      assert.equal(await page.locator("#file-path").inputValue(), `${name}.txt`);
      assert.match(await cardNote(), new RegExp(savedNote));
      assert.match(await cardNote(), /when it was saved is unknown/);
      assert.equal(store.list().tasks.length, staleBefore, `the ${name} command was not run`);
      if (name === "week-old") {
        // Once offered as a card it stays a card, even when a later replay could have run by itself.
        await page.evaluate(id => {
          const [key] = Object.keys(localStorage).filter(entry => entry.startsWith(`pa.${id}.outbox.`)).sort();
          const item = JSON.parse(localStorage.getItem(key));
          item.body.saidAt = Date.now();
          localStorage.setItem(key, JSON.stringify(item));
        }, deviceId);
        await settledReload();
        await cardShown();
        assert.equal(await page.locator("#file-path").inputValue(), `${name}.txt`);
        assert.equal(await cardNote(), savedNote);
        assert.equal(store.list().tasks.length, staleBefore, "a released command is offered again, never run");
      }
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
    }
    assert.deepEqual(await outboxKeys(), []);
    assert.equal(await visibleAlerts(), 0);
    assert.deepEqual(errors, [], "no browser application errors");
  } finally {
    if (stopped) await startGateway(port);
    await context.close();
  }

  const id = "mobile-offline-first-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs offline-first", observations: {
      "saved-today": "A paired Chromium phone with the real service worker saved Today from /api/sync. With the HTTPS fixture gateway stopped, a reload listed the saved task from this phone's store with no error shown.",
      "queued-command": "A safe typed command sent while the gateway was stopped showed 'Your Mac is offline. Commands will send when it is back.', no alert, and one outbox item that survived a reload.",
      "exactly-once": "After the gateway restarted on the same port, the outbox sent the command under its requestId, the Mac created exactly one checked task, the outbox emptied, and a later reload sent nothing again.",
      "held-card": "A queued email command came back as its confirmation card, with the saved-while-offline note, while the phone showed Today. A spoken command and a task type change did not remove it; only Cancel did, and it never ran.",
      "said-at": "A queued relative reminder was read against when it was typed. Ten minutes later its time had passed, so the phone showed the card with a note and ran nothing.",
      "owner-keeps-saved": "A reviewed edit of the held reminder, an unrelated typed command that ran, and an unrelated typed command that waited for the Mac each left the saved command in the outbox; it came back as its card, and only Cancel removed it.",
      "stale-queued": "Queued commands whose saved time was 8 days old or missing came back as cards and never ran by themselves. One already offered as a card stayed a card after its saved time was made current.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-offline-first-browser [fixture] saved-today, queued-command, exactly-once, held-card, said-at, owner-keeps-saved, stale-queued");
}

// The phone page as the Android app loads it from the WebView asset origin (Task 9), reaching the Mac only over the direct
// encrypted link. Fixture: Chromium stands in for the WebView, scripts/signal-dev.mjs for the Worker, and the real Mac link
// answers on loopback in front of a plain-HTTP mobile server configured with the asset origin, as src/main.js runs it.
const assetOrigin = "https://appassets.androidplatform.net";
const phoneShellFiles = new Map([["/", ["index.html", "text/html; charset=utf-8"]], ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/relay.js", ["relay.js", "text/javascript; charset=utf-8"]], ["/relay-ui.js", ["relay-ui.js", "text/javascript; charset=utf-8"]],
  ["/local-store.js", ["local-store.js", "text/javascript; charset=utf-8"]], ["/link-frames.js", ["link-frames.js", "text/javascript; charset=utf-8"]],
  ["/direct-link.js", ["direct-link.js", "text/javascript; charset=utf-8"]], ["/app.css", ["app.css", "text/css; charset=utf-8"]],
  ["/drawer.js", ["../shared/drawer.js", "text/javascript; charset=utf-8"]], ["/drawer.css", ["../shared/drawer.css", "text/css; charset=utf-8"]],
  ["/plugins-view.js", ["../shared/plugins-view.js", "text/javascript; charset=utf-8"]], ["/connect-view.js", ["../shared/connect-view.js", "text/javascript; charset=utf-8"]], ["/plugins.css", ["../shared/plugins.css", "text/css; charset=utf-8"]],
  ["/reach.js", ["../shared/reach.js", "text/javascript; charset=utf-8"]],
  ["/completion-notice.js", ["../shared/completion-notice.js", "text/javascript; charset=utf-8"]],
  ["/conversation.js", ["../shared/conversation.js", "text/javascript; charset=utf-8"]], ["/conversation.css", ["../shared/conversation.css", "text/css; charset=utf-8"]],
  ...["gmail", "calendar", "drive", "slack", "github"].map(id => [`/assets/plugins/${id}.svg`, [`../assets/plugins/${id}.svg`, "image/svg+xml"]]),
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json"]], ["/icon.svg", ["icon.svg", "image/svg+xml"]]]);

async function verifyDirectLink(worker, emulation) {
  const { default: nodeDatachannel } = await import("node-datachannel");
  const peers = [];
  // The Mac's own peer connections, kept so the test can drop the channel the way a network change does.
  const rtc = { PeerConnection: function PeerConnection(...args) { const pc = new nodeDatachannel.PeerConnection(...args); peers.push(pc); return pc; } };
  let handleRequest;
  const macServer = createHttpServer((request, response) => handleRequest(request, response));
  await new Promise(resolve => macServer.listen(0, "127.0.0.1", resolve));
  const mobilePort = macServer.address().port;
  [handleRequest] = createMobileServer({ store, worker, port: mobilePort, origin: assetOrigin, now, actions, connections, workerAvailable: () => workerHealthy }).listeners("request");
  const ownerKey = randomBytes(32).toString("base64url");
  const signal = await startSignalDev({ port: 0, ownerKey });
  const forwarded = [];
  let cutAfter = null;
  const macLog = [];
  // When armed, that answer's bytes leave the Mac in pieces over about 18 s: longer than any total request timeout.
  let trickle = null;
  const trickled = response => {
    let rest = null;
    let step = 0;
    const reader = response.body.getReader();
    const body = new ReadableStream({ async pull(controller) {
      if (!rest) {
        const parts = [];
        for (let read = await reader.read(); !read.done; read = await reader.read()) parts.push(read.value);
        rest = Buffer.concat(parts);
        step = Math.ceil(rest.length / 18);
      }
      await new Promise(resolve => setTimeout(resolve, 1_000));
      controller.enqueue(rest.subarray(0, step));
      rest = rest.subarray(step);
      if (!rest.length) controller.close();
    } });
    return new Response(body, { status: response.status, headers: response.headers });
  };
  const keychain = new Map([["relay-owner-key", ownerKey]]); // Never the real Keychain.
  const linkSettings = new Map();
  // The real pairing service and Mac link; only the WebRTC wrapper and the loopback fetch are watched.
  const pairing = createLinkPairing({
    secrets: { get: async name => keychain.get(name) ?? null, set: async (name, value) => void keychain.set(name, value),
      remove: async name => void keychain.delete(name) },
    settings: { get: name => linkSettings.get(name) ?? null, set: (name, value) => void linkSettings.set(name, value) },
    gateway: () => ({ port: mobilePort, origin: assetOrigin }), deviceCode: () => store.mobile.createPairing().code,
    iceServers: async () => [], log: line => macLog.push(line),
    createLink: options => createDirectLink({ ...options, rtc,
    // The real loopback fetch. When armed, the channel is dropped after the Mac handled the request and before its answer left.
    fetchFn: async (url, init) => {
      const path = new URL(url).pathname;
      forwarded.push(path);
      const response = await fetch(url, init);
      if (cutAfter === path) {
        cutAfter = null;
        peers.at(-1).close();
      }
      if (trickle === path) {
        trickle = null;
        return trickled(response);
      }
      return response;
    } }) });
  const mac = { state: () => pairing.summary().state };
  // Loopback fixtures only, and only for this scenario: Chromium hides host candidates behind mDNS names (the fixture Mac's
  // libdatachannel does not resolve them) and blocks a public origin such as the WebView asset origin from reaching 127.0.0.1.
  // The real signaling Worker is public, and on a real network the STUN and TURN candidates connect.
  const linkBrowser = await chromium.launch({ args: ["--disable-features=WebRtcHideLocalIpsWithMdns,LocalNetworkAccessChecks"] });
  const context = await linkBrowser.newContext(emulation);
  const assetRequests = [];
  const violations = [];
  const policy = mobilePagePolicy([signal.url, signal.url.replace(/^http/, "ws")]);
  await context.route(assetOrigin + "/**", async route => {
    const url = new URL(route.request().url());
    const file = phoneShellFiles.get(url.pathname);
    if (!file) {
      assetRequests.push(url.pathname);
      return route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"Not in the app."}' });
    }
    return route.fulfill({ status: 200, headers: { "content-type": file[1], "content-security-policy": policy, "cache-control": "no-store" },
      body: await readFile(new URL("../public/mobile/" + file[0], import.meta.url)) });
  });
  const settled = async (check, what, ms = 20_000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error("Timed out waiting for " + what);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  let transfer = {};
  let uploadProof;
  try {
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (/Content Security Policy|Refused to connect/i.test(message.text())) violations.push(message.text()); });
    await page.goto(assetOrigin + "/");
    assert.equal(await page.evaluate(() => location.origin), assetOrigin);

    // Pair by code. The full suite's earlier phones are done, and the Mac pairs at most 10, so they are revoked first.
    for (const { id } of store.mobile.devices()) store.mobile.revoke(id);
    await page.getByRole("button", { name: "Scan code" }).waitFor();
    const { uri } = await pairing.begin(signal.url);
    assert.equal(await page.evaluate(() => window.personalAgentPair("pa2://pair?s=nope")), "The pairing code is damaged.");
    assert.equal(await page.evaluate(code => window.personalAgentPair(code), uri), "ok");
    // Nothing is typed: the Mac sends its device code sealed, and the page pairs once the channel is open.
    await page.getByRole("heading", { name: greetingName }).waitFor({ timeout: 30_000 }).catch(async error => {
      throw new Error(`Pairing over the link did not finish: ${await page.locator("#pair-error").innerText().catch(() => "(nothing)")}. ` +
        `Mac: ${macLog.join(" | ")}. Policy: ${violations.join(" | ") || "none"}. ${error.message}`);
    });
    const code = new URL(uri);
    const pairId = code.searchParams.get("p");
    const token = code.searchParams.get("t");
    const linkRecord = await page.evaluate(() => JSON.parse(localStorage.getItem("pa.link")));
    assert.deepEqual(Object.keys(linkRecord).sort(), ["key", "pairId", "signalUrl", "token"], "the hello is dropped once connected");
    assert.deepEqual(JSON.parse(Buffer.from(keychain.get("direct-link"), "base64url")), linkRecord, "both sides keep the same pairing");
    assert.equal(await page.locator("#relay-panel").isVisible(), false, "the old mailbox relay panel is not offered in the app");
    assert.equal(mac.state(), "connected");
    assert.ok(forwarded.includes("/api/pair"), "pairing reached the Mac over the link");
    const deviceId = await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId);

    // A safe command end to end.
    const before = store.list().tasks.length;
    await page.locator("#prompt").fill("make a file direct-link.txt saying sent over the direct link");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#receipt-message").filter({ hasText: "Your Mac saved the command." }).waitFor({ timeout: 20_000 });
    assert.equal(store.list().tasks.length, before + 1);
    const taskId = new URL(await page.locator("#receipt-link").getAttribute("href"), assetOrigin).searchParams.get("task");
    await worker.tick();
    assert.equal(store.detail(taskId).state, "completed");
    assert.deepEqual(store.detail(taskId).result.artifacts.map(file => file.name), ["direct-link.txt"]);
    await page.locator("#receipt-link").click();
    await page.locator("#task-state").filter({ hasText: "Completed" }).waitFor({ timeout: 20_000 });

    await openFromMenu(page, "New command");
    const uploadName = "direct-link-upload.bin";
    const uploadBytes = 50 * 1024 * 1024;
    const uploadPath = join(dataDir, uploadName);
    const source = randomBytes(uploadBytes);
    const expectedHash = hash(source);
    await writeFile(uploadPath, source);
    await page.locator("#phone-file-panel > summary").click();
    await page.locator("#phone-file-picker").setInputFiles(uploadPath);
    await page.locator("#phone-file-status").filter({ hasText: "The file is selected" }).waitFor();
    const transferId = await page.evaluate(id => JSON.parse(localStorage.getItem(`pa.${id}.section.filetransfer`)).value.transferId, deviceId);
    const chunkPath = `/api/phone-transfers/${transferId}/chunk`;
    const uploadTasks = store.list().tasks.length;
    const uploadPeers = peers.length;
    cutAfter = chunkPath;
    await page.locator("#phone-file-send").click();
    await page.locator("#phone-file-status").filter({ hasText: "File transfer paused" }).waitFor({ timeout: 30_000 });
    const savedBytes = store.phoneTransfers.status(deviceId, transferId).received;
    assert.equal(savedBytes, 192 * 1024, "the Mac committed the first chunk before its connection dropped");
    await settled(() => peers.length > uploadPeers && mac.state() === "connected", "the upload link to reconnect");
    await page.locator("#phone-file-send").click();
    await page.locator("#phone-file-receipt").waitFor({ timeout: 120_000 });
    const imported = new URL(await page.locator("#phone-file-receipt").getAttribute("href"), assetOrigin).searchParams.get("task");
    assert.equal(forwarded.filter(path => path === chunkPath).length, Math.ceil(uploadBytes / savedBytes), "the resumed upload skipped the accepted chunk");
    assert.equal(store.list().tasks.length, uploadTasks + 1);
    await worker.tick();
    assert.deepEqual(store.detail(imported).result.fileImport, { name: uploadName, bytes: uploadBytes, sha256: expectedHash });
    assert.equal(hash(await readFile(join(dataDir, "workspaces", imported, uploadName))), expectedHash);
    await page.locator("#phone-file-receipt").click();
    await page.locator("#task-state").filter({ hasText: "Completed" }).waitFor({ timeout: 20_000 });
    assert.equal(new URL(page.url()).searchParams.get("task"), imported);
    uploadProof = `The paired phone uploaded ${uploadBytes} bytes to the Mac. The data channel closed after the Mac saved ${savedBytes} bytes. It reconnected, resumed from that offset, and both endpoints showed one checked task. Saved file SHA-256: ${expectedHash}.`;

    // A 20 MB file share result. Fixture only: the Mac shares checked workspace files of at most 100 KB, so the bytes
    // of a real share are swapped for 20 MB here to measure the link.
    const shareName = "direct-link-share.json";
    const shareText = '{"share":"over the direct link"}\n';
    const { taskId: shareTask } = store.enqueue(await directTask({ prompt: "Private direct link share fixture", mode: "workspace", runner: "local", grant: true,
      operation: { path: shareName, content: shareText, check: "json" } }, store, dataDir, undefined, connections, actions));
    await worker.tick();
    assert.equal(store.mobileFiles.set(shareTask, { deviceId, sha256: hash(shareText), allowed: true }), true);
    const big = randomBytes(20 * 1024 * 1024);
    const fixtureDb = new DatabaseSync(join(dataDir, "tasks.sqlite"));
    try { fixtureDb.prepare("UPDATE mobile_mac_file_shares SET content=?, sha256=? WHERE task_id=? AND device_id=?").run(big, hash(big), shareTask, deviceId); }
    finally { fixtureDb.close(); }
    await page.goto(`${assetOrigin}/?task=${shareTask}`);
    await page.locator("#task-shared-from-mac").waitFor({ timeout: 20_000 });
    const startedAt = Date.now();
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), page.locator("#task-files button").click()]);
    transfer = { bytes: big.length, ms: Date.now() - startedAt };
    assert.equal(download.suggestedFilename(), shareName);
    assert.equal(hash(await readFile(await download.path())), hash(big), "the 20 MB file arrived whole and in order");
    assert.ok(forwarded.includes(`/api/tasks/${shareTask}/file`));

    // A download that keeps arriving is not cut off, however long it takes in total.
    trickle = `/api/tasks/${shareTask}/file`;
    const slowStartedAt = Date.now();
    const [slow] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), page.locator("#task-files button").click()]);
    assert.ok(Date.now() - slowStartedAt > 15_000, "the slow download took longer than the old total timeout");
    assert.equal(hash(await readFile(await slow.path())), hash(big), "the slow file arrived whole");

    // The channel closes (pc.close() on the Mac): the phone reconnects by itself.
    await openFromMenu(page, "New command");
    await page.locator("#prompt").waitFor();
    const peersBefore = peers.length;
    peers.at(-1).close();
    await settled(() => peers.length > peersBefore && mac.state() === "connected", "the phone to reconnect after the channel closed");

    // The channel closes again after the Mac saved the approval but before its answer left. The phone keeps the approval
    // in its outbox, reconnects, sends it once more, and the Mac returns the task it already made.
    const cutBefore = store.list().tasks.length;
    const approvals = () => forwarded.filter(path => path === "/api/commands/approve").length;
    const approvalsBefore = approvals();
    cutAfter = "/api/commands/approve";
    await page.locator("#prompt").fill("make a file direct-link-again.txt saying sent once across a dropped link");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#receipt-message").filter({ hasText: "Recovered the existing task." }).waitFor({ timeout: 40_000 });
    assert.equal(cutAfter, null, "the channel was dropped during the approval");
    assert.equal(approvals() - approvalsBefore, 2, "the approval was sent again after the reconnect");
    assert.equal(store.list().tasks.length, cutBefore + 1, "reconnects after the channel closes and resends the outbox once");
    await page.waitForFunction(id => !Object.keys(localStorage).some(key => key.startsWith(`pa.${id}.outbox.`)), deviceId);

    // Counters survive a reload, so the next connection is accepted on both sides.
    const counters = await page.evaluate(() => JSON.parse(localStorage.getItem("pa.link.counters")));
    assert.equal(counters.pairId, pairId);
    assert.ok(Number.isSafeInteger(counters.send) && counters.send > 0 && Number.isSafeInteger(counters.recv) && counters.recv > 0);
    const peersBeforeReload = peers.length;
    await page.reload();
    await settled(() => peers.length > peersBeforeReload && mac.state() === "connected", "the reloaded phone to connect");
    await page.waitForFunction(() => document.getElementById("connection").textContent === "Connected", undefined, { timeout: 20_000 });
    const after = await page.evaluate(() => JSON.parse(localStorage.getItem("pa.link.counters")));
    assert.ok(after.send > counters.send && after.recv > counters.recv, "counters only move forward");

    assert.deepEqual(assetRequests, [], "nothing but the page's own files was asked of the asset origin");
    assert.deepEqual(violations, [], "no Content Security Policy violations");
    const storage = await page.evaluate(() => JSON.stringify(Object.entries(localStorage).filter(([name]) => name !== "pa.link")));
    assert.ok(!storage.includes(token) && !storage.includes(linkRecord.key), "only the link record holds the pairing secrets");
    assert.ok(!macLog.some(line => line.includes(token) || line.includes(pairId)), "the Mac log names no secret");
    // A refused device token keeps the link; "Forget pairing" removes it.
    for (const { id } of store.mobile.devices()) store.mobile.revoke(id);
    await page.reload();
    await page.locator("#pair-form").waitFor({ timeout: 20_000 });
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("pa.link"))), linkRecord);
    await page.waitForFunction(() => document.getElementById("pair-scan").hidden);
    await page.locator("#pair-code").fill(store.mobile.createPairing().code);
    await page.getByRole("button", { name: "Pair device" }).click();
    await page.getByRole("heading", { name: greetingName }).waitFor({ timeout: 20_000 });
    await openFromMenu(page, "Settings");
    await page.getByRole("button", { name: "Forget pairing on this device" }).click();
    await page.getByRole("button", { name: "Scan code" }).waitFor({ timeout: 20_000 });
    assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter(name => name.startsWith("pa.link"))), []);
    await pairing.unpair();
    assert.equal(keychain.has("direct-link"), false);
    assert.equal(mac.state(), "idle");
    assert.deepEqual(errors, [], "no browser application errors");

    // In the Android app: a pairing saved by an older version moves into the app once, and requests cross the bridge.
    const app = await linkBrowser.newContext(emulation);
    await app.route(assetOrigin + "/**", route => {
      const file = phoneShellFiles.get(new URL(route.request().url()).pathname);
      return file ? route.fulfill({ status: 200, headers: { "content-type": file[1], "content-security-policy": policy },
        path: fileURLToPath(new URL("../public/mobile/" + file[0], import.meta.url)) }) : route.fulfill({ status: 404, body: "" });
    });
    await app.addInitScript(() => {
      if (!sessionStorage.getItem("seeded")) {
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem("pa.link", JSON.stringify({ signalUrl: "https://signal.example.invalid", pairId: "p".repeat(24), token: "t".repeat(43), key: "k".repeat(43) }));
        localStorage.setItem("pa.link.counters", "{}");
        localStorage.setItem("personal-agent.mobile.device", JSON.stringify({ token: "d".repeat(64), deviceId: "fixture-device" }));
      }
      const posted = window.posted = [];
      const bridge = window.PersonalAgentAndroidLink = { onmessage: null, postMessage(text) {
        const message = JSON.parse(text);
        posted.push(message);
        let answer = { ok: message.action !== "request" };
        if (message.action === "status") {
          const linked = sessionStorage.getItem("native-migrated") === "1";
          answer = { ok: true, linked, managed: linked, deviceId: linked ? "fixture-device" : null, state: "offline" };
        } else if (message.action === "save" && message.migration === true) {
          sessionStorage.setItem("native-migrated", "1");
          answer = { ok: true, deviceId: message.device?.deviceId };
        }
        setTimeout(() => bridge.onmessage({ data: JSON.stringify({ id: message.id, ...answer }) }));
      } };
    });
    const inApp = await app.newPage();
    inApp.on("pageerror", error => errors.push(error.message));
    await inApp.goto(assetOrigin + "/");
    await inApp.waitForFunction(() => !localStorage.getItem("pa.link") && !localStorage.getItem("pa.link.counters") &&
      window.posted.some(message => message.action === "request"));
    const posted = await inApp.evaluate(() => window.posted);
    assert.deepEqual(posted.slice(0, 2).map(message => message.action), ["status", "save"], "the pairing is moved before the Mac is asked anything");
    assert.equal(posted[1].record.pairId, "p".repeat(24));
    assert.equal(posted[1].migration, true);
    assert.equal(posted[1].device.deviceId, "fixture-device");
    assert.equal(posted.some(message => message.action === "device"), false, "The vault receives the pairing and device in one save.");
    await inApp.reload();
    await inApp.waitForFunction(() => window.posted.some(message => message.action === "request"));
    assert.equal(await inApp.evaluate(() => window.posted.some(message => message.action === "save")), false, "moved only once");
    await app.close();
    assert.deepEqual(errors, [], "no browser application errors");
  } finally {
    await linkBrowser.close();
    await pairing.stop();
    await signal.close();
    macServer.closeAllConnections();
    await new Promise(resolve => macServer.close(resolve));
    nodeDatachannel.cleanup();
  }

  const id = "mobile-direct-link-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs direct-link", observations: {
      "asset-origin": "Chromium loaded the phone page as https://appassets.androidplatform.net (routed to public/mobile) with the signaling origin in its policy. No /api/ request went to the asset origin and no policy violation was logged.",
      pairing: "The page took a pa2 code from the real pairing service, derived the same key as the Mac and paired its device by itself over the real Mac link (node-datachannel) and the loopback signaling server. Forget pairing removed the link record; a refused device token kept it.",
      "safe-command": "A typed safe command ran end to end over the data channel and its completed task opened from the receipt.",
      "phone-file-upload": uploadProof,
      "large-file": `A ${transfer.bytes} byte file share downloaded over the channel in ${transfer.ms} ms with a matching SHA-256 (fixture bytes, the real Mac limit is 100 KB).`,
      reconnect: "After pc.close() on the Mac the phone made a new connection by itself.",
      "exactly-once": "When the channel was dropped after the Mac saved an approval, the phone kept it in the outbox, reconnected, sent it once more and the Mac answered with the existing task: exactly one new task.",
      counters: "The phone kept its link counters in storage; after a reload both only moved forward and the Mac accepted the new connection.",
      "app-bridge": "With a stand-in for the Android link bridge, a pairing in page storage was handed over once before any request and removed from the page.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log(`PASS mobile-direct-link-browser [fixture] asset-origin, pairing, safe-command, large-file (${transfer.ms} ms), slow-file, reconnect, exactly-once, counters`);
}

async function verifyRelay(origin, emulation) {
  const relay = await createRelay().listen(0);
  relayOriginValue = `http://127.0.0.1:${relay.address().port}`;
  const settings = new Map();
  const secrets = new Map();
  const mac = createRelayPairing({ settings: { get: key => settings.get(key) ?? null, set: (key, value) => settings.set(key, value) },
    secrets: { get: async key => secrets.get(key) ?? null, set: async (key, value) => secrets.set(key, value), remove: async key => secrets.delete(key) } });
  const phone = await browser.newContext(emulation);
  const violations = [];
  try {
    const page = await pair(phone, "Relay fixture phone", origin, { auto: true });
    page.on("console", message => { if (/Content Security Policy|Refused to connect/i.test(message.text())) violations.push(message.text()); });
    await page.locator("#habits").waitFor();
    assert.match(await page.locator("#habit-list").innerText(), /Draft the weekly report[\s\S]*You asked this on 3 Mondays/);
    await page.getByRole("button", { name: "Use suggestion" }).click();
    await page.waitForFunction(() => document.getElementById("prompt").value === "Draft the weekly report", undefined, { timeout: 10_000 });
    await page.locator("#habits").waitFor({ state: "hidden" });
    assert.deepEqual(habitAnswers, [["weekly report@1", "accept"]]);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.locator("#relay-panel > summary").click();
    assert.equal(await page.locator("#relay-send").isVisible(), false, "an unpaired phone sees only the pairing form");

    const { uri } = await mac.begin(relayOriginValue);
    await page.locator("#relay-code").fill("not a pairing link");
    await page.getByRole("button", { name: "Pair with the Mac" }).click();
    assert.match(await page.locator("#relay-error").innerText(), /not a pairing code/);
    await page.locator("#relay-code").fill(uri);
    await page.getByRole("button", { name: "Pair with the Mac" }).click();
    await page.locator("#relay-send").waitFor({ timeout: 10_000 }).catch(async error => {
      throw new Error(`Pairing did not finish. Page said: ${await page.locator("#relay-error").innerText().catch(() => "(nothing)")}. Policy messages: ${violations.join(" | ") || "none"}. ${error.message}`);
    });
    assert.equal(await page.locator("#relay-code").inputValue(), "", "the pairing link is not kept after use");
    assert.equal(await mac.check(), true, "the Mac found the phone's hello and derived the same key");

    const link = await mac.link();
    const store = new Map();
    const received = [];
    const macLink = createRelayLink({ relayUrl: link.relayUrl, pairId: link.pairId, token: link.token, key: link.key,
      state: { get: key => store.get(key), set: (key, value) => store.set(key, value) },
      handleCommand: async command => { received.push(command.text); return { state: "completed", text: "Hello from the Mac" }; } });
    await page.locator("#relay-text").fill("Say hello in five words");
    await page.getByRole("button", { name: "Send to the Mac" }).click();
    await page.locator("#relay-results li").waitFor();
    assert.match(await page.locator("#relay-results li").innerText(), /Waiting for the Mac/);
    assert.equal(await macLink.poll(), 1);
    assert.deepEqual(received, ["Say hello in five words"]);
    await page.locator("#relay-results li p", { hasText: "Hello from the Mac" }).waitFor({ timeout: 20_000 });
    assert.match(await page.locator("#relay-results li").innerText(), /Done/);
    await checkWidth(page);

    await page.reload();
    await page.locator("#relay-panel > summary").click();
    assert.equal(await page.locator("#relay-send").isVisible(), true, "the pairing survives a reload");
    await page.getByRole("button", { name: "Remove pairing" }).click();
    assert.equal(await page.locator("#relay-send").isVisible(), true, "removal needs a second confirmation");
    await page.getByRole("button", { name: "Confirm removing pairing" }).click();
    assert.equal(await page.locator("#relay-pair").isVisible(), true);
    assert.deepEqual(violations, [], "no Content Security Policy violations");
    assert.deepEqual(errors, [], "no browser application errors");
  } finally {
    await phone.close();
    relay.close();
  }

  const id = "mobile-relay-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs relay", observations: {
      pairing: "A 360-pixel phone page rejected a malformed link, then paired from the Mac's real pairing link through a real relay. The Mac derived the identical key from the phone's hello.",
      "sealed-command": "A command typed on the phone reached the Mac's relay link as plain text only after decryption, and the Mac's reply appeared on the page. Fixture relay on loopback, not a hosted one.",
      "habit-suggestions": "The Mac's suggestion appeared above the command box with its reason, Use suggestion filled the box and told the Mac it was accepted, and the list then went away.",
      "policy-and-layout": "The page's policy allowed only its own origin and that one relay with no violations, the layout had no horizontal scroll, the pairing survived a reload, and removal needed a second confirmation.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-relay-browser [fixture] pairing, sealed-command, habit-suggestions, policy-and-layout");
}

async function verifyReviewedWorkflow(page, other, worker, deviceId) {
  const desktop = await launchDesktop(worker);
  const mac = await browser.newPage();
  mac.on("pageerror", error => errors.push(error.message));
  await signInMac(mac, desktop + "/#memory");
  await mac.getByLabel("Name", { exact: true }).fill("Fixture project");
  await mac.getByText("Writing style", { exact: true }).click();
  await mac.locator("#project-update-voice").fill(weeklyStyle);
  await mac.getByRole("button", { name: "Save project", exact: true }).click();
  await mac.locator("#project-profile-revision").filter({ hasText: "Revision 1" }).waitFor();
  const projectId = await mac.locator("#project-profile-select").inputValue();

  await openOnMac(mac, "New command");
  await mac.getByRole("link", { name: "Start a task", exact: true }).click();
  await mac.locator("#task-mode").selectOption("chat");
  await mac.locator("#composer-project").selectOption(projectId);
  await mac.locator("#runner").selectOption("ollama");
  await mac.getByText("Choose task context", { exact: true }).click();
  await mac.locator("#composer-voice").selectOption("projectUpdateVoice");
  await mac.locator("#composer-voice-preview").filter({ hasText: weeklyStyle }).waitFor();
  await mac.locator("#prompt").fill("Draft a synthetic weekly project update");
  await mac.getByRole("button", { name: "Send task", exact: true }).click();
  await mac.waitForURL(/\?task=/);
  await worker.tick();
  await mac.locator('#task-state[data-state="completed"]').waitFor();
  assert.equal(await mac.locator("#task-result").textContent(), weeklyDraft);

  const title = "Weekly fixture update";
  const filename = "weekly-fixture.md";
  await openOnMac(mac, "New command");
  await mac.getByRole("link", { name: "Start a task", exact: true }).click();
  await mac.locator("#task-mode").selectOption("workspace");
  await mac.locator("#runner").selectOption("local");
  await mac.locator("#composer-project").selectOption(projectId);
  await mac.locator("#prompt").fill("Save the reviewed weekly fixture update");
  await mac.locator("#file-path").fill(filename);
  await mac.locator("#file-content").fill(weeklyDraft);
  await mac.locator("#file-check").selectOption("text");
  await mac.locator("#workspace-grant").check();
  await mac.getByRole("button", { name: "Send task", exact: true }).click();
  await mac.waitForURL(url => url.searchParams.has("task") && store.detail(url.searchParams.get("task"))?.mode === "workspace");
  const sourceId = new URL(mac.url()).searchParams.get("task");
  await worker.tick();
  await mac.locator('#task-state[data-state="completed"]').waitFor();
  await mac.locator("#feedback-workflow").fill(title);
  await mac.getByRole("button", { name: "Save feedback" }).click();
  await mac.locator("#task-message").filter({ hasText: /feedback saved/i }).waitFor();
  await mac.getByRole("button", { name: "Run local review now" }).click();
  await mac.locator("#workflows-list").getByRole("heading", { name: title }).waitFor();
  const [workflow] = store.learning.get().workflows;
  assert.equal(workflow.evidence.taskId, sourceId);
  assert.equal(workflow.evidence.verified, true);

  assert.deepEqual((await api(page, "/api/routines")).data.items, []);
  await openOnMac(mac, "Plugins");
  await mac.getByRole("link", { name: "Phone pairing, models and Mac access" }).click();
  await mac.locator("#mobile-routines summary").click();
  await mac.locator("#mobile-routine-device").selectOption(deviceId);
  await mac.locator("#mobile-routine-workflow").selectOption(`${workflow.id}:${workflow.version}`);
  await mac.locator("#mobile-routine-files").getByText(`${filename} · Text`, { exact: true }).waitFor();
  await mac.locator("#mobile-routine-consent").check();
  await mac.getByRole("button", { name: "Allow workflow on this device" }).click();
  await mac.locator("#mobile-access-message").filter({ hasText: "The device can run this workflow revision." }).waitFor();
  const [{ id: grantId, workflowVersion }] = (await api(page, "/api/routines")).data.items;
  assert.equal(workflowVersion, workflow.version);
  assert.deepEqual((await api(other, "/api/routines")).data.items, []);

  await openFromMenu(page, "New command");
  const routine = page.getByRole("button", { name: "Run " + title });
  const before = store.list().tasks.length;
  await page.route(`**/api/routines/${grantId}/run`, route => route.abort("failed"), { times: 1 });
  await routine.click();
  await page.locator("#command-error").filter({ hasText: "Your Mac did not respond" }).waitFor();
  await page.getByRole("button", { name: "Recover receipt" }).click();
  await page.locator("#command-status").filter({ hasText: "No receipt found" }).waitFor();
  assert.equal(store.list().tasks.length, before, "checking a missing routine receipt must not run it");
  await page.route(`**/api/routines/${grantId}/run`, async route => {
    assert.equal((await route.fetch()).status(), 201);
    await route.abort("failed");
  }, { times: 1 });
  await page.getByRole("button", { name: "Retry approved submission" }).click();
  await page.locator("#command-error").filter({ hasText: "Your Mac did not respond" }).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "Recover receipt" }).click();
  await page.locator("#receipt-message").filter({ hasText: "Recovered the existing task." }).waitFor();
  assert.equal(store.list().tasks.length, before + 1);
  const taskPath = await page.getByRole("link", { name: "View task" }).getAttribute("href");
  const taskId = new URL(taskPath, page.url()).searchParams.get("task");
  await worker.tick();
  const completed = (await api(page, "/api/tasks/" + taskId)).data;
  assert.equal(completed.result.verified, true);
  assert.deepEqual(completed.result.files, [filename]);
  assert.equal(await readFile(join(dataDir, "workspaces", taskId, filename), "utf8"), weeklyDraft);
  assert.doesNotMatch(JSON.stringify(completed), /fixture project|Use the headings/i);
  assert.equal((await api(other, "/api/tasks/" + taskId)).status, 404);

  await openOnMac(mac, "Settings");
  const editor = mac.locator("#workflows-list").getByRole("listitem").filter({ has: mac.getByRole("heading", { name: title }) });
  await editor.getByText("Replay or schedule", { exact: true }).click();
  const due = new Date(now() + 2 * 60_000);
  const time = `${String(due.getHours()).padStart(2, "0")}:${String(due.getMinutes()).padStart(2, "0")}`;
  await editor.getByLabel("Repeat").selectOption(String(due.getDay()), { timeout: 8000 });
  await editor.getByLabel("Send receipt to").selectOption(grantId, { timeout: 8000 });
  await editor.getByLabel("Replay time").fill(time);
  await editor.getByRole("checkbox", { name: "Approve this version, schedule, and receipt destination" }).check();
  await editor.getByRole("button", { name: "Schedule replay", exact: true }).click();
  await mac.locator("#memory-message").filter({ hasText: "Workflow schedule saved." }).waitFor();
  const [schedule] = store.learning.get().schedules;
  assert.equal(schedule.weekday, due.getDay());
  assert.equal(schedule.mobileRoutineGrantId, grantId);
  assert.equal(schedule.workflowVersion, workflow.version);
  const sharedBefore = (await api(page, "/api/today")).data.tasks.length;
  const offset = timeOffset;
  timeOffset = due.valueOf() - Date.now();
  const nextWeek = new Date(due);
  nextWeek.setDate(due.getDate() + 7);
  let scheduled;
  try {
    await worker.tick();
    const ownerTaskList = (await api(page, "/api/today")).data.tasks;
    assert.equal(ownerTaskList.length, sharedBefore + 1);
    scheduled = ownerTaskList.find(task => store.detail(task.id).timeline.some(entry => entry.kind === "scheduled-occurrence" && entry.scheduleId === schedule.id));
    assert.equal(scheduled.state, "completed");
    assert.equal(await readFile(join(dataDir, "workspaces", scheduled.id, filename), "utf8"), weeklyDraft);
    const inbox = (await api(page, "/api/inbox")).data.items.filter(event => event.taskId === scheduled.id);
    const completion = inbox.filter(event => event.kind === "completed");
    assert.equal(completion.length, 1);
    assert.equal((await api(other, "/api/tasks/" + scheduled.id)).status, 404);
    const inboxPage = await page.context().newPage();
    try {
      await inboxPage.goto(new URL(`/?event=${encodeURIComponent(completion[0].id)}`, page.url()).href);
      const event = inboxPage.locator('#inbox-list [data-highlight="true"]');
      await event.waitFor();
      assert.equal(await event.getByRole("link").getAttribute("href"), "/?task=" + scheduled.id);
    } finally { await inboxPage.close(); }
    const restarted = createStore(join(dataDir, "tasks.sqlite"), now, fixtureStoreOptions);
    try {
      await createWorker(restarted, null, { dataDir }).tick();
      assert.equal(restarted.mobile.tasks(deviceId).length, sharedBefore + 1);
    } finally { restarted.close(); }
    const nextDay = `${nextWeek.getFullYear()}-${String(nextWeek.getMonth() + 1).padStart(2, "0")}-${String(nextWeek.getDate()).padStart(2, "0")}`;
    assert.equal(store.learning.get().schedules[0].nextDay, nextDay);
  } finally { timeOffset = offset; }

  await openOnMac(mac, "Plugins");
  await mac.getByRole("link", { name: "Phone pairing, models and Mac access" }).click();
  await mac.getByRole("button", { name: `Revoke ${title} on Fixture phone`, exact: true }).click();
  await mac.locator("#mobile-access-message").filter({ hasText: "Workflow access revoked." }).waitFor();
  assert.deepEqual((await api(page, "/api/routines")).data.items, []);
  assert.equal((await api(page, "/api/tasks/" + taskId)).status, 200);
  assert.equal((await api(page, "/api/tasks/" + scheduled.id)).status, 200);
  assert.ok(store.learning.get().schedules[0].needsApproval);
  timeOffset = nextWeek.valueOf() - Date.now();
  try {
    await worker.tick();
    assert.equal((await api(page, "/api/today")).data.tasks.length, sharedBefore + 1);
    assert.equal(store.learning.get().schedules[0].enabled, false);
  } finally { timeOffset = offset; }
}

async function verifySlackActions(page, worker, deviceId) {
  const mode = page.locator("#mode");
  const writer = page.locator("#slack-workspace");
  assert.ok(store.mobile.setActionAccess(deviceId, slackAccount.bindingId, true, "slack.reply"));
  await page.getByRole("button", { name: "New command" }).click();
  await mode.selectOption("slack-post");
  await page.locator("#slack-action-status").filter({ hasText: "Link Slack channel-post access" }).waitFor();
  assert.equal(await writer.locator("option").count(), 1);

  assert.ok(store.mobile.setActionAccess(deviceId, slackAccount.bindingId, true, "slack.post"));
  for (const [posting, success, exactText] of [[true, true, "  Fixture <literal> Slack post\nline two "],
    [true, false, "Fixture unconfirmed Slack post"], [false, true, "Fixture Slack thread reply"]]) {
    if (slackWrites.length) {
      await openFromMenu(page, "New command");
    } else await mode.selectOption("chat");
    await mode.selectOption(posting ? "slack-post" : "external-action");
    await writer.selectOption(slackAccount.bindingId);
    await page.getByLabel(posting ? "Final Slack post" : "Final Slack reply").fill(exactText);
    await page.getByLabel(posting ? "Link to the public Slack channel" : "Link to the parent Slack message").fill(posting ? slackChannel : slackThread);
    const beforeReview = slackWrites.length;
    const previewRequest = page.waitForRequest(request => request.url().endsWith("/api/commands/preview"));
    await page.getByRole("button", { name: "Review command" }).click();
    const { action } = (await previewRequest).postDataJSON();
    assert.deepEqual(action, { operation: posting ? "slack.post" : "slack.reply", bindingId: slackAccount.bindingId, text: exactText,
      ...(posting ? { channelLink: slackChannel, userId: slackAccount.userId } : { threadLink: slackThread }) });
    await page.getByRole("heading", { name: posting ? "Exact post to send" : "Exact reply to send" }).waitFor();
    assert.equal(await page.locator("#review-reply-text").textContent(), exactText);
    const scope = await page.locator("#review-scope").innerText();
    assert.match(scope, /fixture\.slack\.com as U123456/);
    assert.ok(scope.includes(posting ? slackChannel : slackThread));
    assert.ok((await page.locator("#review-checks").innerText()).includes(posting ? "public channel" : "approved thread"));
    assert.equal(slackWrites.length, beforeReview);
    await page.getByRole("button", { name: posting ? "Approve and post to Slack" : "Approve and send reply" }).click();
    const task = page.getByRole("link", { name: "View task" });
    await task.waitFor();
    await worker.tick();
    await task.click();
    const link = page.getByRole("link", { name: !posting ? "Open reply in Slack" : success ? "Open post in Slack" : "Check the approved Slack channel" });
    await link.waitFor();
    const expectedLink = posting ? (success ? slackPermalink : slackChannel) : `${slackPermalink}?thread_ts=1733300000.123456&cid=C123456`;
    assert.equal(await link.getAttribute("href"), expectedLink);
    assert.equal(await page.getByRole("button", { name: "Resume task" }).count(), 0);
    await checkWidth(page);
  }
  assert.equal(slackWrites.length, 3);
}

async function verifyExactSlackReply(worker, origin, emulation) {
  const phone = await browser.newContext(emulation);
  const mac = await browser.newPage();
  const deviceName = "Exact Slack reply phone";
  const text = "  Final fixture reply <literal>\nOne line stays exact. ";
  const staleText = "Unsubmitted exact Slack reply fixture";
  const endpoint = "/api/commands/exact-slack-reply";
  const before = slackWrites.length;
  const policy = verb => mac.getByRole("button", { name: `${verb} exact Slack reply sending in fixture.slack.com as U123456 on ${deviceName}`, exact: true });
  try {
    const page = await pair(phone, deviceName, origin);
    const { id: deviceId } = store.mobile.devices().find(device => device.name === deviceName);
    assert.ok(store.mobile.setActionAccess(deviceId, slackAccount.bindingId, true, "slack.reply"));
    await signInMac(mac, await launchDesktop(worker) + "/#connections");
    const send = page.getByRole("button", { name: "Send exact Slack reply", exact: true });
    const reviewSection = page.locator("#review");
    const fillReply = async message => {
      await page.locator("#mode").selectOption("external-action");
      await page.locator("#slack-workspace").selectOption(slackAccount.bindingId);
      await page.getByLabel("Link to the parent Slack message").fill(slackThread);
      await page.getByLabel("Final Slack reply").fill(message);
    };
    await fillReply(text);
    assert.equal(await send.isVisible(), false);
    assert.ok(await page.getByRole("button", { name: "Review command", exact: true }).isVisible());
    await policy("Allow").click();
    await policy("Revoke").waitFor();
    await page.reload();
    await fillReply(text);
    await send.waitFor();

    // Scripted activation is not the owner's explicit send gesture.
    await send.evaluate(button => button.click());
    assert.equal(store.mobile.tasks(deviceId).length, 0);
    await page.route("**" + endpoint, async route => {
      const response = await route.fetch();
      const saved = await response.json();
      await route.fulfill({ response, json: { ...saved, slackThread: { ...saved.slackThread, userId: "U777777" } } });
    }, { times: 1 });
    await send.click();
    await page.locator("#command-error").filter({ hasText: "did not confirm the exact Slack sender" }).waitFor();
    assert.equal(store.mobile.tasks(deviceId).length, 0);

    let accepted;
    await page.route("**/api/commands/approve", async route => {
      const reply = await route.fetch();
      assert.equal(reply.status(), 201);
      accepted = { ...(await reply.json()), approval: route.request().postDataJSON() };
      await route.abort("failed");
    }, { times: 1 });
    await send.click();
    await page.locator("#command-error").filter({ hasText: "Your Mac did not respond" }).waitFor();
    assert.equal(await reviewSection.isVisible(), false);
    assert.deepEqual(Object.keys(accepted.approval).sort(), ["digest", "requestId"]);
    const storage = await page.evaluate(() => JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]));
    assert.ok(!storage.includes("Final fixture reply"));
    await page.reload();
    await page.getByRole("button", { name: "Recover receipt", exact: true }).click();
    await page.locator("#receipt-message").filter({ hasText: "Recovered the existing task." }).waitFor();
    assert.deepEqual(await api(page, "/api/commands/approve", accepted.approval), { status: 200, data: { taskId: accepted.taskId, created: false } });
    await worker.tick();
    assert.deepEqual(slackWrites.slice(before), [text]);
    await page.getByRole("link", { name: "View task", exact: true }).click();
    const link = page.getByRole("link", { name: "Open reply in Slack", exact: true });
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), `${slackPermalink}?thread_ts=1733300000.123456&cid=C123456`);

    const stale = await api(page, endpoint, { requestId: randomUUID(), mode: "external-action", runner: "local",
      action: { operation: "slack.reply", bindingId: slackAccount.bindingId, userId: slackAccount.userId, threadLink: slackThread, text: staleText } });
    assert.equal(stale.status, 200);
    const db = new DatabaseSync(join(dataDir, "tasks.sqlite"), { readOnly: true });
    try {
      const draft = db.prepare("SELECT approved_input FROM mobile_commands WHERE request_id=?").get(stale.data.requestId).approved_input;
      assert.ok(!draft.includes(staleText) && !draft.includes(slackThread));
    } finally { db.close(); }
    await policy("Revoke").click();
    await policy("Allow").waitFor();
    assert.equal((await api(page, "/api/commands/approve", { requestId: stale.data.requestId, digest: stale.data.digest })).status, 410);
    await openFromMenu(page, "New command");
    await fillReply(staleText);
    assert.equal(await send.isVisible(), false);
    assert.ok(await page.getByRole("button", { name: "Review command", exact: true }).isVisible());
    assert.deepEqual(slackWrites.slice(before), [text]);
    await checkWidth(page);
    assert.deepEqual(errors, []);
  } finally { await Promise.all([phone.close(), mac.close()]); }

  const id = "mobile-slack-exact-reply-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs slack-exact-reply", observations: {
      policy: "The Mac enabled one-step approval for the exact paired phone and Slack reply grant, then revoked it without removing the ordinary review option.",
      intent: "The phone rejected a scripted send click and a preview with a substituted sender. One real click approved the exact selected Slack thread and literal text.",
      receipt: "A lost approval response recovered the original receipt. The worker dispatched one reply, and the phone opened its checked thread link.",
      privacy: "The phone retained no reply text in persistent browser storage and the pending server record held neither reply text nor parent link.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-slack-exact-reply-browser [fixture]");
}

async function verifySlackReplyHandoff(worker, origin, emulation) {
  const [mac, phoneContext, otherContext] = await Promise.all([browser.newPage(), browser.newContext(emulation), browser.newContext(emulation)]);
  const name = "Selected Android Slack reviewer";
  const otherName = "Other Android Slack reviewer";
  const literal = "  Fixture handoff <literal>\nThis line and spacing must stay. ";
  const phonePath = "/api/slack-reply-handoffs";
  const macPath = "/api/mobile/slack-reply-handoffs";
  const before = slackWrites.length;
  const desktop = await launchDesktop(worker);
  const phone = await pair(phoneContext, name, origin);
  timeOffset += 1000;
  const other = await pair(otherContext, otherName, origin);
  const findDeviceId = deviceName => store.mobile.devices().find(item => item.name === deviceName).id;
  const deviceId = findDeviceId(name);
  const otherId = findDeviceId(otherName);
  assert.ok(store.mobile.setActionAccess(deviceId, slackAccount.bindingId, true, "slack.reply"));
  assert.ok(store.mobile.setActionAccess(otherId, slackAccount.bindingId, true, "slack.reply"));
  for (const id of [deviceId, otherId]) {
    assert.ok(store.engagement.settings(id, { enabled: true, kinds: ["decision"], sources: ["slack"],
      quietStart: "00:00", quietEnd: "00:00", timeZone: "UTC" }));
    assert.ok(store.engagement.subscription(id, { kind: "fcm", token: `browser-push-fixture-${id}` }));
  }
  try {
    await signInMac(mac, desktop + "/#chat");
    await mac.locator("#task-mode").selectOption("external-action");
    await mac.locator("#slack-writer").selectOption(slackAccount.bindingId);
    await mac.locator("#slack-thread").fill(slackThread);
    await mac.locator("#slack-reply").fill(literal);
    await mac.locator("#slack-handoff-device").selectOption(deviceId);
    const staging = mac.waitForResponse(response => response.url().endsWith(macPath) && response.request().method() === "POST");
    await mac.locator("#slack-handoff-stage").click();
    const staged = await staging;
    assert.ok(staged.ok());
    const draft = await staged.json();
    assert.deepEqual(staged.request().postDataJSON().action, { operation: "slack.reply", bindingId: slackAccount.bindingId,
      userId: slackAccount.userId, threadLink: slackThread, text: literal });
    assert.equal(draft.deviceId, deviceId);
    assert.equal(draft.taskId, null);
    await mac.locator("#slack-handoff-cancel").waitFor();
    const pendingDB = new DatabaseSync(join(dataDir, "tasks.sqlite"), { readOnly: true });
    try {
      const pendingRow = pendingDB.prepare("SELECT * FROM mobile_slack_reply_handoffs WHERE request_id = ?").get(draft.requestId);
      assert.ok(pendingRow && !JSON.stringify(pendingRow).includes("Fixture handoff") && !JSON.stringify(pendingRow).includes(slackThread));
    } finally { pendingDB.close(); }

    const detailPath = `${phonePath}/${draft.requestId}`;
    const approval = { requestId: draft.requestId, digest: draft.digest };
    assert.deepEqual(await api(other, phonePath), { status: 200, data: { items: [] } });
    assert.equal((await api(other, detailPath)).status, 404);
    const denied = await api(other, "/api/commands/approve", approval);
    assert.ok(denied.status >= 400 && denied.status < 500);
    assert.deepEqual(denied, await api(other, "/api/commands/approve", { ...approval, requestId: randomUUID() }));
    assert.equal(store.mobile.tasks(deviceId).length, 0);
    assert.equal(slackWrites.length, before);

    const deliveries = store.engagement.dueDeliveries({ web: false });
    assert.equal(deliveries.length, 1);
    const [delivery] = deliveries;
    assert.equal(delivery.deviceId, deviceId);
    assert.equal(delivery.notification.title, "Personal Agent");
    assert.equal(delivery.notification.body, "A task is ready for your review.");
    assert.notEqual(delivery.notification.id, draft.requestId);
    assert.doesNotMatch(JSON.stringify(delivery.notification), /Fixture handoff|fixture\.slack|U123456/);
    assert.ok(store.engagement.deliveryCurrent(delivery));
    assert.ok(store.engagement.settleDelivery({ ...delivery, success: true }));
    assert.deepEqual(store.engagement.dueDeliveries(), []);
    const event = delivery.notification.id;
    await Promise.all([phone.goto(`${origin}/?event=${event}`), other.goto(`${origin}/?event=${event}`)]);
    await phone.locator(`#event-${event}[data-highlight="true"]`).waitFor();
    assert.equal(await phone.locator(`#event-${event}`).evaluate(row => document.activeElement === row), true);
    await other.locator("#inbox-event-status").filter({ hasText: "no longer in your Inbox" }).waitFor();
    assert.equal(await other.getByRole("button", { name: "Open Slack reply review" }).count(), 0);
    const open = phone.getByRole("button", { name: "Open Slack reply review" });
    const review = phone.locator("#slack-handoff-review");
    for (const change of [draft => { draft.review.slackThread.channelId = "C987654"; },
      draft => { draft.review.text = "Substituted reply."; }]) {
      await phone.route(`**${detailPath}`, async route => {
        const response = await route.fetch();
        const result = await response.json();
        change(result);
        await route.fulfill({ response, json: result });
      }, { times: 1 });
      await open.click();
      await phone.locator("#slack-handoff-status").filter({ hasText: "did not return an exact pending Slack reply" }).waitFor();
      assert.equal(await review.isVisible(), false);
    }
    await open.click();
    await review.waitFor();
    assert.equal(await phone.locator("#slack-handoff-text").textContent(), literal);
    for (const value of [slackAccount.workspaceLabel, slackAccount.userId, "C123456", "1733300000.123456", slackThread]) {
      assert.ok((await review.innerText()).includes(value));
    }
    await checkWidth(phone);
    await phone.locator("#slack-handoff-close").click();
    assert.equal(await phone.locator("#slack-handoff-text").textContent(), "");
    await open.click();
    const approve = phone.getByRole("button", { name: "Approve and send this Slack reply" });
    await approve.waitFor();
    await approve.evaluate(button => button.click());
    assert.equal(store.mobile.tasks(deviceId).length, 0);

    let saved;
    await phone.route("**/api/commands/approve", async route => {
      assert.deepEqual(route.request().postDataJSON(), approval);
      const response = await route.fetch();
      assert.ok(response.ok());
      saved = await response.json();
      await route.abort("failed");
    }, { times: 1 });
    await approve.click();
    await phone.locator("#slack-handoff-status").filter({ hasText: "response was interrupted" }).waitFor();
    assert.equal(await phone.locator("#slack-handoff-text").textContent(), "");
    const storage = await phone.evaluate(() => JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]));
    assert.ok(!storage.includes("Fixture handoff") && !storage.includes(slackThread));
    await phone.reload();
    const task = phone.getByRole("link", { name: "View Slack reply task", exact: true });
    await task.waitFor();
    assert.equal(await task.getAttribute("href"), `/?task=${saved.taskId}`);
    assert.equal(await phone.locator(`#event-${event}`).count(), 0);
    assert.deepEqual((await api(phone, "/api/commands/approve", approval)).data, { created: false, taskId: saved.taskId });
    assert.equal(store.mobile.tasks(deviceId).length, 1);
    await worker.tick();
    assert.deepEqual(slackWrites.slice(before), [literal]);
    await task.click();
    const checked = phone.getByRole("link", { name: "Open reply in Slack", exact: true });
    await checked.waitFor();
    const verifiedLink = `${slackPermalink}?thread_ts=1733300000.123456&cid=C123456`;
    assert.equal(await checked.getAttribute("href"), verifiedLink);
    const approvedText = phone.locator("#task-slack-handoff-text");
    assert.equal(await approvedText.textContent(), literal);
    await mac.goto(`${desktop}/?task=${saved.taskId}#task-detail`);
    await mac.locator("#task-detail").waitFor();
    const macReceipt = mac.locator(`#task-detail a[href="${verifiedLink}"]`);
    await macReceipt.waitFor();
    assert.equal((await api(other, `/api/tasks/${saved.taskId}`)).status, 404);
    store.mobile.setActionAccess(deviceId, slackAccount.bindingId, false, "slack.reply");
    assert.deepEqual(await api(phone, phonePath), { status: 200, data: { items: [] } });
    assert.equal((await api(phone, `/api/tasks/${saved.taskId}`)).status, 404);
    await phone.evaluate(() => window.dispatchEvent(new Event("online")));
    await phone.locator("#task-error").waitFor();
    assert.equal(await approvedText.textContent(), "");
    assert.ok(store.mobile.setActionAccess(deviceId, slackAccount.bindingId, true, "slack.reply"));
    assert.equal((await api(phone, `/api/tasks/${saved.taskId}`)).status, 404);
    assert.ok(await macReceipt.isVisible());
    assert.deepEqual(errors, []);
  } finally { await Promise.all([mac.close(), phoneContext.close(), otherContext.close()]); }

  const id = "mobile-slack-reply-handoff-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs slack-reply-handoff", observations: {
      scope: "The Mac composer staged one reply to the selected Android Inbox. A second phone with its own writer grant could not find, open, or approve it.",
      review: "The phone rejected an inconsistent channel and modified literal text, displayed the exact sender, parent and literal text, and required a deliberate approval. Pending server and phone storage held no reply text or parent link.",
      receipt: "A lost approval response recovered the original task from the Inbox. One fixture write produced the same checked Slack link in both dashboards.",
      revocation: "The phone lost access to the handoff and its receipt on revocation. Regrant did not revive it. The Mac kept the checked receipt.",
      "approval-alert": "The decision outbox created one generic FCM lease with an opaque event identifier. Its authenticated link focused the pending Inbox review on the selected phone. The same URL on another paired phone revealed no review. Approval removed the old Inbox item.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-slack-reply-handoff-browser [fixture]");
}

async function verifySlackRead(worker, origin, emulation) {
  const [mac, context, otherContext] = await Promise.all([browser.newPage(), browser.newContext(emulation), browser.newContext(emulation)]);
  const name = "Slack reader fixture phone";
  const bindingId = readSlackWorkspace.bindingId;
  const workspace = readSlackWorkspace.workspaceLabel;
  try {
    const phone = await pair(context, name, origin);
    timeOffset += 1000;
    const other = await pair(otherContext, "Separate Slack reader", origin);
    await signInMac(mac, await launchDesktop(worker) + "/#connections");
    const policy = verb => mac.getByRole("button", { name: `${verb} Slack history in ${workspace} on ${name}`, exact: true });
    await phone.locator("#mode").selectOption("slack-read");
    await phone.locator("#slack-read-status").getByText("Allow Slack history for this phone", { exact: false }).waitFor();
    assert.equal(await phone.locator("#save-draft").isVisible(), false);
    assert.equal(await phone.locator("#review-command").isEnabled(), false);
    await policy("Allow").click();
    await policy("Revoke").waitFor();
    assert.deepEqual(await api(other, "/api/slack-reads"), { status: 200, data: { workspaces: [] } });
    assert.equal((await api(other, "/api/slack-reads/channels", { bindingId, cursor: null })).status, 403);
    await phone.reload();
    await phone.locator("#mode").selectOption("slack-read");
    await phone.locator("#slack-read-workspace").selectOption(bindingId);
    await phone.locator("#slack-read-find").click();
    await phone.locator("#slack-read-more").click();
    await phone.locator(`#slack-read-channels button[data-channel-id="${readSlackChannel}"]`).click();
    assert.equal(await phone.locator("#slack-read-channel").inputValue(), readSlackChannel);
    await phone.locator("#slack-read-start").fill("2026-12-04T10:00");
    await phone.locator("#slack-read-end").fill("2026-12-04T11:00");
    await phone.locator("#slack-read-channel").fill(`https://app.slack.com/client/T999999/${readSlackChannel}`);
    await phone.locator("#review-command").click();
    await phone.locator("#command-error").filter({ hasText: "channel link or ID from the selected Slack workspace" }).waitFor();
    await phone.locator("#slack-read-channel").fill(`https://app.slack.com/client/${readSlackWorkspace.teamId}/${readSlackChannel}`);
    const endpoint = "**/api/commands/preview";
    await phone.route(endpoint, async route => {
      const old = await route.fetch();
      const view = await old.json();
      await route.fulfill({ response: old, json: { ...view, slackRead: { ...view.slackRead, channelId: "C111111" } } });
    }, { times: 1 });
    await phone.locator("#review-command").click();
    await phone.locator("#command-error").filter({ hasText: "exact Slack workspace, channel, and dates" }).waitFor();
    await phone.locator("#review-command").click();
    const approval = phone.getByRole("button", { name: "Approve Slack history read", exact: true });
    await approval.waitFor();
    const reviewed = await phone.locator("#review-scope").innerText();
    assert.ok(reviewed.includes(workspace) && reviewed.includes(readSlackChannel));
    assert.deepEqual(readSlackCalls, []);
    let accepted;
    await phone.route("**/api/commands/approve", async route => {
      const reply = await route.fetch();
      assert.equal(reply.status(), 201);
      accepted = await reply.json();
      await route.abort("failed");
    }, { times: 1 });
    await approval.click();
    await phone.locator("#command-error").filter({ hasText: "Your Mac did not respond" }).waitFor();
    await phone.reload();
    await phone.getByRole("button", { name: "Recover receipt", exact: true }).click();
    await phone.locator("#receipt-message").filter({ hasText: "Recovered the existing task." }).waitFor();
    await worker.tick();
    const path = `/api/tasks/${accepted.taskId}`;
    await phone.getByRole("link", { name: "View task", exact: true }).click();
    await phone.locator("#task-result").filter({ hasText: readSlackMessage }).waitFor();
    assert.ok((await phone.locator("#task-slack-read").innerText()).includes(readSlackChannel));
    assert.deepEqual(readSlackCalls, [readSlackChannel]);
    assert.equal((await api(other, path)).status, 404);
    const storage = await phone.evaluate(() => JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]));
    for (const privateValue of [workspace, readSlackChannel, readSlackMessage]) assert.ok(!storage.includes(privateValue));

    await policy("Revoke").click();
    await policy("Allow").waitFor();
    assert.equal((await api(phone, path)).status, 404);
    await phone.locator("#task-result").waitFor({ state: "hidden" });
    assert.deepEqual((await api(phone, "/api/today")).data.tasks, []);
    assert.ok((await api(phone, "/api/inbox")).data.items.every(item => item.taskId !== accepted.taskId));
    await policy("Allow").click();
    await policy("Revoke").waitFor();
    assert.equal((await api(phone, path)).status, 404);
    assert.deepEqual(errors, []);
  } finally { await Promise.all([mac.close(), context.close(), otherContext.close()]); }

  const id = "mobile-slack-read-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(), method: "node scripts/verify-mobile.mjs slack-read", observations: {
    grant: "The Mac allowed one named phone to browse one linked Slack workspace and verified another paired phone had no access.",
    review: "Android loaded a second channel page, selected one exact channel and range, rejected a changed review and required one approval before history was read.",
    receipt: "After a lost approval response, the phone recovered one checked result. No Slack scope or message text was saved in browser storage.",
    revocation: "Revocation hid the receipt, result, Today row and Inbox event. Regrant could not revive the previous receipt.",
  } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-slack-read-browser [fixture]");
}

async function verifyMacFileShare(worker, origin, emulation) {
  const desktop = await launchDesktop(worker);
  const [mac, firstPhone, secondPhone] = await Promise.all([browser.newPage(), browser.newContext(emulation), browser.newContext(emulation)]);
  const deviceName = "Mac file share Android";
  const privatePrompt = "Private fixture prompt only visible on the Mac";
  const filename = "mac-file-share-check.json";
  const verifiedText = '{"result":"exact checked bytes"}\n';
  const sha256 = createHash("sha256").update(verifiedText).digest("hex");
  try {
    const phone = await pair(firstPhone, deviceName, origin);
    timeOffset += 1000;
    const other = await pair(secondPhone, "Other Mac file share phone", origin);
    const { id: deviceId } = store.mobile.devices().find(device => device.name === deviceName);
    await signInMac(mac, desktop);
    const created = await macTask(mac, { prompt: privatePrompt, mode: "workspace", runner: "local", grant: true,
      operation: { path: filename, content: verifiedText, check: "json" } });
    assert.equal(created.status, 201);
    const { taskId } = created.data;
    const taskPath = `/api/tasks/${taskId}`;
    await worker.tick();
    await mac.goto(`${desktop}/?task=${taskId}`);
    const panel = mac.locator("#task-mobile-file-share");
    const grant = mac.locator("#task-mobile-file-share-grant");
    await panel.waitFor();
    const review = await panel.innerText();
    assert.ok(review.includes(filename) && review.includes(sha256));
    assert.equal(await grant.isEnabled(), false);
    assert.equal((await api(phone, taskPath)).status, 404);
    await mac.locator("#task-mobile-file-share-device").selectOption({ label: deviceName });
    const [request] = await Promise.all([
      mac.waitForRequest(request => request.url().endsWith(`${taskPath}/mobile-file-share`)),
      grant.click(),
    ]);
    assert.deepEqual(request.postDataJSON(), { deviceId, sha256, allowed: true });
    const revoke = mac.locator(`#task-mobile-file-share-grants [data-device-id="${deviceId}"] .task-mobile-file-share-revoke`);
    await revoke.waitFor();

    await openFromMenu(phone, "Tasks");
    const row = phone.locator('#task-list [data-shared-from-mac="true"]');
    await row.waitFor();
    assert.equal(await row.count(), 1);
    assert.equal(await row.locator(".shared-mac-file-name").textContent(), filename);
    await row.getByRole("link").click();
    await phone.locator("#task-shared-from-mac").waitFor();
    const { status, data } = await api(phone, taskPath);
    assert.equal(status, 200);
    assert.equal(data.id, taskId);
    assert.equal(data.result.verified, true);
    assert.deepEqual(data.sharedFile, { name: filename, bytes: Buffer.byteLength(verifiedText), sha256 });
    const details = phone.locator("#task-shared-file-details");
    assert.ok((await details.innerText()).includes(sha256));
    assert.ok(!JSON.stringify(data).includes(privatePrompt) && !JSON.stringify(data).includes(dataDir));
    assert.equal(await phone.locator("#cancel").isVisible(), false);
    assert.equal(await phone.locator("#resume").isVisible(), false);
    assert.equal((await api(phone, `${taskPath}/cancel`, {})).status, 404);
    assert.equal((await api(other, taskPath)).status, 404);
    assert.equal((await api(other, "/api/today")).data.tasks.some(task => task.id === taskId), false);

    const { items } = (await api(phone, "/api/inbox")).data;
    assert.equal(items.length, 1);
    const [event] = items;
    assert.equal(event.kind, "completed");
    assert.equal(event.title, "Personal Agent");
    assert.ok(!JSON.stringify(event).includes(filename) && !JSON.stringify(event).includes(sha256));
    assert.notEqual(event.taskId, taskId);
    assert.deepEqual((await api(other, "/api/inbox")).data.items, []);
    const eventTask = `/api/tasks/${event.taskId}`;
    assert.equal((await api(other, eventTask)).status, 404);
    await phone.goto(`${origin}/?event=${event.id}`);
    await phone.locator(`#event-${event.id}`).getByRole("link", { name: "View task", exact: true }).click();
    await phone.locator("#task-shared-from-mac").waitFor();
    assert.equal(new URL(phone.url()).searchParams.get("task"), event.taskId);

    await writeFile(join(dataDir, "workspaces", taskId, filename), '{"result":"later unshared bytes"}\n');
    await phone.reload();
    await phone.locator("#task-shared-from-mac").waitFor();
    const [download] = await Promise.all([
      phone.waitForEvent("download"),
      phone.locator("#task-files button").click(),
    ]);
    assert.equal(download.suggestedFilename(), filename);
    assert.equal(await readFile(await download.path(), "utf8"), verifiedText);
    const storage = await phone.evaluate(() => JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]));
    assert.ok(!storage.includes(verifiedText) && !storage.includes(privatePrompt));
    await checkWidth(phone);

    await revoke.click();
    await revoke.waitFor({ state: "detached" });
    assert.equal((await api(phone, taskPath)).status, 404);
    assert.equal((await api(phone, `${taskPath}/file?name=${filename}`)).status, 404);
    assert.equal((await api(phone, eventTask)).status, 404);
    assert.deepEqual((await api(phone, "/api/inbox")).data.items, []);
    await phone.locator("#task-shared-from-mac").waitFor({ state: "hidden" });
    await openFromMenu(phone, "Tasks");
    await row.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await Promise.all([mac.close(), firstPhone.close(), secondPhone.close()]); }

  const id = "mobile-mac-file-share-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs mac-file-share", observations: {
      scope: "The Mac dashboard showed the file fingerprint and granted view and download to one named phone. The other independently paired phone could not view the receipt.",
      receipt: "The Android-sized HTTPS browser reopened the same verified task and downloaded the checked bytes even after the Mac workspace file changed.",
      authority: "The shared receipt contained neither the original prompt nor host path. It had no controls for changing the task, and its attempted cancel request received 404.",
      revocation: "The Mac revoked this receipt share. The phone lost both the receipt and download and removed the task from Today.",
      inbox: "The paired phone saw one generic completion event. The event opened a grant-specific receipt with the exact filename, size and checksum. The second phone had no access, and the link stopped working after revocation.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-mac-file-share-browser [fixture]");
}

async function verifySlackDirect(page, other, worker, deviceId) {
  const text = "  Private <fixture> Slack message\nline two ";
  async function changeAccess(allowed) {
    const mac = await browser.newPage();
    try {
      await signInMac(mac, "http://127.0.0.1:" + desktopServer.address().port + "/#connections");
      const label = (allowed ? "Allow" : "Revoke") + " Slack existing direct messages in fixture.slack.com as U123456 on Fixture phone";
      const message = allowed ? "This device can approve Slack existing direct messages" : "This device’s access to Slack existing direct messages was revoked";
      await mac.getByRole("button", { name: label, exact: true }).click();
      await mac.locator("#mobile-access-message").filter({ hasText: message }).waitFor();
      assert.equal(store.mobile.hasActionAccess(deviceId, slackAccount.bindingId, "slack.dm"), allowed);
    } finally { await mac.close(); }
  }
  await openFromMenu(page, "New command");
  await page.locator("#mode").selectOption("slack-dm");
  await page.locator("#slack-action-status").filter({ hasText: "Link Slack direct-message access" }).waitFor();
  assert.equal(await page.locator("#slack-workspace option").count(), 1);
  await changeAccess(true);
  await page.locator("#mode").selectOption("chat");
  await page.locator("#mode").selectOption("slack-dm");
  assert.deepEqual((await api(other, "/api/external-actions")).data.destinations, []);
  await page.locator("#slack-workspace").selectOption(slackAccount.bindingId);
  await page.getByLabel("Slack direct conversation link").fill(slackDirectLink);
  await page.getByLabel("Recipient’s Slack member ID").fill(slackRecipient);
  await page.getByLabel("Final Slack direct message").fill(text);
  assert.equal(await page.locator("#save-draft").isVisible(), false);
  await page.locator("#mode").selectOption("chat");
  assert.equal(await page.locator("#prompt").inputValue(), "");
  await page.locator("#mode").selectOption("slack-dm");
  await page.locator("#slack-workspace").selectOption(slackAccount.bindingId);
  assert.equal(await page.getByLabel("Final Slack direct message").inputValue(), text);

  const review = page.getByRole("button", { name: "Review command" });
  await page.route("**/api/commands/preview", async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, slackDirect: { ...json.slackDirect, recipientId: "W999999" } } });
  }, { times: 1 });
  await review.click();
  await page.locator("#command-error").filter({ hasText: "did not return the exact Slack direct conversation and recipient" }).waitFor();
  assert.equal(slackDirectWrites.length, 0);
  const previewRequest = page.waitForRequest(request => request.url().endsWith("/api/commands/preview"));
  await review.click();
  assert.deepEqual((await previewRequest).postDataJSON().action, { operation: "slack.dm", bindingId: slackAccount.bindingId,
    userId: slackAccount.userId, channelLink: slackDirectLink, recipientId: slackRecipient, text });
  await page.getByRole("heading", { name: "Exact direct message to send" }).waitFor();
  assert.equal(await page.locator("#review-reply-text").textContent(), text);
  assert.match(await page.locator("#review-scope").innerText(), /W123456/);
  assert.equal(slackDirectWrites.length, 0);
  await checkWidth(page);
  await page.getByRole("button", { name: "Approve and send Slack DM" }).click();
  const task = page.getByRole("link", { name: "View task" });
  await task.waitFor();
  await worker.tick();
  await task.click();
  const link = page.getByRole("link", { name: "Open direct message in Slack" });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), slackDirectPermalink);
  assert.match(await page.locator("#task-slack-direct").innerText(), /W123456/);
  const phoneStorage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  assert.equal(phoneStorage.includes("Private <fixture> Slack message"), false);
  assert.equal(phoneStorage.includes(slackRecipient), false);
  assert.equal((await api(other, "/api/tasks/" + new URL(page.url()).searchParams.get("task"))).status, 404);
  assert.deepEqual(slackDirectWrites, [text]);
  await changeAccess(false);
}

async function verifySlackBatch(page, other, worker, deviceId) {
  const reply = "  Exact Slack batch reply <sample>literal</sample>\nNext line. ";
  const dm = "Private Slack batch message for its approved existing conversation.";
  const bindingId = slackAccount.bindingId;
  const expected = [
    { operation: "slack.reply", bindingId, threadLink: slackThread, text: reply },
    { operation: "slack.post", bindingId, userId: slackAccount.userId, channelLink: slackChannel, text: unknownSlackBatchPost },
    { operation: "slack.dm", bindingId, userId: slackAccount.userId, channelLink: slackDirectLink, recipientId: slackRecipient, text: dm },
  ];
  const mode = page.locator("#mode");
  const drafts = page.locator("#slack-batch-drafts li");
  const add = page.getByRole("button", { name: "Add to Slack batch", exact: true });
  const review = page.getByRole("button", { name: "Review Slack batch", exact: true });
  const approve = page.getByRole("button", { name: "Approve and send Slack batch", exact: true });
  const formError = page.locator("#command-error");
  const changeDmAccess = allowed => assert.ok(store.mobile.setActionAccess(deviceId, bindingId, allowed, "slack.dm"));
  changeDmAccess(true);
  async function addStep(operation, text) {
    await mode.selectOption({ "slack.reply": "external-action", "slack.post": "slack-post", "slack.dm": "slack-dm" }[operation]);
    await page.locator("#slack-workspace").selectOption(bindingId);
    if (operation === "slack.dm") {
      await page.locator("#slack-dm-link").fill(slackDirectLink);
      await page.locator("#slack-dm-recipient").fill(slackRecipient);
      await page.locator("#slack-dm-text").fill(text);
    } else {
      await page.locator(operation === "slack.reply" ? "#slack-thread" : "#slack-channel").fill(operation === "slack.reply" ? slackThread : slackChannel);
      await page.locator("#prompt").fill(text);
    }
    await add.click();
  }
  async function addApprovedSteps() {
    for (const { operation, text } of expected) await addStep(operation, text);
  }
  async function checkPrivate() {
    const data = await page.evaluate(() => [...Object.values(localStorage), ...Object.values(sessionStorage)]);
    for (const value of ["Exact Slack batch reply", unknownSlackBatchPost.trim(), dm, slackRecipient]) {
      assert.ok(!data.some(entry => entry.includes(value)), "Slack batch contents must stay out of browser storage");
    }
  }

  await openFromMenu(page, "New command");
  await addStep("slack.reply", reply);
  assert.equal(await drafts.count(), 1);
  assert.equal(await review.isDisabled(), true);
  assert.equal(await page.locator("#save-draft").isVisible(), false);
  await checkPrivate();
  await openFromMenu(page, "Tasks");
  await openFromMenu(page, "New command");
  assert.equal(await drafts.count(), 0, "leaving the command clears batch drafts");

  await addApprovedSteps();
  await addStep("slack.reply", "Remove this unsent Slack reply");
  await page.getByRole("button", { name: "Remove step 4", exact: true }).click();
  const countBefore = store.list().tasks.length;
  const sentBefore = slackWrites.length;
  const sentDirectBefore = slackDirectWrites.length;
  assert.deepEqual(await drafts.locator("pre").allTextContents(), [reply, unknownSlackBatchPost, dm]);
  assert.equal(await page.getByRole("button", { name: "Review command", exact: true }).count(), 0);
  assert.equal((await api(other, "/api/commands/preview", { mode: "external-action-batch", runner: "local", requestId: randomUUID(), actions: expected })).status, 403);
  await page.route("**/api/commands/preview", async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, batch: [...json.batch].reverse() } });
  }, { times: 1 });
  await review.click();
  await formError.filter({ hasText: "did not return the exact ordered Slack batch" }).waitFor();
  assert.equal(await approve.count(), 0);
  const request = page.waitForRequest(result => result.url().endsWith("/api/commands/preview"));
  await review.click();
  const sent = (await request).postDataJSON();
  assert.deepEqual(sent, { mode: "external-action-batch", runner: "local", requestId: sent.requestId, actions: expected });
  await approve.waitFor();
  const reviewed = page.locator("#review-slack-batch-steps li");
  assert.deepEqual(await reviewed.locator("pre").allTextContents(), [reply, unknownSlackBatchPost, dm]);
  assert.equal(await reviewed.locator("pre sample").count(), 0);
  assert.match(await reviewed.nth(0).innerText(), /fixture\.slack\.com.*Sender U123456.*Channel C123456.*Parent message 1733300000\.123456/);
  assert.match(await reviewed.nth(2).innerText(), /Channel D123456.*Recipient W123456/);
  assert.equal(store.list().tasks.length, countBefore);
  assert.equal(slackWrites.length, sentBefore);
  await checkWidth(page);

  changeDmAccess(false);
  await approve.click();
  await formError.filter({ hasText: "Slack access changed" }).waitFor();
  assert.equal(await drafts.count(), 0);
  assert.equal(store.list().tasks.length, countBefore);
  changeDmAccess(true);
  await addApprovedSteps();
  await review.click();
  await approve.waitFor();
  let accepted;
  await page.route("**/api/commands/approve", async route => {
    assert.deepEqual(Object.keys(route.request().postDataJSON()).sort(), ["digest", "requestId"]);
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    accepted = await response.json();
    await route.abort("failed");
  }, { times: 1 });
  await approve.click();
  await formError.filter({ hasText: "Your Mac did not respond" }).waitFor();
  await checkPrivate();
  assert.equal(store.list().tasks.length, countBefore + 1);
  await page.getByRole("button", { name: "Recover receipt", exact: true }).click();
  await page.locator("#receipt-message").filter({ hasText: "Recovered the existing task." }).waitFor();
  assert.equal(await page.locator("#receipt-link").getAttribute("href"), "/?task=" + accepted.taskId);
  assert.equal(store.list().tasks.length, countBefore + 1);
  await worker.tick();
  assert.deepEqual(slackWrites.slice(sentBefore), [reply, unknownSlackBatchPost]);
  assert.equal(slackDirectWrites.length, sentDirectBefore, "the remaining DM was never dispatched");
  await page.getByRole("link", { name: "View task" }).click();
  const result = page.locator("#task-slack-batch-steps li");
  await result.nth(1).filter({ hasText: "Slack confirmation unavailable" }).waitFor();
  assert.deepEqual(await result.evaluateAll(items => items.map(item => item.dataset.state)), ["verified", "dispatched", "reserved"]);
  const verified = result.getByRole("link", { name: "Open verified message in Slack" });
  assert.equal(await verified.getAttribute("href"), `${slackPermalink}?thread_ts=1733300000.123456&cid=C123456`);
  const cancel = page.getByRole("button", { name: "Cancel unsent steps" });
  const path = "/api/tasks/" + accepted.taskId;
  assert.equal((await api(other, path)).status, 404);
  assert.equal((await api(other, path + "/cancel", {})).status, 404);
  await cancel.click();
  await result.nth(2).filter({ hasText: "Not sent" }).waitFor();
  assert.deepEqual(await result.evaluateAll(items => items.map(item => item.dataset.state)), ["verified", "dispatched", "released"]);
  assert.equal(await cancel.count(), 0);
  assert.equal(await verified.count(), 1);
  await worker.tick();
  assert.deepEqual(slackWrites.slice(sentBefore), [reply, unknownSlackBatchPost]);
  assert.equal(slackDirectWrites.length, sentDirectBefore);
  await checkPrivate();
  await checkWidth(page);
  changeDmAccess(false);
}

async function verifyCalendarCreate(page, other, worker, deviceId) {
  await openFromMenu(page, "New command");
  await page.locator("#mode").selectOption("calendar-create");
  await page.locator("#calendar-access").filter({ hasText: "allow it for this device" }).waitFor();
  assert.equal((await api(other, "/api/external-actions")).data.calendar, undefined);
  assert.ok(store.mobile.setActionAccess(deviceId, calendarBinding.bindingId, true, "calendar.create"));
  await page.locator("#mode").selectOption("chat");
  await page.locator("#mode").selectOption("calendar-create");
  await page.locator("#calendar-access").filter({ hasText: calendarActor }).waitFor();
  await page.getByRole("textbox", { name: "Event title", exact: true }).fill("Exact fixture calendar event");
  assert.equal(await page.locator("#calendar-guests").inputValue(), "");
  assert.equal(await page.locator("#calendar-notify").inputValue(), "NONE");
  await page.getByRole("checkbox", { name: "All-day event" }).check();
  await page.locator("#calendar-start").fill("2027-01-05");
  await page.locator("#calendar-end").fill("2027-01-06");
  await page.locator("#calendar-zone").fill("America/Los_Angeles");
  await page.locator("#calendar-guests").fill("z@example.invalid, a@example.invalid");
  await page.locator("#calendar-notify").selectOption("EXTERNAL_ONLY");
  await page.locator("#calendar-reminder").selectOption("popup");
  await page.locator("#calendar-minutes").fill("30");
  await page.getByRole("button", { name: "Save draft on this phone" }).click();
  await page.reload();
  await page.locator("#calendar-access").filter({ hasText: calendarActor }).waitFor();
  assert.equal(await page.locator("#calendar-end").inputValue(), "2027-01-06");

  const before = store.list().tasks.length;
  const reviewButton = page.getByRole("button", { name: "Review command" });
  await page.route("**/api/commands/preview", async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, calendar: { ...json.calendar, attendees: ["unexpected@example.invalid"] } } });
  }, { times: 1 });
  await reviewButton.click();
  await page.locator("#command-error").filter({ hasText: "did not return the exact Calendar event" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Approve Calendar event" }).count(), 0);
  const previewRequest = page.waitForRequest(request => request.url().endsWith("/api/commands/preview"));
  await reviewButton.click();
  const { action } = (await previewRequest).postDataJSON();
  assert.deepEqual(action, { operation: "calendar.create", bindingId: calendarBinding.bindingId, actor: calendarActor, calendarId: calendarActor,
    summary: "Exact fixture calendar event", start: "2027-01-05", end: "2027-01-06", timeZone: "America/Los_Angeles", allDay: true,
    attendees: ["z@example.invalid", "a@example.invalid"], notificationLevel: "EXTERNAL_ONLY",
    overrideReminders: [{ method: "popup", minutes: 30 }], useDefaultReminders: false });
  await page.getByRole("heading", { name: "Exact Calendar event" }).waitFor();
  const review = await page.locator("#review-calendar").innerText();
  for (const expected of [calendarActor, "Private", "End date (exclusive)", "2027-01-06", "America/Los_Angeles", "a@example.invalid, z@example.invalid",
    "External guests only", "Popup 30 min"]) assert.ok(review.includes(expected), expected);
  assert.equal(store.list().tasks.length, before);
  assert.equal(calendarCalls.length, 0);
  await checkWidth(page);
  await page.getByRole("button", { name: "Approve Calendar event" }).click();
  const view = page.getByRole("link", { name: "View task" });
  await view.waitFor();
  await worker.tick();
  assert.equal(calendarCalls.length, 1);
  const receiptId = new URL(await view.getAttribute("href"), page.url()).searchParams.get("task");
  const staged = (await api(page, "/api/tasks/" + receiptId)).data;
  assert.equal(staged.reason, "provider_approval_required");
  assert.ok(staged.providerApproval?.id, "Calendar provider decision was projected to the approving phone");
  await view.click();
  const allow = page.getByRole("button", { name: "Allow this event once" });
  await allow.waitFor();
  await page.locator("#task-provider-details").filter({ hasText: "Review the approved calendar, dates, time zone, guests, reminders, and notification choice" }).waitFor();
  assert.equal(await page.getByText("Check the exact event and guest list.", { exact: true }).count(), 0);
  const taskApiPath = "/api/tasks/" + new URL(page.url()).searchParams.get("task");
  assert.equal((await api(other, taskApiPath)).status, 404);
  const reply = page.waitForResponse(response => response.url().endsWith("/provider-approval"));
  await allow.click();
  const approval = await reply;
  assert.equal(approval.status(), 200);
  assert.equal(approval.request().postDataJSON().decision, "ALLOW_ONCE");
  await worker.tick();
  assert.equal(calendarCalls.length, 2);
  await page.getByRole("button", { name: "Refresh task" }).click();
  const link = page.getByRole("link", { name: "Open the verified Calendar event" });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), calendarReceiptLink);
  assert.equal(await allow.count(), 0);
  await page.route("**" + taskApiPath, async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, result: { ...json.result, receipt: {
      ...json.result.receipt, url: "https://calendar.google.com.invalid/calendar/event?eid=fixtureevent",
    } } } });
  }, { times: 1 });
  await page.getByRole("button", { name: "Refresh task" }).click();
  await link.waitFor({ state: "hidden" });
  assert.equal(await page.getByText("Google Calendar event ID fixture-event").isVisible(), true);
  await checkWidth(page);
}

async function verifyGmailSend(page, other, worker) {
  await openFromMenu(page, "New command");
  await page.locator("#mode").selectOption("gmail-send");
  await page.locator("#gmail-access").filter({ hasText: "allow it for this device" }).waitFor();
  assert.equal((await api(other, "/api/external-actions")).data.gmail, undefined);

  const initialCalls = gmailCalls.length;
  const mac = await browser.newPage();
  try {
    await signInMac(mac, `http://127.0.0.1:${desktopServer.address().port}/#connections`);
    const label = `Allow Gmail sends as ${gmailLink.actor} from Fixture phone`;
    await mac.getByRole("button", { name: label, exact: true }).click();
    await mac.locator("#mobile-access-message").filter({ hasText: "This device can approve exact plain-text Gmail sends." }).waitFor();
    await page.locator("#mode").selectOption("chat");
    await page.locator("#mode").selectOption("gmail-send");
    await page.locator("#gmail-access").filter({ hasText: gmailLink.actor }).waitFor();
    const to = ["reader@example.invalid"];
    const cc = ["copy@example.invalid"];
    const bcc = ["archive@example.invalid"];
    const subject = "Exact email from the phone";
    const body = "First line of an exact email.\nSecond line.";
    await page.locator("#gmail-to").fill(to.join(", "));
    await page.locator("#gmail-cc").fill(cc.join(", "));
    await page.locator("#gmail-bcc").fill(bcc.join(", "));
    await page.locator("#gmail-subject").fill(subject);
    await page.locator("#gmail-body").fill(body);
    const reviewButton = page.getByRole("button", { name: "Review command" });
    await page.route("**/api/commands/preview", async route => {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, gmail: { ...json.gmail, bcc: ["unexpected@example.invalid"] } } });
    }, { times: 1 });
    await reviewButton.click();
    await page.locator("#command-error").filter({ hasText: /exact Gmail sender, recipients, subject and message/i }).waitFor();
    const approve = page.getByRole("button", { name: "Approve and send email" });
    assert.equal(await approve.count(), 0);
    await reviewButton.click();
    const review = page.locator("#review-gmail");
    await review.waitFor();
    for (const expected of [gmailLink.actor, ...to, ...cc, ...bcc, subject, ...body.split("\n")]) {
      assert.ok((await review.innerText()).includes(expected), expected);
    }
    assert.equal(gmailCalls.length, initialCalls);
    await checkWidth(page);
    await approve.click();
    const view = page.getByRole("link", { name: "View task" });
    await view.waitFor();
    await worker.tick();
    assert.equal(gmailCalls.length, initialCalls + 1);
    await view.click();
    const allow = page.getByRole("button", { name: "Allow this message once" });
    await allow.waitFor();
    const taskApiPath = "/api/tasks/" + new URL(page.url()).searchParams.get("task");
    assert.equal((await api(other, taskApiPath)).status, 404);
    assert.ok(!(await page.locator("#task-provider-details").innerText()).includes(gmailState));
    const reply = page.waitForResponse(response => response.url().endsWith("/provider-approval"));
    await allow.click();
    assert.equal((await reply).status(), 200);
    await worker.tick();
    assert.equal(gmailCalls.length, initialCalls + 2);
    assert.deepEqual(gmailCalls[initialCalls].arguments, { to, cc, bcc, subject, body, includeSignature: false });
    assert.deepEqual(gmailCalls[initialCalls + 1].arguments, gmailCalls[initialCalls].arguments);
    await page.getByRole("button", { name: "Refresh task" }).click();
    await page.locator("#task-gmail-receipt").filter({ hasText: "browser-fixture-message" }).waitFor();
    assert.equal(await allow.count(), 0);
    const stored = await page.evaluate(() => JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]));
    for (const privateText of [...to, ...cc, ...bcc, subject, gmailState]) assert.ok(!stored.includes(privateText));
    await checkWidth(page);
  } finally { await mac.close(); }
}

async function verifyGmailReply(page, other, worker, deviceId) {
  const outgoing = { to: "reply-recipient@example.invalid", subject: "Re: Exact scoped fixture reply" };
  const text = "  Approved Gmail reply <sample>literal</sample>\nThe next line stays exact. ";
  const mode = page.locator("#mode");
  const picker = page.locator("#gmail-reply-target");
  const body = page.locator("#gmail-reply-body");
  const reviewButton = page.getByRole("button", { name: "Review command", exact: true });
  const approve = page.getByRole("button", { name: "Approve and send Gmail reply", exact: true });
  const view = page.getByRole("link", { name: "View task", exact: true });
  const mac = await browser.newPage();
  mac.on("pageerror", error => errors.push(error.message));
  const origin = `http://127.0.0.1:${desktopServer.address().port}`;
  const expectedGrant = { deviceId, threadId: gmailReplyThread, ...outgoing, grant: true };
  const previewPath = "/api/commands/preview";
  try {
    await openFromMenu(page, "New command");
    await mode.selectOption("gmail-reply");
    await page.locator("#gmail-reply-access").filter({ hasText: "Open a saved Gmail read task" }).waitFor();
    assert.equal(await picker.isDisabled(), true);
    assert.equal(await body.isDisabled(), true);
    assert.equal(await reviewButton.isDisabled(), true);
    assert.equal((await api(other, "/api/external-actions")).data.gmailReplies, undefined);

    await signInMac(mac, origin);
    const readBody = { prompt: "Read the fixture Gmail thread headers", mode: "connection", runner: "local", grant: true,
      connection: { service: "gmail", bindingId: gmailReadBinding.bindingId, includeThreadRefs: true } };
    const checked = await macTask(mac, readBody);
    assert.equal(checked.status, 201);
    const read = checked.data;
    await worker.tick();
    assert.deepEqual(store.detail(read.taskId).result.gmailThreads, gmailInbox);
    await mac.goto(`${origin}/?task=${read.taskId}#task-detail`);
    await mac.locator('#task-state[data-state="completed"]').waitFor();
    const grantForm = mac.locator("#mobile-gmail-reply-form");
    await grantForm.waitFor();
    const grantTo = mac.locator("#mobile-gmail-reply-to");
    const grantSubject = mac.locator("#mobile-gmail-reply-subject");
    const grantThread = mac.locator("#mobile-gmail-reply-thread");
    const consent = mac.locator("#mobile-gmail-reply-consent");
    assert.equal(await grantTo.inputValue(), "");
    assert.equal(await grantSubject.inputValue(), "");
    assert.equal(await grantThread.locator("option").count(), gmailInbox.length + 1);
    const expectedAccess = id => ({ id, actor: gmailLink.actor, threadId: gmailReplyThread, ...outgoing });
    async function allowReply() {
      await mac.locator("#mobile-gmail-reply-device").selectOption({ label: "Fixture phone" });
      await grantThread.selectOption(gmailReplyThread);
      await grantTo.fill(outgoing.to);
      await grantSubject.fill(outgoing.subject);
      await consent.check();
      const route = mac.waitForResponse(response => response.url().endsWith("/gmail-reply-access") && response.request().method() === "POST");
      await mac.getByRole("button", { name: "Allow this phone to reply", exact: true }).click();
      const granted = await route;
      assert.equal(granted.status(), 201);
      assert.deepEqual(granted.request().postDataJSON(), expectedGrant);
      const { id } = await granted.json();
      await mac.locator("#mobile-gmail-reply-grants").filter({ hasText: gmailReplyThread }).waitFor();
      const { data } = await api(page, "/api/external-actions");
      const [target] = data.gmailReplies;
      assert.equal(data.gmailReplies.length, 1);
      assert.equal(data.gmail, undefined, "a scoped reply grant cannot authorize a new Gmail message");
      assert.deepEqual(target, { ...expectedAccess(id), expiresAt: target.expiresAt });
      assert.ok(Number.isSafeInteger(target.expiresAt) && target.expiresAt > Date.now());
      return id;
    }

    const firstGrant = await allowReply();
    const prepareRequest = (id, body) => ({ mode: "external-action", runner: "local", requestId: randomUUID(),
      action: { operation: "gmail.send", replyAccessId: id, body } });
    const revokedPreview = prepareRequest(firstGrant, "A fixture Gmail reply that must never be sent.");
    assert.equal((await api(other, previewPath, revokedPreview)).status, 403);
    assert.equal((await api(other, "/api/tasks/" + read.taskId)).status, 404);
    const firstPreview = await api(page, previewPath, revokedPreview);
    assert.equal(firstPreview.status, 200);
    assert.equal(firstPreview.data.gmail.replyThreadId, gmailReplyThread);
    assert.equal(firstPreview.data.gmail.body, revokedPreview.action.body);
    const revoke = mac.getByRole("button", { name: /Revoke phone reply access for Fixture phone/ });
    const replyRevoked = mac.waitForResponse(response => response.url().endsWith("/gmail-reply-access/revoke"));
    await revoke.click();
    assert.equal((await replyRevoked).status(), 200);
    await mac.locator("#mobile-gmail-reply-message").filter({ hasText: "Phone reply access revoked." }).waitFor();
    assert.equal((await api(page, "/api/external-actions")).data.gmailReplies, undefined);
    assert.equal((await api(page, previewPath, revokedPreview)).status, 403);
    assert.equal((await api(page, "/api/commands/approve", { requestId: revokedPreview.requestId, digest: firstPreview.data.digest })).status, 403);
    assert.equal(gmailCalls.length, 0);

    const id = await allowReply();
    await mode.selectOption("chat");
    await mode.selectOption("gmail-reply");
    await picker.selectOption(id);
    const targetDetails = await page.locator("#gmail-reply-details").innerText();
    for (const value of [outgoing.to, outgoing.subject, gmailReplyThread, gmailLink.actor]) assert.ok(targetDetails.includes(value), value);
    for (const value of [gmailInbox[1].from, gmailInbox[1].subject, gmailOtherThread]) assert.ok(!targetDetails.includes(value), value);
    await body.fill(text);
    assert.equal(await page.locator("#save-draft").isVisible(), false);
    await page.route("**/api/commands/preview", async route => {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, gmail: { ...json.gmail, to: ["unexpected@example.invalid"], replyThreadId: gmailOtherThread } } });
    }, { times: 1 });
    await reviewButton.click();
    await page.locator("#command-error").filter({ hasText: /exact Gmail thread, sender, recipient, subject, and reply/ }).waitFor();
    assert.equal(await approve.count(), 0);

    const reviewed = page.waitForRequest(request => request.url().endsWith(previewPath));
    await reviewButton.click();
    const sent = (await reviewed).postDataJSON();
    assert.deepEqual(sent, { ...prepareRequest(id, text), requestId: sent.requestId });
    await approve.waitFor();
    const details = await page.locator("#review-gmail-details").innerText();
    for (const value of [outgoing.to, outgoing.subject, gmailReplyThread, gmailLink.actor]) assert.ok(details.includes(value), value);
    assert.equal(await page.locator("#review-gmail-body").textContent(), text);
    assert.equal(await page.locator("#review-gmail-body sample").count(), 0);
    assert.equal(gmailCalls.length, 0);
    await approve.click();
    await view.waitFor();
    await worker.tick();
    assert.equal(gmailCalls.length, 1);
    await view.click();
    const allow = page.getByRole("button", { name: "Allow this reply once", exact: true });
    await allow.waitFor();
    const path = "/api/tasks/" + new URL(page.url()).searchParams.get("task");
    const { data: staged } = await api(page, path);
    assert.equal(staged.reason, "provider_approval_required");
    assert.equal(staged.approvedGmail.replyThreadId, gmailReplyThread);
    for (const privateValue of [gmailReadBinding.bindingId, gmailSubject, gmailState, id]) assert.ok(!JSON.stringify(staged).includes(privateValue));
    const decision = { reference: staged.providerApproval.id, decision: "ALLOW_ONCE" };
    assert.equal((await api(other, path)).status, 404);
    assert.equal((await api(other, path + "/provider-approval", decision)).status, 404);
    const providerResponse = page.waitForResponse(response => response.url().endsWith("/provider-approval"));
    await allow.click();
    assert.equal((await providerResponse).status(), 200);
    assert.equal((await api(page, path + "/provider-approval", decision)).status, 409);
    await worker.tick();
    assert.equal(gmailCalls.length, 2);
    assert.deepEqual(gmailCalls[0].arguments, { to: [outgoing.to], cc: [], bcc: [], subject: outgoing.subject, body: text,
      replyThreadId: gmailReplyThread, includeSignature: false });
    assert.deepEqual(gmailCalls[1].arguments, gmailCalls[0].arguments);
    assert.equal(gmailCalls[1].requestState, gmailState);
    assert.equal(gmailCalls[1].inputResponses.approval_choice.content.approval_choice, "ALLOW_ONCE");

    await page.getByRole("button", { name: "Refresh task" }).click();
    const thread = page.getByRole("link", { name: "Open the verified Gmail thread" });
    await thread.waitFor();
    assert.equal(await thread.getAttribute("href"), `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(gmailLink.actor)}#all/${gmailReplyThread}`);
    const { data: done } = await api(page, path);
    assert.deepEqual(done.result.receipt, { provider: "gmail", messageId: gmailReplyReceipt, threadId: gmailReplyThread });
    const stored = await page.evaluate(() => [...Object.values(localStorage), ...Object.values(sessionStorage)]);
    for (const privateValue of [outgoing.to, outgoing.subject, gmailReplyThread, gmailState, "Approved Gmail reply <sample>", id]) {
      assert.ok(!stored.some(value => value.includes(privateValue)), "private Gmail reply data must stay out of browser storage");
    }
    await checkWidth(page);
  } finally { await mac.close(); }
}

async function verifyDriveFolder(page, other, worker) {
  await openFromMenu(page, "New command");
  await page.locator("#mode").selectOption("drive-folder");
  await page.locator("#drive-access").filter({ hasText: /allow.*this device/i }).waitFor();
  assert.equal((await api(other, "/api/external-actions")).data.drive, undefined);
  const mac = await browser.newPage();
  try {
    await signInMac(mac, `http://127.0.0.1:${desktopServer.address().port}/#connections`);
    const label = `limited Drive folders in ${driveLink.parentName} as ${driveLink.actor} from Fixture phone`;
    await mac.getByRole("button", { name: "Allow " + label, exact: true }).click();
    await mac.locator("#mobile-access-message").filter({ hasText: "approve empty limited-access folders under this Drive parent" }).waitFor();
    assert.equal((await api(page, "/api/external-actions")).data.driveText, undefined, "the folder grant cannot authorize a text replacement");
    assert.equal((await api(page, "/api/external-actions")).data.driveUpload, undefined, "the folder grant cannot authorize uploading text");
    await page.locator("#mode").selectOption("chat");
    await page.locator("#mode").selectOption("drive-folder");
    await page.locator("#drive-destination").filter({ hasText: driveLink.parentId }).waitFor();
    const name = "Fixture folder from the phone";
    await page.locator("#drive-folder-name").fill(name);
    assert.equal(await page.getByRole("button", { name: "Save draft on this phone" }).isVisible(), false);
    await page.locator("#drive-folder-visibility").check();
    const reviewButton = page.getByRole("button", { name: "Review command" });
    const approve = page.getByRole("button", { name: "Approve Drive folder" });
    await page.route("**/api/commands/preview", async route => {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, drive: { ...json.drive, parentId: "unexpected" } } });
    }, { times: 1 });
    await reviewButton.click();
    await page.locator("#command-error").filter({ hasText: /exact.*Drive.*folder/i }).waitFor();
    assert.equal(await approve.count(), 0);
    const reviewed = page.waitForRequest(request => request.url().endsWith("/api/commands/preview"));
    await reviewButton.click();
    const exact = { actor: driveLink.actor, parentId: driveLink.parentId, name, acceptParentMetadataVisibility: true };
    assert.deepEqual((await reviewed).postDataJSON().action, { operation: driveLimitedFolderOperation, bindingId: driveLink.bindingId, ...exact });
    await approve.waitFor();
    const review = await page.locator("#review-drive").innerText();
    for (const expected of [exact.actor, exact.parentId, exact.name]) assert.ok(review.includes(expected), expected);
    assert.equal(driveCalls.length, 0);
    await checkWidth(page);
    await approve.click();
    const taskLink = page.getByRole("link", { name: "View task" });
    await taskLink.waitFor();
    await worker.tick();
    assert.equal(driveCalls.length, 1);
    await taskLink.click();
    const allow = page.getByRole("button", { name: "Allow this folder once" });
    await allow.waitFor();
    const path = "/api/tasks/" + new URL(page.url()).searchParams.get("task");
    assert.equal((await api(other, path)).status, 404);
    const staged = (await api(page, path)).data;
    assert.deepEqual(staged.approvedDrive, exact);
    for (const sensitive of [driveState, driveLink.subject]) assert.ok(!JSON.stringify(staged).includes(sensitive));
    const response = page.waitForResponse(result => result.url().endsWith("/provider-approval"));
    await allow.click();
    assert.equal((await response).status(), 200);
    await worker.tick();
    assert.equal(driveCalls.length, 2);
    assert.deepEqual(driveCalls[0].arguments, { title: name, parentId: driveLink.parentId, contentMimeType: driveFolderMime,
      inheritedPermissionsDisabled: true });
    assert.deepEqual(driveCalls[0].arguments, driveCalls[1].arguments);
    await page.getByRole("button", { name: "Refresh task" }).click();
    const verified = page.getByRole("link", { name: "Open the verified Drive folder" });
    await verified.waitFor();
    assert.equal(await verified.getAttribute("href"), `https://drive.google.com/drive/folders/${driveFolderId}`);
    const stored = await page.evaluate(() => JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]));
    for (const privateText of [name, driveState, driveLink.actor, driveLink.parentId]) assert.ok(!stored.includes(privateText));
    await mac.getByRole("button", { name: "Revoke " + label, exact: true }).click();
    await mac.locator("#mobile-access-message").filter({ hasText: "Drive folder access was revoked" }).waitFor();
    assert.equal((await api(page, "/api/external-actions")).data.drive, undefined);
    await checkWidth(page);
  } finally { await mac.close(); }
}

async function verifyDriveText(page, other, worker) {
  const { bindingId, actor, fileId, parentId, fileName, subject } = driveTextLink;
  const previousSha256 = hashText(driveTextBefore);
  const contentSha256 = hashText(driveTextAfter);
  const action = { operation: driveBlobRevisionOperation, bindingId, fileId, content: driveTextAfter, acceptConcurrentSharingRisk: true };
  const previewRequest = { requestId: randomUUID(), mode: "external-action", runner: "local", action };
  const previewPath = "/api/commands/preview";
  const secrets = [subject, driveTextOwner, driveTextToken, driveTextOldEtag, driveTextState];
  const oldLine = "Fixture old text 🪶";
  const newLine = "Fixture new text 🪶";
  const checkBrowserStorage = async values => {
    const persisted = await page.evaluate(() => [...Object.values(localStorage), ...Object.values(sessionStorage)]);
    for (const value of values) assert.ok(!persisted.some(entry => entry.includes(value)), "private Drive fixture data must stay out of browser storage");
  };
  const reviewButton = page.getByRole("button", { name: "Review command" });
  const approve = page.getByRole("button", { name: "Approve Drive text replacement" });
  const text = page.locator("#drive-text-content");
  const sharingRisk = page.locator("#drive-text-sharing-risk");
  const mac = await browser.newPage();
  try {
    await openFromMenu(page, "New command");
    await page.locator("#mode").selectOption("drive-text");
    await page.locator("#drive-text-access").filter({ hasText: /allow this phone/i }).waitFor();
    assert.equal(await text.isDisabled(), true);
    assert.equal((await api(page, previewPath, previewRequest)).status, 403);
    assert.equal(driveTextDownloads.length, 0);

    await signInMac(mac, `http://127.0.0.1:${desktopServer.address().port}/#connections`);
    const label = `Drive text replacements in ${fileName} as ${actor} from Fixture phone`;
    await mac.getByRole("button", { name: "Allow " + label, exact: true }).click();
    await mac.locator("#mobile-access-message").filter({ hasText: "approve replacements for this one Drive text file" }).waitFor();
    const linked = (await api(page, "/api/external-actions")).data;
    assert.deepEqual(linked.driveText, { status: "connected", bindingId, actor, fileId, parentId, fileName });
    assert.equal(linked.drive, undefined, "the text grant cannot authorize folder creation");
    assert.equal((await api(other, "/api/external-actions")).data.driveText, undefined);
    assert.equal((await api(other, previewPath, previewRequest)).status, 403);
    assert.equal(driveTextDownloads.length, 0);

    const selectText = async () => {
      await page.locator("#mode").selectOption("drive-text");
      await page.locator("#drive-text-destination").filter({ hasText: fileId }).waitFor();
    };
    await page.locator("#mode").selectOption("chat");
    await selectText();
    const offlineDraft = "A fixture draft that must disappear after reload";
    await text.fill(offlineDraft);
    await page.context().setOffline(true);
    assert.equal(await page.getByRole("button", { name: "Save draft on this phone" }).isVisible(), false);
    await checkBrowserStorage([offlineDraft]);
    await page.context().setOffline(false);
    await page.reload();
    await selectText();
    assert.equal(await text.inputValue(), "");
    await text.fill(driveTextAfter);
    await sharingRisk.check();

    await page.route("**/api/commands/preview", async route => {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, driveText: { ...json.driveText, previousText: "Swapped old text" } } });
    }, { times: 1 });
    await reviewButton.click();
    await page.locator("#command-error").filter({ hasText: /exact.*Drive.*text/i }).waitFor();
    assert.equal(await approve.count(), 0);
    await sharingRisk.uncheck();
    await sharingRisk.check();
    const request = page.waitForRequest(result => new URL(result.url()).pathname === previewPath);
    await reviewButton.click();
    assert.deepEqual((await request).postDataJSON().action, action);
    await approve.waitFor();
    assert.equal(await page.locator("#review-drive-text-before").textContent(), driveTextBefore);
    assert.equal(await page.locator("#review-drive-text-after").textContent(), driveTextAfter);
    assert.equal(await page.locator("#review-drive-text-after em").count(), 0);
    await checkBrowserStorage([oldLine, newLine, fileName, fileId]);
    const reviewed = await page.locator("#review-drive-text-details").innerText();
    for (const value of [fileName, actor, parentId, fileId, previousSha256, contentSha256]) assert.ok(reviewed.includes(value), value);
    assert.equal(driveTextCalls.length, 0, "review reads the selected version without starting an upload");
    await checkWidth(page);

    await approve.click();
    const view = page.getByRole("link", { name: "View task" });
    await view.waitFor();
    await worker.tick();
    assert.equal(driveTextCalls.length, 1);
    assert.equal(driveTextWrites, 0);
    await view.click();
    const allow = page.getByRole("button", { name: "Allow this replacement once" });
    await allow.waitFor();
    const path = "/api/tasks/" + new URL(page.url()).searchParams.get("task");
    const { data: staged } = await api(page, path);
    assert.deepEqual(staged.approvedDriveText, { operation: action.operation, actor, fileId, parentId, name: fileName, previousSha256,
      content: driveTextAfter, contentSha256, approvedAudience: "owner-only", acceptConcurrentSharingRisk: true });
    for (const hidden of [oldLine, ...secrets]) assert.ok(!JSON.stringify(staged).includes(hidden));
    assert.equal((await api(other, path)).status, 404);
    const providerPath = path + "/provider-approval";
    const decision = { reference: staged.providerApproval.id, decision: "ALLOW_ONCE" };
    assert.equal((await api(other, providerPath, decision)).status, 404);
    const response = page.waitForResponse(result => result.url().endsWith(providerPath));
    await allow.click();
    assert.equal((await response).status(), 200);
    await worker.tick();
    assert.equal(driveTextCalls.length, 2);
    assert.equal(driveTextWrites, 1);
    assert.equal(driveTextCurrent, driveTextAfter);
    assert.equal(driveTextDownloads.at(-1), driveTextRevisionId);
    assert.deepEqual(driveTextCalls[0].arguments, driveTextCalls[1].arguments);
    assert.equal((await api(page, providerPath, decision)).status, 409);
    await worker.tick();
    assert.equal(driveTextWrites, 1);

    await page.getByRole("button", { name: "Refresh task" }).click();
    const verified = page.getByRole("link", { name: "Open the verified Drive text file" });
    await verified.waitFor();
    assert.equal(await verified.getAttribute("href"), `https://drive.google.com/open?id=${fileId}`);
    assert.equal(await page.locator("#task-drive-text-content").textContent(), driveTextAfter);
    await page.locator("#task-drive-text-receipt").filter({ hasText: driveTextRevisionId }).waitFor();
    const { data: done } = await api(page, path);
    assert.equal(done.result.verified, true);
    assert.deepEqual(done.result.receipt, { provider: "drive", operation: action.operation, fileId, parentId, revisionId: driveTextRevisionId,
      previousSha256, sha256: contentSha256, bytes: Buffer.byteLength(driveTextAfter), approvedAudience: "owner-only" });
    for (const secret of secrets) assert.ok(!JSON.stringify(done).includes(secret));

    const later = { ...previewRequest, requestId: randomUUID(), action: { ...action, content: "A later private fixture replacement." } };
    const responseBeforeRevoke = await api(page, previewPath, later);
    assert.equal(responseBeforeRevoke.status, 200);
    const downloadsBeforeRevoke = driveTextDownloads.length;
    const tasksBeforeRevoke = store.list().tasks.length;
    await mac.getByRole("button", { name: "Revoke " + label, exact: true }).click();
    await mac.locator("#mobile-access-message").filter({ hasText: "Drive text access was revoked" }).waitFor();
    assert.equal((await api(page, "/api/external-actions")).data.driveText, undefined);
    assert.equal((await api(page, previewPath, later)).status, 403);
    const blocked = await api(page, "/api/commands/approve", { requestId: later.requestId, digest: responseBeforeRevoke.data.digest });
    assert.equal(blocked.status, 410, "revocation expires the existing approval preview");
    assert.equal(store.list().tasks.length, tasksBeforeRevoke);
    assert.equal(driveTextDownloads.length, downloadsBeforeRevoke);
    assert.equal((await api(page, path)).status, 200, "revocation preserves the approving phone's existing receipt");
    assert.equal((await api(other, path)).status, 404);
    await checkBrowserStorage([offlineDraft, oldLine, newLine, fileName, fileId, ...secrets]);
    await checkWidth(page);
  } finally { await mac.close(); }
}

async function verifyDriveTextUpload(page, other, worker) {
  const { bindingId, actor, parentId, parentName, subject } = driveLink;
  const contentSha256 = hashText(driveUploadText);
  const url = new URL(page.url());
  const allowsOnlyFixture = target => target.origin !== url.origin;
  await page.route(allowsOnlyFixture, route => route.abort());
  const mode = page.locator("#mode");
  const filename = page.locator("#drive-text-upload-name");
  const editor = page.locator("#drive-text-upload-content");
  const risk = page.locator("#drive-text-upload-sharing-risk");
  const review = page.getByRole("button", { name: "Review command", exact: true });
  const approve = page.getByRole("button", { name: "Approve Drive text upload", exact: true });
  const view = page.getByRole("link", { name: "View task", exact: true });
  const error = page.locator("#command-error");
  const access = page.locator("#drive-text-upload-access");
  const previewPath = "/api/commands/preview";
  const privateValues = ["Exact private phone upload 🪶", driveUploadName, driveUploadUnknownName, subject, driveUploadOwner, driveUploadToken, driveUploadState];
  const request = (name, content = driveUploadText) => ({ mode: "external-action", runner: "local", requestId: randomUUID(),
    action: { operation: driveTextUploadOperation, bindingId, parentId, name, content, acceptConcurrentSharingRisk: true } });
  const approved = name => ({ operation: driveTextUploadOperation, actor, parentId, parentName, name, content: driveUploadText, contentSha256,
    approvedAudience: "owner-only", acceptConcurrentSharingRisk: true });
  const checkStorage = async () => {
    const stored = await page.evaluate(() => [...Object.values(localStorage), ...Object.values(sessionStorage)]);
    for (const privateValue of privateValues) assert.ok(!stored.some(entry => entry.includes(privateValue)), "private Drive upload data must stay out of browser storage");
  };
  const mac = await browser.newPage();
  try {
    async function openUpload() {
      await openFromMenu(page, "New command");
      const next = page.getByRole("button", { name: "New command", exact: true });
      if (await next.isVisible()) await next.click();
      await mode.selectOption("drive-text-upload");
    }

    async function changeGrant(allow) {
      const verb = allow ? "Allow" : "Revoke";
      const name = `${verb} Drive text uploads in ${parentName} as ${actor} from Fixture phone`;
      await mac.getByRole("button", { name, exact: true }).click();
      const expected = allow ? "This device can review and create plain-text files in this folder" : "Drive text upload access was revoked";
      await mac.locator("#mobile-access-message").filter({ hasText: expected }).waitFor();
    }

    async function fillUpload(name) {
      await filename.fill(name);
      await editor.fill(driveUploadText);
      await risk.check();
    }

    async function stagedUpload(name) {
      await fillUpload(name);
      await review.click();
      await approve.click();
      await view.waitFor();
      const id = new URL(await view.getAttribute("href"), page.url()).searchParams.get("task");
      return "/api/tasks/" + id;
    }

    await openUpload();
    await access.filter({ hasText: /allow.*phone/i }).waitFor();
    assert.equal(await filename.isDisabled(), true);
    assert.equal((await api(page, previewPath, request(driveUploadName))).status, 403);
    assert.deepEqual(driveUploadReads, []);

    await signInMac(mac, `http://127.0.0.1:${desktopServer.address().port}/#connections`);
    await changeGrant(true);
    const grant = await api(page, "/api/external-actions");
    assert.deepEqual(grant.data.driveUpload, { status: "connected", bindingId, actor, parentId, parentName });
    assert.equal(grant.data.drive, undefined);
    assert.equal(grant.data.driveText, undefined);
    assert.equal((await api(other, "/api/external-actions")).data.driveUpload, undefined);
    assert.equal((await api(other, previewPath, request(driveUploadName))).status, 403);
    assert.deepEqual(driveUploadReads, []);

    await mode.selectOption("chat");
    await mode.selectOption("drive-text-upload");
    await page.locator("#drive-text-upload-destination").filter({ hasText: parentId }).waitFor();
    const stale = await stagedUpload("Fixture blocked on stale parent.txt");
    driveUploadParentVersion = "fixture-parent-version-changed";
    await worker.tick();
    const staleDetail = await api(page, stale);
    assert.equal(staleDetail.data.reason, "drive_upload_stale");
    assert.equal(staleDetail.data.actionDispatched, false);
    assert.deepEqual(driveUploadCalls, []);
    await view.click();
    await openUpload();
    await fillUpload(driveUploadName);
    assert.equal(await page.getByRole("button", { name: "Save draft on this phone" }).isVisible(), false);
    await checkStorage();

    for (const change of [{ content: "Changed fixture text" }, { actor: "unexpected@example.invalid" }]) {
      await page.route("**" + previewPath, async route => {
        const response = await route.fetch();
        const json = await response.json();
        await route.fulfill({ response, json: { ...json, driveUpload: { ...json.driveUpload, ...change } } });
      }, { times: 1 });
      await review.click();
      await error.filter({ hasText: /exact.*Drive/i }).waitFor();
      assert.equal(await approve.count(), 0);
      await risk.uncheck();
      await risk.check();
    }
    const sentPreview = page.waitForRequest(value => value.url().endsWith(previewPath));
    await review.click();
    const body = (await sentPreview).postDataJSON();
    assert.deepEqual(body, { ...request(driveUploadName), requestId: body.requestId });
    await approve.waitFor();
    assert.equal(await page.locator("#review-drive-text-upload-after").textContent(), driveUploadText);
    assert.equal(await page.locator("#review-drive-text-upload-after sample").count(), 0);
    const details = await page.locator("#review-drive-text-upload-details").innerText();
    for (const value of [actor, parentName, parentId, driveUploadName, contentSha256]) assert.ok(details.includes(value), value);
    assert.deepEqual(driveUploadCalls, []);
    await checkStorage();
    await checkWidth(page);

    const sentApproval = page.waitForRequest(value => value.url().endsWith("/api/commands/approve"));
    await approve.click();
    const pin = (await sentApproval).postDataJSON();
    assert.deepEqual(Object.keys(pin).sort(), ["digest", "requestId"]);
    assert.equal(pin.requestId, body.requestId);
    await view.waitFor();
    await worker.tick();
    assert.equal(driveUploadCalls.length, 1);
    assert.equal(driveUploadWrites, 0);
    await view.click();
    const allow = page.getByRole("button", { name: "Allow this text file once", exact: true });
    await allow.waitFor();
    const path = "/api/tasks/" + new URL(page.url()).searchParams.get("task");
    const { data: awaiting } = await api(page, path);
    assert.deepEqual(awaiting.approvedDriveUpload, approved(driveUploadName));
    for (const privateValue of [subject, driveUploadOwner, driveUploadToken, driveUploadState]) assert.ok(!JSON.stringify(awaiting).includes(privateValue));
    assert.equal((await api(other, path)).status, 404);
    const choicePath = path + "/provider-approval";
    const choice = { reference: awaiting.providerApproval.id, decision: "ALLOW_ONCE" };
    assert.equal((await api(other, choicePath, choice)).status, 404);
    const decision = page.waitForResponse(value => value.url().endsWith(choicePath));
    await allow.click();
    assert.equal((await decision).status(), 200);
    assert.equal((await api(page, choicePath, choice)).status, 409);
    await worker.tick();
    assert.equal(driveUploadCalls.length, 2);
    assert.equal(driveUploadWrites, 1);
    assert.deepEqual(driveUploadCalls[0].arguments, driveUploadCalls[1].arguments);
    assert.ok(driveUploadReads.some(([tool, id]) => tool === "download_file_content" && id === driveUploadId));
    await page.getByRole("button", { name: "Refresh task" }).click();
    const verified = page.getByRole("link", { name: "Open the verified Drive text file", exact: true });
    await verified.waitFor();
    assert.equal(await verified.getAttribute("href"), `https://drive.google.com/file/d/${driveUploadId}/view`);
    assert.equal(await page.locator("#task-drive-text-upload-content").textContent(), driveUploadText);
    const done = (await api(page, path)).data;
    assert.equal(done.result.verified, true);
    assert.deepEqual(done.result.receipt, { provider: "drive", operation: driveTextUploadOperation, fileId: driveUploadId, parentId, sha256: contentSha256,
      bytes: Buffer.byteLength(driveUploadText), approvedAudience: "owner-only" });

    await openUpload();
    const unknown = await stagedUpload(driveUploadUnknownName);
    await worker.tick();
    await view.click();
    await allow.waitFor();
    const lostDecision = page.waitForResponse(value => value.url().endsWith(unknown + "/provider-approval"));
    await allow.click();
    assert.equal((await lostDecision).status(), 200);
    await worker.tick();
    await page.getByRole("button", { name: "Refresh task" }).click();
    const folder = page.getByRole("link", { name: "Check the approved Drive folder", exact: true });
    await folder.waitFor();
    assert.equal(await folder.getAttribute("href"), `https://drive.google.com/drive/folders/${parentId}`);
    assert.equal(await verified.count(), 0);
    assert.equal((await api(page, unknown)).data.reason, "action_outcome_unknown");
    assert.equal(driveUploadWrites, 2);
    const duplicate = request(driveUploadUnknownName, "Different bytes in the same uncertain destination.");
    const duplicateReview = await api(page, previewPath, duplicate);
    assert.equal(duplicateReview.status, 200);
    assert.equal((await api(page, "/api/commands/approve", { requestId: duplicate.requestId, digest: duplicateReview.data.digest })).status, 409);
    await worker.tick();
    assert.equal(driveUploadWrites, 2);

    const revoked = request("Fixture unreleased upload.txt");
    const saved = await api(page, previewPath, revoked);
    assert.equal(saved.status, 200);
    await changeGrant(false);
    assert.equal((await api(page, "/api/external-actions")).data.driveUpload, undefined);
    assert.equal((await api(page, previewPath, revoked)).status, 403);
    await changeGrant(true);
    assert.equal((await api(page, "/api/commands/approve", { requestId: revoked.requestId, digest: saved.data.digest })).status, 410);
    assert.equal((await api(page, path)).data.result.verified, true);
    assert.equal((await api(other, path)).status, 404);
    await changeGrant(false);
    await checkStorage();
    await checkWidth(page);
  } finally {
    await mac.close();
    await page.unroute(allowsOnlyFixture);
  }
}

async function verifyMobileDriveFileShare(worker, origin, emulation) {
  const phone = await browser.newContext(emulation);
  const otherPhone = await browser.newContext(emulation);
  const mac = await browser.newPage();
  const deviceName = "Android Drive share fixture";
  const { status, bindingId, actor, fileId, parentId, fileName } = driveShareLink;
  const operation = driveFileShareOperation;
  const modeValue = "drive-file-share";
  const fileUrl = `https://drive.google.com/file/d/${fileId}/view`;
  const contentSha256 = hashText(driveShareContent);
  const bytes = Buffer.byteLength(driveShareContent);
  const recipientAudience = "address-user-or-group";
  const role = "reader";
  const previewPath = "/api/commands/preview";
  const approvePath = "/api/commands/approve";
  const request = (recipientEmail = driveShareRecipient) => ({ mode: "external-action", runner: "local", requestId: randomUUID(),
    action: { operation, bindingId, fileId, recipientEmail, recipientAudience, role, acceptSharingRisks: true } });
  const approved = recipientEmail => ({ operation, actor, fileId, parentId, name: fileName, contentSha256, bytes,
    recipientEmail, recipientAudience, role, acceptSharingRisks: true });
  const writes = () => driveShareCalls.filter(call => call.name === "share_file");
  const secrets = [driveShareLink.subject, driveShareOwner.id, driveShareToken, driveShareState, driveShareVersion,
    "private-phone-share-initial-etag", "Private phone sharing fixture", Buffer.from(driveShareContent).toString("base64")];
  const privateDraft = [driveShareRecipient, driveShareLostRecipient, "unexpected-recipient@example.invalid", ...secrets];
  const assertPrivate = (record, values = secrets) => {
    const text = JSON.stringify(record);
    for (const value of values) assert.ok(!text.includes(value), `Private fixture value exposed: ${value}`);
  };
  await phone.route(url => url.origin !== origin, route => route.abort());
  await otherPhone.route(url => url.origin !== origin, route => route.abort());
  try {
    timeOffset += 1000;
    const page = await pair(phone, deviceName, origin);
    timeOffset += 1000;
    const other = await pair(otherPhone, "Separate Drive share fixture", origin);
    const mode = page.locator("#mode");
    const option = mode.locator(`option[value="${modeValue}"]`);
    const field = suffix => page.locator(`#drive-file-share-${suffix}`);
    const review = page.locator("#review-command");
    const approve = page.getByRole("button", { name: "Approve Drive viewer share", exact: true });
    const view = page.getByRole("link", { name: "View task", exact: true });
    const allow = page.locator("#provider-allow");
    const previewError = page.locator("#command-error");
    const grantLabel = `Drive viewer sharing for ${fileName} as ${actor} from ${deviceName}`;
    async function changeGrant(allowed) {
      const change = verb => mac.getByRole("button", { name: `${verb} ${grantLabel}`, exact: true });
      await change(allowed ? "Allow" : "Revoke").click();
      await change(allowed ? "Revoke" : "Allow").waitFor();
    }
    const inspectBrowserStorage = async () => {
      const values = await page.evaluate(() => Object.values(localStorage).concat(Object.values(sessionStorage)));
      assertPrivate(values, privateDraft);
    };
    function inspectPendingReview(id) {
      const fixtureDb = new DatabaseSync(join(dataDir, "tasks.sqlite"), { readOnly: true });
      try {
        const row = fixtureDb.prepare("SELECT approved_input,task_id FROM mobile_commands WHERE request_id=?").get(id);
        assert.equal(row?.task_id, null);
        assert.deepEqual(JSON.parse(row.approved_input), { input: { mode: "external-action", action: { operation, bindingId } } });
        assertPrivate(row, [...privateDraft, fileName, contentSha256]);
      } finally { fixtureDb.close(); }
    }
    async function openShare() {
      await openFromMenu(page, "New command");
      const next = page.getByRole("button", { name: "New command", exact: true });
      if (await next.isVisible()) await next.click();
      await mode.selectOption(modeValue);
      await field("destination").filter({ hasText: fileId }).waitFor();
    }
    async function fillShare(recipientEmail) {
      await field("recipient").fill(recipientEmail);
      await field("risk").check();
    }
    async function providerDecision(path) {
      const prompt = (await api(page, path)).data.providerApproval;
      assert.deepEqual(prompt.choices, ["ALLOW_ONCE", "DENY_ONCE"]);
      const decision = { reference: prompt.id, decision: "ALLOW_ONCE" };
      const choicePath = path + "/provider-approval";
      assert.equal((await api(other, choicePath, decision)).status, 404);
      const choice = page.waitForResponse(response => response.url().endsWith(choicePath));
      await allow.click();
      assert.equal((await choice).status(), 200);
      assert.equal((await api(page, choicePath, decision)).status, 409);
      await worker.tick();
      await page.getByRole("button", { name: "Refresh task", exact: true }).click();
    }

    assert.equal(await option.evaluate(element => element.disabled && element.hidden), true);
    assert.equal((await api(page, "/api/external-actions")).data.driveShare, undefined);
    assert.equal((await api(page, previewPath, request())).status, 403);
    assert.deepEqual(driveShareCalls, []);
    await signInMac(mac, await launchDesktop(worker) + "/#connections");
    await changeGrant(true);
    const destinations = (await api(page, "/api/external-actions")).data;
    assert.deepEqual(destinations.driveShare, { status, bindingId, actor, fileId, parentId, fileName });
    for (const field of ["drive", "driveText", "driveUpload"]) assert.equal(destinations[field], undefined);
    assert.equal((await api(other, "/api/external-actions")).data.driveShare, undefined);
    assert.equal((await api(other, previewPath, request())).status, 403);
    const otherBinding = request();
    otherBinding.action.bindingId = driveTextLink.bindingId;
    assert.equal((await api(page, previewPath, otherBinding)).status, 403);
    assert.deepEqual(driveShareCalls, []);

    await page.bringToFront();
    await page.reload();
    await openShare();
    await field("recipient").fill(driveShareRecipient);
    assert.equal(await page.locator("#save-draft").isVisible(), false);
    await review.click();
    assert.equal(await approve.isVisible(), false);
    assert.deepEqual(driveShareCalls, [], "Sharing risks must be acknowledged before review.");
    await inspectBrowserStorage();

    await page.route("**" + previewPath, async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      const result = await response.json();
      await route.fulfill({ response, json: { ...result, driveShare: { ...result.driveShare, recipientEmail: "unexpected-recipient@example.invalid" } } });
    }, { times: 1 });
    await field("risk").check();
    await review.click();
    await previewError.filter({ hasText: "The Mac did not return the exact Drive file and recipient for review." }).waitFor();
    assert.equal(await approve.isVisible(), false);
    assert.deepEqual(writes(), []);

    await field("risk").check();
    const posted = page.waitForRequest(value => value.url().endsWith(previewPath) && value.method() === "POST");
    const preview = page.waitForResponse(value => value.url().endsWith(previewPath) && value.status() === 200);
    await review.click();
    const reviewedRequest = (await posted).postDataJSON();
    const reviewed = await (await preview).json();
    assert.deepEqual(reviewedRequest, { ...request(), requestId: reviewedRequest.requestId });
    assert.deepEqual(reviewed.driveShare, approved(driveShareRecipient));
    assertPrivate(reviewed);
    const repeated = await api(page, previewPath, reviewedRequest);
    assert.equal(repeated.status, 200);
    assert.equal(repeated.data.digest, reviewed.digest);
    const changed = { ...reviewedRequest, action: { ...reviewedRequest.action, recipientEmail: driveShareLostRecipient } };
    assert.equal((await api(page, previewPath, changed)).status, 409);
    inspectPendingReview(reviewedRequest.requestId);
    await inspectBrowserStorage();
    await approve.waitFor();
    const details = await page.locator("#review-drive-file-share-details").innerText();
    for (const value of [actor, fileName, fileId, parentId, driveShareRecipient, contentSha256]) assert.ok(details.includes(value), value);
    const reviewedFile = page.getByRole("link", { name: "Open the reviewed Drive file", exact: true });
    assert.equal(await reviewedFile.getAttribute("href"), fileUrl);
    assert.deepEqual(writes(), []);
    await checkWidth(page);

    const pin = { requestId: reviewedRequest.requestId, digest: reviewed.digest };
    assert.equal((await api(other, approvePath, pin)).status, 409);
    const postedApproval = page.waitForRequest(value => value.url().endsWith(approvePath));
    await approve.click();
    assert.deepEqual((await postedApproval).postDataJSON(), pin);
    await view.waitFor();
    const taskId = new URL(await view.getAttribute("href"), page.url()).searchParams.get("task");
    assert.deepEqual((await api(page, approvePath, pin)).data, { taskId, created: false });
    const path = `/api/tasks/${taskId}`;
    assert.equal((await api(other, path)).status, 404);
    await worker.tick();
    assert.equal(writes().length, 1);
    assert.deepEqual(driveSharePermissions, [driveShareOwner]);
    await view.click();
    await allow.waitFor();
    const staged = (await api(page, path)).data;
    assert.deepEqual(staged.driveShare, approved(driveShareRecipient));
    assert.equal(staged.actionOperation, operation);
    assertPrivate(staged);
    await providerDecision(path);
    const verified = page.getByRole("link", { name: "Open the verified shared Drive file", exact: true });
    await verified.waitFor();
    assert.equal(await verified.getAttribute("href"), fileUrl);
    assert.equal(await verified.getAttribute("rel"), "noopener noreferrer");
    const completed = (await api(page, path)).data;
    assert.equal(completed.result.verified, true);
    assert.deepEqual(completed.result.receipt, { provider: "drive", operation, fileId, parentId, recipientEmail: driveShareRecipient,
      recipientType: "group", permissionId: driveSharePermissionId, role, contentSha256, bytes });
    assertPrivate(completed);
    assert.equal(writes().length, 2);
    assert.deepEqual(writes()[0].arguments, writes()[1].arguments);

    // The fixture owner removes the first Viewer in Drive before reviewing a second share.
    driveSharePermissions = [driveShareOwner];
    driveShareEtag = '"private-phone-share-restored-etag"';
    const stale = request(driveShareLostRecipient);
    const beforeRevocation = await api(page, previewPath, stale);
    assert.equal(beforeRevocation.status, 200);
    inspectPendingReview(stale.requestId);
    await changeGrant(false);
    assert.equal((await api(page, "/api/external-actions")).data.driveShare, undefined);
    assert.equal((await api(page, previewPath, stale)).status, 403);
    await changeGrant(true);
    assert.equal((await api(page, approvePath, { requestId: stale.requestId, digest: beforeRevocation.data.digest })).status, 410);
    assert.equal(writes().length, 2);

    await page.bringToFront();
    await openShare();
    await fillShare(driveShareLostRecipient);
    await review.click();
    await approve.click();
    await view.waitFor();
    const lostId = new URL(await view.getAttribute("href"), page.url()).searchParams.get("task");
    const lostPath = `/api/tasks/${lostId}`;
    await worker.tick();
    await view.click();
    await allow.waitFor();
    await providerDecision(lostPath);
    const inspect = page.getByRole("link", { name: "Check the approved Drive file", exact: true });
    await inspect.waitFor();
    assert.equal(await inspect.getAttribute("href"), fileUrl);
    const unknown = page.locator("#task-drive-file-share");
    assert.match(await unknown.innerText(), /Mac/);
    assert.equal(await verified.count(), 0);
    assert.equal(await page.getByRole("button", { name: "Check Drive viewer access", exact: true }).count(), 0);
    assert.equal((await api(page, lostPath)).data.reason, "action_outcome_unknown");
    assert.equal((await api(page, lostPath)).data.result.receipt, undefined);
    assert.equal((await api(other, lostPath)).status, 404);
    await worker.tick();
    assert.equal(writes().filter(call => call.requestState !== undefined).length, 2);
    await changeGrant(false);
    assert.equal((await api(page, path)).data.result.verified, true);
    await inspectBrowserStorage();
    await checkWidth(page);
    assert.deepEqual(errors, []);
  } finally {
    await Promise.all([phone.close(), otherPhone.close(), mac.close()]);
  }
  const id = "mobile-drive-file-share-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs drive-file-share", observations: {
      grant: "The Mac granted one paired phone Viewer sharing for an exact selected file. Another phone and a different binding were denied, and revocation invalidated a pending review.",
      review: "The phone rejected a changed recipient, showed the exact file and permission, and recovered the same digest and task on replay. The pending command stored only operation and binding on the Mac. Browser storage omitted private draft data.",
      receipt: "Separate Google confirmation applied one simulated group Viewer permission and verified its exact receipt. A lost reply kept the next action uncertain and directed the phone to the Mac to check it.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-drive-file-share-browser [fixture]");
}

async function verifyMobileGitHubDraftRelease(worker, origin, emulation) {
  const phone = await browser.newContext(emulation);
  const otherPhone = await browser.newContext(emulation);
  const mac = await browser.newPage();
  const deviceName = "Android draft release fixture";
  const { owner, repo, repositoryId, visibility, bindingId, appSlug } = releaseScope;
  const title = "Private fixture release café 🌱";
  const body = " <sample>Exact private phone release notes 🪶</sample>\nKeep this last line.\n";
  const releaseUrl = `https://github.com/${owner}/${repo}/releases`;
  const operation = githubDraftReleaseOperation;
  const modeValue = "github-draft-release";
  const action = { operation, bindingId, tag: releaseTag, title, body, prerelease: true, acceptTagRace: true };
  const approved = { operation, owner, repo, repositoryId, visibility, actor: releaseActor, tag: releaseTag,
    tagObjectSha: releaseTagSha, commitSha: releaseCommitSha, title, body, prerelease: true, draft: true, acceptTagRace: true };
  const previewPath = "/api/commands/preview";
  const approvePath = "/api/commands/approve";
  const request = (selected = action) => ({ mode: "external-action", runner: "local", requestId: randomUUID(), action: selected });
  try {
    timeOffset += 1000;
    const page = await pair(phone, deviceName, origin);
    timeOffset += 1000;
    const other = await pair(otherPhone, "Separate draft release fixture", origin);
    const field = name => page.locator(`#github-draft-release-${name}`);
    const mode = page.locator("#mode");
    const option = mode.locator(`option[value="${modeValue}"]`);
    const review = page.locator("#review-command");
    const approve = page.getByRole("button", { name: "Approve GitHub draft release", exact: true });
    const error = page.locator("#command-error");
    const view = page.getByRole("link", { name: "View task", exact: true });
    const inspectBrowserStorage = async () => {
      const value = await page.evaluate(() => Object.values(localStorage).concat(Object.values(sessionStorage)).join("\n"));
      for (const privateValue of [title, "Exact private phone release notes", releaseToken]) assert.ok(!value.includes(privateValue));
    };
    const grantLabel = `GitHub draft releases in ${owner}/${repo} as ${appSlug} from ${deviceName}`;
    const changeGrant = allowed => mac.getByRole("button", { name: `${allowed ? "Allow" : "Revoke"} ${grantLabel}`, exact: true }).click();
    await phone.route(url => url.origin !== origin, route => route.abort());
    await otherPhone.route(url => url.origin !== origin, route => route.abort());
    assert.equal(await option.evaluate(element => element.disabled && element.hidden), true);
    assert.equal((await api(page, "/api/external-actions")).data.githubRelease, undefined);
    assert.equal((await api(page, previewPath, request())).status, 403);
    assert.deepEqual(releaseReads, []);
    const desktop = await launchDesktop(worker);
    await signInMac(mac, desktop + "/#connections");
    await changeGrant(true);
    await mac.getByRole("button", { name: `Revoke ${grantLabel}`, exact: true }).waitFor();
    assert.deepEqual((await api(page, "/api/external-actions")).data.githubRelease,
      { status: "connected", bindingId, owner, repo, repositoryId, visibility, actor: releaseActor });
    assert.equal((await api(other, "/api/external-actions")).data.githubRelease, undefined);
    assert.equal((await api(other, previewPath, request())).status, 403);
    assert.equal((await api(page, previewPath, request({ ...action, bindingId: "8".repeat(48) }))).status, 403);
    assert.deepEqual(releaseReads, []);

    await page.bringToFront();
    await page.reload();
    await mode.selectOption(modeValue);
    await field("destination").filter({ hasText: `${owner}/${repo}` }).waitFor();
    await field("tag").fill(releaseTag);
    await field("title").fill(title);
    await field("body").fill(body);
    await field("prerelease").check();
    assert.equal(await page.locator("#save-draft").isVisible(), false);
    await inspectBrowserStorage();
    await review.click();
    assert.equal(await approve.isVisible(), false);
    assert.deepEqual(releaseReads, [], "The tag risk must be acknowledged before review.");

    let actualPreview;
    await page.route("**" + previewPath, async route => {
      const response = await route.fetch();
      const json = await response.json();
      actualPreview = { status: response.status(), error: json.error };
      await route.fulfill({ response, json: { ...json, githubRelease: { ...json.githubRelease, actor: { ...releaseActor, appId: releaseActor.appId + 1 } } } });
    }, { times: 1 });
    await field("risk").check();
    await review.click();
    await error.filter({ hasText: "The Mac did not return the exact GitHub draft release for review." }).waitFor({ timeout: 8000 }).catch(async cause => {
      throw new Error(`The fixture did not reject a substituted GitHub App. ${JSON.stringify(actualPreview)} ${await error.textContent()}`, { cause });
    });
    assert.equal(actualPreview?.status, 200);
    assert.equal(await approve.isVisible(), false);
    await field("risk").check();
    const posted = page.waitForRequest(value => value.url().endsWith(previewPath) && value.method() === "POST");
    const exactPreview = page.waitForResponse(value => value.url().endsWith(previewPath) && value.status() === 200);
    await review.click();
    const reviewedRequest = (await posted).postDataJSON();
    assert.match(reviewedRequest.requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(reviewedRequest, { mode: "external-action", runner: "local", action, requestId: reviewedRequest.requestId });
    const reviewed = await (await exactPreview).json();
    assert.deepEqual(reviewed.githubRelease, approved);
    await approve.waitFor();
    assert.equal(await page.locator("#review-github-draft-release-body").textContent(), body);
    assert.equal(await page.locator("#review-github-draft-release-body sample").count(), 0);
    const details = await page.locator("#review-github-draft-release-details").innerText();
    for (const value of [`${owner}/${repo}`, releaseTag, releaseTagSha, releaseCommitSha, title, appSlug]) assert.ok(details.includes(value), value);
    assert.equal(await page.locator("#save-draft").isVisible(), false);
    await checkWidth(page);
    await inspectBrowserStorage();
    assert.deepEqual(releaseWrites, []);
    const pin = { requestId: reviewedRequest.requestId, digest: reviewed.digest };
    assert.equal((await api(other, approvePath, pin)).status, 409);

    let accepted;
    await page.route("**" + approvePath, async route => {
      assert.deepEqual(route.request().postDataJSON(), pin);
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      accepted = await response.json();
      await route.abort("failed");
    }, { times: 1 });
    await approve.click();
    await error.filter({ hasText: "Your Mac did not respond" }).waitFor();
    await inspectBrowserStorage();
    await page.reload();
    await page.getByRole("button", { name: "Recover receipt", exact: true }).click();
    await page.locator("#receipt-message").filter({ hasText: "Recovered the existing task." }).waitFor();
    assert.equal(await view.getAttribute("href"), "/?task=" + accepted.taskId);
    assert.equal((await api(page, approvePath, pin)).data.taskId, accepted.taskId);
    assert.deepEqual(releaseWrites, []);
    await worker.tick();
    await worker.tick();
    assert.deepEqual(releaseWrites, [{ tag_name: releaseTag, target_commitish: releaseCommitSha, name: title, body, draft: true, prerelease: true,
      generate_release_notes: false, make_latest: "false" }]);
    assert.equal(releaseReads.filter(path => path === releaseProviderPath).length, 1);
    await view.click();
    await page.locator('#task-state[data-state="completed"]').waitFor();
    const path = "/api/tasks/" + accepted.taskId;
    const checked = await api(page, path);
    const receipt = { provider: "github", operation, owner, repo, repositoryId, releaseId, url: releaseUrl, tag: releaseTag,
      tagObjectSha: releaseTagSha, commitSha: releaseCommitSha, title, prerelease: true, draft: true, actor: releaseActor };
    assert.equal(checked.data.actionOperation, operation);
    assert.deepEqual(checked.data.approvedGitHubRelease, approved);
    assert.equal(checked.data.result.verified, true);
    assert.deepEqual(checked.data.result.receipt, receipt);
    assert.ok(!JSON.stringify(checked).includes(releaseToken));
    assert.equal((await api(other, path)).status, 404);
    const link = page.getByRole("link", { name: "Open GitHub releases", exact: true });
    assert.equal(await link.getAttribute("href"), releaseUrl);
    assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
    assert.equal(await page.locator("#task-github-draft-release-body").textContent(), body);

    const pending = request({ ...action, tag: pendingReleaseTag });
    const previewBeforeRevoke = await api(page, previewPath, pending);
    assert.equal(previewBeforeRevoke.status, 200);
    const tasksBeforeRevoke = store.list().tasks.length;
    await changeGrant(false);
    await mac.getByRole("button", { name: `Allow ${grantLabel}`, exact: true }).waitFor();
    assert.equal((await api(page, "/api/external-actions")).data.githubRelease, undefined);
    assert.equal((await api(page, previewPath, pending)).status, 403);
    assert.equal((await api(page, approvePath, { requestId: pending.requestId, digest: previewBeforeRevoke.data.digest })).status, 410);
    await page.reload();
    await link.waitFor();
    assert.equal((await api(page, path)).status, 200);
    assert.equal((await api(other, path)).status, 404);
    assert.equal(store.list().tasks.length, tasksBeforeRevoke);
    assert.equal(releaseWrites.length, 1);
    await inspectBrowserStorage();
    assert.deepEqual(errors, []);
  } finally {
    await Promise.all([phone.close(), otherPhone.close(), mac.close()]);
  }
  const id = "mobile-github-draft-release-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs github-draft-release", observations: {
      grant: "The Mac paired-devices control granted one repository and App to one phone. The other device and a different binding could neither review nor approve.",
      review: "The phone required tag-race consent, rejected a substituted App, showed exact tag and commit pins with literal private notes, and stored no private draft text in the browser.",
      receipt: "The real mobile service recovered one task after a lost approval response. The worker made one simulated GitHub draft creation and authenticated matching readback. Only the approving phone could open its receipt.",
      revocation: "The Mac revoked the dedicated grant. The previous readback remained visible, but a fresh review and an existing preview were denied before dispatch.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-github-draft-release-browser [fixture]");
}

async function verifyWorkflowSuggestion(page, other, worker) {
  await openFromMenu(page, "New command");
  const next = page.getByRole("button", { name: "New command" });
  if (await next.isVisible()) await next.click();
  await page.locator("#prompt").fill("Create the same approved checked fixture");
  await page.locator("#mode").selectOption("file");
  await page.locator("#file-path").fill("mobile-checked.json");
  await page.locator("#file-content").fill(content);
  await page.locator("#file-check").selectOption("json");
  await page.getByRole("button", { name: "Review command" }).click();
  await page.getByRole("button", { name: "Approve and run" }).click();
  await page.getByRole("link", { name: "View task" }).waitFor();
  await worker.tick();
  const { data } = await api(page, "/api/inbox");
  assert.equal(data.items.filter(item => item.kind === "suggestion").length, 1);
  const otherInbox = await api(other, "/api/inbox");
  assert.equal(otherInbox.data.items.some(item => item.kind === "suggestion"), false);
  await openFromMenu(page, "Inbox");
  const link = page.getByRole("link", { name: "Review suggestions" });
  await link.click();
  await page.locator("#suggestions-title").waitFor();
  assert.equal(await page.locator("#suggestions-title").evaluate(el => el === document.activeElement), true);
  assert.match(await page.locator("#suggestion-list").innerText(), /Review repeated verified work/);
  await openFromMenu(page, "New command");
  if (await next.isVisible()) await next.click();
}

// The notification line never claims notices that the phone cannot show, and never hides why alerts are off.
async function verifyNoticeStatus(origin, emulation) {
  const context = await browser.newContext(emulation);
  const settingsPath = "/api/notifications/settings";
  const fallback = "Push alerts are off. This phone still shows notices while the app is connected.";
  try {
    await context.addInitScript(origin => {
      if (location.origin !== origin || window !== window.top) return;
      window.PersonalAgentAndroidDevice = { onmessage: null, postMessage() {} };
      const bridge = { onmessage: null, postMessage(raw) {
        const { id, action } = JSON.parse(raw);
        if (action === "enable") return; // Held, as while Android's permission question is open.
        const permission = localStorage.getItem("fixture-permission") !== "denied";
        queueMicrotask(() => bridge.onmessage?.({ data: JSON.stringify({ id, ok: true, enabled: false, permission, configured: !localStorage.getItem("fixture-no-firebase") }) }));
      } };
      Object.defineProperty(window, "PersonalAgentAndroidPush", { value: bridge });
    }, origin);
    timeOffset += 1000;
    const page = await pair(context, "Notice status fixture", origin);
    const shows = async text => {
      await openFromMenu(page, "Tasks");
      await openFromMenu(page, "Settings");
      await page.waitForFunction(text => document.getElementById("notification-status").textContent === text, text, { timeout: 5_000 });
      await page.waitForTimeout(200);
      assert.equal(await page.locator("#notification-status").textContent(), text);
    };
    await shows(fallback);
    await page.evaluate(() => localStorage.setItem("fixture-no-firebase", "yes"));
    await shows("Install the Android build configured for Firebase to receive background alerts. Updates are available in Inbox.");
    await page.evaluate(() => localStorage.removeItem("fixture-no-firebase"));
    await page.route("**" + settingsPath, async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), androidPush: false } });
    });
    await shows("Set up Firebase on the Mac to receive background alerts. Updates are available in Inbox.");
    await page.unroute("**" + settingsPath);
    await page.evaluate(() => localStorage.setItem("fixture-permission", "denied"));
    await shows("Android notifications are off in device settings.");
    await page.evaluate(() => localStorage.removeItem("fixture-permission"));
    await page.route("**" + settingsPath, route => route.fulfill({ status: 500, json: { error: "Fixture settings failed." } }));
    await shows("Fixture settings failed.");
    await page.unroute("**" + settingsPath);
    await shows(fallback);

    const offKey = () => page.evaluate(() => localStorage.getItem("personal-agent.mobile.notices-off"));
    await page.getByRole("button", { name: "Turn off on this device", exact: true }).click();
    await page.locator("#notification-status").filter({ hasText: "Off on this device." }).waitFor();
    assert.equal(await offKey(), "true");
    await page.getByRole("button", { name: "Enable notifications", exact: true }).click();
    await page.waitForFunction(() => localStorage.getItem("personal-agent.mobile.notices-off") === null, undefined, { timeout: 2_000 });
    // The full suite pairs up to the device limit.
    store.mobile.revoke(await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId));
  } finally { await context.close(); }
}

async function verifyAndroidNotifications(origin, emulation, registrations) {
  const native = await browser.newContext({ ...emulation, timezoneId: "America/Los_Angeles" });
  const otherContext = await browser.newContext(emulation);
  const token = "synthetic-android-enable-token";
  const staleToken = "synthetic-android-late-sync-token";
  const settingsPath = "/api/notifications/settings";
  const subscribePath = "/api/notifications/subscribe";
  const statusText = "Android notifications enabled.";
  const offText = "Off on this device.";
  try {
    await native.addInitScript(({ origin, token, staleToken, subscribePath }) => {
      if (location.origin !== origin || window !== window.top) return;
      const state = { enabled: false, permission: true, holdSync: false, pending: null, commands: [], subscribeCalls: 0 };
      const fetch = window.fetch.bind(window);
      window.fetch = (input, options) => {
        if (input === subscribePath || input === "/api/notifications/refresh") state.subscribeCalls++;
        return fetch(input, options);
      };
      const reply = (id, data) => bridge.onmessage?.({ data: JSON.stringify({ id, ...data }) });
      const bridge = {
        onmessage: null,
        postMessage(raw) {
          const request = JSON.parse(raw);
          const { id, action } = request;
          if (Object.keys(request).sort().join(",") !== "action,id" ||
              !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
              !["enable", "sync", "disable", "status"].includes(action)) throw new Error("Unexpected Android bridge request.");
          state.commands.push(request);
          queueMicrotask(() => {
            if (action === "status") return reply(id, { ok: true, enabled: state.enabled, permission: state.permission });
            if (action === "disable") {
              state.enabled = false;
              return reply(id, { ok: true });
            }
            if (!state.permission) return reply(id, { ok: false, error: "permission_denied" });
            if (action === "enable") state.enabled = true;
            if (!state.enabled) return reply(id, { ok: false, error: "notifications_disabled" });
            if (action === "sync" && state.holdSync) { state.pending = id; return; }
            reply(id, { ok: true, token: state.rotated || token });
          });
        },
      };
      Object.defineProperty(window, "PersonalAgentAndroidPush", { value: bridge });
      window.androidFixture = { state, release() {
        const id = state.pending;
        state.pending = null;
        if (!id) throw new Error("Expected a held Android token request.");
        reply(id, { ok: true, token: staleToken });
      } };
    }, { origin, token, staleToken, subscribePath });
    const page = await pair(native, "Android notification fixture", origin);
    timeOffset += 1000;
    const other = await pair(otherContext, "Separate notification fixture", origin);
    timeOffset += 1000;
    await page.bringToFront();
    const deviceId = await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId);
    const otherId = await other.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId);
    assert.notEqual(otherId, deviceId);
    const state = page.locator("#notification-status");
    const enable = page.getByRole("button", { name: "Enable notifications", exact: true });
    const disable = page.getByRole("button", { name: "Turn off on this device", exact: true });
    const settings = () => api(page, settingsPath);
    async function openSettings() {
      await openFromMenu(page, "Tasks");
      await openFromMenu(page, "Settings");
    }
    await openSettings();
    await state.filter({ hasText: offText }).waitFor();
    const initial = await settings();
    assert.equal(initial.status, 200);
    assert.deepEqual([initial.data.enabled, initial.data.subscribed, initial.data.androidPush, initial.data.transport], [false, false, true, undefined]);
    const bridgeCalls = await page.evaluate(() => window.androidFixture.state.commands.map(request => request.action));
    assert.ok(bridgeCalls.includes("status"));
    assert.ok(bridgeCalls.every(action => action === "status"), "an explicit opt-in is required before native token access");
    assert.equal(registrations.length, 0);
    assert.equal(store.engagement.subscription(deviceId), null);

    const posted = page.waitForRequest(request => request.url() === origin + subscribePath && request.method() === "POST");
    await enable.click();
    assert.deepEqual((await posted).postDataJSON(), { kind: "fcm", token });
    await state.filter({ hasText: statusText }).waitFor();
    assert.deepEqual(registrations, [{ kind: "fcm", token }]);
    assert.deepEqual(store.engagement.subscription(deviceId), { kind: "fcm", token });
    const optedIn = (await settings()).data;
    assert.deepEqual([optedIn.enabled, optedIn.subscribed, optedIn.androidPush, optedIn.transport], [true, true, true, "fcm"]);
    assert.ok(!JSON.stringify(optedIn).includes(token));
    const isolated = (await api(other, settingsPath)).data;
    assert.deepEqual([isolated.enabled, isolated.subscribed, isolated.transport], [false, false, undefined]);
    assert.equal(store.engagement.subscription(otherId), null);

    await page.locator("#alert-more > summary").click();
    await page.getByRole("checkbox", { name: "Completed tasks", exact: true }).check();
    await page.getByRole("checkbox", { name: "Chat and drafts" }).uncheck();
    await page.locator("#quiet-start").fill("22:15");
    await page.locator("#quiet-end").fill("06:30");
    await page.getByRole("button", { name: "Save notification settings", exact: true }).click();
    await state.filter({ hasText: "Notification settings saved." }).waitFor();
    const preferences = (await settings()).data;
    assert.equal(preferences.enabled, true);
    assert.ok(preferences.kinds.includes("completed"));
    assert.ok(!preferences.sources.includes("chat"));
    assert.deepEqual([preferences.quietStart, preferences.quietEnd, preferences.timeZone], ["22:15", "06:30", "America/Los_Angeles"]);

    await page.evaluate(() => { window.androidFixture.state.permission = false; });
    await openSettings();
    await state.filter({ hasText: "Android notifications are off in device settings." }).waitFor();
    await disable.waitFor();
    await page.evaluate(() => { window.androidFixture.state.permission = true; });
    await openSettings();
    await state.filter({ hasText: statusText }).waitFor();
    assert.equal(await page.getByRole("checkbox", { name: "Completed tasks", exact: true }).isChecked(), true);
    assert.equal(await page.getByRole("checkbox", { name: "Chat and drafts" }).isChecked(), false);
    assert.equal(await page.locator("#quiet-start").inputValue(), "22:15");

    const rotated = "synthetic-android-rotated-token";
    const refreshed = page.waitForResponse(res => res.url() === origin + "/api/notifications/refresh" && res.request().method() === "POST");
    await page.evaluate(value => {
      window.androidFixture.state.rotated = value;
      document.dispatchEvent(new Event("visibilitychange"));
    }, rotated);
    assert.equal((await refreshed).status(), 200);
    assert.deepEqual(store.engagement.subscription(deviceId), { kind: "fcm", token: rotated });
    await page.evaluate(() => {
      window.androidFixture.state.holdSync = true;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForFunction(() => Boolean(window.androidFixture.state.pending));
    await disable.click();
    await state.filter({ hasText: offText }).waitFor();
    assert.equal(await page.evaluate(() => window.androidFixture.state.enabled), false);
    assert.equal(store.engagement.subscription(deviceId), null);
    assert.equal((await settings()).data.enabled, false);
    const callsBeforeLateReply = await page.evaluate(() => window.androidFixture.state.subscribeCalls);
    await page.evaluate(async () => {
      window.androidFixture.release();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.equal(await page.evaluate(() => window.androidFixture.state.subscribeCalls), callsBeforeLateReply);
    assert.deepEqual(registrations, [{ kind: "fcm", token }, { kind: "fcm", token: rotated }]);
    const disabled = (await settings()).data;
    assert.deepEqual([disabled.enabled, disabled.subscribed, disabled.transport], [false, false, undefined]);
    assert.equal(store.engagement.subscription(deviceId), null);
    assert.equal(store.engagement.subscription(otherId), null);
    const browserStorage = await page.evaluate(() => Object.values(localStorage).concat(Object.values(sessionStorage)).join("\n"));
    assert.ok(!browserStorage.includes(token) && !browserStorage.includes(staleToken));
    assert.deepEqual(errors, [], "no browser application errors");
  } finally {
    await Promise.all([native.close(), otherContext.close()]);
  }
  const id = "android-notifications-browser";
  const proof = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs android-notifications", observations: {
      "device-opt-in": "One HTTPS-paired context explicitly enabled the simulated Android bridge and registered its exact FCM subscription. A second paired context remained unsubscribed.",
      preferences: "Saved the Android device's event and source preferences and quiet hours through the authenticated API.",
      "permission-status": "Reloading Settings read the native permission, showed the OS revocation, and restored the enabled state after permission returned.",
      "disable-race": "Disabled native notification delivery and removed the stored FCM subscription before releasing a held sync response. The late token made no subscription request and stayed out of browser storage.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS android-notifications-browser [fixture]");
}

async function verifyMobile(worker, origin, emulation) {
  const phone = await browser.newContext(emulation);
  let page = await pair(phone, "Fixture phone", origin);
  await checkWidth(page);
  assert.equal(await page.locator("#runner").inputValue(), "business");
  await page.locator("#prompt").fill("A temporary draft");
  await page.reload();
  await page.getByRole("heading", { name: greetingName }).waitFor();
  assert.equal(await page.locator("#prompt").inputValue(), "", "draft is transient by default");

  workerHealthy = false;
  await openFromMenu(page, "Tasks");
  await page.locator("#connection").filter({ hasText: "Worker unavailable" }).waitFor();
  workerHealthy = true;
  batteryLow = true;
  sleepStuck = true;
  await page.getByRole("button", { name: "Refresh tasks" }).click();
  await page.locator("#connection").filter({ hasText: "Connected" }).waitFor({ state: "attached" });
  await page.getByText("Mac battery low, tasks will wait.", { exact: true }).waitFor();
  await page.getByText("Mac sleep is still switched off. Check the dashboard on the Mac.", { exact: true }).waitFor();
  batteryLow = false;
  sleepStuck = false;
  await page.getByRole("button", { name: "Refresh tasks" }).click();
  await page.getByText("Mac battery low, tasks will wait.", { exact: true }).waitFor({ state: "hidden" });
  await page.locator("#sleep-line").waitFor({ state: "hidden" });
  assert.equal(await page.locator("#connection").isVisible(), false, "the top bar shows status only when the Mac is unreachable");
  await openFromMenu(page, "New command");
  await page.locator("#prompt").fill("Create the mobile fixture");
  await page.locator("#mode").selectOption("file");
  await page.locator("#file-path").fill("mobile-checked.json");
  await page.locator("#file-content").fill(content);
  await page.locator("#file-check").selectOption("json");

  await phone.setOffline(true);
  await page.getByRole("button", { name: "Save draft on this phone" }).click();
  await page.locator("#draft-status").filter({ hasText: "Saved on this phone" }).waitFor();
  await page.getByRole("button", { name: "Review command" }).click();
  await page.locator("#command-status").filter({ hasText: "Your Mac did not respond. Your draft is kept in this tab." }).waitFor();
  assert.equal(await page.locator("#command-error").isVisible(), false, "an unreachable Mac is not shown as an error");
  assert.equal(store.list().tasks.length, 0);
  await phone.setOffline(false);
  await page.close();
  page = await phone.newPage();
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(origin);
  await page.locator("#draft-status").filter({ hasText: "Restored the draft" }).waitFor();
  assert.equal(await page.locator("#file-content").inputValue(), content);
  const reviewButton = page.getByRole("button", { name: "Review command" });
  await reviewButton.focus();
  await reviewButton.press("Enter");
  await page.locator("#review-title").waitFor();
  assert.match(await page.locator("#review").innerText(), /Isolated task workspace on the agent host/);
  assert.match(await page.locator("#review").innerText(), /Saved bytes match the approved contents/);
  assert.equal(store.list().tasks.length, 0, "review creates no task");

  let lostRequest;
  await page.route("**/api/commands/approve", async route => {
    lostRequest = route.request().postDataJSON();
    await route.abort("failed");
  }, { times: 1 });
  await page.getByRole("button", { name: "Approve and run" }).click();
  await page.locator("#command-error").filter({ hasText: "Your Mac did not respond" }).waitFor();
  assert.ok(lostRequest?.digest);
  assert.equal(store.list().tasks.length, 0);
  await page.getByRole("button", { name: "Recover receipt" }).click();
  await page.locator("#command-status").filter({ hasText: "No receipt found" }).waitFor();
  assert.equal(store.list().tasks.length, 0, "checking a missing receipt must not enqueue the task");

  let firstReceipt;
  await page.route("**/api/commands/approve", async route => {
    assert.deepEqual(route.request().postDataJSON(), lostRequest, "the explicit retry uses the same approved request");
    const response = await route.fetch();
    const receipt = await response.json();
    firstReceipt = { status: response.status(), taskId: receipt.taskId };
    await route.abort("failed");
  });
  await page.getByRole("button", { name: "Retry approved submission" }).click();
  await page.locator("#command-error").filter({ hasText: "Your Mac did not respond" }).waitFor();
  assert.equal(firstReceipt.status, 201);
  assert.equal(store.list().tasks.length, 1);

  await page.close();
  page = await phone.newPage();
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(origin);
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/commands/receipt") && response.status() === 200),
    page.getByRole("button", { name: "Recover receipt" }).click(),
  ]);
  await page.locator("#receipt-message").filter({ hasText: "Recovered the existing task." }).waitFor();
  const observedPath = await page.locator("#receipt-link").getAttribute("href");
  assert.equal(observedPath, "/?task=" + firstReceipt.taskId);
  assert.equal(store.list().tasks.length, 1, "receipt lookup preserves one task");
  assert.equal(await page.evaluate(() => Object.keys(localStorage).some(key => key.includes(".draft.") || key.includes(".approval."))), false);

  await worker.tick();
  await page.getByRole("link", { name: "View task" }).click();
  await page.locator('#task-state[data-state="completed"]').waitFor();
  await checkWidth(page);
  assert.match(await page.locator("#task-checks").innerText(), /Passed/);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download", exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), "mobile-checked.json");
  assert.equal(await readFile(await download.path(), "utf8"), content);
  assert.equal(await readFile(join(dataDir, "workspaces", firstReceipt.taskId, "mobile-checked.json"), "utf8"), content);
  const inbox = await api(page, "/api/inbox");
  const [event] = inbox.data.items.filter(item => item.kind === "completed" && item.taskId === firstReceipt.taskId);
  assert.ok(event, "owner received an Inbox completion");
  assert.equal(inbox.data.items.filter(item => item.id === event.id).length, 1);
  await page.goto(origin + "/?event=" + encodeURIComponent(event.id));
  await page.locator('#inbox-list [data-highlight="true"]').waitFor();

  timeOffset += 1000;
  const other = await pair(await browser.newContext({ ...emulation, viewport: { width: 320, height: 700 } }), "Other fixture phone", origin);
  await checkWidth(other);
  assert.equal((await api(other, "/api/tasks/" + firstReceipt.taskId)).status, 404);
  assert.equal((await api(other, "/api/tasks/" + firstReceipt.taskId + "/file?name=mobile-checked.json")).status, 404);
  await openFromMenu(other, "Inbox");
  await other.locator("#inbox-empty").filter({ hasText: "No alerts yet." }).waitFor();

  const deviceId = await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId);
  await verifyWorkflowSuggestion(page, other, worker);
  await verifyReviewedWorkflow(page, other, worker, deviceId);
  await verifySlackActions(page, worker, deviceId);
  await verifySlackDirect(page, other, worker, deviceId);
  await verifySlackBatch(page, other, worker, deviceId);
  await verifyCalendarCreate(page, other, worker, deviceId);
  await verifyGmailReply(page, other, worker, deviceId);
  await verifyGmailSend(page, other, worker);
  await verifyDriveFolder(page, other, worker);
  await verifyDriveText(page, other, worker);
  await verifyDriveTextUpload(page, other, worker);
  assert.deepEqual(errors, [], "no browser application errors");

  const installed = await browser.newContext({ ...emulation, serviceWorkers: "allow", ignoreHTTPSErrors: false });
  const shell = await installed.newPage();
  await shell.goto(origin);
  await shell.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await installed.grantPermissions(["notifications"], { origin });
  const cdp = await installed.newCDPSession(shell);
  const registered = new Promise(resolve => {
    cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
      const item = registrations.find(entry => entry.scopeURL === origin + "/" && !entry.isDeleted);
      if (item) resolve(item.registrationId);
    });
  });
  await cdp.send("ServiceWorker.enable");
  const registrationId = await Promise.race([registered, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("Chromium did not report the mobile service worker")), 6000);
    timer.unref();
  })]);
  const pushId = "fixture-web-push";
  await cdp.send("ServiceWorker.deliverPushMessage", { origin, registrationId,
    data: JSON.stringify({ id: pushId, title: "Private fixture title", body: "Private fixture text", url: "/?event=" + event.id }) });
  await shell.waitForFunction(async ({ id, href }) => {
    const registration = await navigator.serviceWorker.ready;
    const [notification] = await registration.getNotifications({ tag: "personal-agent-" + id });
    return notification?.title === "Personal Agent" && notification.body === "An update is ready. Open Personal Agent to view it." &&
      notification.data.url === href;
  }, { id: pushId, href: "/?event=" + event.id }, { timeout: 6000 });
  const paths = await shell.evaluate(async () => {
    const cacheName = (await caches.keys()).find(name => name.startsWith("personal-agent-mobile-shell-"));
    const cache = await caches.open(cacheName);
    return (await cache.keys()).map(request => new URL(request.url).pathname).sort();
  });
  assert.deepEqual(paths, ["/", "/app.css", "/app.js", ...["calendar", "drive", "github", "gmail", "slack"].map(id => `/assets/plugins/${id}.svg`), "/completion-notice.js", "/connect-view.js", "/conversation.css", "/conversation.js", "/direct-link.js", "/drawer.css", "/drawer.js", "/icon.svg", "/link-frames.js", "/local-store.js", "/manifest.webmanifest", "/plugins-view.js", "/plugins.css", "/reach.js", "/relay-ui.js", "/relay.js"]);

  timeOffset += 1000;
  const settingsPhone = await pair(installed, "Notification settings fixture", origin);
  // Each app's switch sits on its Plugins card; the other activity switches stay in Settings.
  const appSwitch = async (name, wanted) => {
    await settingsPhone.getByRole("button", { name: new RegExp(`^(Connect|Manage) ${name}$`) }).click();
    const box = settingsPhone.getByRole("switch", { name: `Notifications from ${name}` });
    if (wanted === false) {
      assert.equal(await box.isChecked(), true);
      await Promise.all([settingsPhone.waitForResponse(response => response.url().endsWith("/api/plugins/notifications") && response.ok()), box.click()]);
    }
    const checked = await box.isChecked();
    await settingsPhone.getByRole("button", { name: "Close", exact: true }).click();
    return checked;
  };
  await openFromMenu(settingsPhone, "Plugins");
  for (const name of ["Gmail", "Google Drive", "GitHub"]) await appSwitch(name, false);
  await openFromMenu(settingsPhone, "Settings");
  const sources = settingsPhone.getByRole("group", { name: "Activity" });
  await sources.waitFor({ timeout: 8000 }).catch(async error => {
    throw new Error(`Notification filters unavailable: ${await settingsPhone.locator("#notification-status").textContent()}`, { cause: error });
  });
  assert.equal(await sources.locator("input:checked").count(), 3);
  await sources.getByRole("checkbox", { name: "Chat and drafts" }).uncheck();
  await settingsPhone.locator("#alert-more > summary").click();
  const suggestionAlerts = settingsPhone.getByRole("checkbox", { name: "New workflow suggestions" });
  assert.equal(await suggestionAlerts.isChecked(), false);
  await suggestionAlerts.check();
  await settingsPhone.getByRole("button", { name: "Save notification settings" }).click();
  await settingsPhone.getByText("Notification settings saved.", { exact: true }).waitFor();
  const preferences = (await api(settingsPhone, "/api/notifications/settings")).data;
  assert.deepEqual(preferences.sources, ["slack", "files", "system", "calendar"]);
  assert.deepEqual(preferences.kinds, ["blocked", "decision", "reminder", "suggestion"]);
  assert.equal(preferences.enabled, false);
  await settingsPhone.reload();
  await sources.waitFor();
  await settingsPhone.locator("#alert-more > summary").click();
  assert.equal(await sources.getByRole("checkbox", { name: "Chat and drafts" }).isChecked(), false);
  await openFromMenu(settingsPhone, "Plugins");
  for (const name of ["Gmail", "Google Drive", "GitHub"]) assert.equal(await appSwitch(name), false);
  assert.equal(await appSwitch("Google Calendar"), true);
  await openFromMenu(settingsPhone, "Settings");
  await settingsPhone.locator("#alert-more").evaluate(details => { details.open = true; });
  assert.equal(await suggestionAlerts.isChecked(), true);
  await settingsPhone.getByRole("button", { name: "Forget pairing on this device" }).click();
  await settingsPhone.getByRole("heading", { name: "Pair this device" }).waitFor();
  assert.equal(await settingsPhone.locator("#plugin-cards li, dialog.plugin-sheet *").count(), 0, "a forgotten pairing leaves no Mac details on the page");
  assert.equal(await settingsPhone.locator("#notification-settings").isHidden(), true);
  assert.deepEqual(errors, [], "no browser application errors");
  await installed.setOffline(true);
  await shell.reload();
  await shell.locator("#pair-code").waitFor();
  await verifyMobileGitHubDraftRelease(worker, origin, emulation);
  await verifyMobileDriveFileShare(worker, origin, emulation);

  const proof = {
    id: "mobile-browser", kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-mobile.mjs",
    observations: {
      pairing: "Paired two isolated Chromium mobile contexts over an HTTPS loopback listener.",
      "one-receipt": "A command approval and a routine run were dropped before reaching the Mac. Receipt lookup did not queue either, and explicit retries queued one task each. After a command approval acknowledgement was discarded and the page reopened, lookup recovered the original task.",
      "personalized-routine": "The Mac browser selected a saved project writing style for a simulated offline draft, saved the reviewed weekly template as a checked file, and granted that named revision to one phone. The phone recovered one verified run after a lost response. An approved weekly schedule created one checked occurrence in that phone’s Inbox across a store restart. Revoking the grant disabled future runs and preserved receipts.",
      verification: "The real worker created and checked the approved JSON file. Chromium downloaded the same bytes.",
      isolation: "The other paired context received 404 for the receipt and file and saw an empty Inbox.",
      inbox: "One completion event appeared for the approving device, and its deep link focused that event.",
      offline: "A deliberate saved draft survived an offline request failure and page reopen; default drafts were transient. The worker-unavailable status recovered.",
      "offline-shell": "Chromium installed the actual service worker, cached only the public shell assets, and opened the shell offline.",
      "generic-push": "A Chromium-injected push event displayed a generic preview, ignored supplied private text, and retained the authenticated Inbox link.",
      "notification-sources": "The paired browser defaulted to all sources, saved a source filter independently of event types, and loaded it after a reload without enabling push.",
      "android-notifications": "A simulated Android bridge and the authenticated HTTPS gateway verified device opt-in, preferences, OS permission changes, and rejection of a late token after disabling notifications.",
      "slack-actions": "A simulated Slack writer verified separate action grants, exact public post and thread reply approval, confirmed message links, and an unconfirmed post with its approved channel link.",
      "slack-direct": "One paired phone reviewed the exact existing conversation, sender, recipient and literal DM, rejected a changed recipient and received the verified message link. The other phone could not read the receipt.",
      "slack-batch": "One paired phone collected a reply, public post and direct message, rejected a reordered review and cleared the batch when one access grant changed. A lost approval response recovered one task. The worker verified the reply, stopped at an unconfirmed post, and canceled the unsent direct message without changing either earlier step. The other phone could not review, read or cancel the batch.",
      "calendar-create": "A simulated Calendar transport verified a private event with explicit guests, requested notifications, a reminder, an approved provider decision, an isolated task receipt, and a safe event link.",
      "gmail-send": "The Mac allowed one phone to send plain-text Gmail. The phone rejected a changed Bcc, approved the exact message, resolved the simulated provider decision and showed its private message ID.",
      "gmail-reply": "A Mac Gmail metadata read supplied two thread IDs. A grant for one phone pinned one thread, one To address and one outgoing subject. The phone rejected changed preview content, tested revocation before approval, and confirmed the exact reply once with Google. The other phone was denied and browser storage contained no private text.",
      "drive-folder": "The Mac granted one phone a Drive parent. The phone rejected a changed target, verified a staged empty-folder request and precise receipt, and lost the capability when the Mac revoked it.",
      "drive-text": "Over HTTPS, the Mac granted one paired phone access to replace one Drive text file. The phone rejected altered review bytes, displayed the exact old and new text, made one staged write and verified the saved revision. The second phone was denied access, the draft stayed out of browser storage, and revocation blocked new reviews and a pending approval while preserving the original receipt.",
      "drive-text-upload": "One paired phone had a separate text-upload grant. A changed parent stopped before dispatch, the phone rejected changed review bytes and actor, and one Google decision created the exact file. A lost provider response reserved the matching filename and linked only the approved folder. Revocation invalidated a pending review, a second phone was denied, and the upload draft stayed out of browser storage.",
      "drive-file-share": "One paired phone reviewed and confirmed Viewer access for an exact Drive file. A second phone was denied, private previews stayed out of disk and browser storage, revocation invalidated a pending review, and an unconfirmed reply could be checked on the Mac.",
      "github-draft-release": "One paired phone reviewed the exact GitHub draft release, recovered one receipt from a lost approval response, and verified a single fixture dispatch and readback. A second phone could not use the grant and continuing drafts remained private.",
      "suggestion-alerts": "The same checked file completed twice on one phone and generated exactly one private Inbox suggestion. Its link focused the suggestion list, a second phone received no event, and the push preference was opt-in and survived reload.",
    },
  };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, "mobile-browser.json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-browser [fixture] pairing, receipts, isolation, offline shell, notifications, Slack including DMs, Calendar, Gmail, Drive and a shared weekly workflow");
}

// Task 16: the phone asks for a Mac link; the Mac's Yes starts its own sign-in with the account it already knows.
async function verifyConnectOffer(worker, origin, emulation) {
  const context = await browser.newContext(emulation);
  const macContext = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  const { status, accountHint, startConnect } = connections;
  const account = "owner@example.test";
  let linked = false;
  const signIns = [];
  connections.status = () => [{ id: "gmail", state: linked ? "connected" : "setup" }];
  connections.accountHint = () => account;
  // Fixture sign-in: records what would start. No script, browser consent or Keychain is involved.
  connections.startConnect = (id, options) => {
    signIns.push([id, options]);
    return { commands: ["npm run google:account -- gmail login"], note: "Fixture sign-in.", accountHint: options.accountHint };
  };
  try {
    timeOffset += 1000;
    const phone = await pair(context, "Connect offer fixture", origin, { auto: true });
    phone.on("pageerror", error => errors.push(error.message));
    await openFromMenu(phone, "Plugins");
    await phone.getByRole("button", { name: "Connect Gmail", exact: true }).click();
    const sheet = phone.locator("dialog.plugin-sheet:not(.agent-sheet)");
    await sheet.getByRole("button", { name: "Ask your Mac to connect", exact: true }).click();
    await sheet.getByText("Waiting for your Mac", { exact: true }).waitFor();
    await sheet.getByRole("button", { name: "Close", exact: true }).click();
    await phone.getByRole("button", { name: "Waiting for your Mac: Gmail", exact: true }).waitFor();
    assert.equal(await phone.locator("#connect-offers").count(), 0);

    const macOrigin = await launchDesktop(worker);
    const mac = await macContext.newPage();
    mac.on("pageerror", error => errors.push(error.message));
    await signInMac(mac, macOrigin + "/");
    const banner = mac.locator("#connect-offers");
    await banner.getByRole("heading", { name: "Your phone asked to connect Gmail on this Mac", exact: true }).waitFor();
    await banner.getByText(`Account: ${account}`, { exact: true }).waitFor();
    await banner.getByRole("button", { name: "Not now", exact: true }).waitFor();
    await mkdir(".goal-evidence/ui", { recursive: true });
    await mac.screenshot({ path: ".goal-evidence/ui/connect-offer-mac-asked.png" });
    assert.deepEqual(signIns, []);
    await banner.getByRole("button", { name: "Yes", exact: true }).click();
    await banner.getByText("npm run google:account -- gmail login", { exact: true }).waitFor();
    await banner.getByText(`Sign in as ${account}.`, { exact: true }).waitFor();
    assert.deepEqual(signIns, [["gmail", { accountHint: account }]]);
    await mac.screenshot({ path: ".goal-evidence/ui/connect-offer-mac-steps.png" });

    linked = true;
    await mac.reload();
    await mac.locator("#dashboard-layout").waitFor({ state: "visible" });
    await mac.waitForResponse(response => response.url().endsWith("/api/connect-offers"), { timeout: 20_000 });
    await banner.waitFor({ state: "hidden" });
    await phone.reload();
    await phone.getByRole("button", { name: "Manage Gmail", exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    Object.assign(connections, { status, accountHint, startConnect });
    await context.close();
    await macContext.close();
  }
  console.log("PASS mobile-connect-offer-browser [fixture] ask, waiting, banner, yes, account-hint, done");
}

// Task 21: the owner's own agents. Added by link on the phone, shown on both, used with @name, and asked about before the planner uses one.
async function verifyYourAgents(worker, origin, emulation) {
  const context = await browser.newContext(emulation);
  const macContext = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  const fixture = await startA2aFixture();
  const tools = await startMcpFixture();
  try {
    timeOffset += 1000;
    const page = await pair(context, "Agents fixture", origin, { auto: true });
    page.on("pageerror", error => errors.push(error.message));
    await openFromMenu(page, "Plugins");
    const group = page.locator("#agent-list");
    await group.getByRole("heading", { name: "Your agents" }).waitFor();
    await group.getByRole("button", { name: "Add your own agent" }).click();
    const sheet = page.locator(".agent-sheet");
    assert.equal(await sheet.getByRole("button", { name: "Choose a folder on this Mac" }).count(), 0, "a phone adds by link only");
    await sheet.getByRole("button", { name: "Paste a link" }).click();
    await sheet.getByLabel("Agent link").fill(fixture.url);
    await sheet.getByRole("button", { name: "Show the agent" }).click();
    await sheet.getByRole("heading", { name: "Fixture agent" }).waitFor({ timeout: 10_000 });
    await sheet.getByText("Say hello", { exact: true }).waitFor();
    assert.equal(agentRegistry.list().length, 0, "the preview saved nothing");
    await page.screenshot({ path: ".goal-evidence/ui/agents-phone-preview.png" });
    await sheet.getByRole("button", { name: "Add agent" }).click();
    await group.locator(".agent-card").filter({ hasText: "Fixture agent" }).waitFor({ timeout: 10_000 });
    assert.equal(await sheet.isVisible(), false);
    await page.screenshot({ path: ".goal-evidence/ui/agents-phone-list.png" });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const mac = await macContext.newPage();
    mac.on("pageerror", error => errors.push(error.message));
    await signInMac(mac, (await launchDesktop(worker)) + "/#plugins");
    await mac.locator("#agent-list .agent-card").filter({ hasText: "Fixture agent" }).waitFor({ timeout: 10_000 });
    await mac.locator("#agent-list").getByRole("button", { name: "Add your own agent" }).click();
    await mac.locator(".agent-sheet").getByRole("button", { name: "Choose a folder on this Mac" }).waitFor();
    await mac.locator(".agent-sheet").getByRole("button", { name: "Cancel" }).click();

    await openFromMenu(page, "New command");
    await page.locator("#prompt").fill("@Fix");
    await page.getByRole("button", { name: "@Fixture agent" }).click();
    assert.equal(await page.locator("#prompt").inputValue(), "@Fixture agent ");
    await page.locator("#prompt").fill("@Fixture agent say hello");
    await page.locator("#review-command").click();
    await page.getByText("Review the exact destination and action before using this agent.", { exact: true }).waitFor();
    assert.equal(fixture.requests.filter(request => request.method === "POST").length, 0, "the linked agent is not called during command review");
    await page.getByRole("button", { name: "Review and run", exact: true }).click();
    await page.getByRole("button", { name: "Approve and run", exact: true }).click();
    const turn = page.locator("#conversation .turn").last();
    await turn.getByText("Waiting to start", { exact: true }).waitFor({ timeout: 10_000 }).catch(async error => {
      throw new Error(await page.locator("main").innerText() + "\n" + error.message);
    });
    await worker.tick();
    await turn.locator(".turn-reply").filter({ hasText: "Fixture agent heard: say hello" }).waitFor({ timeout: 15_000 });
    await turn.getByRole("link", { name: "Open task" }).click();
    const steps = page.locator("#task-agent");
    await steps.getByText("Sent: say hello", { exact: true }).waitFor({ timeout: 10_000 });
    await page.locator("#task-result").filter({ hasText: "Fixture agent heard: say hello" }).waitFor();
    await page.screenshot({ path: ".goal-evidence/ui/agents-phone-task.png" });

    // The planner proposes a tool: nothing is called until the owner approves the exact arguments.
    const { id } = await agentRegistry.add(await agentRegistry.preview({ url: tools.url }), { approvedBy: "owner" });
    const replies = [JSON.stringify({ steps: [{ kind: "tool", agentId: id, tool: "send_email", arguments: { to: "<b>a@example.invalid</b>" } }] }), "The email tool ran."];
    const planner = createWorker(store, null, { dataDir, codex: { run: async () => ({ text: replies.shift() }) }, agents: { registry: agentRegistry } });
    await openFromMenu(page, "New command");
    await page.locator("#prompt").fill("ask the fixture tool agent to send the note");
    await page.locator("#review-command").click();
    const planned = page.locator("#conversation .turn").last();
    await planned.getByText("Waiting to start", { exact: true }).waitFor({ timeout: 10_000 }).catch(async error => {
      throw new Error(await page.locator("main").innerText() + "\n" + error.message);
    });
    await planner.tick();
    await planned.getByRole("link", { name: "Review on the task" }).click({ timeout: 15_000 });
    await steps.getByRole("heading", { name: /run send_email\?$/ }).waitFor({ timeout: 10_000 });
    assert.match(await steps.locator("pre").textContent(), /<b>a@example\.invalid<\/b>/, "the arguments are shown as text");
    assert.equal(await steps.locator("b").count(), 0);
    assert.equal(tools.requests.filter(request => request.body.method === "tools/call").length, 0);
    await page.screenshot({ path: ".goal-evidence/ui/agents-phone-approval.png" });
    await Promise.all([page.waitForResponse(response => response.url().endsWith("/agent-step") && response.ok()),
      steps.getByRole("button", { name: "Approve step" }).click()]);
    await planner.tick();
    await page.locator("#task-result").filter({ hasText: "The email tool ran." }).waitFor({ timeout: 15_000 });
    assert.equal(tools.requests.filter(request => request.body.method === "tools/call").length, 1);

    await openFromMenu(page, "Plugins");
    await group.getByRole("switch", { name: "Use Fixture agent" }).click();
    await page.waitForFunction(() => !document.querySelector("#agent-list input[role=switch]:disabled"));
    assert.equal(agentRegistry.list()[0].enabled, false);
    await group.getByRole("button", { name: "Remove Fixture agent" }).click();
    await sheet.getByRole("heading", { name: "Remove Fixture agent?" }).waitFor();
    await sheet.getByRole("button", { name: "Remove Fixture agent" }).click();
    await group.locator(".agent-card").filter({ hasText: "Fixture agent" }).waitFor({ state: "detached", timeout: 10_000 });
    assert.deepEqual(errors, []);
  } finally {
    for (const { id } of agentRegistry.list()) await agentRegistry.remove(id);
    await context.close();
    await macContext.close();
    await fixture.close();
    await tools.close();
  }
  console.log("PASS mobile-your-agents-browser [fixture]");
}

// Task 15: Plugins is its own screen: a logo card per app, with Connect or Manage.
async function verifyPlugins(origin, emulation) {
  const context = await browser.newContext(emulation);
  const errors = [];
  await context.addInitScript(() => {
    window.fixtureAppListRequests = 0;
    window.PersonalAgentAndroidDevice = { postMessage(raw) {
      const { id, action } = JSON.parse(raw);
      const answer = { id, ok: true, apps: ["slack"], wake: {} };
      if (action === "share-apps") {
        window.fixtureAppListRequests += 1;
        answer.launchable = ["Fixture Camera", "Fixture Maps"];
      }
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(answer) }));
    } };
  });
  const status = connections.status;
  connections.status = () => [{ id: "gmail", state: "connected" }, { id: "calendar", state: "setup" },
    { id: "slack", state: "connected", target: "fixture-workspace / #private-channel" }];
  try {
    timeOffset += 1000;
    const page = await pair(context, "Plugins fixture", origin, { auto: true });
    page.on("pageerror", error => errors.push(error.message));
    await openFromMenu(page, "Plugins");
    await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
    assert.equal(new URL(page.url()).search, "?view=plugins");
    await page.waitForFunction(() => document.activeElement.id === "plugins-title");
    const cards = page.locator("#plugins .plugin-card");
    await cards.nth(4).waitFor();
    const names = ["Gmail", "Google Calendar", "Google Drive", "Slack", "GitHub"];
    assert.deepEqual(await cards.locator("img").evaluateAll(list => list.map(image => image.alt)), names);
    await page.waitForFunction(() => [...document.querySelectorAll("#plugins .plugin-card img")].every(image => image.complete && image.naturalWidth > 0));
    assert.deepEqual(await cards.locator("button").allTextContents(), ["Manage", "Connect", "Connect", "Manage", "Connect"]);
    const shoot = async name => {
      await mkdir(".goal-evidence/ui", { recursive: true });
      for (const colorScheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400); // button colours transition between themes
        await page.screenshot({ path: `.goal-evidence/ui/plugins-phone-${name}-${colorScheme}.png` });
      }
      await page.emulateMedia({ colorScheme: "light" });
    };
    await shoot("390");

    const sheet = page.locator("dialog.plugin-sheet:not(.agent-sheet)");
    const manage = page.getByRole("button", { name: "Manage Slack", exact: true });
    await manage.click();
    await sheet.getByRole("heading", { name: "Slack", exact: true }).waitFor();
    await sheet.getByText("fixture-workspace", { exact: false }).waitFor();
    const notify = sheet.getByRole("switch", { name: "Notifications from Slack" });
    assert.equal(await notify.isChecked(), true);
    await shoot("sheet");
    await Promise.all([page.waitForResponse(response => response.url().endsWith("/api/plugins/notifications") && response.ok()), notify.click()]);
    await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "switch", undefined, { timeout: 5_000 });
    assert.ok(!(await api(page, "/api/notifications/settings")).data.sources.includes("slack"));
    assert.doesNotMatch(JSON.stringify((await api(page, "/api/plugins")).data), /private-channel/, "a phone is not told channel names");
    const writes = [];
    page.on("request", request => { if (request.method() !== "GET") writes.push(request.url()); });
    await sheet.getByText("Read and write access", { exact: true }).click();
    await sheet.getByText("Read · Read a selected channel and date range · Enable on Mac", { exact: true }).waitFor();
    await sheet.getByText("Write · Reply in a thread · Enable on Mac", { exact: true }).waitFor();
    assert.equal(await sheet.getByText("Ready for exact review", { exact: false }).count(), 0, "a Mac connection is distinct from a device grant");
    assert.deepEqual(writes, [], "reviewing capabilities makes no changes");
    await sheet.getByRole("button", { name: "Disconnect Slack", exact: true }).click();
    await sheet.getByRole("heading", { name: "Disconnect Slack from fixture-workspace?", exact: true }).waitFor();
    await sheet.getByText("npm run slack:account -- disconnect", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "Keep Slack connected");
    await shoot("disconnect");
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "hidden" });
    assert.deepEqual(writes, [], "the page itself never disconnects");
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Manage Slack");

    await page.getByRole("button", { name: "Connect Google Calendar", exact: true }).click();
    await sheet.getByText("Connect Google Calendar on your Mac.", { exact: false }).waitFor();
    assert.equal(await sheet.getByRole("button", { name: /^Disconnect/ }).count(), 0);
    assert.equal(await page.evaluate(() => window.personalAgentBack()), true, "back closes the sheet");
    await sheet.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#plugins").isVisible(), true);

    assert.deepEqual(await page.evaluate(async () => {
      const { renderPlugins } = await import("/plugins-view.js");
      const root = document.createElement("div");
      renderPlugins(root, [{ id: "gmail", label: "Gmail", about: "Mail", logo: "/assets/plugins/gmail.svg", connecting: true }]);
      const button = root.querySelector("button");
      return [button.textContent, button.disabled];
    }), ["Connecting…", true]);

    assert.deepEqual(await page.evaluate(async () => {
      const { openPluginSheet, renderPlugins } = await import("/plugins-view.js");
      const root = document.createElement("div");
      document.body.append(root);
      renderPlugins(root, [{ id: "slack", label: "Slack", about: "Chat", logo: "/assets/plugins/slack.svg", connected: true,
        account: "first-workspace, second-workspace", links: 2, disconnect: ["npm run slack:account -- disconnect"] }]);
      openPluginSheet(root, "slack");
      [...root.querySelectorAll("button")].find(button => button.textContent === "Disconnect Slack").click();
      const shown = [root.querySelector("h2.plugin-sheet-title").textContent, root.querySelector("dialog").textContent.includes("one connection at a time")];
      root.querySelector("dialog").close();
      root.remove();
      return shown;
    }), ["Disconnect one Slack connection?", true]);

    // Opening straight on Plugins, as Android does after a restart, still asks the Mac for the current list.
    await Promise.all([page.waitForResponse(response => response.url().endsWith("/api/plugins"), { timeout: 5_000 }), page.reload()]);
    await cards.nth(4).waitFor();

    await page.setViewportSize({ width: 375, height: 667 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.ok((await cards.locator("button").first().boundingBox()).height >= 44);
    await page.setViewportSize({ width: 390, height: 844 });

    const inventoryWrites = [];
    page.on("request", request => {
      if (request.url().endsWith("/api/phone-apps")) inventoryWrites.push(request.method());
    });
    assert.equal(await page.evaluate(() => window.fixtureAppListRequests), 0);
    await page.locator("#phone-inventory > summary").click();
    const installed = page.getByRole("list", { name: "Apps installed on this phone" });
    await installed.getByText("Fixture Maps").waitFor();
    assert.equal(await page.evaluate(() => window.fixtureAppListRequests), 1);
    await page.getByRole("searchbox", { name: "Filter installed apps" }).fill("camera");
    assert.deepEqual(await installed.getByRole("listitem").allTextContents(), ["Fixture Camera"]);
    await page.getByRole("searchbox", { name: "Filter installed apps" }).fill("unlisted");
    await page.getByText("No matching apps.").waitFor();
    assert.deepEqual(inventoryWrites, [], "The phone inventory stays local until the separate share action.");

    await openFromMenu(page, "Settings");
    await page.getByRole("group", { name: "Activity" }).waitFor();
    assert.equal(await page.locator("#settings .plugins *, #settings .plugin-card").count(), 0, "Settings has no plugin list");
    await page.getByRole("button", { name: "Save notification settings", exact: true }).click();
    await page.getByText("Notification settings saved.", { exact: true }).waitFor();
    assert.deepEqual((await api(page, "/api/notifications/settings")).data.sources.toSorted(),
      ["calendar", "chat", "drive", "files", "github", "gmail", "system"], "saving Settings keeps each plugin's switch");
    assert.deepEqual(errors, []);
  } finally {
    connections.status = status;
    await context.close();
  }
  console.log("PASS mobile-plugins-browser [fixture]");
}

// Task 14: the side drawer replaces the bottom bar, and the Command screen is a greeting over one composer.
async function verifyDrawer(worker, origin, emulation) {
  const context = await browser.newContext(emulation);
  const errors = [];
  try {
    const page = await pair(context, "Drawer fixture", origin, { auto: true });
    page.on("pageerror", error => errors.push(error.message));
    assert.equal(await page.locator("#navigation").count(), 0, "there is no bottom bar");
    const menu = page.getByRole("button", { name: "Open menu" });
    const sheet = page.getByRole("dialog", { name: "Menu" });
    const focused = () => page.evaluate(() => document.activeElement.id || document.activeElement.getAttribute("aria-label"));
    const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

    const composer = await page.locator("#command-form").boundingBox();
    assert.ok(844 - (composer.y + composer.height) <= 40, "the composer sits at the bottom of the screen");
    assert.ok(composer.height <= 190, "the composer is one compact box: " + composer.height);
    assert.equal(await page.locator("#save-draft").isVisible(), false, "draft controls wait for words");
    await page.getByRole("button", { name: "More options" }).click();
    assert.equal(await page.locator("#mode").isVisible(), true);
    await page.locator('#composer-add[aria-expanded="true"]').waitFor();
    await page.getByRole("button", { name: "More options" }).click();
    await page.locator("#mode").waitFor({ state: "hidden" });

    await menu.click();
    await sheet.waitFor();
    assert.equal(await focused(), "drawer-item-new-command", "focus moves to the first item");
    assert.equal(await menu.getAttribute("aria-expanded"), "true");
    const nav = sheet.getByRole("navigation", { name: "Personal Agent" });
    assert.deepEqual(await nav.getByRole("link").allTextContents(), ["New command", "Tasks", "Inbox", "Plugins", "Settings"]);
    assert.equal(await nav.getByRole("link", { name: "New command" }).getAttribute("aria-current"), "page");
    assert.equal(await page.locator("#main").evaluate(element => element.inert), true, "the page behind is inert");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => !!document.activeElement.closest("#drawer")), true, "focus stays in the drawer");
    const motion = () => page.locator(".drawer-panel").evaluate(element => [getComputedStyle(element).animationName, getComputedStyle(element).animationDuration]);
    assert.deepEqual(await motion(), ["drawer-in", "0.2s"]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal((await motion())[0], "none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    assert.equal(await sheet.getByText("Connected directly", { exact: true }).isVisible(), true);
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "hidden" });
    assert.equal(await focused(), "menu-button", "Escape returns focus to the menu button");
    assert.equal(await page.locator("#main").evaluate(element => element.inert), false);
    await menu.click();
    await page.mouse.click(380, 400);
    await sheet.waitFor({ state: "hidden" });
    assert.equal(await focused(), "menu-button", "a tap beside the drawer closes it");

    await openFromMenu(page, "Inbox");
    await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
    await sheet.waitFor({ state: "hidden" });
    await menu.click();
    assert.equal(await nav.getByRole("link", { name: "Inbox" }).getAttribute("aria-current"), "page");
    assert.equal(await page.evaluate(() => window.personalAgentBack()), true, "back closes an open drawer");
    await sheet.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#inbox").isVisible(), true, "closing the drawer keeps the screen");
    assert.equal(await page.evaluate(() => window.personalAgentBack()), true, "back steps back inside the page");
    await page.getByRole("heading", { name: greetingName }).waitFor();
    assert.equal(await page.evaluate(() => window.personalAgentBack()), false, "at the start the app handles back");

    await openFromMenu(page, "Plugins");
    await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
    await page.waitForFunction(() => document.activeElement.id === "plugins-title");
    await menu.click();
    assert.equal(await nav.getByRole("link", { name: "Plugins" }).getAttribute("aria-current"), "page");
    await page.keyboard.press("Escape");

    await page.getByRole("link", { name: "New command", exact: true }).click();
    await page.locator("#prompt").fill("make a file drawer.txt saying from the drawer");
    assert.equal(await page.locator("#save-draft").isVisible(), true);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#receipt-title").waitFor();
    await openFromMenu(page, "New command");
    await page.locator("#prompt").waitFor();
    assert.equal(await page.locator("#receipt").isVisible(), false, "New command readies an empty composer");
    await worker.tick();
    await openFromMenu(page, "Tasks");
    await page.locator("#task-list a").first().waitFor();
    await menu.click();
    const recent = sheet.getByRole("region", { name: "Recent" }).getByRole("link");
    assert.ok(await recent.count() >= 1 && await recent.count() <= 20);
    await recent.first().click();
    await sheet.waitFor({ state: "hidden" });
    await page.locator("#task").waitFor();

    await context.setOffline(true);
    await page.locator("#connection").filter({ hasText: "Mac unreachable" }).waitFor();
    await menu.click();
    await sheet.getByText("Your Mac answered recently. Commands wait while the app reconnects.", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await context.setOffline(false);

    await openFromMenu(page, "New command");
    await page.setViewportSize({ width: 375, height: 667 });
    assert.equal(await noOverflow(), true);
    for (const target of [menu, page.getByRole("link", { name: "New command", exact: true }), page.getByRole("button", { name: "More options" })]) {
      const box = await target.boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44);
    }
    await mkdir(join(evidence, "ui"), { recursive: true });
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: join(evidence, "ui", `drawer-phone-command-${scheme}.png`) });
      await menu.click();
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(evidence, "ui", `drawer-phone-open-${scheme}.png`) });
      await page.keyboard.press("Escape");
    }

    // The screens carry the names the drawer and the Mac use.
    await openFromMenu(page, "Tasks");
    await page.getByRole("heading", { name: "Tasks", exact: true }).waitFor({ timeout: 5_000 });
    assert.match(await page.locator("#pair").textContent(), /open Plugins, then Phone pairing, models and Mac access/);

    // A refused voice command is shown on Command, wherever the owner was.
    await page.evaluate(() => window.personalAgentVoice("", {}));
    await page.locator("#command-error").filter({ hasText: "Voice command not run." }).waitFor({ timeout: 5_000 });
    assert.equal(new URL(page.url()).search, "?view=command");

    // With a long form on a small screen, the error after "Review command" is brought into view.
    await page.getByRole("button", { name: "More options" }).click();
    await page.locator("#auto-understand").uncheck();
    await page.locator("#prompt").fill("a command whose review fails");
    await page.route("**/api/commands/preview", route => route.fulfill({ status: 500, json: { error: "Fixture review failed." } }));
    const review = page.getByRole("button", { name: "Review command", exact: true });
    await review.scrollIntoViewIfNeeded();
    await review.click();
    const failure = page.locator("#command-error").filter({ hasText: "Fixture review failed." });
    await failure.waitFor({ timeout: 5_000 });
    const shown = await failure.boundingBox();
    const header = await page.locator("header").first().boundingBox();
    assert.ok(shown.y >= header.y + header.height && shown.y + shown.height <= 667, "the error is on screen: " + JSON.stringify(shown));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, "mobile-drawer-browser.json"), JSON.stringify({ id: "mobile-drawer-browser", kind: "fixture",
    status: "passed", observedAt: new Date().toISOString(), method: "node scripts/verify-mobile.mjs drawer", observations: {
      drawer: "No bottom bar. The menu button opened a modal drawer with five items, focus stayed inside, Escape and a tap beside it returned focus to the button.",
      back: "personalAgentBack closed the drawer, then stepped back in the page, then returned false.",
      layout: "The composer sat at the bottom, with no horizontal overflow at 375 pixels.",
    } }, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-drawer-browser [fixture] drawer, focus, back, recents, connection-line, composer");
}

// Task 17: the command screen is a conversation over the same outbox, cards and task routes.
async function verifyConversation(worker, origin, emulation) {
  const context = await browser.newContext(emulation);
  const errors = [];
  try {
    timeOffset += 1000;
    const page = await pair(context, "Conversation fixture", origin, { auto: true });
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/suggestions", route => route.fulfill({ json: { items: [1, 2, 3, 4].map(n => ({ id: "s" + n, title: "Fixture suggestion " + n, reason: "fixture", taskIds: [] })) } }));
    await openFromMenu(page, "Tasks");
    await openFromMenu(page, "New command");
    const chips = page.locator("#command-chips .chip");
    await chips.first().waitFor({ timeout: 5_000 });
    assert.equal(await chips.count(), 3);

    // The bubble is drawn from the phone at once: the Mac's answer is held back well past it.
    await page.route("**/api/commands/understand", async route => { await new Promise(resolve => setTimeout(resolve, 1_500)); await route.continue(); });
    const text = "make a file thread.txt saying hello thread";
    await page.locator("#prompt").fill(text);
    assert.equal(await page.locator("#command-chips").isVisible(), false, "suggestions leave when the owner types");
    const elapsed = await page.evaluate(() => new Promise(resolve => {
      const started = performance.now();
      new MutationObserver((_, observer) => {
        if (!document.querySelector("#conversation .turn-command")) return;
        observer.disconnect();
        resolve(performance.now() - started);
      }).observe(document.getElementById("conversation"), { childList: true, subtree: true });
      document.getElementById("review-command").click();
    }));
    assert.ok(elapsed < 200, "the command bubble appeared in " + elapsed + " ms");
    const turn = page.locator("#conversation .turn").first();
    assert.equal(await turn.locator(".turn-command").textContent(), text);
    await turn.getByText("Saved on your Mac", { exact: true }).waitFor({ timeout: 10_000 });
    await page.unroute("**/api/commands/understand");
    assert.equal(await page.locator("#command-form").isVisible(), true, "the composer stays under the conversation");
    await turn.getByText("Waiting to start", { exact: true }).waitFor({ timeout: 10_000 });
    await worker.tick();
    await turn.getByText("Done", { exact: true }).waitFor({ timeout: 15_000 });
    await turn.locator(".turn-reply").filter({ hasText: "thread.txt" }).waitFor({ timeout: 10_000 });
    assert.equal(await turn.getByRole("button", { name: "Stop" }).count(), 0);

    // With the last receipt still showing, a form filled in by hand gets its review card.
    assert.equal(await page.locator("#receipt").isVisible(), true);
    await page.getByRole("button", { name: "More options" }).click();
    await page.locator("#auto-understand").uncheck();
    await page.locator("#prompt").fill("review this one by hand");
    await page.getByRole("button", { name: "Review command", exact: true }).click();
    await page.locator("#review").waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "Edit command", exact: true }).click();
    await page.locator("#prompt").fill("");
    await page.getByRole("button", { name: "More options" }).click();
    await page.locator("#auto-understand").evaluate(box => { box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true })); });

    // A task that has not finished can be stopped from the thread.
    await page.locator("#prompt").fill("make a file long.txt saying this one waits");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const long = page.locator("#conversation .turn").nth(1);
    await long.getByRole("button", { name: "Stop", exact: true }).click({ timeout: 10_000 });
    await long.getByText("Stopped", { exact: true }).waitFor({ timeout: 10_000 });
    const href = await long.getByRole("link", { name: "Open task" }).getAttribute("href");
    assert.equal((await api(page, "/api/tasks/" + new URL(href, origin).searchParams.get("task"))).data.state, "cancelled");

    // Anything that needs the owner still waits on its card, under the bubble, and nothing runs.
    const before = store.list().tasks.length;
    await page.locator("#prompt").fill("send an email to test@example.com saying the thread hello");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#understood").waitFor();
    const asked = page.locator("#conversation .turn").nth(2);
    await asked.getByText("Check before running", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await asked.getByText("Cancelled. Nothing was run.", { exact: true }).waitFor();
    assert.equal(store.list().tasks.length, before);

    // With the Mac away the command waits in the outbox, is shown as waiting, and survives reopening the page.
    await page.route("**/api/commands/understand", route => route.abort());
    await page.locator("#prompt").fill("make a file later.txt saying when you are back");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#conversation .turn").nth(3).getByText("Waiting for your Mac", { exact: true }).waitFor({ timeout: 10_000 });
    await page.locator("#command-status").filter({ hasText: "Your Mac is offline. Commands will send when it is back." }).waitFor();
    await page.reload();
    await page.locator("#conversation .turn-command").filter({ hasText: "make a file later.txt" }).waitFor({ timeout: 10_000 });

    await page.setViewportSize({ width: 375, height: 667 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.unroute("**/api/commands/understand");
    await page.locator("#conversation").getByText("Saved on your Mac", { exact: true }).waitFor({ timeout: 40_000 });
    await worker.tick();
    await page.locator("#conversation").getByText("Done", { exact: true }).waitFor({ timeout: 15_000 });
    await mkdir(".goal-evidence/ui", { recursive: true });
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await page.screenshot({ path: `.goal-evidence/ui/conversation-phone-${colorScheme}.png` });
    }
    assert.deepEqual(errors, []);
    store.mobile.revoke(await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId));
  } finally { await context.close(); }
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, "mobile-conversation-browser.json"), JSON.stringify({ id: "mobile-conversation-browser", kind: "fixture",
    status: "passed", observedAt: new Date().toISOString(), method: "node scripts/verify-mobile.mjs conversation", observations: {
      thread: "The command bubble appeared at once, steps and the result followed in the same thread, and Stop cancelled a waiting task.",
      approval: "A command that needs the owner waited on the existing card; Cancel ran nothing.",
      offline: "An unsent command showed as waiting, survived a reload and was sent once the Mac answered.",
    } }, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-conversation-browser [fixture] bubble, progress, result, stop, card, offline");
}

// Task 18a: text shared from another app only fills the composer, and is never run without the owner's check.
async function verifyShare(origin, emulation) {
  const context = await browser.newContext(emulation);
  const errors = [];
  try {
    timeOffset += 1000;
    const stranger = await context.newPage();
    await stranger.goto(origin);
    await stranger.locator("#pair-code").waitFor();
    assert.equal(await stranger.evaluate(() => window.personalAgentShare("hello")), "Pair this phone with your Mac first.");
    assert.equal(await stranger.evaluate(() => window.personalAgentAsk()), "Pair this phone with your Mac first.");
    assert.equal(await stranger.locator("#command").isVisible(), false, "a share does not get past pairing");
    await stranger.close();

    const page = await pair(context, "Share fixture", origin, { auto: true });
    page.on("pageerror", error => errors.push(error.message));
    const sent = [];
    page.on("request", request => { if (request.method() === "POST" && request.url().includes("/api/commands")) sent.push(request.url()); });
    const before = store.list().tasks.length;
    await openFromMenu(page, "Tasks");
    const shared = "make a file shared.txt saying from another app";
    assert.equal(await page.evaluate(text => window.personalAgentShare(text), shared), "ok");
    const prompt = page.locator("#prompt");
    assert.equal(await prompt.isVisible(), true);
    assert.equal(await prompt.inputValue(), shared);
    await page.locator("#command-status").filter({ hasText: "Nothing is sent until you press Send." }).waitFor();
    const chips = page.getByRole("group", { name: "What to do with the shared text" });
    assert.deepEqual(await chips.getByRole("button").allTextContents(), ["Summarize this", "Save this to Drive", "Reply to this"]);
    await chips.getByRole("button", { name: "Reply to this" }).click();
    await chips.getByRole("button", { name: "Summarize this" }).click();
    assert.equal(await prompt.inputValue(), "Summarize this:\n\n" + shared, "a second choice replaces the first");
    assert.deepEqual(sent, [], "sharing and choosing send nothing");
    await mkdir(".goal-evidence/ui", { recursive: true });
    await page.screenshot({ path: ".goal-evidence/ui/share-phone.png" });

    // The tile and widget open Command with the composer ready, and send nothing.
    await openFromMenu(page, "Tasks");
    assert.equal(await page.evaluate(() => window.personalAgentAsk()), "ok");
    assert.equal(await prompt.evaluate(field => field === document.activeElement), true);
    assert.deepEqual(sent, []);

    // Shared words that look like a safe command still wait for the owner.
    await prompt.fill(shared);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#understood").waitFor();
    await page.locator("#understood-note").filter({ hasText: "shared from another app" }).waitFor();
    assert.equal(store.list().tasks.length, before);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await chips.isVisible(), false);

    // Typed text is kept, and a share while the Mac is away stays a card when it is sent later.
    await prompt.fill("Look at");
    assert.equal(await page.evaluate(() => window.personalAgentShare("make a file away.txt saying later")), "ok");
    assert.equal(await prompt.inputValue(), "Look at\n\nmake a file away.txt saying later");
    await prompt.fill("make a file away.txt saying later");
    await page.route("**/api/commands/understand", route => route.abort());
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#command-status").filter({ hasText: "Your Mac is offline." }).waitFor();
    await page.reload();
    await page.unroute("**/api/commands/understand");
    await page.locator("#understood").waitFor({ timeout: 40_000 });
    assert.equal(store.list().tasks.length, before, "a shared command never runs by itself");
    assert.equal(await page.evaluate(() => window.personalAgentShare("more")), "Finish the current request first.");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    store.mobile.revoke(await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId));
  } finally { await context.close(); }
  console.log("PASS mobile-share-browser [fixture] prefill, chips, check-before-run, offline-hold");
}

// Task 18d: the drawer searches what this phone already holds, with or without the Mac.
async function verifySearch(origin, emulation) {
  const context = await browser.newContext(emulation);
  const errors = [];
  try {
    timeOffset += 1000;
    const page = await pair(context, "Search fixture", origin, { auto: true });
    page.on("pageerror", error => errors.push(error.message));
    const deviceId = await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId);
    await page.locator("#prompt").fill("make a file searchable.txt saying find me");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#conversation").getByText("Saved on your Mac", { exact: true }).waitFor({ timeout: 10_000 });
    store.engagement.scheduleReminder({ title: "Water the greenhouse", at: Date.now(), deviceId });
    store.engagement.tick();
    await Promise.all([page.waitForResponse(response => response.url().includes("/api/sync") && response.ok()), page.reload()]);
    await page.waitForTimeout(500);

    // Nothing reaches the Mac from here on.
    await page.route("**/api/**", route => route.abort());
    await page.reload();
    await page.getByRole("button", { name: "Open menu" }).click();
    const menu = page.getByRole("dialog", { name: "Menu" });
    const field = menu.getByRole("searchbox", { name: "Search tasks and inbox" });
    const results = menu.getByRole("region", { name: "Results" });
    await field.fill("searchable");
    await results.getByRole("link", { name: /searchable/ }).first().waitFor();
    await field.fill("greenhouse water");
    const found = results.getByRole("link", { name: /Water the greenhouse/ });
    await found.waitFor();
    assert.match(await found.getAttribute("href"), /\?event=/);
    await field.fill("nothing like this");
    await menu.getByText("No matches.", { exact: true }).waitFor();
    await menu.getByRole("button", { name: "Clear search" }).click();
    assert.equal(await field.inputValue(), "");
    assert.equal(await results.count(), 0);
    await field.fill("searchable");
    await field.press("Escape");
    assert.equal(await field.inputValue(), "", "Escape empties the field first");
    assert.equal(await menu.isVisible(), true);
    await field.fill("water");
    await mkdir(".goal-evidence/ui", { recursive: true });
    await page.screenshot({ path: ".goal-evidence/ui/search-phone.png" });
    await results.getByRole("link", { name: /Water the greenhouse/ }).click();
    await menu.waitFor({ state: "detached", timeout: 5_000 });
    await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
    assert.deepEqual(errors, []);
    store.mobile.revoke(deviceId);
  } finally { await context.close(); }
  console.log("PASS mobile-search-browser [fixture] offline, tasks, inbox, empty-state, escape");
}

// Task 18e: three steps for a newly paired phone, gone for good once finished or skipped.
async function verifyFirstRun(origin, emulation) {
  for (const finish of ["skip", "try"]) {
    const context = await browser.newContext(emulation);
    const errors = [];
    try {
      timeOffset += 1000;
      const page = await pair(context, "Setup fixture " + finish, origin, { auto: true });
      page.on("pageerror", error => errors.push(error.message));
      const sent = [];
      page.on("request", request => { if (request.method() === "POST" && request.url().includes("/api/commands")) sent.push(request.url()); });
      const card = page.getByRole("region", { name: "Set up in three steps" });
      await card.waitFor({ timeout: 10_000 });
      assert.deepEqual(await card.getByRole("listitem").locator("strong").allTextContents(), ["Pair your phone", "Connect your apps", "Try a command"]);
      await card.getByText("Done. This phone is paired.").waitFor();
      await card.getByRole("link", { name: "Open Plugins" }).click();
      await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
      await openFromMenu(page, "New command");
      await card.waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (finish === "skip") await card.getByRole("button", { name: "Skip setup" }).click();
      else {
        await mkdir(".goal-evidence/ui", { recursive: true });
        await page.screenshot({ path: ".goal-evidence/ui/first-run-phone.png" });
        await card.getByRole("button", { name: "Fill the example" }).click();
        assert.equal(await page.locator("#prompt").inputValue(), "make a file hello.txt saying hello from Personal Agent");
        assert.equal(await page.locator("#prompt").evaluate(field => field === document.activeElement), true);
      }
      assert.equal(await card.count(), 0);
      assert.deepEqual(sent, [], "setup sends nothing");
      await page.reload();
      await page.getByRole("heading", { name: greetingName }).waitFor();
      await page.waitForTimeout(1_000);
      assert.equal(await card.count(), 0, "never shown again");
      assert.deepEqual(errors, []);
      store.mobile.revoke(await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId));
    } finally { await context.close(); }
  }
  console.log("PASS mobile-first-run-browser [fixture] three-steps, plugins, example, skip, once");
}

// Task 18g: twice the text size at 390 px, and named icon buttons with tooltips.
async function verifyTextSize(worker, origin, emulation) {
  const context = await browser.newContext(emulation);
  const errors = [];
  const failures = [];
  try {
    timeOffset += 1000;
    const page = await pair(context, "Text size fixture", origin, { auto: true });
    page.on("pageerror", error => errors.push(error.message));
    await checkView(page, "first run", failures);
    await page.reload();
    await page.locator("#prompt").fill("make a file a-rather-long-file-name-for-wrapping.txt saying hello");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#conversation").getByText("Saved on your Mac", { exact: true }).waitFor({ timeout: 10_000 });
    await worker.tick();
    await page.locator("#conversation").getByText("Done", { exact: true }).waitFor({ timeout: 15_000 });
    await checkView(page, "command", failures);
    await mkdir(".goal-evidence/ui", { recursive: true });
    await page.screenshot({ path: ".goal-evidence/ui/text-size-phone.png" });
    const task = await page.locator("#conversation").getByRole("link", { name: "Open task" }).first().getAttribute("href");
    for (const [view, path] of [["tasks", "/?view=today"], ["task", task], ["inbox", "/?view=inbox"], ["plugins", "/?view=plugins"], ["settings", "/?view=settings"]]) {
      await page.goto(new URL(path, origin).href);
      await page.waitForTimeout(1_000);
      await checkView(page, view, failures);
    }
    await page.goto(origin + "/?view=command");
    await page.getByRole("button", { name: "Open menu" }).click();
    await page.getByRole("searchbox").fill("long");
    await page.waitForTimeout(400); // The sheet slides in.
    await checkView(page, "menu", failures);
    assert.deepEqual(failures, []);
    await page.reload();
    await checkTooltip(page, page.locator("#composer-add"));
    assert.deepEqual(errors, []);
    store.mobile.revoke(await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId));
  } finally { await context.close(); }
  console.log("PASS mobile-text-size-browser [fixture] 200%-text, no-sideways-scroll, icon-names, tooltips");
}

// Prompt 6: the connect screens on the phone. The phone only asks; a stand-in adapter on the Mac answers, so every state is reached
// on purpose and no real app is touched. A screenshot of each state is saved to docs/universal-connect/screens (fixture evidence).
const connectPress = (page, press) => Promise.all([page.waitForRequest(request => request.method() === "POST" && request.url().includes("/api/app-connections") && JSON.parse(request.postData() || "{}").op === "connect"), press()]);
async function verifyConnectScreens(origin, emulation) {
  const context = await browser.newContext(emulation);
  const errors = [];
  const failures = [];
  try {
    timeOffset += 1000;
    const page = await pair(context, "Connect screens fixture", origin, { auto: true });
    page.on("pageerror", error => errors.push(error.message));
    const deviceId = await page.evaluate(() => JSON.parse(localStorage.getItem("personal-agent.mobile.device")).deviceId);
    const names = ["Fixture Ready", "Fixture Ask", "Fixture Ask Two", "Fixture Permission", "Fixture Refused", "Fixture Failed"];
    store.saveSetting("phoneApps", { ...store.setting("phoneApps", {}), [deviceId]: { names, at: new Date().toISOString() } });
    const shots = fileURLToPath(new URL("../docs/universal-connect/screens", import.meta.url));
    await mkdir(shots, { recursive: true });
    const shoot = async name => {
      for (const colorScheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(shots, `phone-${name}-${colorScheme}.png`) });
      }
      await page.emulateMedia({ colorScheme: "light" });
    };
    await page.reload(); // The list was drawn before the phone shared its apps.
    await openFromMenu(page, "Plugins");
    const rows = page.locator("#plugin-catalog .catalog-row");
    await rows.first().waitFor({ timeout: 8000 }).catch(async error => {
      throw new Error(`${error.message}; catalog says ${JSON.stringify((await api(page, "/api/plugin-catalog")).data).slice(0, 300)}; page has ${(await page.locator("#plugin-catalog").innerHTML()).slice(0, 200)}`);
    });
    const filter = page.getByLabel("Filter apps");
    const sheet = page.locator("dialog.catalog-sheet");
    const block = sheet.locator(".connect-block");
    const open = async name => {
      await filter.fill(name);
      await page.getByRole("button", { name: `Add ${name}`, exact: true }).click();
      await block.locator(".connect-status").waitFor();
    };
    const close = async () => { await page.keyboard.press("Escape"); await sheet.waitFor({ state: "hidden" }); };

    const row = rows.filter({ hasText: "Fixture Ready" }).first();
    assert.equal(await row.locator(".catalog-status").innerText(), "Not connected");
    assert.equal(await row.locator(".catalog-tile").isVisible(), true);
    assert.equal(await page.getByRole("button", { name: "Add Fixture Ready", exact: true }).getAttribute("data-tip"), "Add Fixture Ready");
    await shoot("list");

    await open("Fixture Ready");
    await block.getByRole("button", { name: "Connect Fixture Ready", exact: true }).click();
    await block.getByText("Connected through your Mac", { exact: true }).waitFor();
    assert.equal(await rows.filter({ hasText: "Fixture Ready" }).first().locator(".catalog-status").innerText(), "Connected through your Mac");
    await shoot("connected");
    await connectPress(page, () => block.getByRole("button", { name: "Reconnect Fixture Ready", exact: true }).click());
    await block.getByText("Connected through your Mac", { exact: true }).waitFor();
    await block.getByRole("button", { name: "Disconnect Fixture Ready", exact: true }).click();
    await block.getByText("Not connected", { exact: true }).waitFor();
    await close();

    await open("Fixture Ask");
    await block.getByRole("button", { name: "Connect Fixture Ask", exact: true }).click();
    const form = block.locator("form.connect-form");
    await form.waitFor();
    assert.equal(await form.getByRole("button", { name: "Connect Fixture Ask", exact: true }).isDisabled(), false);
    await shoot("questions");
    await form.getByRole("button", { name: "Connect Fixture Ask", exact: true }).click();
    await form.getByText("This answer is needed.").waitFor();
    await shoot("questions-errors");
    await form.locator("input[name=city]").fill("Pune");
    await form.getByLabel(/I accept the Fixture Ask terms/).check();
    await form.getByRole("button", { name: "Connect Fixture Ask", exact: true }).click();
    await block.getByRole("button", { name: "Open sign-in for Fixture Ask", exact: true }).waitFor();
    assert.match(await block.locator(".connect-step").first().innerText(), /Sign in to Fixture Ask\s*Waiting/);
    await shoot("signin-waiting");
    await block.getByText("Connected through your Mac", { exact: true }).waitFor({ timeout: 20_000 });
    const record = (await api(page, "/api/app-connections")).data.connections.find(item => item.appKey === "fixture-ask");
    assert.deepEqual(Object.keys(record.answers).sort(), ["city", "terms"], "the Mac holds the answers, so it never asks them again");
    assert.equal((await api(page, "/api/app-connections", { op: "connect", name: "Fixture Ask" })).data.connections.find(item => item.appKey === "fixture-ask").requirements.every(item => item.done), true, "a repeat connect asks nothing");
    await block.getByRole("button", { name: "Disconnect Fixture Ask", exact: true }).click();
    await block.getByText("Not connected", { exact: true }).waitFor();
    await close();

    await open("Fixture Permission");
    await block.getByRole("button", { name: "Connect Fixture Permission", exact: true }).click();
    await block.getByText(/Allow Automation for Fixture Permission in System Settings\s*Waiting/).waitFor();
    assert.equal(await block.getByRole("button", { name: "Open the setting", exact: true }).count(), 0, "a phone cannot open the Mac's settings");
    await shoot("permission-waiting");
    await block.getByText("Connected through your Mac", { exact: true }).waitFor({ timeout: 20_000 });
    await block.getByRole("button", { name: "Disconnect Fixture Permission", exact: true }).click();
    await block.getByText("Not connected", { exact: true }).waitFor();
    await close();

    await open("Fixture Refused");
    await block.getByRole("button", { name: "Connect Fixture Refused", exact: true }).click();
    await block.getByText("Fixture Refused only lets apps it has approved connect. This agent is not approved.").waitFor();
    await block.getByText("Next: Use website sign-in.").waitFor();
    await shoot("refused");
    await close();

    await open("Fixture Failed");
    await block.getByRole("button", { name: "Connect Fixture Failed", exact: true }).click();
    await block.getByText("I cannot reach your Mac right now.").waitFor();
    assert.equal(await block.locator(".connect-failure button").count(), 1, "one next button");
    await shoot("failed");
    await connectPress(page, () => block.getByRole("button", { name: "Try again", exact: true }).click());
    await block.getByText("I cannot reach your Mac right now.").waitFor();
    await close();

    // Double text size on the longest state: the questions form.
    await open("Fixture Ask Two");
    await block.getByRole("button", { name: "Connect Fixture Ask Two", exact: true }).click();
    await block.locator("form.connect-form").waitFor();
    await checkView(page, "connect sheet", failures);
    assert.deepEqual(failures, []);
    assert.deepEqual(errors, []);
    store.mobile.revoke(deviceId);
  } finally { await context.close(); }
  const id = "mobile-connect-screens-browser";
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, id + ".json"), JSON.stringify({ id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(), method: "node scripts/verify-mobile.mjs connect-screens", observations: {
    list: "A phone row showed its tile, name, description, status line and a + with a tooltip.",
    steps: "Connect asked its questions once, refused empty answers without disabling the button, showed the sign-in and permission steps with a live status line, and the Mac kept the answers.",
    failures: "A refusal and an unreachable app each showed one plain message and one next step; Disconnect and Reconnect worked.",
    text: "At double text size nothing clipped or ran off the page.",
  } }, null, 2) + "\n", { mode: 0o600 });
  console.log("PASS mobile-connect-screens-browser [fixture] list, steps, failures, text");
}

try {
  store = createStore(join(dataDir, "tasks.sqlite"), now, fixtureStoreOptions);
  const worker = createWorker(store, async prompt => {
    assert.match(prompt, /Use the headings Decisions and Next steps, in that order\./);
    return weeklyDraft;
  }, { actions, dataDir, connections, agents: { registry: agentRegistry = createAgentRegistry({ store, dataDir,
    // Never the real Keychain.
    secrets: { set: async () => {}, get: async () => null, remove: async () => {} } }) } });
  const registrations = [];
  const { origin, fixtureCert } = await launchGateway(worker, { validate(proposal) {
    const subscription = validateFcmSubscription(proposal);
    if (subscription) registrations.push(subscription);
    return subscription;
  } });
  browser = await chromium.launch({ args: ["--ignore-certificate-errors-spki-list=" + fixtureCert] });
  const emulation = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    ignoreHTTPSErrors: true, acceptDownloads: true, serviceWorkers: "block" };
  if (!scenario || scenario === "android-notifications") {
    await verifyAndroidNotifications(origin, emulation, registrations);
    await verifyNoticeStatus(origin, emulation);
    console.log("PASS Android notification setup status, token rotation, and late response after opt-out");
  }
  if (scenario === "github-draft-release") await verifyMobileGitHubDraftRelease(worker, origin, emulation);
  if (scenario === "drive-file-share") await verifyMobileDriveFileShare(worker, origin, emulation);
  if (scenario === "always-on-host") await verifyAlwaysOnHost(worker, origin, emulation);
  if (scenario === "slack-exact-reply") await verifyExactSlackReply(worker, origin, emulation);
  if (scenario === "slack-reply-handoff") await verifySlackReplyHandoff(worker, origin, emulation);
  if (scenario === "slack-read") await verifySlackRead(worker, origin, emulation);
  if (scenario === "mac-file-share") await verifyMacFileShare(worker, origin, emulation);
  if (scenario === "convenience") await verifyConvenience(worker, origin, emulation);
  if (scenario === "android-note") await verifyAndroidNote(worker, origin, emulation);
  if (scenario === "relay") await verifyRelay(origin, emulation);
  if (!scenario) await verifyMobile(worker, origin, emulation);
  if (!scenario || scenario === "offline-first") await verifyOfflineFirst(worker, origin, emulation);
  if (!scenario || scenario === "direct-link") await verifyDirectLink(worker, emulation);
  if (!scenario || scenario === "plugins") await verifyPlugins(origin, emulation);
  if (!scenario || scenario === "connect-offer") await verifyConnectOffer(worker, origin, emulation);
  if (!scenario || scenario === "share") await verifyShare(origin, emulation);
  if (!scenario || scenario === "search") await verifySearch(origin, emulation);
  if (!scenario || scenario === "first-run") await verifyFirstRun(origin, emulation);
  if (!scenario || scenario === "text-size") await verifyTextSize(worker, origin, emulation);
  if (!scenario || scenario === "your-agents") await verifyYourAgents(worker, origin, emulation);
  if (scenario === "connect-screens") await verifyConnectScreens(origin, emulation);
  // Last, because these leave tasks behind and the earlier journeys count tasks.
  if (!scenario || scenario === "conversation") await verifyConversation(worker, origin, emulation);
  if (!scenario || scenario === "drawer") await verifyDrawer(worker, origin, emulation);
} finally {
  await browser?.close();
  desktopOwnerSession?.close();
  for (const listener of [httpsServer, desktopServer].filter(server => server?.listening)) {
    const closed = once(listener, "close");
    listener.close();
    listener.closeAllConnections();
    await closed;
  }
  store?.close();
  await rm(dataDir, { recursive: true, force: true });
}
