import { execFile } from "node:child_process";
import { readSources } from "./access-policy.js";
import { appStates } from "./app-states.js";
import { buildFolderBody, normalizeFolderRead } from "./folder-request.js";
import { buildGcpBody, normalizeGcpRead } from "./gcp-reader.js";
import { buildReadBody } from "./read-request.js";
import { sourceReadMode, sourceReadScope } from "./source-read.js";
import { defaultOffLimits } from "./permissions.js";
import { agentRoute } from "./agents/routes.js";
import { commandTask } from "./agents/router.js";
import { createServer } from "node:http";
import { pluginCatalog, pluginView, withNotify } from "./plugins.js";
import { createConnectOffers, createOfferDesk } from "./connect-offers.js";
import { exportSettings, importSettings } from "./backup.js";
import { createCommandUnderstanding } from "./intent.js";
import { createServer as createSecureServer } from "node:https";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { receivedBrief } from "./brief.js";
import { calendarRange, calendarScope } from "./calendar.js";
import { ConnectionError } from "./connections.js";
import { AndroidNoteError } from "./android-note-dispatch.js";
import { ExternalActionError, calendarActionView, driveFolderView, externalActionScope, mobileActionAvailable } from "./external-actions.js";
import { gmailAttachmentMetadata } from "./gmail-mcp-writer.js";
import { driveLimitedFolderOperation } from "./drive-limited-folder.js";
import { DriveBlobRevisionError, driveBlobRevisionOperation } from "./drive-blob-revision.js";
import { driveRevisionApprovalPin, driveRevisionView } from "./drive-revision-approval.js";
import { DriveTextUploadError, driveTextUploadOperation } from "./drive-text-upload.js";
import { DriveFileShareError, driveFileShareOperation } from "./drive-file-share.js";
import { driveFileShareApprovalPin, driveFileShareView } from "./drive-file-share-approval.js";
import { driveTextUploadApprovalPin, driveTextUploadView } from "./drive-text-upload-approval.js";
import { DriveMcpAccountError } from "./drive-mcp-account.js";
import { githubPublicationOperation, githubPublicationPin, githubPublicationView, GitHubPublicationError } from "./github-publication.js";
import { githubIssueActionType, githubIssueApprovalPin, isGitHubIssueActionError } from "./github-issue-approval.js";
import { githubIssueCommentOperation } from "./github-issue-comment.js";
import { githubIssueLabelOperation } from "./github-issue-label.js";
import { githubPrCommentOperation } from "./github-pr-comment.js";
import { githubDraftPrPin, githubDraftPrView } from "./github-draft-pr-approval.js";
import { githubDraftPrOperation, GitHubPrError } from "./github-pr-writer.js";
import { githubPrMergeOperation, githubPrMergeView, GitHubPrMergeError } from "./github-pr-merge.js";
import { githubPrMergePin } from "./github-pr-merge-approval.js";
import { githubDraftReleaseOperation, githubDraftReleaseView, GitHubDraftReleaseError } from "./github-draft-release.js";
import { githubDraftReleasePin } from "./github-draft-release-approval.js";
import { githubRepositoryDescriptionOperation, githubRepositoryDescriptionView, GitHubRepositoryDescriptionError } from "./github-repository-description.js";
import { githubRepositoryDescriptionPin } from "./github-repository-description-approval.js";
import { GitHubPrChecksError, githubPrChecksMode, githubPrChecksScope } from "./github-pr-checks.js";
import { GitHubIssueBranchError } from "./github-issue-branch.js";
import { githubIssueBranchMode, githubIssueBranchPin, githubIssueBranchScope } from "./github-issue-branch-approval.js";
import { batchWriterCurrent, batchWritersCurrent, externalActionBatchMode, externalActionBatchTask, prepareExternalActionBatch } from "./action-batch.js";
import { MobileError } from "./mobile-store.js";
import { validateProfile } from "./inventory.js";
import { attachApp } from "./app-plugins.js";
import { appTerms, requireTerms } from "./app-terms.js";
import { deviceApps } from "./device-apps.js";
import { catalogRoute, connectRoute, signInRoute } from "./plugin-catalog.js";
import { connectionsRoute } from "./connections-route.js";
import { fixtureEnabled } from "./adapters/fixture-connect.js";
import { memoryRoute } from "./memory-route.js";
import { createAnswerMemory } from "./answer-memory.js";
import { nativeActions } from "./native.js";
import { researchScope, researchSources } from "./research.js";
import { checkedAttachments, fileGrant, planFileMove, projectScope, validateModelUpdate, validateMove, WorkspaceError } from "./workspace.js";

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/dashboard.css", ["dashboard.css", "text/css; charset=utf-8"]],
  ["/dashboard.js", ["dashboard.js", "text/javascript; charset=utf-8"]],
  ["/qr.js", ["qr.js", "text/javascript; charset=utf-8"]],
  ["/drawer.js", ["shared/drawer.js", "text/javascript; charset=utf-8"]],
  ["/drawer.css", ["shared/drawer.css", "text/css; charset=utf-8"]],
  ["/plugins-view.js", ["shared/plugins-view.js", "text/javascript; charset=utf-8"]],
  ["/connect-view.js", ["shared/connect-view.js", "text/javascript; charset=utf-8"]],
  ["/memory-view.js", ["shared/memory-view.js", "text/javascript; charset=utf-8"]],
  ["/conversation.js", ["shared/conversation.js", "text/javascript; charset=utf-8"]],
  ["/completion-notice.js", ["shared/completion-notice.js", "text/javascript; charset=utf-8"]],
  ["/conversation.css", ["shared/conversation.css", "text/css; charset=utf-8"]],
  ["/plugins.css", ["shared/plugins.css", "text/css; charset=utf-8"]],
  ...pluginCatalog.map(({ logo }) => [logo, [logo.slice(1), "image/svg+xml"]]),
].map(([path, [file, type]]) => [path, { type, body: readFileSync(new URL("../public/" + file, import.meta.url)) }]));

export function agentDecision({ digest, decision, ...rest }) {
  return !Object.keys(rest).length && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) && ["approve", "decline"].includes(decision)
    ? { digest, approve: decision === "approve" } : null;
}

const githubIssueReviewRoutes = new Map([
  ["/api/github/issue-comment-review", githubIssueCommentOperation],
  ["/api/github/issue-label-review", githubIssueLabelOperation],
  ["/api/github/pull-request-comment-review", githubPrCommentOperation],
]);

const BASE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function sameSecret(a, b) {
  if (typeof a !== "string" || a.length !== b.length) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function send(response, status, body, headers = {}) {
  response.writeHead(status, { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", ...headers });
  response.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

export class BadRequest extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function readBody(request, limit) {
  if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json")
    throw new BadRequest(415, "Expected JSON.");
  if (Number(request.headers["content-length"]) > limit)
    throw new BadRequest(413, "Request too large.");

  const chunks = [];
  let size = 0;
  // Keep the connection long enough to return a usable 413 for streamed bodies.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      throw new BadRequest(413, "Request too large.");
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // A malformed body gets the same response as a malformed envelope.
  }
  throw new BadRequest(400, "Invalid JSON object.");
}

function textValue(value, max) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !value.includes("\0");
}

function exactExternalApproval(body) {
  return (body.attachments === undefined || (Array.isArray(body.attachments) && !body.attachments.length)) &&
    [undefined, "local"].includes(body.runner) && body.grant === true && typeof body.requestId === "string" &&
    /^[a-f0-9-]{36}$/.test(body.requestId);
}

const commandRequestId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const slackReplyHandoffRoutes = /^\/api\/mobile\/slack-reply-handoffs(?:\/([a-f0-9-]{36})(?:\/(approve|cancel))?)?$/;
const slackReplyHandoffFields = ["operation", "bindingId", "userId", "threadLink", "text"];
const batchReviewAge = 15 * 60_000;
const batchReviewLimit = 24;

function gmailPhoneGrantView({ id, deviceId, threadId, to, subject, expiresAt }) {
  return { id, deviceId, threadId, to, subject, expiresAt };
}

// The apps each paired phone chose to show this Mac, sorted into the same states as the Mac's own apps.
function phoneApps(store) {
  const allowed = store.setting("apps:allowed", []);
  const namesByDevice = store.setting("phoneApps", {});
  return [...store.mobile.devices()].reverse().flatMap(device => {
    if (device.revoked || !Array.isArray(namesByDevice[device.id]?.names)) return [];
    return appStates({ names: namesByDevice[device.id].names, allowed })
      .map(app => ({ ...app, device: device.name }));
  });
}

export async function directTask(body, store, dataDir, calendar, connections, actions, calendarMcp, cloud, agents, sourceReads, standingRead) {
  const mode = body.mode ?? "chat";
  const { gmailReplySourceTaskId } = body;
  if (gmailReplySourceTaskId !== undefined && (mode !== "external-action" || body.action?.operation !== "gmail.send" ||
      !body.action.replyThreadId || typeof gmailReplySourceTaskId !== "string" || !commandRequestId.test(gmailReplySourceTaskId))) {
    throw new BadRequest(400, "Select one exact Gmail thread from its current read receipt.");
  }
  if (mode === "external-action") {
    if (!actions || !exactExternalApproval(body)) throw new BadRequest(400, "Approve this exact external action before sending it.");
    const { action, grant, preview } = actions.prepare(body.action);
    return { source: "direct", title: preview.summary, grant, key: `external-action:${body.requestId}`,
      input: { prompt: preview.summary, mode, runner: "local", allowExternal: false, attachments: [], action,
        ...(gmailReplySourceTaskId === undefined ? {} : { gmailReplySourceTaskId }) } };
  }
  if (!textValue(body.prompt, 3000)) throw new BadRequest(400, "Enter a task of 1 to 3,000 characters.");
  if (mode === sourceReadMode) {
    const read = normalizeFolderRead(body.read) ?? normalizeGcpRead(body.read);
    if (!read || body.runner !== "local" || body.allowExternal === true || body.attachments !== undefined) {
      throw new BadRequest(400, "Choose one folder or Google Cloud listing for a local read.");
    }
    const { access, gcpReader } = sourceReads ?? {};
    if (!access?.reads().includes(read.source)) throw new BadRequest(403, "Allow this read in Connections first.");
    const account = read.source === "gcp" ? await gcpReader?.status() : null;
    if (read.source === "gcp" && account?.state !== "connected") throw new BadRequest(409, "Sign in to Google Cloud on this Mac first.");
    const standingRead = access.readGrant(read.source, { bindingId: account?.account, project: read.project });
    if (!standingRead) throw new BadRequest(403, "The approved read does not match this account or project. Review Connections.");
    return { source: "direct", title: body.prompt.trim().slice(0, 100),
      input: { mode, runner: "local", prompt: body.prompt.trim(), allowExternal: false, attachments: [], read, standingRead },
      grant: { kind: mode, scope: sourceReadScope(read, standingRead) } };
  }
  const typedOnly = ["native", "organize", "calendar", "connection"].includes(mode);
  const runner = body.runner ?? (typedOnly ? "local" : "business");
  const attachments = checkedAttachments(body.attachments);
  if (!attachments || attachments.reduce((sum, item) => sum + Buffer.byteLength(item.text ?? ""), 0) > 16_000 ||
      attachments.filter(item => item.png).length > 1) {
    throw new BadRequest(400, "Choose up to five attachments with at most 16 KB of text and one PNG under 1 MB.");
  }
  if (runner !== "business" && attachments.some(item => item.png)) throw new BadRequest(400, "Choose Business and approve sharing the selected PNG, or remove it to work offline.");
  if (runner === "cloud") {
    // Cloud answers cover plain chat only: no attachments, saved context, projects or files leave this Mac.
    const approved = cloud?.scope(body.cloudProvider);
    if (mode !== "chat" || !approved || attachments.length || body.profileContext === true || body.memoryContext === true ||
        body.projectProfileId || body.projectVoice !== undefined || body.workspacePath || body.update !== undefined) {
      throw new BadRequest(400, "Approve a model provider in Models first. Cloud answers cover plain chat only, with no files or saved context.");
    }
  }
  if (!(typedOnly || ["chat", "workspace", "research"].includes(mode)) || !["business", "ollama", "local", "cloud"].includes(runner) ||
      (["chat", "research"].includes(mode) && runner === "local") || (typedOnly && runner !== "local") ||
      (mode === "workspace" && runner === "local" && (!body.operation || typeof body.operation !== "object"))) {
    throw new BadRequest(400, "Choose a supported task and runner.");
  }
  const command = mode === "chat" ? commandTask(body.prompt, agents) : null;
  if (command?.error) throw new BadRequest(400, command.error);
  if (command) {
    if (attachments.length) throw new BadRequest(400, "A command for one of your agents carries its text only. Remove the attachments.");
    if (command.entry) return command.entry;
    if (runner !== "business" || body.allowExternal !== true) {
      throw new BadRequest(400, `Name a tool after @${command.agent.name}, or choose ChatGPT Business so it can pick one.`);
    }
  }
  const prompt = body.prompt.trim();
  const title = prompt.split(/\r?\n/)[0].slice(0, 100);
  const allowExternal = runner === "business" && body.allowExternal === true;
  const input = { prompt, mode, runner, allowExternal, attachments, ...(runner === "cloud" ? { cloudProvider: body.cloudProvider } : {}),
    ...(command ? { agentOnly: command.agent.id } : {}) };
  if (body.projectProfileId !== undefined && body.projectProfileId !== "") {
    const project = store.projects.get(body.projectProfileId);
    if (!project || project.archived) throw new BadRequest(400, "Choose an active project profile.");
    input.projectProfileId = project.id;
    input.projectProfileRevision = project.revision;
  }
  if (runner !== "local" && body.profileContext === true) input.profile = validateProfile(store.setting("profile", {}));
  if (runner !== "local" && body.memoryContext === true) input.memory = store.learning.context(prompt);
  if (body.projectVoice !== undefined) {
    const { field, revision } = body.projectVoice ?? {};
    if (mode !== "chat" || runner === "local" || (runner === "business" && !allowExternal) ||
        !["emailVoice", "slackVoice", "projectUpdateVoice"].includes(field) || !input.projectProfileId) {
      throw new BadRequest(400, "Choose a project writing style and approve any Business sharing for this draft.");
    }
    const selected = store.projects.context(input.projectProfileId, { revision, fields: [field] });
    if (!selected?.[field]) throw new BadRequest(409, "The saved writing style changed. Review the current project before sharing it.");
    input.projectWriting = selected[field];
  }
  let grant = null;
  let plan = null;
  if (mode === "research") {
    input.urls = researchSources(body.urls);
    if (!input.urls) throw new BadRequest(400, "Enter up to three specific public HTTPS URLs without queries or fragments.");
    if (body.grant === true) grant = { kind: "research", scope: researchScope(input.urls) };
  } else if (mode === "connection") {
    if (attachments.length || body.grant !== true || !connections) throw new BadRequest(400, "Approve this app read and its exact scope.");
    const approved = connections.approve(body.connection, { standingRead });
    input.connection = approved.input;
    grant = approved.grant;
  } else if (mode === "calendar") {
    input.calendar = calendarRange(body.calendar ?? {});
    const source = body.calendar?.source;
    if (!input.calendar || attachments.length || body.grant !== true || (source !== undefined && source !== "rest" && source !== "mcp")) {
      throw new BadRequest(400, "Approve the one configured calendar and a read window of up to 31 days.");
    }
    const binding = (source === "mcp" ? calendarMcp : calendar)?.status();
    if (binding?.status !== "connected" || input.calendar.calendarId !== binding.calendarId || body.calendar.bindingId !== binding.bindingId) {
      throw new BadRequest(409, "Reload the linked calendar before approving this read.");
    }
    input.calendar.bindingId = binding.bindingId;
    if (source === "mcp") input.calendar.source = "mcp";
    grant = { kind: "calendar-read", scope: calendarScope(input.calendar) };
  } else if (mode === "native") {
    if (!nativeActions.includes(body.nativeAction)) throw new BadRequest(400, "Choose a supported Mac demo action.");
    input.nativeAction = body.nativeAction;
    if (body.grant === true) grant = { kind: "native", scope: input.nativeAction };
  } else if (mode === "workspace" || mode === "organize") {
    if (mode === "organize") {
      input.move = validateMove(body.move);
      if (!input.move || !body.workspacePath) throw new BadRequest(400, "Choose a project folder and two distinct relative paths of the same supported file type.");
    }
    if (body.update !== undefined) {
      if (mode !== "workspace" || runner === "local" || Object.hasOwn(body, "operation") || !body.workspacePath) {
        throw new BadRequest(400, "Choose a model runner and a project folder for the update.");
      }
      input.update = validateModelUpdate(body.update);
      if (!input.update) throw new BadRequest(400, "Choose a supported project file and supply its exact current text up to 12 KB, with credentials removed.");
    }
    if (body.workspacePath && body.grant === true) {
      if (!dataDir) throw new BadRequest(503, "The local workspace tool is unavailable.");
      try {
        input.project = projectScope(body.workspacePath, dataDir);
        if (mode === "organize") plan = { expected: await planFileMove({ dataDir, project: input.project, move: input.move }) };
      } catch (error) {
        if (error instanceof WorkspaceError) throw new BadRequest(400, error.message);
        throw error;
      }
    }
    if (mode === "workspace" && runner === "local") input.operation = body.operation;
    if (body.grant === true) grant = mode === "organize" ? { kind: "file-move", scope: input.project.path } : fileGrant(input);
  } else if (allowExternal) {
    grant = { kind: "business", scope: "Selected task context" };
  } else if (runner === "cloud") {
    grant = { kind: "cloud", scope: cloud.scope(body.cloudProvider) };
  }
  return { source: "direct", title, input, grant, plan };
}

function publicResult(result) {
  if (!result) return null;
  const { text, verified, workspace, checks, changes, usage, sources, pending, reviewable, receipt, providerDiagnostic, githubChecks, githubIssue,
    nativeReason, via, agentSteps, agentApproval, sourceRead, fileImport, androidNote } = result;
  return { text, via, agentSteps, agentApproval, verified, workspace, checks, changes, usage, sources, pending, reviewable, receipt, providerDiagnostic,
    githubChecks, githubIssue, ...(sourceRead ? { sourceRead } : {}), ...(fileImport ? { fileImport } : {}), ...(androidNote ? { androidNote } : {}),
    ...(nativeReason === "display_unavailable" ? { nativeReason } : {}), files: result.artifacts?.map(item => item.name) ?? [] };
}

function briefReview(store, task) {
  if (task.reason !== "brief_review_required" || !task.result?.reviewable?.length) return [];
  const brief = store.brief(task.id);
  if (!brief) return [];
  const byId = new Map(brief.steps.map(step => [step.id, step]));
  return task.result.reviewable.map(id => {
    if (id === "brief-verification") return { id, requirements: brief.verification };
    const step = byId.get(id);
    return { id, requirements: [step?.expectedOutput, step?.verify].filter(value => typeof value === "string" && value.trim()) };
  });
}

export function createAgentServer({ store, worker, token, inventory, dataDir, calendar, calendarMcp, connections, actions,
  githubChecks, githubIssueBranch, link, tls, ownerSession, cloud, safety, relay, localModels, stayAwake, suggestions, voice, agents, access, sourceReads, signInSite, serviceOAuth, connectionBroker, oauthRemote,
  understand = createCommandUnderstanding() }) {
  const session = randomBytes(32).toString("hex");
  const nativeCookieName = "__Secure-personal_agent_desktop_session=";
  const cookie = (tls ? nativeCookieName : "personal_agent_session=") + session;
  const sessionCookie = cookie + "; Path=/api; HttpOnly; SameSite=Strict" + (tls ? "; Secure" : "");
  const dashboardHeaders = { "X-Personal-Agent-Dashboard": "1", "X-Personal-Agent-Instance": randomBytes(16).toString("hex") };
  const ownerAccess = new Map();
  const scopeName = tls ? "native" : "browser";
  const ownerLifetime = 12 * 60 * 60_000;
  const offerDesk = createOfferDesk({ offers: createConnectOffers({ store }), connections });
  const scopedReads = new Set(["slack", "github"]);
  const standingRows = () => (connections?.status() ?? []).filter(row => readSources.includes(row.id) && row.state === "connected" && row.bindingId);
  const standingView = () => ({ reads: access?.reads() ?? [], roots: access?.roots() ?? [], sources: readSources,
    gcpProject: access?.gcpProject(),
    bindings: standingRows().map(({ id, name, target, bindingId, readSource }) => ({ source: id, label: target ? `${name} · ${target}` : readSource ? `${name} · Workspace MCP` : name,
      bindingId, ...(scopedReads.has(id) ? { targets: access?.readTargets?.(id, bindingId) ?? [] } : { granted: !!access?.readGrant(id, { bindingId }) }) })) });

  function chooseStandingTarget(service, query, prompt) {
    // Only an exact resource in a simple read request qualifies for standing access.
    const exact = service === "slack" ? /^(?:slack\s+)?(?:messages?\s+(?:in|from)\s+)?([CG][A-Z0-9]{5,32}|https:\/\/[^\s]+)$/i
      : /^(?:(?:github\s+)?(?:open\s+)?issues?\s+(?:in|for)\s+)?([\w.-]+\/[\w.-]+)(?:\s+on github)?$/i;
    const targetQuery = exact.exec(query ?? "")?.[1];
    if (!targetQuery) return null;
    const choices = standingRows().filter(row => row.id === service).flatMap(({ bindingId }) => {
      const selected = connections.standingTargetSelection?.({ source: service, bindingId, query: targetQuery });
      if (!selected) return [];
      const targets = access.readTargets?.(service, bindingId) ?? [];
      return targets.filter(target => Object.entries(selected).every(([key, value]) =>
        key === "owner" || key === "repo" ? target[key]?.toLowerCase() === value?.toLowerCase() : target[key] === value))
        .map(target => ({ bindingId, target }));
    });
    if (choices.length !== 1) return null;
    const [{ bindingId, target }] = choices;
    const standingRead = access.readGrant(service, { bindingId, target });
    if (!standingRead) return null;
    const now = Date.now();
    const connection = { service, bindingId, query: targetQuery, ...(service === "slack" ? {
      timeMin: new Date(now - 24 * 60 * 60_000).toISOString(), timeMax: new Date(now).toISOString(),
    } : {}) };
    return { body: { prompt, mode: "connection", runner: "local", allowExternal: false, connection, grant: true }, standingRead };
  }

  function activeOwnerAccess(request) {
    if (!ownerSession?.isCurrent()) return null;
    const selected = tls
      ? request.headers.cookie?.split(";").map(value => value.trim()).find(value => value.startsWith(nativeCookieName))?.slice(nativeCookieName.length)
      : /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? "")?.[1];
    if (!selected || !/^[a-f0-9]{64}$/.test(selected)) return null;
    const expiresAt = ownerAccess.get(selected);
    if (expiresAt <= Date.now()) ownerAccess.delete(selected);
    return expiresAt > Date.now() ? selected : null;
  }

  function issueAccess() {
    const now = Date.now();
    for (const [id, expiresAt] of ownerAccess) if (expiresAt <= now) ownerAccess.delete(id);
    if (ownerAccess.size >= 64) throw new BadRequest(429, "Close an unused dashboard session before opening another.");
    const access = randomBytes(32).toString("hex");
    const expiresAt = now + ownerLifetime;
    ownerAccess.set(access, expiresAt);
    return { access, expiresAt };
  }

  const batchReviews = new Map();
  const slackHandoffWriter = (bindingId, action) => action ? batchWriterCurrent(actions, action) : mobileActionAvailable(actions, bindingId, "slack.reply");
  const makeServer = tls ? createSecureServer : createServer;
  const server = makeServer({ ...tls, requestTimeout: 15_000 }, async (request, response) => {
    try {
      const host = "127.0.0.1:" + server.address()?.port;
      const origin = (tls ? "https://" : "http://") + host;
      if (request.headers.host !== host || !request.url?.startsWith("/") || request.url.startsWith("//")) {
        return send(response, 403, { error: "Use the local dashboard address." });
      }
      const url = new URL(request.url, origin);
      if (url.origin !== origin) return send(response, 403, { error: "Use the local dashboard address." });
      if (tls) {
        for (const [name, value] of Object.entries(dashboardHeaders)) response.setHeader(name, value);
      }
      const path = url.pathname;
      const method = request.method;

      if (method === "HEAD" && path === "/") {
        response.writeHead(200, { ...BASE_HEADERS, ...dashboardHeaders });
        return response.end();
      }
      const currentOwner = ownerSession ? activeOwnerAccess(request) : null;
      const sameOriginWrite = request.headers.origin === origin && (!request.headers["sec-fetch-site"] || request.headers["sec-fetch-site"] === "same-origin");
      if (ownerSession && method === "POST" && path === "/api/owner/session") {
        if (!sameOriginWrite) throw new BadRequest(403, "Use the local dashboard.");
        const body = await readBody(request, 2048);
        if (Object.keys(body).length !== 1 || !ownerSession.consume(body.ticket, { audience: scopeName, origin })) {
          throw new BadRequest(401, "The dashboard ticket expired or is invalid. Generate a new ticket on this Mac.");
        }
        const { access, expiresAt } = issueAccess();
        if (tls) return send(response, 200, { expiresAt }, { "Set-Cookie": nativeCookieName + access + "; Path=/; HttpOnly; SameSite=Strict; Secure" });
        return send(response, 200, { token: access, expiresAt });
      }
      if (ownerSession && !tls && method === "POST" && path === "/api/owner/session/revoke") {
        if (!sameOriginWrite) throw new BadRequest(403, "Use the local dashboard.");
        if (currentOwner) ownerAccess.delete(currentOwner);
        response.writeHead(204, BASE_HEADERS);
        return response.end();
      }
      const asset = assets.get(path);
      if (method === "GET" && asset) {
        if (ownerSession && tls && path === "/" && !currentOwner) return send(response, 401, { error: "Open Personal Agent on this Mac." });
        return send(response, 200, asset.body, {
          "Content-Type": asset.type,
          ...(path === "/" ? { ...dashboardHeaders, ...(!ownerSession ? { "Set-Cookie": sessionCookie } : {}) } : {}),
        });
      }

      // The background "Hey Baby" listener has its own token for its own routes, on the plain loopback port only.
      if (!tls && voice?.owns(path)) {
        const [status, body] = await voice.handle(request, path, readBody);
        return send(response, status, body);
      }

      // Integrations never receive a dashboard cookie or broader API privileges.
      if (!tls && path === "/tasks" && method === "POST") {
        if (!sameSecret(request.headers.authorization, "Bearer " + token)) return send(response, 401, { error: "Invalid integration token." });
        if (request.headers.origin) return send(response, 403, { error: "Use the server-to-server handoff." });
        const brief = receivedBrief(await readBody(request, 4_000_000));
        if (!brief) return send(response, 400, { error: "Expected a versioned ReelMind Implementation Brief." });
        const result = store.enqueue({ ...brief, grant: { kind: "workspace", scope: "Isolated ReelMind workspace" } });
        if (!result) return send(response, 409, { error: "That report version already has a different brief." });
        return send(response, result.created ? 201 : 200, {
          taskId: result.taskId, dashboardPath: "/?task=" + result.taskId,
        });
      }

      if (!path.startsWith("/api/")) return send(response, 404, { error: "Not found." });
      const cookies = request.headers.cookie?.split(";").map(value => value.trim()) ?? [];
      if (!(ownerSession ? currentOwner : cookies.some(value => sameSecret(value, cookie)))) {
        return send(response, 401, { error: "Open the local dashboard first." });
      }
      if (method !== "GET" && !sameOriginWrite) {
        return send(response, 403, { error: "Use the local dashboard." });
      }
      if (path === "/api/tasks" && method === "GET") return send(response, 200, store.list());
      const agentReply = await agentRoute({ registry: agents, method, path, request, readBody, phone: false,
        ownerCurrent: () => Boolean(currentOwner && activeOwnerAccess(request) === currentOwner),
        fail: (status, message) => new BadRequest(status, message) });
      if (agentReply) return send(response, ...agentReply);
      if (path === "/api/calendar/status" && method === "GET") return send(response, 200, calendar?.status() ?? { status: "calendar_setup" });
      if (path === "/api/calendar/read-sources" && method === "GET") {
        const sources = [["rest", calendar], ["mcp", calendarMcp]].map(([kind, reader]) => {
          const { status, calendarId, bindingId } = reader?.status() ?? { status: "calendar_setup" };
          return { kind, status, ...(status === "connected" ? { calendarId, bindingId } : {}) };
        });
        return send(response, 200, { sources });
      }
      if (path === "/api/connections" && method === "GET") return send(response, 200, { connections: connections?.status() ?? [] });
      // Connection records from the broker: which app is connected through which adapter, and what is still needed.
      if (path === "/api/app-connections" && (method === "GET" || method === "POST")) {
        const [status, body] = await connectionsRoute({ method, input: method === "POST" ? await readBody(request, 4096) : {}, broker: connectionBroker, viewer: "mac", remote: oauthRemote,
          // The connect screens' browser check must not open the real System Settings window.
          openPane: fixtureEnabled(process.env.AGENT_CONNECT_FIXTURE) ? async () => {} : url => new Promise(resolve => execFile("open", [url], () => resolve())) });
        return send(response, status, body);
      }
      // What the agent remembers between commands (non-secret answers), with one Forget per item.
      if (path === "/api/answer-memory" && (method === "GET" || method === "POST")) {
        const [status, body] = memoryRoute({ method, input: method === "POST" ? await readBody(request, 1024) : {}, memory: createAnswerMemory(store) });
        return send(response, status, body);
      }
      // Plugins the owner can add. Adding asks the questions the plugin needs; keys and passwords are refused.
      if (path === "/api/plugin-catalog" && (method === "GET" || method === "POST")) {
        const macNames = (await inventory?.())?.apps ?? [];
        const phoneNames = store.mobile.devices().filter(device => !device.revoked).flatMap(device => store.setting("phoneApps", {})[device.id]?.names ?? []);
        const input = method === "POST" ? await readBody(request, 4096) : {};
        const [status, body] = input?.op === "signin" ? await signInRoute({ input, macNames, phoneNames, signIn: signInSite })
          : ["connect", "connection", "disconnect"].includes(input?.op) ? await connectRoute({ input, macNames, phoneNames, oauth: serviceOAuth })
          : catalogRoute({ method, input, store, macNames, phoneNames });
        return send(response, status, body);
      }
      // Every installed app, and which sensitive categories the owner has allowed. Money moves always ask, whatever is allowed here.
      if (path === "/api/apps" && method === "GET") {
        const names = (await inventory?.())?.apps ?? [];
        return send(response, 200, { apps: appStates({ names, allowed: store.setting("apps:allowed", []) }), phone: phoneApps(store), categories: defaultOffLimits, allowed: store.setting("apps:allowed", []), terms: appTerms });
      }
      if (path === "/api/apps" && method === "POST") {
        const input = await readBody(request, 1024);
        if (!defaultOffLimits.includes(input?.category) || !["allow", "block"].includes(input?.op)) throw new BadRequest(400, "Choose a sensitive category to allow or block.");
        const missing = input.op === "allow" ? requireTerms(input) : null;
        if (missing) throw new BadRequest(400, missing);
        const saved = store.setting("apps:allowed", []).filter(item => item !== input.category);
        store.saveSetting("apps:allowed", input.op === "allow" ? [...saved, input.category] : saved);
        const ticks = store.setting("apps:terms", []).filter(item => item.category !== input.category);
        store.saveSetting("apps:terms", input.op === "allow" ? [...ticks, { category: input.category, version: appTerms.version, at: new Date().toISOString() }] : ticks);
        const names = (await inventory?.())?.apps ?? [];
        const allowed = store.setting("apps:allowed", []);
        return send(response, 200, { apps: appStates({ names, allowed }), phone: phoneApps(store), categories: defaultOffLimits, allowed, terms: appTerms });
      }
      // Apps the owner attached as plugins, on this Mac or a paired phone. States follow the same category rules as the app list,
      // so a banking app waits until its category is allowed and moving money always asks.
      const attachedView = () => {
        const allowed = store.setting("apps:allowed", []);
        return store.setting("appPlugins", []).map(({ device, name }) => attachApp({ device, name, allowed }));
      };
      if (path === "/api/app-plugins" && method === "GET") return send(response, 200, { plugins: attachedView() });
      if (path === "/api/app-plugins" && method === "POST") {
        const input = await readBody(request, 1024);
        if (!["attach", "detach"].includes(input?.op) || !["mac", "phone"].includes(input?.device) || typeof input?.name !== "string") {
          throw new BadRequest(400, "Choose an app on this Mac or a paired phone.");
        }
        const lists = deviceApps({ macNames: (await inventory?.())?.apps, devices: store.mobile.devices(), phoneApps: store.setting("phoneApps", {}) });
        const kept = store.setting("appPlugins", []).filter(item => !(item.device === input.device && item.name === input.name));
        if (input.op === "attach" && !lists[input.device].apps.includes(input.name)) throw new BadRequest(400, "That app was not found on this device.");
        store.saveSetting("appPlugins", input.op === "attach" ? [...kept, { device: input.device, name: input.name }] : kept);
        return send(response, 200, { plugins: attachedView() });
      }
      // What the owner has allowed the agent to read without asking each time: linked apps and folders on this Mac.
      if (path === "/api/standing-access" && method === "GET") return send(response, 200, standingView());
      if (path === "/api/standing-access" && method === "POST") {
        if (!access) throw new BadRequest(409, "Access settings are not available.");
        const input = await readBody(request, 2048);
        try {
          if (input?.op === "grant-read") {
            const { source, bindingId, project } = input;
            if (source === "files") access.grantRead(source);
            else if (source === "gcp") {
              const account = await sourceReads?.gcpReader?.status();
              if (account?.state !== "connected") throw new BadRequest(409, "Sign in to Google Cloud on this Mac first.");
              access.grantRead(source, { bindingId: account.account, project });
            } else {
              if (!readSources.includes(source)) throw new BadRequest(400, "Choose a supported read source.");
              if (!standingRows().some(row => row.id === source && row.bindingId === bindingId)) {
                throw new BadRequest(409, "Choose an exact connected account or workspace for this read.");
              }
              if (scopedReads.has(source)) {
                const target = await connections.resolveStandingTarget?.({ source, bindingId, query: input.query, signal: AbortSignal.timeout(10_000) });
                if (!target || (ownerSession && activeOwnerAccess(request) !== currentOwner) ||
                    !standingRows().some(row => row.id === source && row.bindingId === bindingId)) {
                  throw new BadRequest(409, "Review the exact active channel or repository before enabling standing access.");
                }
                access.grantRead(source, { bindingId, target });
              } else access.grantRead(source, { bindingId });
            }
          }
          else if (input?.op === "revoke-read") {
            if (scopedReads.has(input.source) && !access.readGrant(input.source, { bindingId: input.bindingId, target: input.target })) {
              throw new BadRequest(409, "Review the exact saved channel or repository before removing access.");
            }
            access.revokeRead(input.source, { bindingId: input.bindingId, project: input.project, target: input.target });
          }
          else if (input?.op === "grant-root") access.grantRoot(input.path);
          else if (input?.op === "revoke-root") access.revokeRoot(input.path);
          else throw new BadRequest(400, "Choose grant-read, revoke-read, grant-root or revoke-root.");
        } catch (error) {
          if (error instanceof BadRequest) throw error;
          throw new BadRequest(400, error.message);
        }
        return send(response, 200, standingView());
      }
      if (path === "/api/commands/standing-read" && method === "POST") {
        const { kind, fields, prompt, requestId } = await readBody(request, 6400);
        if (!access || !textValue(prompt, 3000) || typeof requestId !== "string" || !commandRequestId.test(requestId) ||
            !fields || typeof fields !== "object" || Array.isArray(fields)) throw new BadRequest(400, "Choose a supported standing read.");
        const selections = { "folder-read": ["path", "query"], "gcp-read": ["what", "project"],
          "app-read": ["service", "query"], "calendar-read": ["timeMin", "timeMax"] };
        if (!Object.hasOwn(selections, kind) || Object.keys(fields).some(key => !selections[kind].includes(key) || typeof fields[key] !== "string")) {
          throw new BadRequest(400, "Choose a supported standing read.");
        }
        const digest = createHash("sha256").update(JSON.stringify([kind, prompt, selections[kind].map(key => fields[key])])).digest("hex");
        const returnReceipt = receipt => {
          if (receipt.digest !== digest) throw new BadRequest(409, "This request ID already belongs to another scope. Check the original task.");
          return send(response, 200, { taskId: receipt.taskId, created: false });
        };
        const previous = store.standingReadReceipt(requestId);
        if (previous) return returnReceipt(previous);
        let requestBody;
        let scoped;
        if (kind === "folder-read") requestBody = buildFolderBody({ fields, prompt, home: sourceReads?.home });
        else if (kind === "gcp-read") requestBody = buildGcpBody({ fields, prompt });
        else if (kind === "app-read") {
          if (scopedReads.has(fields.service)) {
            scoped = chooseStandingTarget(fields.service, fields.query, prompt);
            requestBody = scoped?.body;
          } else requestBody = buildReadBody({ ...fields, prompt, rows: standingRows() });
        }
        else if (kind === "calendar-read") {
          const binding = calendar?.status();
          if (binding?.status === "connected") requestBody = { mode: "calendar", runner: "local", prompt, grant: true,
            calendar: { calendarId: binding.calendarId, bindingId: binding.bindingId, timeMin: fields.timeMin, timeMax: fields.timeMax } };
        }
        if (!requestBody) return send(response, 200, { reviewRequired: true });
        if (kind === "app-read" || kind === "calendar-read") {
          const binding = kind === "app-read" ? requestBody.connection : requestBody.calendar;
          const standingRead = scoped?.standingRead ?? access.readGrant(binding.service ?? "calendar", { bindingId: binding.bindingId });
          if (!standingRead) return send(response, 200, { reviewRequired: true });
          const entry = await directTask(requestBody, store, dataDir, calendar, connections, actions, calendarMcp, cloud, agents, sourceReads, scoped?.standingRead);
          entry.input.standingRead = standingRead;
          requestBody = entry;
        } else {
          requestBody = await directTask(requestBody, store, dataDir, calendar, connections, actions, calendarMcp, cloud, agents, sourceReads);
        }
        const concurrent = store.standingReadReceipt(requestId);
        if (concurrent) return returnReceipt(concurrent);
        if (!access.isCurrentRead(requestBody.input.standingRead)) throw new BadRequest(403, "Standing read access changed. Review Connections.");
        requestBody.input.standingRequest = digest;
        const task = store.enqueue({ ...requestBody, key: `standing-read:${requestId}` });
        if (!task) throw new BadRequest(409, "This request ID already belongs to another scope. Check the original task.");
        return send(response, task.created ? 201 : 200, task);
      }
      if (path === "/api/slack/channel-directory" && method === "POST") {
        if (!connections?.slackChannelDirectory) throw new ConnectionError("Link a Slack workspace on this Mac first.", { status: 409 });
        return send(response, 200, await connections.slackChannelDirectory(await readBody(request, 1024), AbortSignal.timeout(20_000)));
      }
      if (path === "/api/external-actions" && method === "GET") {
        const destinations = (actions?.destinations() ?? []).map(({ bindingId, workspaceLabel, userId, channelPost, dm }) =>
          ({ bindingId, workspaceLabel, userId, ...(channelPost === true ? { channelPost } : {}), ...(dm === true ? { dm } : {}) }));
        return send(response, 200, { destinations, gmail: actions?.gmailStatus?.() ?? { status: "gmail_mcp_setup" },
          calendar: actions?.calendarStatus?.() ?? { status: "calendar_mcp_setup" },
          drive: actions?.driveStatus?.() ?? { status: "drive_mcp_setup" }, github: actions?.githubStatus?.() ?? { status: "setup" },
          githubIssue: actions?.githubIssueStatus?.() ?? { status: "setup" },
          driveText: actions?.driveRevisionStatus?.() ?? { status: "drive_mcp_setup" },
          driveShare: actions?.driveShareStatus?.() ?? { status: "drive_mcp_setup" },
          githubPullRequest: actions?.githubDraftPrStatus?.() ?? { status: "setup" }, githubChecks: githubChecks?.status() ?? { status: "setup" },
          githubMerge: actions?.githubMergeStatus?.() ?? { status: "setup" }, githubRelease: actions?.githubReleaseStatus?.() ?? { status: "setup" },
          githubDescription: actions?.githubDescriptionStatus?.() ?? { status: "setup" } });
      }
      if (path === "/api/github/branch-review" && method === "POST") {
        if (!actions?.githubReview) throw new GitHubPublicationError("Link the GitHub App on the Mac before reviewing a branch.");
        return send(response, 200, await actions.githubReview(await readBody(request, 48_000)));
      }
      const reviewOperation = githubIssueReviewRoutes.get(path);
      if (reviewOperation && method === "POST") {
        const type = githubIssueActionType(reviewOperation);
        if (!actions?.githubIssueReview) throw new type.ErrorType(type.code + "setup");
        const input = await readBody(request, reviewOperation === githubIssueLabelOperation ? 2_048 : 32_000);
        return send(response, 200, await actions.githubIssueReview(input, AbortSignal.timeout(20_000), reviewOperation));
      }
      if (path === "/api/drive/text-revision-review" && method === "POST") {
        if (!actions?.reviewDriveRevision) throw new DriveBlobRevisionError("drive_revision_setup");
        return send(response, 200, await actions.reviewDriveRevision(await readBody(request, 110_000), AbortSignal.timeout(45_000)));
      }
      if (path === "/api/github/pr-merge-review" && method === "POST") {
        if (!actions?.reviewGitHubMerge) throw new GitHubPrMergeError("github_merge_setup");
        return send(response, 200, await actions.reviewGitHubMerge(await readBody(request, 1024), AbortSignal.timeout(25_000)));
      }
      if (path === "/api/github/draft-release-review" && method === "POST") {
        if (!actions?.reviewGitHubRelease) throw new GitHubDraftReleaseError("github_release_setup");
        return send(response, 200, await actions.reviewGitHubRelease(await readBody(request, 128_000), AbortSignal.timeout(40_000)));
      }
      if (path === "/api/github/repository-description-review" && method === "POST") {
        if (!actions?.reviewGitHubDescription) throw new GitHubRepositoryDescriptionError("github_description_setup");
        return send(response, 200, await actions.reviewGitHubDescription(await readBody(request, 12_000), AbortSignal.timeout(25_000)));
      }
      if (path === "/api/drive/text-upload-review" && method === "POST") {
        if (!actions?.reviewDriveUpload) throw new DriveTextUploadError("drive_upload_setup");
        return send(response, 200, await actions.reviewDriveUpload(await readBody(request, 110_000), AbortSignal.timeout(45_000)));
      }
      if (path === "/api/drive/file-share-review" && method === "POST") {
        if (!actions?.reviewDriveShare) throw new DriveFileShareError("drive_share_setup");
        return send(response, 200, await actions.reviewDriveShare(await readBody(request, 4096), AbortSignal.timeout(45_000)));
      }
      if (path === "/api/external-actions/batch/review" && method === "POST") {
        const input = await readBody(request, 150_000);
        const { requestId } = input;
        if (typeof requestId !== "string" || !commandRequestId.test(requestId) || Object.keys(input).length !== 2 || !Object.hasOwn(input, "actions")) {
          throw new BadRequest(400, "Start a new review for the exact Slack batch.");
        }
        const [entry, preview] = prepareExternalActionBatch(input.actions, actions);
        const time = Date.now();
        for (const [id, item] of batchReviews) if (item.expires <= time) batchReviews.delete(id);
        const previous = batchReviews.get(requestId);
        if (previous && previous.entry.grant.scope !== entry.grant.scope) throw new BadRequest(409, "Use a new review for changed Slack messages.");
        let active = previous;
        if (!active) {
          if (batchReviews.size >= batchReviewLimit) batchReviews.delete(batchReviews.keys().next().value);
          const reviewNonce = randomBytes(24).toString("hex");
          const digest = createHash("sha256").update(JSON.stringify([entry.grant.scope, reviewNonce])).digest("hex");
          active = { entry, reviewNonce, digest, expires: time + batchReviewAge };
          batchReviews.set(requestId, active);
        }
        return send(response, 200, { ...preview, requestId, digest: active.digest, reviewNonce: active.reviewNonce });
      }
      if (path === "/api/commands/understand" && method === "POST") {
        const body = await readBody(request, 16_384);
        if (!understand) throw new BadRequest(503, "Command understanding is unavailable.");
        const result = await understand(body, "mac");
        if (result.error) throw new BadRequest(400, result.error);
        return send(response, 200, result);
      }
      if (path === "/api/commands/settings" && method === "GET") {
        return send(response, 200, { businessUnderstanding: store.setting("commandUnderstanding", {})?.business !== false });
      }
      if (path === "/api/commands/settings" && method === "POST") {
        const body = await readBody(request, 1024);
        if (Object.keys(body).length !== 1 || typeof body.businessUnderstanding !== "boolean") throw new BadRequest(400, "Choose on or off.");
        store.saveSetting("commandUnderstanding", { business: body.businessUnderstanding });
        return send(response, 200, { businessUnderstanding: body.businessUnderstanding });
      }
      if (path === "/api/mac-listener") {
        if (!voice) throw new BadRequest(503, "Hey Baby on this Mac is unavailable.");
        if (method === "GET") return send(response, 200, voice.listener.view());
        if (method === "POST") {
          const body = await readBody(request, 128);
          if (Object.keys(body).length !== 1 || typeof body.enabled !== "boolean") throw new BadRequest(400, "Choose on or off.");
          return send(response, 200, voice.listener.save(body.enabled));
        }
      }
      if (path === "/api/voice/review/take" && method === "POST") {
        await readBody(request, 64);
        return send(response, 200, { review: voice?.takeReview() ?? null });
      }
      if (path === "/api/habits" && method === "GET") {
        if (!suggestions) throw new BadRequest(503, "Habit suggestions are unavailable.");
        return send(response, 200, suggestions.status());
      }
      if (path.startsWith("/api/habits/") && method === "POST") {
        if (!suggestions) throw new BadRequest(503, "Habit suggestions are unavailable.");
        const body = await readBody(request, 1024);
        const action = path.slice("/api/habits/".length);
        if (action === "observe" && typeof body.on === "boolean") return send(response, 200, { observing: suggestions.setObserving(body.on) });
        if (action === "respond" && typeof body.id === "string" && ["accept", "dismiss", "never"].includes(body.answer)) return send(response, 200, suggestions.respond(body.id, body.answer));
        if (action === "forget") {
          if (body.all === true) suggestions.forgetAll(); else if (typeof body.key === "string") suggestions.forget(body.key); else throw new BadRequest(400, "Choose what to forget.");
          return send(response, 200, suggestions.status());
        }
        throw new BadRequest(["observe", "respond", "forget"].includes(action) ? 400 : 404, ["observe", "respond", "forget"].includes(action) ? "Check the request and try again." : "Unknown habit action.");
      }
      if (path === "/api/settings/export" && method === "GET") return send(response, 200, exportSettings(store));
      if (path === "/api/settings/import" && method === "POST") {
        const body = await readBody(request, 100_000);
        try { return send(response, 200, importSettings(store, body)); } catch (error) { throw new BadRequest(400, error.message); }
      }
      if (path === "/api/plugins" && method === "GET") return send(response, 200, { plugins: pluginView(connections?.status() ?? [], store.setting("macPluginNotifications", {})) });
      if (path === "/api/connect-offers" && method === "GET") return send(response, 200, offerDesk.list("mac"));
      const offerAnswer = /^\/api\/connect-offers\/([a-f0-9-]{36})\/answer$/.exec(path);
      if (offerAnswer && method === "POST") {
        const { answer } = await readBody(request, 256);
        if (answer !== "yes" && answer !== "no") throw new BadRequest(400, "Choose Yes or Not now.");
        const result = offerDesk.answer("mac", offerAnswer[1], answer);
        if (!result) throw new BadRequest(404, "That question was replaced. Reload this page.");
        return send(response, 200, result);
      }
      if (path === "/api/plugins/notifications" && method === "POST") {
        const body = await readBody(request, 512);
        const next = withNotify(store.setting("macPluginNotifications", {}), body.id, body.notify);
        if (!next) throw new BadRequest(400, "Choose a plugin and turn notifications on or off.");
        store.saveSetting("macPluginNotifications", next);
        return send(response, 200, { id: body.id, notify: body.notify });
      }
      if (path === "/api/power") {
        if (!stayAwake) throw new BadRequest(503, "The lid-closed setting is unavailable.");
        if (method === "GET") return send(response, 200, await stayAwake.refresh());
        if (method === "POST") {
          const body = await readBody(request, 128);
          if (typeof body.enabled !== "boolean" || !Number.isInteger(body.threshold)) throw new BadRequest(400, "Choose a battery level from 10 to 90.");
          return send(response, 200, stayAwake.save(body));
        }
      }
      if (path === "/api/power/restore" && method === "POST") {
        if (!stayAwake) throw new BadRequest(503, "The lid-closed setting is unavailable.");
        await readBody(request, 128);
        try { return send(response, 200, await stayAwake.restore()); }
        catch (error) { throw new BadRequest(400, error.message); }
      }
      if (path === "/api/local-model" && method === "GET") {
        if (!localModels) throw new BadRequest(503, "Local models are unavailable.");
        return send(response, 200, await localModels.status());
      }
      if (path === "/api/local-model/install" && method === "POST") {
        if (!localModels) throw new BadRequest(503, "Local models are unavailable.");
        await readBody(request, 64);
        try { return send(response, 200, await localModels.install()); }
        catch (error) { throw error?.code && error.name === "LocalModelError" ? new BadRequest(error.code === "busy" ? 409 : 400, error.message) : error; }
      }
      if (path === "/api/relay" && method === "GET") {
        if (!relay) throw new BadRequest(503, "Phone pairing is unavailable.");
        return send(response, 200, relay.pairing.status());
      }
      if (path === "/api/relay/pair" && method === "POST") {
        if (!relay) throw new BadRequest(503, "Phone pairing is unavailable.");
        const body = await readBody(request, 1024);
        try { return send(response, 200, await relay.pairing.begin(String(body.relayUrl ?? "").replace(/\/$/, ""))); }
        catch (error) { throw new BadRequest(400, error instanceof TypeError || error instanceof RangeError ? error.message : "Could not start pairing."); }
      }
      if (path === "/api/relay/unpair" && method === "POST") {
        if (!relay) throw new BadRequest(503, "Phone pairing is unavailable.");
        await readBody(request, 64);
        if (relay.unpair) await relay.unpair();
        else {
          relay.reset?.();
          await relay.pairing.unpair();
        }
        return send(response, 200, relay.pairing.status());
      }
      if (path === "/api/link" && method === "GET") {
        if (!link) throw new BadRequest(503, "Phone pairing is unavailable.");
        return send(response, 200, await link.status());
      }
      if (path === "/api/link/pair" && method === "POST") {
        if (!link) throw new BadRequest(503, "Phone pairing is unavailable.");
        const { signalUrl } = await readBody(request, 1024);
        try { return send(response, 200, await link.begin(typeof signalUrl === "string" ? signalUrl : undefined)); }
        catch (error) { throw new BadRequest(400, error instanceof TypeError || error instanceof RangeError ? error.message : "Could not start pairing."); }
      }
      if (path === "/api/link/unpair" && method === "POST") {
        if (!link) throw new BadRequest(503, "Phone pairing is unavailable.");
        await readBody(request, 64);
        try { await link.unpair(); }
        catch { throw new BadRequest(500, "Could not remove the pairing. The phone is still paired. Try again."); }
        return send(response, 200, await link.status());
      }
      if (path === "/api/safety" && method === "GET") return send(response, 200, { stopped: safety?.kill?.state() ?? null });
      if ((path === "/api/safety/stop" || path === "/api/safety/resume") && method === "POST") {
        if (!safety?.kill) throw new BadRequest(503, "The stop switch is unavailable.");
        await readBody(request, 64);
        const stop = path.endsWith("/stop");
        if (stop) safety.kill.engage("Stopped by the owner"); else safety.kill.release();
        safety.audit?.append({ actor: "owner", action: stop ? "stop_all" : "resume", detail: {} });
        return send(response, 200, { stopped: safety.kill.state() });
      }
      if (path === "/api/models" && method === "GET") {
        if (!cloud) throw new BadRequest(503, "Model providers are unavailable.");
        return send(response, 200, await cloud.status());
      }
      if (path.startsWith("/api/models/") && method === "POST") {
        if (!cloud) throw new BadRequest(503, "Model providers are unavailable.");
        const action = path.slice("/api/models/".length);
        const body = await readBody(request, 4096);
        const fail = error => { throw error?.code && !(error instanceof BadRequest) ? new BadRequest(400, error.message) : error; };
        try {
          if (action === "configure") return send(response, 200, await cloud.configure(body));
          if (["approve", "revoke", "remove"].includes(action) && typeof body.id === "string") {
            return send(response, 200, action === "approve" ? await cloud.approve(body.id) : { done: await cloud[action](body.id) });
          }
        } catch (error) { fail(error); }
        throw new BadRequest(404, "Unknown model action.");
      }
      if (path === "/api/tasks" && method === "POST") {
        const body = await readBody(request, 1_600_000);
        if (body.mode === githubIssueBranchMode) {
          const pin = githubIssueBranchPin(body);
          if (!pin || Object.keys(body).length !== 7 || body.runner !== "local" || body.grant !== true ||
              typeof body.requestId !== "string" || !commandRequestId.test(body.requestId)) {
            throw new BadRequest(400, "Review and approve the exact local GitHub branch change.");
          }
          const prior = store.githubIssueBranchReceipt(body.requestId, pin);
          if (prior) return send(response, 200, prior);
          if (!githubIssueBranch) throw new GitHubIssueBranchError("github_issue_branch_scope");
          const target = githubIssueBranch.prepare(pin);
          const title = `Prepare local branch for issue #${target.plan.issue.number}`;
          const receipt = store.enqueue({ source: "direct", title, key: `${githubIssueBranchMode}:${body.requestId}`,
            input: { mode: githubIssueBranchMode, runner: "local", prompt: title, githubIssueBranch: target },
            grant: { kind: githubIssueBranchMode, scope: githubIssueBranchScope(target) } });
          if (!receipt) throw new BadRequest(409, "That approval or request already belongs to another task. Check its receipt before reviewing a new change.");
          githubIssueBranch.consume(pin.approvalId);
          return send(response, receipt.created ? 201 : 200, receipt);
        }
        if (body.mode === "external-action" && [driveTextUploadOperation, githubPrMergeOperation, githubDraftReleaseOperation,
          githubRepositoryDescriptionOperation, driveFileShareOperation].includes(body.action?.operation) &&
            (Object.keys(body).length !== 5 || body.runner !== "local" || !exactExternalApproval(body) || !commandRequestId.test(body.requestId))) {
          throw new BadRequest(400, "Approve the exact reviewed action before submitting it.");
        }
        if (body.mode === externalActionBatchMode) {
          const { digest, requestId } = body;
          if (Object.keys(body).length !== 5 || body.runner !== "local" || body.grant !== true ||
              typeof requestId !== "string" || !commandRequestId.test(requestId) || typeof digest !== "string" || !sha256Pattern.test(digest)) {
            throw new BadRequest(400, "Approve the exact Slack batch before sending it.");
          }
          const received = store.batchReceipt(requestId, digest);
          if (received) return send(response, 200, received);
          const saved = batchReviews.get(requestId);
          if (!saved || saved.expires <= Date.now() || saved.digest !== digest || !batchWritersCurrent(actions, saved.entry.input.batch)) {
            throw new BadRequest(409, "The review expired or a Slack connection changed. Review the batch again.");
          }
          const task = store.enqueue({ ...saved.entry, input: { ...saved.entry.input, reviewDigest: digest }, key: `${externalActionBatchMode}:${requestId}` });
          if (!task) throw new BadRequest(409, "A Slack message in this batch already has an approved task. Check its receipt first.");
          batchReviews.delete(requestId);
          return send(response, task.created ? 201 : 200, task);
        }
        const githubPin = body.mode === "external-action" && exactExternalApproval(body) && githubPublicationPin(body.action);
        const existing = githubPin && store.githubPublicationReceipt(body.requestId, githubPin);
        if (existing) return send(response, 200, existing);
        const reviewedPin = body.mode === "external-action" && exactExternalApproval(body) &&
          (githubIssueApprovalPin(body.action) ?? driveRevisionApprovalPin(body.action) ?? driveTextUploadApprovalPin(body.action) ?? driveFileShareApprovalPin(body.action) ??
            githubDraftPrPin(body.action) ?? githubPrMergePin(body.action) ?? githubDraftReleasePin(body.action) ?? githubRepositoryDescriptionPin(body.action));
        const previousAction = reviewedPin && store.reviewedActionReceipt(body.requestId, reviewedPin);
        if (previousAction) return send(response, 200, previousAction);
        const task = store.enqueue(await directTask(body, store, dataDir, calendar, connections, actions, calendarMcp, cloud, agents, sourceReads));
        if (!task) throw new BadRequest(409, githubPin ? "This branch already has an approved publication. Review its existing task."
          : reviewedPin ? "An existing task conflicts with this approval. Review the earlier task and its approved destination."
            : body.gmailReplySourceTaskId !== undefined ? "Refresh the current Gmail read and review this exact reply before trying again."
            : "That request ID was already approved with different content. Review the original task.");
        return send(response, task.created ? 201 : 200, task);
      }
      if (path === "/api/access" && method === "GET") {
        return send(response, 200, { inventory: await inventory?.(), profile: store.setting("profile", {}), grants: store.grants() });
      }
      if (path === "/api/inventory/refresh" && method === "POST") {
        return send(response, 200, { inventory: await inventory?.({ refresh: true }), profile: store.setting("profile", {}), grants: store.grants() });
      }
      if (path === "/api/profile" && method === "POST") {
        const profile = validateProfile(await readBody(request, 80_000));
        if (!profile) throw new BadRequest(400, "Each profile field supports up to 2,000 characters.");
        return send(response, 200, { profile: store.saveSetting("profile", profile) });
      }
      if (path === "/api/projects") {
        if (method === "GET") return send(response, 200, { projects: store.projects.list({ includeArchived: true }) });
        if (method === "POST") {
          const project = store.projects.create(await readBody(request, 32_000));
          return project ? send(response, 201, project) : send(response, 400, { error: "Choose valid fields and a unique project name." });
        }
      }
      const projectRoute = /^\/api\/projects\/([a-f0-9-]{36})(?:\/(archive|export|restore))?$/.exec(path);
      if (projectRoute) {
        const [, id, action] = projectRoute;
        if (method === "GET" && (!action || action === "export")) {
          const revision = url.searchParams.get("revision");
          const project = action === "export" ? store.projects.exportData(id) : store.projects.get(id, revision === null ? undefined : Number(revision));
          const attachment = action === "export" ? { "Content-Disposition": 'attachment; filename="personal-agent-project.json"' } : {};
          return project ? send(response, 200, project, attachment) : send(response, 404, { error: "This project profile is unavailable." });
        }
        if (method === "POST" && action !== "export") {
          const body = await readBody(request, 32_000);
          const updated = action === "archive" ? store.projects.archive(id, body)
            : action === "restore" ? store.projects.restore(id, body) : store.projects.update(id, body);
          return updated ? send(response, 200, updated) : send(response, 409, { error: "Reload the current project revision before saving valid changes." });
        }
      }
      if (path === "/api/engagement/digest" && method === "GET") {
        const project = url.searchParams.get("projectId");
        const projectId = project === "shared" ? null : project ?? undefined;
        if (typeof projectId === "string" && !store.projects.get(projectId)) return send(response, 404, { error: "This project profile is unavailable." });
        const digest = store.engagement.digest({ projectId, source: url.searchParams.get("source") ?? undefined, days: Number(url.searchParams.get("days") ?? 1) });
        return digest ? send(response, 200, digest) : send(response, 400, { error: "Choose a digest covering 1 to 31 days." });
      }
      if (path === "/api/engagement/morning-brief") {
        const selected = url.searchParams.get("projectId");
        const projectId = selected === "shared" ? null : selected;
        if (!selected || (projectId && !store.projects.get(projectId))) {
          return send(response, 404, { error: "Choose a project or tasks with no project assigned." });
        }
        const timeZone = url.searchParams.get("timeZone") ?? undefined;
        const linked = connections?.status() ?? [];
        const mcpRead = calendarMcp?.status();
        const scoped = { projectId, timeZone, connections: mcpRead?.status === "connected"
          ? [...linked, { id: "calendar", readSource: "mcp", state: "connected", bindingId: mcpRead.bindingId }] : linked };
        if (method === "GET") {
          const brief = store.engagement.morningBrief(scoped);
          return brief ? send(response, 200, brief) : send(response, 400, { error: "Choose a valid time zone." });
        }
        if (method === "POST") {
          const { id, action, until } = await readBody(request, 4096);
          const choice = store.engagement.updateMorningFollowUp(id, { ...scoped, action, until });
          return choice ? send(response, 200, choice) : send(response, 409, { error: "Refresh the brief before changing this follow-up." });
        }
      }
      if (path === "/api/engagement/suggestions") {
        if (method === "GET") return send(response, 200, { suggestions: store.engagement.suggestions() });
        if (method === "POST") {
          const { id, action, until } = await readBody(request, 4096);
          const choice = store.engagement.updateSuggestion(id, { action, until });
          return choice ? send(response, 200, choice) : send(response, 409, { error: "Refresh suggestions before making this change." });
        }
      }
      if (path === "/api/mobile/devices" && method === "GET") {
        return send(response, 200, { devices: store.mobile.devices() });
      }
      if (path === "/api/mobile/android-notes" && method === "POST") {
        const body = await readBody(request, 18_000);
        if (ownerSession && activeOwnerAccess(request) !== currentOwner) throw new BadRequest(401, "Open the private dashboard first.");
        const receipt = store.androidNotes.start(body);
        return send(response, receipt.created ? 201 : 200, receipt);
      }
      if (path === "/api/mobile/pairing" && method === "POST") return send(response, 201, store.mobile.createPairing());
      const slackHandoff = slackReplyHandoffRoutes.exec(path);
      if (slackHandoff) {
        const [, requestId, operation] = slackHandoff;
        if (requestId && !commandRequestId.test(requestId)) throw new BadRequest(404, "This Slack reply review is unavailable.");
        if (method === "GET" && !operation) {
          return send(response, 200, requestId ? store.mobile.slackReplyHandoff(undefined, requestId, slackHandoffWriter) :
            { items: store.mobile.slackReplyHandoffs(undefined, slackHandoffWriter) });
        }
        if (method === "POST" && !requestId) {
          const body = await readBody(request, 16_384);
          const { deviceId, requestId, action: proposal } = body;
          if (Object.keys(body).length !== 3 || typeof deviceId !== "string" || !commandRequestId.test(deviceId) ||
              typeof requestId !== "string" || !commandRequestId.test(requestId) ||
              proposal?.operation !== "slack.reply" || Object.keys(proposal).length !== slackReplyHandoffFields.length ||
              !slackReplyHandoffFields.every(field => Object.hasOwn(proposal, field))) {
            throw new BadRequest(400, "Choose a phone and enter the exact Slack sender, parent link and reply text.");
          }
          if (!actions || !store.mobile.hasActionAccess(deviceId, proposal.bindingId, "slack.reply")) {
            throw new BadRequest(403, "Allow Slack replies for this phone and account on your Mac first.");
          }
          const { action, grant, preview } = actions.prepare(proposal);
          const { channelId, threadTs, workspaceLabel, userId } = action;
          const threadLink = `https://${workspaceLabel}/archives/${channelId}/p${threadTs.replace(".", "")}`;
          if (userId !== proposal.userId || (proposal.threadLink !== threadLink && proposal.threadLink !== threadLink + "/")) {
            throw new BadRequest(409, "The Slack sender or parent link changed. Review the exact reply again.");
          }
          const review = { ...preview, slackThread: { threadLink, workspaceLabel, userId, channelId, threadTs } };
          const { view, created } = store.mobile.stageSlackReplyHandoff(deviceId, requestId, { action, grant, review }, slackHandoffWriter);
          return send(response, created ? 201 : 200, view);
        }
        if (method === "POST" && operation === "approve") {
          const body = await readBody(request, 1024);
          if (Object.keys(body).length !== 1 || typeof body.digest !== "string" || !sha256Pattern.test(body.digest)) {
            throw new BadRequest(400, "Choose the exact Slack reply review.");
          }
          const receipt = store.mobile.slackReplyHandoffReceipt(undefined, requestId, body.digest, slackHandoffWriter, true);
          return send(response, receipt.created ? 201 : 200, receipt);
        }
        if (method === "POST" && operation === "cancel") {
          if (Object.keys(await readBody(request, 1024)).length) throw new BadRequest(400, "Choose one Slack reply review to cancel.");
          return send(response, 200, store.mobile.cancelSlackReplyHandoff(requestId));
        }
      }
      if (path === "/api/mobile/slack-reads") {
        if (method === "GET") return send(response, 200, { grants: store.mobile.slackReadAccess(), workspaces: connections?.slackReadWorkspaces?.() ?? [] });
        if (method === "POST") {
          const body = await readBody(request, 1024);
          const { deviceId, bindingId, allowed } = body;
          if (Object.keys(body).length !== 3 || typeof deviceId !== "string" || typeof bindingId !== "string" || typeof allowed !== "boolean") {
            throw new BadRequest(400, "Choose one paired phone and Slack workspace read setting.");
          }
          if ((allowed && connections?.slackReadBindingCurrent?.(bindingId) !== true) || !store.mobile.setSlackReadAccess(deviceId, bindingId, allowed)) {
            throw new BadRequest(409, "Select an active paired phone and a current Slack workspace read link.");
          }
          return send(response, 200, { changed: true });
        }
      }
      if (path === "/api/mobile/action-access") {
        if (method === "GET") return send(response, 200, { grants: store.mobile.actionAccess(), destinations: actions?.destinations() ?? [],
          slackExactReplies: store.mobile.exactSlackReplies(),
          calendar: actions?.calendarStatus?.(), gmail: actions?.gmailStatus?.(), drive: actions?.driveStatus?.(),
          driveText: actions?.driveRevisionStatus?.(), driveShare: actions?.driveShareStatus?.(), githubRelease: actions?.githubReleaseMobileStatus?.() });
        if (method === "POST") {
          const { deviceId, bindingId, allowed, operation = "slack.reply" } = await readBody(request, 1024);
          if ((allowed === true && !mobileActionAvailable(actions, bindingId, operation)) ||
              !store.mobile.setActionAccess(deviceId, bindingId, allowed, operation)) {
            throw new BadRequest(409, "Select an active paired phone and a linked account with the requested action.");
          }
          return send(response, 200, { changed: true });
        }
      }
      if (path === "/api/mobile/slack-exact-replies" && method === "POST") {
        const body = await readBody(request, 1024);
        const { deviceId, bindingId, allowed } = body;
        if (Object.keys(body).length !== 3 || (allowed === true && !mobileActionAvailable(actions, bindingId, "slack.reply")) ||
            !store.mobile.setExactSlackReply(deviceId, bindingId, allowed)) {
          throw new BadRequest(409, "Select an active paired phone and its current Slack thread reply access.");
        }
        return send(response, 200, { changed: true });
      }
      const device = /^\/api\/mobile\/devices\/([a-f0-9-]{36})\/revoke$/.exec(path);
      if (device && method === "POST") {
        const changed = store.mobile.revoke(device[1]);
        return changed ? send(response, 200, { changed }) : send(response, 404, { error: "No active paired phone matched." });
      }
      if (path === "/api/mobile/routines") {
        if (method === "GET") return send(response, 200, { grants: store.mobileRoutines.grants() });
        if (method === "POST") {
          const grant = store.mobileRoutines.grant(await readBody(request, 4096));
          return grant ? send(response, 201, grant) : send(response, 409, { error: "Review the current workflow revision and paired phone." });
        }
      }
      const routine = /^\/api\/mobile\/routines\/([a-f0-9-]{36})\/revoke$/.exec(path);
      if (routine && method === "POST") {
        const changed = store.mobileRoutines.revoke(routine[1]);
        return changed ? send(response, 200, { changed }) : send(response, 404, { error: "No active phone routine matched." });
      }
      if (path === "/api/learning" && method === "GET") return send(response, 200, store.learning.get());
      if (path === "/api/learning/export" && method === "GET") {
        return send(response, 200, store.learning.exportData(), { "Content-Disposition": 'attachment; filename="personal-agent-memory.json"' });
      }
      if (path.startsWith("/api/learning/") && method === "POST") {
        const action = path.slice("/api/learning/".length);
        if (!["settings", "review", "edit", "undo", "forget", "replay", "schedule"].includes(action)) return send(response, 404, { error: "Not found." });
        const input = await readBody(request, 24_000);
        const learning = store.learning;
        const result = ["edit", "undo", "forget", "replay"].includes(action) ? learning[action](input.id, input) : learning[action](input);
        return result ? send(response, 200, result) : send(response, 409, { error: "This change needs a valid entry or approval for the current workflow revision." });
      }

      const match = /^\/api\/tasks\/([a-f0-9-]{36})(?:\/(cancel|retry|resume|pause|revoke|steer|feedback|brief|brief-check|provider-approval|check-branch|check-description|acknowledge-description|check-drive-share|acknowledge-drive-share|branch-publication-review|draft-pull-request-review|github-checks|github-issue-branch-review|gmail-reply-access(?:\/revoke)?|mobile-file-share|agent-step|file))?$/.exec(path);
      if (!match) return send(response, 404, { error: "Not found." });
      const [, id, action] = match;
      if (method === "POST" && action === "mobile-file-share") {
        const body = await readBody(request, 1024);
        const { deviceId, sha256, allowed } = body;
        if (Object.keys(body).length !== 3 || typeof deviceId !== "string" || !commandRequestId.test(deviceId) ||
            typeof sha256 !== "string" || !sha256Pattern.test(sha256) || typeof allowed !== "boolean") {
          throw new BadRequest(400, "Select an exact file and paired phone to change sharing.");
        }
        if (!store.mobileFiles.set(id, { deviceId, sha256, allowed })) {
          throw new BadRequest(409, "The file, device, or share changed. Refresh the task to see what is current.");
        }
        return send(response, 200, { changed: true });
      }
      if (method === "POST" && action === "github-issue-branch-review") {
        if (!githubIssueBranch) throw new GitHubIssueBranchError("github_issue_branch_scope");
        return send(response, 200, githubIssueBranch.review(id, await readBody(request, 300_000)));
      }
      if (method === "POST" && action === "branch-publication-review") {
        const body = await readBody(request, 1024);
        if (Object.keys(body).length !== 1 || body.review !== true) throw new BadRequest(400, "Review publication from the verified local branch task.");
        const source = githubIssueBranch?.publicationSource(id);
        if (!source || !actions?.githubReview) throw new GitHubPublicationError("A checked local branch and its source issue approval must still be current.");
        const { reviewRequest, provenance, localReviewSha256 } = source;
        return send(response, 200, await actions.githubReview({ reviewRequest, branch: reviewRequest.head }, { provenance, localReviewSha256 }));
      }
      if (method === "POST" && action === "github-checks") {
        const body = await readBody(request, 1024);
        if (Object.keys(body).length !== 2 || body.grant !== true || typeof body.requestId !== "string" || !commandRequestId.test(body.requestId)) {
          throw new BadRequest(400, "Approve the GitHub checks read for this exact pull request and commit.");
        }
        const existing = store.githubChecksReceipt(body.requestId, id);
        if (existing) return send(response, 200, existing);
        if (!githubChecks) throw new GitHubPrChecksError("github_checks_setup");
        const target = githubChecks.prepare(id);
        const title = "Check the approved GitHub commit";
        const done = store.enqueue({ source: "direct", title, key: `${githubPrChecksMode}:${body.requestId}`,
          input: { mode: githubPrChecksMode, runner: "local", prompt: title, githubChecks: target },
          grant: { kind: githubPrChecksMode, scope: githubPrChecksScope(target) } });
        if (!done) throw new BadRequest(409, "The request ID belongs to a different GitHub scope. Start a new read.");
        return send(response, done.created ? 201 : 200, done);
      }
      if (method === "POST" && action === "gmail-reply-access") {
        const body = await readBody(request, 2048);
        const { deviceId, threadId, to, subject } = body;
        if (body.grant !== true || Object.keys(body).length !== 5 || ![deviceId, threadId, to, subject].every(value => typeof value === "string")) {
          throw new BadRequest(400, "Approve the exact paired phone, Gmail thread, recipient and outgoing subject.");
        }
        const target = store.gmailReplyGrant(id, { deviceId, threadId, to, subject });
        if (!target) throw new BadRequest(409, "Choose an active paired phone and an exact thread in a current same-account Gmail read.");
        return send(response, 201, gmailPhoneGrantView(target));
      }
      if (method === "POST" && action === "gmail-reply-access/revoke") {
        const body = await readBody(request, 1024);
        if (Object.keys(body).length !== 1 || !store.gmailReplyRevoke(id, body.id)) throw new BadRequest(404, "Gmail reply access is no longer available.");
        return send(response, 200, { changed: true });
      }
      if (method === "POST" && action === "draft-pull-request-review") {
        if (!actions?.reviewGithubDraftPr) throw new GitHubPrError("github_pr_setup");
        return send(response, 200, await actions.reviewGithubDraftPr(id, await readBody(request, 1024), AbortSignal.timeout(35_000)));
      }
      if (method === "POST" && action === "check-branch") {
        const task = store.detail(id);
        if (task?.action?.operation !== githubPublicationOperation || !actions?.githubReconcile) return send(response, 404, { error: "No GitHub branch task." });
        const scope = externalActionScope(task.action);
        const authorize = () => store.externalReconciliationCurrent(id, scope);
        if (!authorize()) throw new BadRequest(409, "This GitHub branch no longer needs a readback, or its grant was revoked.");
        const { status, result } = await actions.githubReconcile(task.action, { authorize, signal: AbortSignal.timeout(20_000) });
        if (!authorize() || (result && !store.finishExternalReconciliation(id, scope, result))) throw new BadRequest(409, "The branch task changed. Refresh its receipt.");
        return send(response, 200, { status });
      }
      if (method === "POST" && action === "check-description") {
        if (Object.keys(await readBody(request, 1024)).length) throw new BadRequest(400, "Check the approved description from this task.");
        const task = store.detail(id);
        const operation = githubRepositoryDescriptionOperation;
        if (task?.action?.operation !== operation || !actions?.reconcileGitHubDescription) return send(response, 404, { error: "No GitHub description task." });
        const scope = externalActionScope(task.action);
        const authorize = () => store.externalReconciliationCurrent(id, scope, operation);
        if (!authorize()) throw new BadRequest(409, "This GitHub description no longer needs a readback, or its grant was revoked.");
        const { status, result } = await actions.reconcileGitHubDescription(task.action, { authorize, signal: AbortSignal.timeout(35_000) });
        if (!authorize() || (result && !store.finishExternalReconciliation(id, scope, result, operation))) {
          throw new BadRequest(409, "The description task changed. Refresh its receipt.");
        }
        return send(response, 200, { status });
      }
      if (method === "POST" && action === "acknowledge-description") {
        const body = await readBody(request, 1024);
        if (Object.keys(body).length !== 1 || body.acceptUnconfirmed !== true) throw new BadRequest(400, "Confirm that you checked the GitHub repository and accept that the earlier update is unconfirmed.");
        if (!store.acknowledgeUnconfirmedAction(id, githubRepositoryDescriptionOperation)) throw new BadRequest(409, "This description task is active or its reservation has already changed. Refresh the receipt.");
        return send(response, 200, { changed: true });
      }
      if (method === "POST" && action === "check-drive-share") {
        if (Object.keys(await readBody(request, 1024)).length) throw new BadRequest(400, "Check the approved file and address from this task.");
        const task = store.detail(id);
        const operation = driveFileShareOperation;
        if (task?.action?.operation !== operation || !actions?.reconcileDriveShare) return send(response, 404, { error: "No Drive sharing task." });
        const scope = externalActionScope(task.action);
        const authorize = () => store.externalReconciliationCurrent(id, scope, operation);
        if (!authorize()) throw new BadRequest(409, "This Drive share no longer needs a readback, or its grant was revoked.");
        const { status, result } = await actions.reconcileDriveShare(task.action, { authorize, signal: AbortSignal.timeout(55_000) });
        if (!authorize() || (result && !store.finishExternalReconciliation(id, scope, result, operation))) {
          throw new BadRequest(409, "The Drive share task changed. Refresh its receipt.");
        }
        return send(response, 200, { status });
      }
      if (method === "POST" && action === "acknowledge-drive-share") {
        const body = await readBody(request, 1024);
        if (Object.keys(body).length !== 1 || body.acceptUnconfirmed !== true) throw new BadRequest(400, "Confirm that you checked Manage access in Drive and accept that the earlier share is unconfirmed.");
        if (!store.acknowledgeUnconfirmedAction(id, driveFileShareOperation)) throw new BadRequest(409, "This Drive task is active or its reservation has already changed. Refresh the receipt.");
        return send(response, 200, { changed: true });
      }
      if (method === "GET" && !action) {
        const task = store.detail(id);
        if (!task) return send(response, 404, { error: "No task with that ID." });
        const { gmailReadBinding, ...view } = task;
        if (task.mode === externalActionBatchMode) Object.assign(view, externalActionBatchTask(task));
        if (view.action?.operation === "calendar.create") view.action = { operation: view.action.operation, ...calendarActionView(view.action) };
        if (view.action?.operation === driveLimitedFolderOperation) view.action = { operation: driveLimitedFolderOperation, ...driveFolderView(view.action) };
        if (view.action?.operation === driveBlobRevisionOperation) view.action = driveRevisionView(view.action);
        if (view.action?.operation === driveTextUploadOperation) view.action = driveTextUploadView(view.action);
        if (view.action?.operation === driveFileShareOperation) {
          view.action = driveFileShareView(view.action);
          if (store.unconfirmedDriveShare(id)) view.shareReviewPending = true;
        }
        if (view.action?.operation === githubPublicationOperation) view.action = githubPublicationView(view.action);
        if (view.action?.operation === githubDraftPrOperation) view.action = githubDraftPrView(view.action);
        if (view.action?.operation === githubPrMergeOperation) view.action = githubPrMergeView(view.action);
        if (view.action?.operation === githubDraftReleaseOperation) view.action = githubDraftReleaseView(view.action);
        if (view.action?.operation === githubRepositoryDescriptionOperation) view.action = githubRepositoryDescriptionView(view.action);
        const issueActionType = githubIssueActionType(view.action?.operation);
        if (issueActionType) view.action = issueActionType.view(view.action);
        if (view.action?.operation === "gmail.send" && view.action.attachments) {
          const { attachments, ...action } = view.action;
          view.action = { ...action, attachments: gmailAttachmentMetadata(attachments) ?? [] };
        }
        const gmailThreads = gmailReadBinding && task.state === "completed" && task.grant?.kind === "connection-read" && task.grant.revoked_at === null &&
          connections?.status().some(row => row.id === "gmail" && row.state === "connected" && row.bindingId === gmailReadBinding)
          ? task.result?.gmailThreads : null;
        const githubIssueBranchPublication = task.mode === githubIssueBranchMode && githubIssueBranch?.publicationSource(id)?.view;
        const mobileFileShare = store.mobileFiles.status(id);
        return send(response, 200, { ...view, result: publicResult(task.result), briefReview: briefReview(store, task),
          ...(mobileFileShare ? { mobileFileShare } : {}),
          ...(githubIssueBranchPublication ? { githubIssueBranchPublication } : {}),
          ...(gmailThreads?.length ? { gmailThreads } : {}),
          ...(gmailThreads?.length && store.gmailReplySource(id) ? { mobileGmailReplyEligible: true,
            mobileGmailReplies: store.gmailReplyAccess(id).map(gmailPhoneGrantView) } : {}),
          ...(task.reason === "provider_approval_required" ? { providerApproval: worker.providerApproval?.(id) ?? null } : {}) });
      }
      if (method === "POST" && action === "provider-approval") {
        const { reference, decision } = await readBody(request, 1024);
        return worker.chooseProviderApproval?.(id, reference, decision) ? send(response, 200, { ok: true }) :
          send(response, 409, { error: "This provider confirmation is no longer active. Refresh the task for its current status." });
      }
      if (method === "GET" && action === "brief") {
        const brief = store.brief(id);
        return brief ? send(response, 200, brief, { "Content-Disposition": 'attachment; filename="implementation.json"' })
          : send(response, 404, { error: "No brief available." });
      }
      if (method === "GET" && action === "file") {
        const file = store.detail(id)?.result?.artifacts?.find(item => item.name === url.searchParams.get("name"));
        if (!file) return send(response, 404, { error: "No file available." });
        const name = basename(file.name);
        return send(response, 200, Buffer.from(file.text), {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": /^[\x20-\x7e]+$/.test(name) ? 'attachment; filename="' + name + '"'
            : "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/'/g, "%27"),
        });
      }
      if (method === "POST" && action === "agent-step") {
        const decision = agentDecision(await readBody(request, 512));
        if (!decision) throw new BadRequest(400, "Approve or decline the step shown.");
        return store.decideAgentStep(id, decision.digest, decision.approve) ? send(response, 200, { ok: true })
          : send(response, 409, { error: "This step changed or expired. Refresh the task." });
      }
      if (method === "POST" && action === "brief-check") {
        const { check, verified } = await readBody(request, 1024);
        if (verified !== true || typeof check !== "string" || !/^(step-\d+|brief-verification)$/.test(check)) {
          throw new BadRequest(400, "Confirm a specific check from the approved brief.");
        }
        return store.confirmBriefCheck(id, check) ? send(response, 200, { ok: true }) :
          send(response, 409, { error: "This check is no longer available. Refresh the task to see its current requirements." });
      }
      if (method === "POST" && ["cancel", "retry", "resume", "pause", "revoke"].includes(action)) {
        const changed = action === "revoke" ? store.revoke(id) : store.transition(id, action);
        if (changed && ["cancel", "pause", "revoke"].includes(action)) worker.abort(id);
        return changed ? send(response, 200, { ok: true }) : send(response, 409, { error: "This task has changed. Refresh to see its state." });
      }
      if (method === "POST" && action === "steer") {
        const { prompt, allowExternal } = await readBody(request, 24_000);
        if (!textValue(prompt, 3000) || allowExternal !== true) throw new BadRequest(400, "Enter a message and explicitly approve sending it to the running Business task.");
        let sent = false;
        try { sent = await worker.steer(id, { prompt: prompt.trim(), allowExternal }); } catch { /* The worker may have finished. */ }
        return sent ? send(response, 200, { ok: true }) : send(response, 409, { error: "This task has no active Business turn to steer. Refresh and check its status." });
      }
      if (method === "POST" && action === "feedback") {
        const saved = store.learning.feedback(id, await readBody(request, 24_000));
        return saved ? send(response, 200, saved) : send(response, 400, { error: "Enter feedback for a finished task." });
      }
      return send(response, 404, { error: "Not found." });
    } catch (error) {
      if (isGitHubIssueActionError(error) || error instanceof GitHubPrError || error instanceof GitHubPrChecksError || error instanceof GitHubIssueBranchError ||
          error instanceof GitHubPrMergeError || error instanceof GitHubDraftReleaseError || error instanceof GitHubRepositoryDescriptionError ||
          error instanceof DriveBlobRevisionError || error instanceof DriveTextUploadError || error instanceof DriveFileShareError || error instanceof DriveMcpAccountError) {
        return send(response, 409, { error: error.message });
      }
      const expected = error instanceof BadRequest || error instanceof ConnectionError || error instanceof ExternalActionError || error instanceof MobileError || error instanceof AndroidNoteError ||
        error instanceof GitHubPublicationError;
      send(response, expected ? error.status : 500, {
        error: expected ? error.message : "The local agent could not complete that request.",
      });
    }
  });
  return server;
}
