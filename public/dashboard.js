import { createDrawer, drawerItems } from "/drawer.js";
import { renderMemory } from "/memory-view.js";
import { attachMentions, closeAgentSheet, closePluginSheet, pluginCapabilities, renderAgents, renderAgentTask, renderCatalog, renderOffers, renderPlugins } from "/plugins-view.js";
import { createThread, renderChips, renderThread } from "/conversation.js";
import { speakFinished } from "/completion-notice.js";
const byId = id => document.getElementById(id);
const taskIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ownerBrowser = location.protocol === "http:" && location.hostname === "127.0.0.1";
const nativeDashboard = location.protocol === "https:" && location.hostname === "127.0.0.1";
const ownerSessionKey = "personal-agent.owner-session.v1";
const ownerLockNoticeKey = "personal-agent.owner-lock-notice.v1";
const ownerTicketPrefix = "#owner-ticket=";
const selectedId = new URL(location.href).searchParams.get("task");
function takeOwnerTicketFragment() {
  if (!location.hash.startsWith(ownerTicketPrefix)) return null;
  const encoded = location.hash.slice(ownerTicketPrefix.length);
  history.replaceState(history.state, "", location.pathname + location.search + (taskIdPattern.test(selectedId) ? "#task-detail" : "#today"));
  return encoded;
}
let ownerTicketFragment = takeOwnerTicketFragment();
let ownerSession;
let ownerExpiryTimer;
let dashboardStarted = false;
let dashboardRetired = false;
const labels = {
  queued: "Queued", running: "Running", completed: "Completed",
  blocked: "Needs attention", failed: "Failed", cancelled: "Cancelled",
};
const blockerLabels = {
  paused: "Paused",
  usage_limit: "Usage limit",
  usage_unverified: "Usage unavailable",
  grant_revoked: "Access revoked",
  account_setup: "Business sign-in required",
  account_mismatch: "Business account needs attention",
  consent_required: "Consent required",
  scope_required: "Access required",
  model_output_invalid: "Replacement needs revision",
  workflow_unavailable: "Workflow unavailable",
  outcome_unknown: "Outcome needs review",
  action_outcome_unknown: "Provider outcome needs review",
  move_outcome_unknown: "File move needs review",
  outcome_unverified: "Checking the saved Business turn",
  sources_unavailable: "Sources unavailable",
  calendar_setup: "Calendar sign-in required",
  calendar_reconnect: "Calendar reconnection required",
  calendar_mcp_read_reconnect: "Calendar MCP read reconnection required",
  google_reconnect: "Google reconnection required",
  provider_approval_required: "Provider confirmation needed",
  provider_approval_expired: "Provider confirmation expired",
  gmail_mcp_denied: "Gmail send declined",
  gmail_mcp_policy: "Gmail blocked this send",
  calendar_mcp_denied: "Calendar event declined",
  calendar_mcp_policy: "Calendar blocked this event",
  calendar_mcp_reconnect: "Calendar write reconnection required",
  drive_folder_confirmation_required: "Drive confirmation needed",
  drive_folder_denied: "Drive folder creation declined",
  drive_upload_denied: "Drive text upload declined",
  drive_upload_policy: "Google blocked this Drive text upload",
  drive_upload_stale: "Drive folder needs a new review",
  drive_share_unconfirmed: "Drive viewer access unconfirmed",
  drive_mcp_reconnect: "Drive write reconnection required",
  github_pr_drift: "GitHub branches need review",
  github_pr_setup: "GitHub draft pull request setup required",
  github_checks_setup: "GitHub Checks setup required",
  github_checks_changed: "GitHub pull request or commit changed",
  github_description_unconfirmed: "Description update unconfirmed",
  calendar_scope: "Calendar scope needs attention",
  connection_setup: "Connection setup required",
  connection_changed: "Connection changed",
  brief_review_required: "Brief review needed",
  agent_approval: "Your approval needed",
  agent_failed: "The agent did not finish",
  agent_step_unknown: "Check with the agent",
  android_note_waiting: "Waiting for the selected Android",
};
const runnerLabels = { business: "ChatGPT Business", ollama: "Ollama · offline", cloud: "Free or own key · left this Mac", local: "Local typed action" };
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const scheduleCadence = schedule => schedule.weekday == null ? "Daily" : `Every ${weekdays[schedule.weekday]}`;
const sourceLabel = source => source === "reelmind" ? "ReelMind" : "Direct request";
const stateLabel = task => blockerLabels[task.reason] ?? labels[task.state] ?? task.state;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const profileFields = {
  priorities: "profile-priorities", preferences: "profile-preferences", workspaces: "profile-workspaces",
  trustedSources: "profile-trustedSources", context: "profile-context-note",
};
const projectVoices = { emailVoice: "Email", slackVoice: "Slack", projectUpdateVoice: "Project update" };

let dashboardRefresh;
let taskSnapshot = "";
let listSnapshot = "";
let outcomesSnapshot = "";
let selected = null;
let googleMcpViewGeneration = 0;
let googleMcpTaskTimer;
let previousStateLabel = "";
let profileChanged = false;
let reviewSettingsChanged = false;
let preferredRunner = "business";
let tasksView;
let accessView;
let learningView;
let projects = [];
let calendarView;
let calendarSources = [];
let calendarSource = "rest";
let calendarRequest = 0;
let calendarChecking = false;
let connectionRows = [];
let macPluginNotify = {};
let macPlugins = [];
let connectionLoading;
let connectionReload;
let connectionSignature = "";
let modelsView = null;
let githubBranchReview;
let githubBranchRevision = 0;
let githubBranchStatusRequest = 0;
let githubBranchStatus;
let githubBranchReviewBusy = false;
let githubIssueWriter;
let githubIssueReview;
let githubIssueRevision = 0;
let githubIssueWriterRequest = 0;
let githubIssueReviewBusy = false;
let githubPullCommentReview;
let githubPullCommentRevision = 0;
let githubPullCommentReviewBusy = false;
let githubMergeWriter;
let githubMergeReview;
let githubMergeRevision = 0;
let githubMergeStatusRequest = 0;
let githubMergeBusy = false;
let githubIssueLabelReview;
let githubIssueLabelRevision = 0;
let githubIssueLabelReviewBusy = false;
let githubIssueReceiptRevision = 0;
let verifiedGitHubIssueKey;
let githubIssueBranchSource;
let githubIssueBranchReview;
let githubIssueBranchRevision = 0;
let githubIssueBranchBusy = false;
let githubIssuePublicationPanel;
let githubDraftPrPanel;
let githubPrChecksPanel;
const slackBatchMode = "external-action-batch";
const slackBatchDrafts = [];
const slackBatchLimit = 5;
let slackBatchEditing = null;
let slackBatchReview;
let slackBatchBusy = false;
let slackBatchRevision = 0;
let mobileGmailReplyFingerprint = "";
let mobileGmailReplyBusy = false;
let gmailMcpReplyDraft;
let gmailMcpReplyPoll;
let gmailMcpReplyTimer;
const gmailThreadPattern = /^[A-Za-z0-9_-]{1,100}$/;
const gmailReplyAddress = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/u;
const gmailMcpReplyUnavailable = "This Gmail reply target is unavailable. Open a fresh Gmail read or enter a reply thread ID.";
let driveFolderWriter;
let driveFolderRequest = 0;
const driveFolderOperation = "drive.folder.createLimited";
let driveTextWriter;
let driveTextStatusRequest = 0;
let driveTextReview;
let driveTextReviewRevision = 0;
let driveTextReviewBusy = false;
const driveTextOperation = "drive.blob.replaceText";
const driveTextUploadMode = "drive-text-upload";
const driveTextUploadOperation = "drive.blob.createText";
let driveTextUploadReview;
let driveTextUploadRevision = 0;
let driveTextUploadReviewBusy = false;

// The side drawer (a fixed sidebar on wide windows) chooses the page by its URL hash.
const drawerTargets = { "new-command": "#today", tasks: "#tasks", inbox: "#today-suggestions", plugins: "#plugins", settings: "#memory-access" };
const drawer = createDrawer({ root: document.getElementById("drawer"),
  items: drawerItems.map(item => ({ ...item, href: drawerTargets[item.id] })),
  onNavigate: id => {
    if (location.hash !== drawerTargets[id]) location.hash = drawerTargets[id];
    // Show the page now, not on the later hashchange, so focus can land in it.
    currentSection();
    if (id === "new-command") {
      thread.clearFinished();
      document.getElementById("quick-ask-text").focus();
    }
    // A Terminal sign-in may have changed what is linked since the page loaded.
    if (id === "plugins") void refreshConnections();
  } });

const ownerSessionCurrent = session => typeof session?.token === "string" && /^[a-f0-9]{64}$/.test(session.token) &&
  Number.isSafeInteger(session.expiresAt) && session.expiresAt > Date.now();
const unlockNeeded = "This browser session is locked. Generate a new ticket on this Mac.";

function setDashboardVisible(visible) {
  const dashboard = byId("dashboard-layout");
  dashboard.hidden = !visible;
  dashboard.inert = !visible;
  byId("dashboard-skip").hidden = !visible;
  byId("dashboard-connection").hidden = !visible;
  byId("menu-button").hidden = !visible;
  if (!visible) drawer.close();
  byId("owner-lock-button").hidden = !visible || !ownerBrowser;
  byId("owner-login").hidden = visible;
}

function lockOwnerSession(expected, message = unlockNeeded, afterRequest) {
  if (ownerSession !== expected) return;
  ownerSession = undefined;
  clearTimeout(ownerExpiryTimer);
  try { sessionStorage.removeItem(ownerSessionKey); } catch { /* The current tab is still locked. */ }
  setDashboardVisible(false);
  if (dashboardStarted) {
    dashboardRetired = true;
    byId("owner-login").hidden = true;
    try { sessionStorage.setItem(ownerLockNoticeKey, "1"); } catch { /* The dashboard remains locked. */ }
    if (afterRequest) void afterRequest.finally(() => location.reload());
    else location.reload();
    return;
  }
  setText("owner-status", message);
}

function requireOwnerSession(session) {
  if (!ownerBrowser) return;
  if (ownerSessionCurrent(session) && session === ownerSession) return;
  if (session && ownerSession === session) lockOwnerSession(session);
  throw new Error(unlockNeeded);
}

async function dashboardFetch(path, options = {}, session = ownerSession) {
  if (nativeDashboard) return fetch(path, options);
  const url = new URL(path, location.href);
  if (!ownerBrowser || url.origin !== location.origin || url.username || url.password || !url.pathname.startsWith("/api/")) {
    throw new Error("Use the local dashboard address.");
  }
  requireOwnerSession(session);
  const headers = new Headers(options.headers);
  headers.set("Authorization", `Bearer ${session.token}`);
  const response = await fetch(url, { ...options, headers, cache: "no-store", credentials: "omit", redirect: "error" });
  if (response.status === 401) lockOwnerSession(session);
  requireOwnerSession(session);
  return response;
}

async function call(path, options) {
  const session = ownerSession;
  const response = await dashboardFetch(path, options, session);
  const result = await response.json();
  requireOwnerSession(session);
  if (!response.ok) throw Object.assign(new Error(result.error ?? "The request failed."), { status: response.status, ...(result.errors ? { errors: result.errors } : {}) });
  return result;
}

const post = (path, body = {}) => call(path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

const taskLink = id => "/?task=" + encodeURIComponent(id) + "#task-detail";
const taskEndpoint = id => "/api/tasks/" + encodeURIComponent(id);
const freshGet = path => call(path, { cache: "no-store" });
const liveMcpExpiry = expiresAt => Number.isSafeInteger(expiresAt) && expiresAt > Date.now();
const mcpExpiryDelay = expiresAt => Math.min(Math.max(0, expiresAt - Date.now()), 2_147_483_647);
const hasMcpReceipt = task => !!task && Object.hasOwn(task, "googleMcpReceipt");
const availableMcpReceipt = task => task?.googleMcpReceipt?.state === "available" && liveMcpExpiry(task.googleMcpReceipt.expiresAt);

function setText(id, value) {
  const target = byId(id);
  const text = String(value ?? "");
  if (target.textContent !== text) target.textContent = text;
  target.hidden = value === null || value === undefined || value === "";
}

async function checkOwnerAccess(session) {
  const { tasks } = await call("/api/tasks");
  requireOwnerSession(session);
  if (!Array.isArray(tasks)) throw new Error(unlockNeeded);
}

function saveOwnerSession(session) {
  sessionStorage.setItem(ownerSessionKey, JSON.stringify(session));
  ownerSession = session;
  clearTimeout(ownerExpiryTimer);
  ownerExpiryTimer = setTimeout(() => lockOwnerSession(session), session.expiresAt - Date.now());
}

async function exchangeOwnerTicket(rawTicket) {
  const submit = byId("owner-submit");
  if (submit.disabled) return;
  submit.disabled = true;
  setText("owner-status", "Checking your one-time ticket…");
  try {
    const ticket = rawTicket.length <= 1500 && JSON.parse(rawTicket);
    if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) throw new Error();
    const response = await fetch("/api/owner/session", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticket }),
      cache: "no-store", credentials: "omit", redirect: "error",
    });
    if (!response.ok) throw new Error();
    const { token, expiresAt } = await response.json();
    const session = { token, expiresAt };
    if (!ownerSessionCurrent(session) || expiresAt - Date.now() > 12 * 60 * 60_000) throw new Error();
    saveOwnerSession(session);
    await checkOwnerAccess(session);
    startDashboard();
    if (!selectedId && (!location.hash || location.hash === "#today")) byId("dashboard-skip").focus({ preventScroll: true });
  } catch {
    lockOwnerSession(ownerSession, "The ticket could not unlock this dashboard. Generate a new one-time ticket on this Mac.");
  } finally {
    submit.disabled = false;
  }
}

async function openOwnerTicketFragment(fragment) {
  try { await exchangeOwnerTicket(decodeURIComponent(fragment)); }
  catch { lockOwnerSession(ownerSession, "This sign-in link is invalid. Generate a new one-time ticket on this Mac."); }
}

async function launchOwnerBrowser() {
  setDashboardVisible(false);
  const ticketFragment = ownerTicketFragment;
  ownerTicketFragment = null;
  byId("owner-login-form").addEventListener("submit", event => {
    event.preventDefault();
    const input = byId("owner-ticket");
    const ticket = input.value.trim();
    input.value = "";
    void exchangeOwnerTicket(ticket);
  });
  byId("owner-lock-button").addEventListener("click", () => {
    const session = ownerSession;
    if (!session) return;
    const revoke = dashboardFetch("/api/owner/session/revoke", { method: "POST", keepalive: true, signal: AbortSignal.timeout(2000) }, session).catch(() => {});
    lockOwnerSession(session, unlockNeeded, revoke);
  });
  window.addEventListener("hashchange", () => {
    const fragment = takeOwnerTicketFragment();
    if (fragment !== null && !dashboardStarted) void openOwnerTicketFragment(fragment);
  });
  if (ticketFragment !== null) {
    await openOwnerTicketFragment(ticketFragment);
    return;
  }
  const submit = byId("owner-submit");
  submit.disabled = true;
  try {
    if (sessionStorage.getItem(ownerLockNoticeKey)) {
      sessionStorage.removeItem(ownerLockNoticeKey);
      setText("owner-status", unlockNeeded);
      byId("owner-ticket").focus();
    }
    const session = JSON.parse(sessionStorage.getItem(ownerSessionKey));
    if (!ownerSessionCurrent(session) || session.expiresAt - Date.now() > 12 * 60 * 60_000) {
      if (session !== null) lockOwnerSession(undefined);
      return;
    }
    saveOwnerSession(session);
    await checkOwnerAccess(session);
    startDashboard();
  } catch {
    lockOwnerSession(ownerSession);
  } finally {
    submit.disabled = false;
  }
}

function dashboardFilename(disposition) {
  if (!disposition || !/^attachment;/i.test(disposition)) return null;
  const encoded = /;\s*filename\*=UTF-8''([^;]+)$/i.exec(disposition)?.[1];
  const quoted = /;\s*filename="([^"\\]*)"$/i.exec(disposition)?.[1];
  const name = encoded ? decodeURIComponent(encoded) : quoted;
  return name && !name.startsWith(".") && new TextEncoder().encode(name).length <= 240 &&
    !/[\/\\:\p{Cc}\p{Cf}]/u.test(name) ? name : "personal-agent-download.txt";
}

async function saveDashboardDownload(url) {
  const session = ownerSession;
  const response = await dashboardFetch(url, {}, session);
  const filename = response.ok ? dashboardFilename(response.headers.get("content-disposition")) : null;
  if (!filename) throw new Error("The dashboard could not download this file.");
  const blob = await response.blob();
  requireOwnerSession(session);
  const localUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = localUrl;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(localUrl), 30_000);
}

function browserDownload(event) {
  const link = event.target.closest("a[download]");
  if (!link?.href) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return;
  event.preventDefault();
  void saveDashboardDownload(url).catch(error => setText("dashboard-error", error.message));
}

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function appendLink(parent, label, href) {
  const link = element("a", label);
  link.href = href;
  parent.append(link);
  return link;
}

function metadataRows(rows) {
  return rows.filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([label, value]) => {
      const pair = element("div");
      pair.append(element("dt", label), element("dd", value));
      return pair;
    });
}

function setMetadata(id, rows) {
  byId(id).replaceChildren(...metadataRows(rows));
}

function setList(id, values) {
  byId(id).replaceChildren(...values.map(value => element("li", value)));
}

function formatDate(value) {
  const date = new Date(value);
  return value != null && !Number.isNaN(date.getTime()) ? dateFormat.format(date) : "";
}

function readable(value) {
  if (value == null) return "";
  return String(value).replace(/[_-]/g, " ").replace(/^./, first => first.toUpperCase());
}

function formatDuration(value) {
  if (!Number.isFinite(value)) return null;
  return value < 1000 ? Math.round(value) + " ms" : (value / 1000).toFixed(1) + " s";
}

function formatUsage(usage) {
  if (typeof usage === "number") return usage.toLocaleString() + " tokens";
  if (!usage || typeof usage !== "object") return null;
  const total = usage.totalTokens ?? usage.total?.totalTokens;
  if (Number.isFinite(total)) return total.toLocaleString() + " tokens (" + (usage.estimated ? "estimate" : "runner report") + ")";
  const numbers = [usage.inputTokens, usage.outputTokens].filter(Number.isFinite);
  return numbers.length ? numbers.reduce((sum, value) => sum + value, 0).toLocaleString() + " reported tokens" : null;
}

function renderToday() {
  const stats = tasksView?.stats;
  for (const key of ["active", "completed", "attention"]) byId(key + "-count").textContent = stats?.[key] ?? "—";
  setText("today-priorities", accessView?.profile?.priorities || "Add priorities in Settings.");
  const schedules = learningView?.schedules ?? [];
  const config = learningView?.config;
  const routines = schedules.map(schedule => schedule.title + " · " + scheduleCadence(schedule) + " · " + schedule.time + " · " +
    (!schedule.enabled ? "Disabled" : schedule.needsApproval ? "Needs approval" : (schedule.nextDay || "Scheduled")));
  if (config?.enabled) routines.unshift("Daily review · " + config.time + " local time");
  setList("today-routines", routines.length ? routines : ["No routines scheduled."]);

  const metrics = learningView?.metrics ?? tasksView?.metrics ?? stats ?? {};
  const verification = metrics.verificationRate ?? metrics.verifiedRate;
  setMetadata("today-metrics", [
    ["Verification rate", typeof verification === "number" ? Math.round(verification > 1 ? verification : 100 * verification) + "%" : verification],
    ["Verified tasks", metrics.verified],
    ["Retries", metrics.retries],
    ["Average completion time", formatDuration(metrics.averageElapsedMs ?? metrics.avgDurationMs ?? metrics.durationMs)],
    ["Feedback", metrics.feedback?.total ?? metrics.feedbackCount],
    ["Usage", formatUsage(metrics.usage)],
  ]);
  byId("today-summary").hidden = byId("today-metrics").childElementCount > 0;
  const recent = (tasksView?.tasks ?? []).filter(task => ["blocked", "failed", "completed"].includes(task.state)).slice(0, 5);
  const outcomes = recent.map(task => [task.id, task.title, stateLabel(task)]);
  const outcomesFingerprint = JSON.stringify(outcomes);
  if (outcomesFingerprint !== outcomesSnapshot) {
    byId("today-task-outcomes").replaceChildren(...outcomes.map(([id, title, state]) => {
      const item = element("li");
      appendLink(item, title, taskLink(id));
      item.append(" · " + state);
      return item;
    }));
    outcomesSnapshot = outcomesFingerprint;
  }

  const events = learningView?.activity ?? learningView?.history ?? [];
  const activity = events.slice(0, 8).map(event => event.summary ?? event.text ?? [
    event.title ?? (event.trigger ? "Daily review" : readable(event.kind)),
    Number.isFinite(event.entriesCreated) ? event.entriesCreated + " entries saved" : "",
    formatDate(event.at ?? event.updatedAt),
  ].filter(Boolean).join(" · "));
  const entries = learningView?.memory ?? learningView?.entries ?? [];
  const changes = entries.slice(0, 4).map(entry => entry.title + " · " + (entry.active ? "Applied" : "Saved for review"));
  setList("today-learning", [...activity, ...changes]);
  byId("today-learning-empty").hidden = byId("today-learning").childElementCount > 0;
}

// First-run setup: shown on a Mac with no tasks yet, and never again once finished or skipped.
const setupKey = "personal-agent.setup-done";
function setupDone() {
  try { return localStorage.getItem(setupKey) === "true"; } catch { return false; }
}
function finishSetup() {
  try { localStorage.setItem(setupKey, "true"); } catch { /* It is hidden for this visit. */ }
  byId("first-run").hidden = true;
}

function renderTaskList(tasks) {
  if (tasks.length) finishSetup();
  else byId("first-run").hidden = setupDone();
  byId("empty-list").hidden = tasks.length > 0;
  const focused = byId("task-list").contains(document.activeElement) ? document.activeElement.dataset.taskId : undefined;
  const items = tasks.map(task => {
    const item = element("li");
    const link = appendLink(item, "", taskLink(task.id));
    link.dataset.taskId = task.id;
    if (task.id === selectedId) link.setAttribute("aria-current", "page");
    link.append(element("strong", task.title), element("small", sourceLabel(task.source) + " · " + stateLabel(task)));
    return item;
  });
  byId("task-list").replaceChildren(...items);
  const listed = tasks.map(task => ({ id: task.id, title: String(task.title ?? "Task"), href: taskLink(task.id) }));
  drawer.setRecents(listed);
  drawer.setIndex("Tasks", listed);
  if (focused) [...byId("task-list").querySelectorAll("a")].find(link => link.dataset.taskId === focused)?.focus();
}

const eventLabels = {
  queued: "Queued", started: "Worker started", recovered: "Worker recovered the task",
  completed: "Completed", retry: "Retry requested", resume: "Resume requested",
  pause: "Pause requested", cancelled: "Cancelled", cancel: "Cancel requested", revoked: "Task access revoked",
  granted: "Task access granted", "runner-progress": "Runner progress", "outcome-unknown": "Outcome needs review",
  usage_limit: "Business usage limit reached",
  "brief-check-confirmed": "Brief check confirmed by you",
  "github-description-unconfirmed": "Unconfirmed description update acknowledged",
  "drive-share-unconfirmed": "Unconfirmed Drive share acknowledged",
};

function renderTask(task) {
  byId("task-detail").hidden = !task;
  byId("task-empty").hidden = !!task;
  renderGitHubDescriptionAcknowledgment(task);
  renderDriveShareRecovery(task);
  renderGitHubIssuePublication(task);
  renderGitHubDraftPrPanel(task);
  renderGitHubPrChecksPanel(task);
  renderGitHubPrChecksTask(task);
  void renderGitHubIssueRead(task);
  renderSlackBatchTask(task);
  renderTaskMobileFileShare(task);
  if (!task) {
    renderMobileGmailReply(null);
    return;
  }
  setText("task-title", task.title);
  setText("task-source", task.report ? "ReelMind · Report v" + task.report.version : sourceLabel(task.source));
  setText("task-state", stateLabel(task));
  if (previousStateLabel !== stateLabel(task)) {
    byId("task-state-announcement").textContent = task.title + " · " + stateLabel(task);
    previousStateLabel = stateLabel(task);
  }
  byId("task-state").dataset.state = task.state;
  setText("task-prompt", task.prompt === task.title ? "" : task.prompt);
  setText("task-result", task.result?.text);
  renderAgentTask(byId("task-agent"), task, { async onDecide(id, digest, decision) {
    await post(taskEndpoint(id) + "/agent-step", { digest, decision });
    await refresh();
  } });
  const via = task.result?.via;
  setText("task-via", via ? `Answered by ${via.label} (${via.model}). Your message left this Mac to get this answer.` : "");
  byId("task-via").hidden = !via;
  const action = task.action;
  const driveTextEdit = driveTextTarget(action);
  const driveTextUpload = driveTextUploadTarget(action);
  const driveShare = driveShareTarget(action);
  setText("task-approved-message", driveTextEdit ? action.content : action?.text ?? action?.body ?? "");
  const providerReceipt = byId("task-provider-receipt");
  providerReceipt.replaceChildren();
  providerReceipt.hidden = true;
  const receipt = task.result?.receipt;
  renderGitHubBranchReceipt(task, providerReceipt);
  renderGitHubIssueReceipt(task, providerReceipt);
  renderGitHubDraftPrReceipt(task, providerReceipt);
  renderGitHubDraftReleaseReceipt(task, providerReceipt);
  renderGitHubRepositoryDescriptionReceipt(task, providerReceipt);
  renderGitHubMergeReceipt(task, providerReceipt);
  if (driveTextEdit) renderDriveTextReceipt(task, providerReceipt);
  if (driveTextUpload) renderDriveTextUploadReceipt(task, providerReceipt);
  if (driveShare) renderDriveShareReceipt(task, providerReceipt);
  const gmailSend = action?.operation === "gmail.send";
  const calendarCreate = action?.operation === "calendar.create";
  const driveCreate = action?.operation === driveFolderOperation && safeDriveId(action.parentId);
  const githubPublish = action?.operation === githubBranchOperation && githubBranchTarget(action);
  const githubComment = action?.operation === githubIssueOperation && githubIssueTarget(action);
  const githubLabel = action?.operation === githubIssueLabelOperation && githubIssueLabelTarget(action);
  const githubPullComment = action?.operation === githubPullCommentOperation && githubCommentTarget(action, true);
  const githubDraftPr = githubDraftPrTarget(action);
  const githubMergeCheck = githubMergeTarget(action);
  const githubDraftRelease = githubDraftReleaseTarget(action);
  const githubDescriptionChange = githubRepositoryDescriptionTarget(action);
  const localIssueBranch = task.mode === githubIssueBranchMode;
  const approval = task.providerApproval;
  byId("task-provider-approval").hidden = !approval;
  setText("task-provider-question", approval?.question ?? "");
  setText("task-provider-details", approval?.details ?? "");
  const providerAction = driveShare ? "Drive file share" : driveTextUpload ? "Drive text file" : driveTextEdit ? "Drive revision" : driveCreate ? "Drive folder" : calendarCreate ? "Calendar event" : "Gmail send";
  setText("gmail-allow-once", `Allow this ${providerAction} once`);
  setText("gmail-deny-once", `Deny this ${providerAction}`);
  if (driveCreate && action.acceptParentMetadataVisibility === true && task.result?.verified === true && receipt?.provider === "drive" &&
      receipt.parentId === action.parentId && safeDriveId(receipt.folderId) && receipt.folderId !== receipt.parentId) {
    const link = appendLink(providerReceipt, "Open the verified Drive folder", `https://drive.google.com/drive/folders/${receipt.folderId}`);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    providerReceipt.hidden = false;
  } else if (driveCreate && task.reason === "action_outcome_unknown") {
    providerReceipt.textContent = "Check the approved parent in Drive before authorizing another folder creation.";
    providerReceipt.hidden = false;
  }
  if (gmailSend && task.result?.verified && receipt?.provider === "gmail") {
    providerReceipt.textContent = `Gmail message ${receipt.messageId} · Thread ${receipt.threadId}`;
    providerReceipt.hidden = false;
  }
  if (calendarCreate && task.result?.verified && receipt?.provider === "calendar" && receipt.calendarId === action.calendarId) {
    providerReceipt.textContent = `Google Calendar event ${receipt.eventId}`;
    providerReceipt.hidden = false;
    try {
      const url = new URL(receipt.url);
      if (["https://calendar.google.com", "https://www.google.com"].includes(url.origin) && url.pathname === "/calendar/event" &&
          !url.username && !url.password && !url.hash && [...url.searchParams].length === 1 && /^[A-Za-z0-9_=-]{1,2800}$/.test(url.searchParams.get("eid"))) {
        providerReceipt.replaceChildren();
        const link = appendLink(providerReceipt, "Open the verified Calendar event", url.href);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
    } catch { /* The task still shows its verified event ID. */ }
  }
  const channelPost = action?.operation === "slack.post" && action.visibility === "workspace-public";
  const slackDm = action?.operation === "slack.dm" && /^[UW][A-Z0-9]{5,32}$/.test(action.recipientId);
  const reply = action?.operation === "slack.reply" && /^\d{10}\.\d{6}$/.test(action.threadTs);
  const slackDestination = (channelPost || reply || slackDm) && /^[a-z0-9-]+\.slack\.com$/.test(action.workspaceLabel) &&
    (slackDm ? /^D[A-Z0-9]{5,32}$/ : /^C[A-Z0-9]{5,32}$/).test(action.channelId);
  if (task.result?.verified && receipt?.provider === "slack" && slackDestination) {
    try {
      const url = new URL(receipt.permalink);
      const exactQuery = channelPost || slackDm ? !url.search : [...url.searchParams].length === 2 &&
        url.searchParams.get("thread_ts") === action.threadTs && url.searchParams.get("cid") === action.channelId;
      if (url.origin === `https://${action.workspaceLabel}` && !url.username && !url.password && !url.hash && exactQuery &&
          receipt.channelId === action.channelId && (!slackDm || receipt.recipientId === action.recipientId) && /^\d{10}\.\d{6}$/.test(receipt.timestamp) &&
          url.pathname === `/archives/${receipt.channelId}/p${receipt.timestamp.replace(".", "")}`) {
        const link = appendLink(providerReceipt, slackDm ? "Open the verified Slack direct message" : channelPost ? "Open the verified Slack post" : "Open the verified Slack reply", url.href);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        providerReceipt.hidden = false;
      }
    } catch { /* The task can still show its local result. */ }
  }
  if (providerReceipt.hidden && task.mode === "external-action" && slackDestination &&
      (receipt?.provider === "slack" || task.reason === "action_outcome_unknown")) {
    const path = channelPost || slackDm ? "" : "/p" + action.threadTs.replace(".", "");
    const href = slackDm && /^T[A-Z0-9]{5,32}$/.test(action.teamId) ? `https://app.slack.com/client/${action.teamId}/${action.channelId}` :
      `https://${action.workspaceLabel}/archives/${action.channelId}${path}`;
    const link = appendLink(providerReceipt, slackDm ? "Check the approved Slack conversation" : channelPost ? "Check the approved Slack channel" : "Check the approved Slack thread", href);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    providerReceipt.hidden = false;
  }
  const threads = (task.gmailThreads ?? []).filter(row => matches(gmailThreadPattern, row.threadId));
  byId("task-gmail-threads").hidden = !threads.length;
  byId("task-gmail-thread-list").replaceChildren(...threads.map(thread => {
    const row = element("li", undefined, "entry-row");
    row.append(element("h4", thread.subject || "No subject"), element("p", [thread.from, thread.date].filter(Boolean).join(" · "), "muted"));
    const replyButton = element("button", "Prepare reply", "text-button");
    replyButton.type = "button";
    replyButton.setAttribute("aria-label", `Prepare reply to ${thread.subject || "message with no subject"}`);
    replyButton.addEventListener("click", protectedHandler(replyButton, async () => {
      const openedAt = location.href;
      const generation = googleMcpViewGeneration;
      const current = await freshGet(taskEndpoint(task.id)).catch(error => {
        invalidateGoogleMcpTask();
        throw error;
      });
      if (location.href !== openedAt || !replyButton.isConnected) return;
      if (current.id !== task.id || (hasMcpReceipt(task) && !availableMcpReceipt(current)) ||
          !current.gmailThreads?.some(row => row.threadId === thread.threadId)) {
        invalidateGoogleMcpTask();
        throw new Error("Refresh this task to review the current Gmail reply targets.");
      }
      openGmailReply(thread.threadId, current, generation);
    }, "task-error"));
    row.append(replyButton);
    return row;
  }));
  renderMobileGmailReply(task, threads);
  const grant = task.grant;
  const diagnostic = task.result?.providerDiagnostic;
  const githubStage = { identity: "Account", owner: "Resource owner", repository: "Repository", issues: "Issue list", issue: "Exact GitHub issue",
    repository_recheck: "Repository recheck", reviews: "Pull request reviews" };
  const readStage = diagnostic && Object.hasOwn(githubStage, diagnostic.stage) ? githubStage[diagnostic.stage] : null;
  const httpStatus = diagnostic?.httpStatus;
  setMetadata("task-meta", [
    ["Runner", runnerLabels[task.runner] ?? readable(task.runner)],
    ["Workspace", task.result?.workspace ?? (["workspace", "file-move"].includes(grant?.kind) ? grant.scope : "")],
    ["File to update", task.updatePath],
    ["Current file path", task.move?.source],
    ["New file path", task.move?.destination],
    ["Approved scope", grant ? [localIssueBranch ? "Local GitHub issue branch" : readable(grant.kind), localIssueBranch ? "One reviewed file change" : task.mode === githubPrChecksMode ? "Read checks for one exact GitHub commit" : task.mode === slackBatchMode ? `${task.batch?.length ?? 0} ordered Slack messages` : githubPublish ? "One new GitHub branch" : githubDraftPr ? "One draft GitHub pull request" : githubMergeCheck ? "Verify one approved GitHub merge" : githubPullComment ? "One GitHub pull request conversation comment" : githubComment ? "One GitHub issue comment" : githubLabel ? "One existing GitHub issue label" : driveCreate ? "One empty limited-access Drive folder" : driveTextUpload ? "One new plain-text Drive file" : gmailSend ? "Gmail send only" : calendarCreate ? "One private Calendar event" : task.action
      ? [task.action.workspaceLabel, task.action.userId, task.action.channelId, slackDm ? `Recipient ${action.recipientId}` :
        channelPost ? "Public channel" : task.action.threadTs].filter(Boolean).join(" · ")
      : grant.scope, grant.revoked_at ? "Revoked" : null].filter(Boolean).join(" · ") : null],
    ...(gmailSend ? [["From", action.actor], ["To", action.to.join(", ")], ["Cc", action.cc.join(", ")], ["Bcc", action.bcc.join(", ")],
      ["Subject", action.subject], ["Reply thread", action.replyThreadId]] : []),
    ...(gmailSend && action.attachments?.length ? [["Gmail attachments", action.attachments.map(gmailAttachmentLabel).join("\n")]] : []),
    ...(calendarCreate ? [["Calendar", action.calendarId], ["Account", action.actor], ["Event title", action.summary], ["Start", action.start],
      [action.allDay ? "End date, exclusive" : "End", action.end], ["Time zone", action.timeZone], ["Guests", action.attendees.join(", ") || "None"],
      ["Guest email notifications requested", { NONE: "None", ALL: "All guests", EXTERNAL_ONLY: "External guests only" }[action.notificationLevel]],
      ["Reminders", action.useDefaultReminders ? "Calendar defaults" : action.overrideReminders.map(row => `${readable(row.method)} · ${row.minutes} min`).join(", ") || "None"]] : []),
    ...(githubPublish ? gitTargetMetadata(action) : []),
    ...(githubDraftPr ? [...gitDraftPrMetadata(action), ["Pull request title", action.title]] : []),
    ...(githubDraftRelease ? githubDraftReleaseMetadata(action) : []),
    ...(githubDescriptionChange ? [...githubAppRepositoryMetadata(action), ["Approved change", "Repository description"],
      ["New description", action.description || "Clear the description"]] : []),
    ...(githubComment ? [...gitIssueTargetMetadata(action), ["Issue", `#${action.issueNumber}`], ["Comment SHA-256", action.bodySha256]] : []),
    ...(githubPullComment ? [...gitIssueTargetMetadata(action), ["Pull request", `#${action.pullNumber}`], ["Comment SHA-256", action.bodySha256]] : []),
    ...(githubLabel ? [...gitIssueTargetMetadata(action), ["Issue", `#${action.issueNumber}`], ["Existing label", action.labelName],
      ["Label SHA-256", action.labelSha256]] : []),
    ...(driveCreate ? [["Google account", action.actor], ["Parent folder ID", action.parentId], ["New folder name", action.name],
      ["Metadata visibility", action.acceptParentMetadataVisibility === true ? "People with parent access may see the folder name and existence" : null]] : []),
    ...(driveTextEdit ? driveTextMetadata(action) : []),
    ...(driveTextUpload ? driveTextUploadMetadata(action) : []),
    ...(driveShare ? driveShareReviewMetadata(action) : []),
    ["GitHub check", readStage && [readStage, Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? `HTTP ${httpStatus}` : null].filter(Boolean).join(" · ")],
    ["Queue position", task.queuePosition],
    ["Attachments", task.attachments?.join(", ")],
    ["Updated", formatDate(task.updated_at)],
    ["Usage", formatUsage(task.result?.usage)],
  ]);
  const checks = task.result?.checks ?? [];
  const changes = task.result?.changes ?? [];
  const unreadSources = (task.result?.sources ?? []).filter(source => source.error);
  setList("task-checks", [
    ...changes.map(change => [readable(change.action), change.from ? `${change.from} → ${change.path}` : change.path].filter(Boolean).join(" · ")),
    ...checks.map(check => (check.passed ? "Passed · " : "Failed · ") + check.name),
    ...unreadSources.map(source => source.url + " · " + source.error),
    ...(task.result?.verified === true && checks.length === 0 ? ["Outcome verified"] : []),
  ]);
  byId("task-evidence").hidden = !byId("task-checks").childElementCount;
  const pending = task.result?.pending ?? [];
  setList("task-pending-list", pending);
  byId("task-pending").hidden = pending.length === 0;
  const review = byId("task-reviewable");
  const reviewable = task.briefReview ?? [];
  review.hidden = !reviewable.length;
  review.replaceChildren(...reviewable.map(({ id, requirements }) => {
    const overall = id === "brief-verification";
    const label = overall ? "Confirm overall brief checks" : "Confirm " + id + " checks";
    const button = element("button", label, "text-button");
    button.type = "button";
    button.addEventListener("click", protectedHandler(button, async () => {
      await post(taskEndpoint(task.id) + "/brief-check", { check: id, verified: true });
      await refresh();
      return "Check confirmed. The agent will continue within the approved scope.";
    }, "task-error", "task-message"));
    const group = element("div");
    const details = element("details");
    details.open = true;
    const version = "Revision " + task.report.version;
    details.append(element("summary", version + " · " + (overall ? "Overall verification" : id)));
    const list = element("ul", null, "info-list");
    for (const requirement of requirements) list.append(element("li", requirement));
    details.append(list);
    group.append(details, button);
    return group;
  }));

  const links = [];
  const base = taskEndpoint(task.id);
  if (task.report && task.state !== "cancelled") links.push(["Implementation Brief", base + "/brief"]);
  for (const name of task.result?.files ?? []) links.push([name, base + "/file?name=" + encodeURIComponent(name)]);
  const files = byId("task-files");
  files.hidden = !links.length;
  files.replaceChildren(...links.map(([label, path]) => {
    const item = element("li");
    appendLink(item, label, path).download = "";
    return item;
  }));

  const resuming = task.state === "blocked" && ["paused", "usage_limit", "account_setup", "account_mismatch", "usage_unverified", "outcome_unverified"].includes(task.reason);
  byId("github-check-branch").hidden = !canCheckGitHubBranch(task);
  byId("github-check-description").hidden = !canCheckGitHubRepositoryDescription(task);
  const dispatched = task.actionDispatched || (localIssueBranch && task.issueBranchDispatched === true);
  const batchControlBlocked = task.mode === slackBatchMode && task.batchSteps?.some(step => ["dispatched", "released"].includes(step.state));
  byId("retry").hidden = task.source !== "direct" || task.mode === "android-note" || resuming || !!grant?.revoked_at || dispatched || batchControlBlocked ||
    ["move_outcome_unknown", "workflow_unavailable", "model_output_invalid", "provider_approval_expired", "agent_approval", "agent_failed", "agent_step_unknown", "gmail_mcp_denied", "gmail_mcp_policy",
      "calendar_mcp_denied", "calendar_mcp_policy", "drive_folder_denied", "drive_folder_confirmation_required",
      "drive_upload_denied", "drive_upload_policy", "drive_upload_stale", "drive_share_denied", "drive_share_policy", "drive_share_stale", "drive_share_scope",
      "drive_share_unconfirmed",
      "github_merge_drift", "github_merge_scope", "github_release_denied",
      "github_release_drift", "github_release_scope", "github_description_denied", "github_description_drift", "github_description_scope",
      "github_description_unconfirmed"].includes(task.reason) ||
    !["blocked", "failed"].includes(task.state);
  byId("pause").hidden = dispatched || batchControlBlocked || !["queued", "running"].includes(task.state);
  byId("resume").hidden = !resuming || !!grant?.revoked_at || dispatched || batchControlBlocked;
  byId("cancel").hidden = dispatched || !["queued", "running", "blocked"].includes(task.state);
  byId("revoke").hidden = !grant || !!grant.revoked_at;
  byId("steer-form").hidden = task.state !== "running" || task.runner !== "business";
  byId("feedback-form").hidden = !["completed", "failed", "blocked"].includes(task.state);
  const timeline = task.timeline ?? [];
  byId("timeline-panel").hidden = !timeline.length;
  setList("task-timeline", timeline.map(event => [
    formatDate(event.at), eventLabels[event.kind] ?? readable(event.kind), event.status ? readable(event.status) : event.check,
  ].filter(Boolean).join(" · ")));
}

function refresh() {
  dashboardRefresh ??= loadDashboard();
  return dashboardRefresh;
}

function displayTask(task) {
  const fingerprint = JSON.stringify(task);
  if (taskSnapshot !== fingerprint) {
    selected = task;
    renderTask(task);
    if (!taskSnapshot && task && location.hash === "#task-detail") byId("task-title").focus();
    taskSnapshot = fingerprint;
  }
  return selected;
}

function redactGoogleMcpTask(task) {
  const { id, title, source, mode, runner, state, reason, created_at, updated_at, grant } = task;
  return { id, title, source, mode, runner, state, reason, created_at, updated_at, grant, googleMcpReceipt: { state: "unavailable" },
    timeline: task.timeline?.map(({ kind, at }) => ({ kind, at })),
    result: { text: "Google MCP read details are unavailable. Approve a new read to get fresh evidence.", verified: task.result?.verified === true,
      checks: task.result?.verified === true ? [{ name: "The provider connection and requested scope matched the approval", passed: true }] : [] } };
}

function invalidateGoogleMcpTask() {
  clearTimeout(googleMcpTaskTimer);
  if (gmailMcpReplyDraft?.taskId && gmailMcpReplyDraft.taskId === selected?.id) clearGmailMcpReply(true);
  if (hasMcpReceipt(selected)) displayTask(redactGoogleMcpTask(selected));
}

async function loadSelectedTask() {
  if (!selectedId) return displayTask(null);
  const generation = googleMcpViewGeneration;
  try {
    const task = await freshGet(taskEndpoint(selectedId));
    if (hasMcpReceipt(task) || hasMcpReceipt(selected)) {
      clearTimeout(googleMcpTaskTimer);
      if (task?.id !== selectedId) throw new Error("Could not verify the current task details.");
      if (generation !== googleMcpViewGeneration || document.hidden || !availableMcpReceipt(task)) {
        if (gmailMcpReplyDraft?.taskId === task.id) clearGmailMcpReply(true);
        return displayTask(redactGoogleMcpTask(task));
      }
      googleMcpTaskTimer = setTimeout(invalidateGoogleMcpTask, mcpExpiryDelay(task.googleMcpReceipt.expiresAt));
    }
    return displayTask(task);
  } catch (error) {
    invalidateGoogleMcpTask();
    throw error;
  }
}

async function loadDashboard() {
  try {
    const [viewResponse, taskResponse] = await Promise.allSettled([call("/api/tasks"), loadSelectedTask()]);
    if (viewResponse.status === "rejected") throw viewResponse.reason;
    const view = viewResponse.value;
    const viewFingerprint = JSON.stringify(view);
    if (listSnapshot !== viewFingerprint) {
      tasksView = view;
      renderTaskList(view.tasks);
      renderToday();
      listSnapshot = viewFingerprint;
    }
    if (taskResponse.status === "rejected") throw taskResponse.reason;
    setText("dashboard-error", "");
    return selected;
  } catch (error) {
    setText("dashboard-error", error.message);
  } finally {
    dashboardRefresh = undefined;
  }
}

function showSelection() {
  const mode = byId("task-mode").value;
  const runner = byId("runner");
  const modelContext = byId("model-context");
  const localOption = runner.querySelector('[value="local"]');
  const native = mode === "native";
  const workspace = mode === "workspace";
  const organize = mode === "organize";
  const calendar = mode === "calendar";
  const connection = mode === "connection";
  const slackAction = mode === "external-action";
  const gmailAction = mode === "gmail-action";
  const calendarCreate = mode === "calendar-create";
  const driveCreate = mode === "drive-folder";
  const driveTextEdit = mode === "drive-text";
  const driveTextUpload = mode === driveTextUploadMode;
  const driveShare = mode === driveShareMode;
  const githubBranch = mode === "github-branch";
  const githubIssue = mode === "github-issue-comment";
  const githubLabel = mode === "github-issue-label";
  const githubPull = mode === "github-pr-comment";
  const githubRelease = mode === githubDraftReleaseMode;
  const githubDescription = mode === githubRepositoryDescriptionMode;
  const githubMerge = mode === "github-pr-merge";
  const providerAction = slackAction || gmailAction || calendarCreate || githubBranch || githubIssue || githubLabel || githubPull || githubMerge ||
    githubRelease || githubDescription || driveCreate || driveTextEdit || driveTextUpload || driveShare;
  const typedOnly = native || organize || calendar || connection || providerAction;
  localOption.disabled = !typedOnly && !workspace;
  runner.disabled = typedOnly;
  if (typedOnly) runner.value = "local";
  else if (localOption.disabled && runner.value === "local") runner.value = preferredRunner;
  const useBusiness = runner.value === "business";
  const localFile = workspace && runner.value === "local";
  const updateFile = workspace && byId("replace-file").checked;
  const fileOperation = localFile || updateFile;

  modelContext.hidden = runner.value === "local" || runner.value === "cloud";
  showProjectVoice();
  byId("workspace-options").hidden = !workspace && !organize;
  byId("workspace-path").required = organize || updateFile;
  byId("workspace-grant-label").textContent = organize ? "Grant this exact move within the project folder"
    : updateFile && !localFile ? "Grant this task access to the named file to stage an update" : "Grant this task access to the folder above";
  byId("file-move").hidden = !organize;
  byId("move-source").required = organize;
  byId("move-destination").required = organize;
  byId("research-options").hidden = mode !== "research";
  byId("research-urls").required = mode === "research";
  byId("calendar-options").hidden = !calendar;
  for (const id of ["calendar-start", "calendar-end", "calendar-grant"]) byId(id).required = calendar;
  byId("connection-options").hidden = !connection;
  byId("external-action-options").hidden = !slackAction;
  byId("gmail-action-options").hidden = !gmailAction;
  byId("gmail-action-options").disabled = !gmailAction;
  byId("calendar-create-options").hidden = !calendarCreate;
  byId("calendar-create-options").disabled = !calendarCreate;
  byId("github-branch-options").hidden = !githubBranch;
  byId("github-branch-options").disabled = !githubBranch;
  byId("github-issue-comment-options").hidden = !githubIssue;
  byId("github-issue-comment-options").disabled = !githubIssue;
  byId("github-issue-label-options").hidden = !githubLabel;
  byId("github-issue-label-options").disabled = !githubLabel;
  byId("github-pr-comment-options").hidden = !githubPull;
  byId("github-pr-comment-options").disabled = !githubPull;
  byId("github-pr-merge-options").hidden = !githubMerge;
  byId("github-pr-merge-options").disabled = !githubMerge;
  byId("github-draft-release-options").hidden = !githubRelease;
  byId("github-draft-release-options").disabled = !githubRelease;
  byId("github-repository-description-options").hidden = !githubDescription;
  byId("github-repository-description-options").disabled = !githubDescription;
  byId("drive-folder-options").hidden = !driveCreate;
  byId("drive-folder-options").disabled = !driveCreate;
  for (const id of ["drive-folder-name", "drive-folder-visibility", "drive-folder-grant"]) byId(id).disabled = !driveFolderWriter;
  byId("drive-text-options").hidden = !driveTextEdit;
  byId("drive-text-options").disabled = !driveTextEdit;
  byId("drive-text-upload-options").hidden = !driveTextUpload;
  byId("drive-text-upload-options").disabled = !driveTextUpload;
  byId("drive-file-share-options").hidden = !driveShare;
  byId("drive-file-share-options").disabled = !driveShare;
  updateGitHubReviewControls();
  updateDriveTextControls();
  updateDriveTextUploadControls();
  byId("prompt-label").hidden = providerAction;
  byId("prompt").hidden = providerAction;
  byId("prompt").required = !providerAction;
  for (const id of ["slack-operation", "slack-writer", "slack-thread", "slack-reply", "slack-send-grant"]) byId(id).required = slackAction;
  byId("slack-recipient").required = slackAction && byId("slack-operation").value === "slack.dm";
  for (const id of ["gmail-to", "gmail-subject", "gmail-body", "gmail-send-grant"]) byId(id).required = gmailAction;
  for (const id of ["calendar-create-title", "calendar-create-start", "calendar-create-end", "calendar-create-zone", "calendar-create-grant"]) byId(id).required = calendarCreate;
  showConnectionScope();
  byId("native-options").hidden = !native;
  byId("replace-file-option").hidden = !workspace;
  byId("file-operation").hidden = !fileOperation;
  byId("file-path").required = fileOperation;
  byId("file-content-wrap").hidden = !localFile;
  byId("file-content").required = localFile;
  byId("file-previous-wrap").hidden = !updateFile;
  byId("file-previous").maxLength = localFile ? 60_000 : 12_000;
  byId("file-model-help").hidden = localFile;
  byId("business-consent").hidden = !useBusiness;
  byId("business-consent-label").textContent = updateFile
    ? "Send this task, the current file text and the selected context to my ChatGPT Business workspace"
    : "Send this task and the selected context to my ChatGPT Business workspace";
  byId("allow-external").required = useBusiness;
  renderSlackBatchControls();
}

async function chosenAttachments(files) {
  const pngFiles = files.filter(file => /\.png$/i.test(file.name));
  const size = files.filter(file => !pngFiles.includes(file)).reduce((total, file) => total + file.size, 0);
  if (files.length > 5 || size > 16_000 || pngFiles.length > 1 || pngFiles.some(image => image.size > 1_000_000)) {
    throw new Error("Select up to 5 attachments with at most 16 KB of text and one PNG under 1 MB.");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    return await Promise.all(files.map(async file => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!pngFiles.includes(file)) return { name: file.name, text: decoder.decode(bytes) };
      return { name: file.name, png: base64Bytes(bytes) };
    }));
  } catch {
    throw new Error("Choose text attachments encoded as UTF-8.");
  }
}

function base64Bytes(bytes) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 4096) chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 4096)));
  return btoa(chunks.join(""));
}

const gmailTypes = { txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", png: "image/png" };
let gmailAttachments = [];
let gmailAttachmentRevision = 0;
function gmailAttachmentLabel({ filename, mimeType, size, sha256 }) {
  return `${filename} · ${mimeType} · ${size} bytes · SHA-256 ${sha256}`;
}

async function reviewGmailAttachments() {
  const revision = ++gmailAttachmentRevision;
  const field = byId("gmail-attachments");
  const files = [...field.files];
  const consent = byId("gmail-send-grant");
  consent.checked = false;
  consent.disabled = true;
  gmailAttachments = [];
  setList("gmail-attachment-list", []);
  setText("gmail-attachment-status", files.length ? "Checking selected attachment bytes…" : "");
  try {
    if (files.length > 3 || files.reduce((total, file) => total + file.size, 0) > 750_000) throw new Error("Choose up to three attachments totaling at most 750 KB.");
    const reviewed = await Promise.all(files.map(async file => {
      const mimeType = gmailTypes[file.name.split(".").pop()?.toLowerCase()];
      if (!mimeType) throw new Error("Choose .txt, .md, .csv, .json or PNG files.");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const sha256 = Array.from(checksum, value => value.toString(16).padStart(2, "0")).join("");
      return { filename: file.name, mimeType, size: bytes.length, sha256, content: base64Bytes(bytes) };
    }));
    if (revision !== gmailAttachmentRevision) return;
    gmailAttachments = reviewed;
    setList("gmail-attachment-list", reviewed.map(gmailAttachmentLabel));
    setText("gmail-attachment-status", "");
  } catch (error) {
    if (revision !== gmailAttachmentRevision) return;
    field.value = "";
    setText("gmail-attachment-status", error.message);
  } finally {
    if (revision === gmailAttachmentRevision) consent.disabled = false;
  }
}

let composerRevision = 0;
for (const type of ["input", "change"]) byId("composer").addEventListener(type, () => { composerRevision++; });

const pendingExternalAction = operation => ({ "calendar.create": "pending-calendar-create", "gmail.send": "pending-gmail-send", "slack.post": "pending-slack-post", "slack.reply": "pending-slack-reply",
  "slack.dm": "pending-slack-dm", [driveFolderOperation]: "pending-drive-folder" })[operation];

const gitCommit = /^[a-f0-9]{40}$/;
const gitReviewHash = /^[a-f0-9]{64}$/;
const gitBranch = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const gitOwner = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const gitRepo = /^[a-z0-9._-]{1,100}$/;
const gitAppSlug = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const githubBranchOperation = "github.publishBranch";
const githubIssueOperation = "github.createIssueComment";
const githubIssueLabelOperation = "github.addIssueLabel";
const githubPullCommentOperation = "github.createPullRequestComment";
const githubDraftPrOperation = "github.createDraftPullRequest";
const githubPrChecksMode = "github-pr-checks";
const githubIssueBranchMode = "github-issue-branch";
const gitDraftPrFields = ["operation", "publicationTaskId", "owner", "repo", "repositoryId", "visibility", "base", "baseSha", "head", "headSha",
  "compareUrl", "title", "body", "botLogin", "botUserId", "acceptMutableRefs"];
const gitRepoIdentity = ["owner", "repo", "repositoryId"];
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const validGitBranch = branch => matches(gitBranch, branch) && branch.length <= 200 && !branch.startsWith("-") && !branch.endsWith(".") &&
  !branch.includes("..") && branch.split("/").every(part => !part.startsWith(".") && !part.endsWith(".lock"));
const validGitActor = actor => actor?.type === "github-app" && positiveId(actor.appId) && positiveId(actor.installationId) && matches(gitAppSlug, actor.appSlug);
const isGitHubBranchMode = () => byId("task-mode").value === "github-branch";
const isGitHubIssueMode = () => byId("task-mode").value === "github-issue-comment";
const isGitHubIssueLabelMode = () => byId("task-mode").value === "github-issue-label";
const isGitHubPullCommentMode = () => byId("task-mode").value === "github-pr-comment";
const isGitHubMergeMode = () => byId("task-mode").value === "github-pr-merge";
const githubMergeOperation = "github.verifyPullRequestMerge";
const validGitIssueNumber = value => positiveId(value) && value <= 2_147_483_647;
const gitIssueBindingFields = ["bindingId", "owner", "repo", "repositoryId", "appSlug", "visibility", "labels", "prComments"];
const gitIssuePath = ({ owner, repo, issueNumber }) => `https://github.com/${owner}/${repo}/issues/${issueNumber}`;
const gitPullPath = ({ owner, repo, pullNumber }) => `https://github.com/${owner}/${repo}/pull/${pullNumber}`;
const gitComparePath = ({ owner, repo, baseSha, headSha }) => `https://github.com/${owner}/${repo}/compare/${baseSha}...${headSha}`;

function githubRepositoryIdentity(value) {
  return matches(gitOwner, value?.owner) && matches(gitRepo, value.repo) && ![".", ".."].includes(value.repo) && !value.repo.endsWith(".git") &&
    positiveId(value.repositoryId);
}

function githubRepositoryTarget(value) {
  return githubRepositoryIdentity(value) && ["public", "private", "internal"].includes(value.visibility);
}

function githubBranchTarget(value) {
  return githubRepositoryTarget(value) && validGitActor(value.actor) &&
    validGitBranch(value.base) && validGitBranch(value.branch) && value.base !== value.branch && matches(gitCommit, value.baseSha) &&
    matches(gitCommit, value.headSha) && value.baseSha !== value.headSha;
}

function githubMergeTarget(value) {
  return value?.operation === githubMergeOperation && githubRepositoryTarget(value) && validGitActor(value.actor) &&
    validGitIssueNumber(value.pullNumber) && positiveId(value.pullId) && value.url === gitPullPath(value) &&
    typeof value.title === "string" && value.title.length <= 256 && !!value.title.trim() && value.title.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value.title) &&
    validGitBranch(value.base) && validGitBranch(value.head) && value.base !== value.head && matches(gitCommit, value.baseSha) &&
    matches(gitCommit, value.headSha) && value.baseSha !== value.headSha && value.mergeMethod === "merge";
}

function renderGitHubMergeReceipt(task, target) {
  const { action } = task;
  if (!githubMergeTarget(action)) return;
  const receipt = task.result?.receipt;
  const verified = task.result?.verified === true && receipt?.provider === "github" && receipt.merged === true &&
    [...gitRepoIdentity, "operation", "pullNumber", "pullId", "url", "headSha", "base", "baseSha", "mergeMethod"].every(key => receipt[key] === action[key]) &&
    matches(gitCommit, receipt.mergeSha) && matches(gitCommit, receipt.baseParentSha) && receipt.baseParentSha !== action.headSha &&
    receipt.observed === true && !receipt.actor;
  const link = appendLink(target, verified ? "Open the merged pull request" : "Open the approved pull request", action.url);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  if (verified) {
    target.append(" · ");
    const commit = appendLink(target, "Open the verified merge commit", `https://github.com/${action.owner}/${action.repo}/commit/${receipt.mergeSha}`);
    commit.target = "_blank";
    commit.rel = "noopener noreferrer";
    if (receipt.baseParentSha !== action.baseSha) target.append(` · Updated base parent ${receipt.baseParentSha}`);
    if (receipt.observed) target.append(" · Observed on GitHub");
  }
  target.hidden = false;
}

function githubIssueIdentity(value, numberField = "issueNumber") {
  return githubRepositoryTarget(value) && validGitIssueNumber(value[numberField]) &&
    matches(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?\[bot\]$/, value.botLogin);
}

function githubIssueTarget(value) {
  return githubCommentTarget(value, false);
}

function githubCommentTarget(value, pull) {
  return githubIssueIdentity(value, pull ? "pullNumber" : "issueNumber") && matches(gitReviewHash, value.bodySha256);
}

function validGitHubLabelName(value) {
  return typeof value === "string" && value.length > 0 && value === value.trim() && value.isWellFormed() &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(value) && new TextEncoder().encode(value).length <= 256;
}

function githubIssueLabelTarget(value) {
  return githubIssueIdentity(value) && validGitHubLabelName(value.labelName) && matches(gitReviewHash, value.labelSha256);
}

function gitIssueTargetMetadata({ owner, repo, repositoryId, visibility, botLogin }) {
  return [["GitHub repository", `${owner}/${repo}`], ["Repository ID", repositoryId], ["Visibility", visibility], ["GitHub App bot", botLogin]];
}

async function renderGitHubIssueRead(task) {
  const revision = ++githubIssueReceiptRevision;
  const issue = task?.result?.githubIssue;
  const receiptKey = issue && task.mode === "connection" && task.state === "completed" && task.result.verified === true ? JSON.stringify([task.id, issue]) : null;
  const key = eligibleGitHubIssueBranch(task, issue) ? receiptKey : null;
  if (githubIssueBranchSource && githubIssueBranchSource.key !== key) showGitHubIssueBranch();
  if (receiptKey && verifiedGitHubIssueKey === receiptKey) {
    if (key && !githubIssueBranchSource) showGitHubIssueBranch({ key, taskId: task.id, issue });
    return;
  }
  verifiedGitHubIssueKey = undefined;
  const section = byId("task-github-issue");
  const link = byId("task-github-issue-link");
  section.hidden = true;
  setMetadata("task-github-issue-details", []);
  setText("task-github-issue-title", "");
  setText("task-github-issue-body", "");
  byId("task-github-issue-empty-body").hidden = true;
  link.removeAttribute("href");
  if (task?.mode !== "connection" || task.state !== "completed" || task.result?.verified !== true) return;
  if (!matches(gitOwner, issue?.owner) || !matches(gitRepo, issue.repo) || [".", ".."].includes(issue.repo) || issue.repo.endsWith(".git") ||
      !positiveId(issue.repositoryId) || !positiveId(issue.issueId) || !validGitIssueNumber(issue.number) ||
      !matches(gitReviewHash, issue.bodySha256) || !matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, issue.updatedAt) ||
      !formatDate(issue.updatedAt) || typeof issue.title !== "string" || !issue.title.trim() || !issue.title.isWellFormed() ||
      /[\p{Cc}\p{Cf}]/u.test(issue.title) || typeof issue.body !== "string" || !issue.body.isWellFormed() ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(issue.body)) return;
  const url = gitIssuePath({ ...issue, issueNumber: issue.number });
  if (typeof issue.url !== "string" || issue.url.toLowerCase() !== url) return;
  const encoder = new TextEncoder();
  const bytes = encoder.encode(issue.body);
  if (bytes.length > 12_000 || encoder.encode(issue.title).length > 240) return;
  let digest;
  try {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    digest = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
  } catch { return; }
  if (revision !== githubIssueReceiptRevision || digest !== issue.bodySha256) return;
  const date = formatDate(issue.updatedAt);
  setMetadata("task-github-issue-details", [["GitHub repository", `${issue.owner}/${issue.repo}`], ["Repository ID", issue.repositoryId],
    ["Issue number", `#${issue.number}`], ["Issue ID", issue.issueId], ["Last update", date], ["Issue body SHA-256", digest]]);
  setText("task-github-issue-title", issue.title);
  setText("task-github-issue-body", issue.body);
  byId("task-github-issue-empty-body").hidden = issue.body !== "";
  link.href = url;
  verifiedGitHubIssueKey = receiptKey;
  section.hidden = false;
  if (key && githubIssueBranchSource?.key !== key) showGitHubIssueBranch({ key, taskId: task.id, issue });
}

function eligibleGitHubIssueBranch(task, issue) {
  return !!issue && matches(taskIdPattern, task?.id) && task.mode === "connection" && task.state === "completed" &&
    task.result?.verified === true && task.grant?.kind === "connection-read" && task.grant.revoked_at === null;
}

function updateGitHubIssueBranchControls() {
  byId("github-issue-branch-review").disabled = !githubIssueBranchSource || githubIssueBranchBusy;
  byId("github-issue-branch-approve").disabled = !githubIssueBranchReview || githubIssueBranchBusy;
  const files = byId("github-issue-branch-extra-files");
  byId("github-issue-branch-add-file").disabled = githubIssueBranchBusy || files.children.length + 1 >= githubIssueBranchMaxFiles;
  files.hidden = !files.children.length;
  Array.from(files.children).forEach((file, index) => {
    file.querySelector("legend").textContent = `File ${index + 2}`;
    file.querySelector("button").setAttribute("aria-label", `Remove file ${index + 2}`);
  });
}

function clearGitHubIssueBranchReview() {
  githubIssueBranchRevision++;
  githubIssueBranchReview = undefined;
  byId("github-issue-branch-preview").hidden = true;
  setMetadata("github-issue-branch-details", []);
  for (const field of ["title", "body", "content"]) setText(`github-issue-branch-preview-${field}`, "");
  byId("github-issue-branch-preview-extra").replaceChildren();
  byId("github-issue-branch-preview-extra").hidden = true;
  updateGitHubIssueBranchControls();
}

function showGitHubIssueBranch(source) {
  if (!source && !githubIssueBranchSource) return;
  githubIssueBranchSource = source;
  const panel = byId("github-issue-branch");
  panel.hidden = !source;
  panel.open = false;
  byId("github-issue-branch-form").reset();
  byId("github-issue-branch-extra-files").replaceChildren();
  clearGitHubIssueBranchReview();
  setText("github-issue-branch-error", "");
}

const githubIssueBranchFields = ["repositoryPath", "outputPath", "base", "baseSha", "head", "title", "body"];
const githubIssueBranchIssueFields = ["owner", "repo", "repositoryId", "issueId", "number", "updatedAt", "url", "bodySha256"];
const githubIssueBranchChangeFields = ["path", "check", "content", "previousSha256"];
const githubIssueBranchBodyLimit = 12_288;
const githubIssueBranchFileLimit = 16_384;
const githubIssueBranchMaxFiles = 8;
const githubIssueBranchFileTypes = { text: /\.(?:txt|md|csv)$/i, json: /\.json$/i, javascript: /\.(?:js|mjs|cjs)$/i };

function githubIssueBranchRequest() {
  const field = name => byId(`github-issue-branch-${name}`).value;
  const repositoryPath = field("repository-path");
  const outputPath = field("output-path");
  const base = field("base");
  const baseSha = field("base-sha");
  const head = field("head");
  const title = field("title");
  const body = field("body");
  const path = field("change-path");
  const check = field("check");
  const content = field("content");
  const previousSha256 = field("previous-sha") || null;
  const acceptLocalAuthor = byId("github-issue-branch-accept-author").checked;
  const extraFiles = Array.from(byId("github-issue-branch-extra-files").children, file => {
    const read = key => file.querySelector(`[data-branch-file="${key}"]`).value;
    return { path: read("path"), check: read("check"), content: read("content"), previousSha256: read("previousSha256") || null };
  });
  const changes = [{ path, check, content, previousSha256 }, ...extraFiles];
  const absolute = value => value.startsWith("/") && value.trim() === value && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);
  const plainText = (value, maxBytes) => value.isWellFormed() && new TextEncoder().encode(value).length <= maxBytes &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(value);
  if (!absolute(repositoryPath) || !absolute(outputPath) || repositoryPath === outputPath) throw new Error("Choose the local checkout and a separate private output folder by absolute path.");
  if (!validGitBranch(base) || !validGitBranch(head) || !matches(gitCommit, baseSha) || base === head || base.startsWith(head + "/") || head.startsWith(base + "/")) {
    throw new Error("Enter distinct Git branch names and the exact 40-character base commit SHA.");
  }
  if (!plainText(title, 240) || !title.trim() || /[\p{Cc}\p{Cf}]/u.test(title) || !plainText(body, githubIssueBranchBodyLimit)) {
    throw new Error("Enter a title of up to 240 UTF-8 bytes and an optional plain-text description of up to 12 KiB.");
  }
  if (changes.length > githubIssueBranchMaxFiles || changes.some(({ path, check, content, previousSha256 }) =>
    !path || path.startsWith("/") || !Object.hasOwn(githubIssueBranchFileTypes, check) || !githubIssueBranchFileTypes[check].test(path) ||
    !content.trim() || !plainText(content, githubIssueBranchFileLimit) || (previousSha256 !== null && !matches(gitReviewHash, previousSha256)))) {
    throw new Error("Choose a relative file path matching the verification type and up to 16 KiB of final text. A replacement needs the current 64-character SHA-256.");
  }
  if (!acceptLocalAuthor) throw new Error("Approve the displayed local commit author before reviewing.");
  return { repositoryPath, outputPath, base, baseSha, head, title, body,
    ...(changes.length === 1 ? { change: changes[0] } : { changes }), acceptLocalAuthor, review: true };
}

async function reviewGitHubIssueBranch(source) {
  const request = githubIssueBranchRequest();
  clearGitHubIssueBranchReview();
  const revision = githubIssueBranchRevision;
  const { action, preview } = await post(taskEndpoint(source.taskId) + "/github-issue-branch-review", request);
  if (githubIssueBranchSource !== source || githubIssueBranchRevision !== revision) return;
  const changes = request.changes ?? [request.change];
  const reviewed = request.changes && !preview?.change ? preview?.changes : !request.changes && !preview?.changes ? [preview?.change] : null;
  if (preview?.sourceTaskId !== source.taskId || !githubIssueBranchIssueFields.every(key => preview.issue?.[key] === source.issue[key]) ||
      !githubIssueBranchFields.every(key => preview[key] === request[key]) || !Array.isArray(reviewed) || reviewed.length !== changes.length ||
      !changes.every((change, index) => githubIssueBranchChangeFields.every(key => reviewed[index]?.[key] === change[key])) ||
      preview.actor?.name !== "Personal Agent" || preview.actor.email !== "personal-agent@local.invalid" || !matches(/^[a-f0-9]{48}$/, action?.approvalId) ||
      !matches(gitReviewHash, action.reviewSha256) || Object.keys(action).length !== 2) {
    throw new Error("The Mac did not return the exact issue, local author, checkout, destination, and file change for review.");
  }
  const proofs = await Promise.all(changes.map(async change => {
    const bytes = new TextEncoder().encode(change.content);
    const fileSha = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return { ...change, bytes: bytes.length, hash: Array.from(fileSha, byte => byte.toString(16).padStart(2, "0")).join("") };
  }));
  if (githubIssueBranchSource !== source || githubIssueBranchRevision !== revision) return;
  const { issue, actor } = preview;
  const fileDetails = change => [["File path", change.path], ["File operation", change.previousSha256 ? "Replace existing file" : "Create new file"],
    ["Current file SHA-256", change.previousSha256], ["New file SHA-256", change.hash], ["New file size", `${change.bytes} UTF-8 bytes`], ["File check", readable(change.check)]];
  githubIssueBranchReview = { requestId: crypto.randomUUID(), action };
  setMetadata("github-issue-branch-details", [["GitHub issue", `${issue.owner}/${issue.repo} #${issue.number}`], ["Issue body SHA-256", issue.bodySha256],
    ["Local repository", preview.repositoryPath], ["Private output folder", preview.outputPath], ["Base branch", preview.base], ["Base commit", preview.baseSha],
    ["New local branch", preview.head], ["Local author", `${actor.name} <${actor.email}>`], ...fileDetails(proofs[0])]);
  setText("github-issue-branch-preview-title", preview.title);
  setText("github-issue-branch-preview-body", preview.body || "No description was entered.");
  setText("github-issue-branch-preview-content", proofs[0].content);
  const extra = byId("github-issue-branch-preview-extra");
  for (const proof of proofs.slice(1)) {
    const list = element("dl", null, "metadata");
    for (const [key, value] of fileDetails(proof)) {
      if (value) list.append(element("dt", key), element("dd", value));
    }
    const text = element("pre", proof.content, "command-text");
    text.tabIndex = 0;
    text.setAttribute("aria-label", `Reviewed file text for ${proof.path}`);
    extra.append(list, text);
  }
  extra.hidden = proofs.length === 1;
  byId("github-issue-branch-preview").hidden = false;
  updateGitHubIssueBranchControls();
  byId("github-issue-branch-preview-heading").focus();
}

function canCheckGitHubBranch(task) {
  return task?.action?.operation === githubBranchOperation && githubBranchTarget(task.action) && task.state === "blocked" &&
    task.reason === "action_outcome_unknown" && task.actionDispatched === true && task.grant?.revoked_at === null;
}

function gitTargetMetadata({ owner, repo, repositoryId, visibility, actor, base, baseSha, branch, headSha }) {
  return [["GitHub repository", `${owner}/${repo}`], ["Repository ID", repositoryId], ["Visibility", visibility],
    ["GitHub App", `${actor.appSlug} · App ${actor.appId} · installation ${actor.installationId}`], ["Reviewed base", `${base} · ${baseSha}`],
    ["Reviewed commit", headSha], ["New remote ref", `refs/heads/${branch}`]];
}

const issuePublicationProposalFields = ["base", "baseSha", "head", "headSha", "title", "body"];
const issuePublicationCheckFields = ["path", "kind", "name", "passed", "commit", "blob", "sha256"];
const issuePublicationFiles = source => source?.changes ?? [{ path: source?.path, check: source?.check, fileSha256: source?.fileSha256 }];

function validIssuePublicationFile(file) {
  return typeof file?.path === "string" && file.path.length <= 480 &&
    file.path.split("/").every(part => /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,119}$/u.test(part)) &&
    Object.hasOwn(githubIssueBranchFileTypes, file.check) && githubIssueBranchFileTypes[file.check].test(file.path) &&
    matches(gitReviewHash, file.fileSha256);
}

function issuePublicationTarget(task) {
  const source = task?.githubIssueBranchPublication;
  const files = issuePublicationFiles(source);
  if (!matches(taskIdPattern, task?.id) || task.mode !== githubIssueBranchMode || task.state !== "completed" ||
      task.source !== "direct" || task.runner !== "local" ||
      task.grant?.kind !== githubIssueBranchMode || task.grant.revoked_at !== null || task.result?.verified !== true ||
      !githubRepositoryIdentity(source) || !validGitIssueNumber(source.issueNumber) || !positiveId(source.issueId) ||
      !matches(taskIdPattern, source.sourceIssueTaskId) || source.sourceIssueTaskId === task.id || source.issueUrl !== gitIssuePath(source) ||
      !validGitBranch(source.base) || !validGitBranch(source.head) || source.base === source.head ||
      !matches(gitCommit, source.baseSha) || !matches(gitCommit, source.headSha) || source.baseSha === source.headSha ||
      ![source.issueBodySha256, source.patchSha256].every(hash => matches(gitReviewHash, hash)) ||
      typeof source.title !== "string" || !source.title.trim() || source.title.length > 256 || !source.title.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(source.title) ||
      typeof source.body !== "string" || source.body.length > 16_000 || !source.body.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Bidi_Control}]/u.test(source.body) ||
      !Array.isArray(files) || files.length < 1 || files.length > githubIssueBranchMaxFiles || !files.every(validIssuePublicationFile) ||
      new Set(files.map(file => file.path)).size !== files.length) return null;
  return source;
}

function showIssuePublicationControls() {
  const panel = githubIssuePublicationPanel;
  byId("github-issue-publication-options").hidden = !panel;
  byId("github-issue-publication-start").hidden = !!panel?.approval;
  byId("github-issue-publication-review").disabled = !panel || !!panel.busy;
  byId("github-issue-publication-preview").hidden = !panel?.approval;
  byId("github-issue-publication-approve").disabled = !panel?.approval || !!panel.busy;
  byId("github-issue-publication-close").disabled = !!panel?.busy || !!panel?.approval?.attempted;
}

function clearIssuePublicationReview(panel) {
  if (panel) panel.approval = undefined;
  setMetadata("github-issue-publication-details", []);
  setList("github-issue-publication-checks", []);
  for (const field of ["title", "body", "patch"]) setText(`github-issue-publication-${field}`, "");
  byId("github-issue-publication-empty-body").hidden = true;
}

function renderGitHubIssuePublication(task) {
  const source = issuePublicationTarget(task);
  const key = source ? JSON.stringify([task.id, source]) : null;
  if ((githubIssuePublicationPanel?.key ?? null) === key) return;
  clearIssuePublicationReview(githubIssuePublicationPanel);
  githubIssuePublicationPanel = source ? { key, taskId: task.id, source } : undefined;
  setText("github-issue-publication-error", "");
  showIssuePublicationControls();
  if (!source) return;
  const { owner, repo, issueNumber, head, headSha } = source;
  setMetadata("github-issue-publication-source-details", [["GitHub issue", `${owner}/${repo} #${issueNumber}`], ["Prepared branch", head],
    ["Checked commit", headSha], ...issuePublicationFiles(source).map(file => ["Changed file", file.path])]);
  byId("github-issue-publication-issue").href = gitIssuePath(source);
  byId("github-issue-publication-local-source").href = taskLink(source.sourceIssueTaskId);
}

async function reviewGitHubIssuePublication(panel) {
  const { action, review } = await post(taskEndpoint(panel.taskId) + "/branch-publication-review", { review: true });
  if (githubIssuePublicationPanel !== panel) return;
  const { source } = panel;
  const issue = review?.source;
  const filesApproved = issuePublicationFiles(source);
  const validCheck = (check, file) => check?.path === file.path && check.kind === file.check && check.sha256 === file.fileSha256 &&
    check.passed === true && check.commit === source.headSha && matches(gitCommit, check.blob) &&
    typeof check.name === "string" && !!check.name.trim() && check.name.length <= 200 && check.name.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(check.name);
  if (!githubBranchTarget(review) || review.branch !== source.head ||
      ![...gitRepoIdentity, "issueNumber", ...issuePublicationProposalFields, "patchSha256"].every(field => review[field] === source[field]) ||
      typeof review.patch !== "string" || !review.patch || !review.patch.isWellFormed() || review.patch.length > 480_000 ||
      !Array.isArray(review.files) || review.files.length !== filesApproved.length || new Set(review.files).size !== filesApproved.length ||
      !filesApproved.every(file => review.files.includes(file.path)) || !Array.isArray(review.checks) || review.checks.length !== filesApproved.length ||
      !filesApproved.every((file, index) => validCheck(review.checks[index], file)) ||
      issue?.localTaskId !== panel.taskId || issue.issueTaskId !== source.sourceIssueTaskId ||
      !["issueId", "issueNumber", "issueUrl", "issueBodySha256", "repositoryId"].every(field => issue[field] === source[field]) ||
      action?.operation !== githubBranchOperation || Object.keys(action).length !== 3 ||
      !matches(/^[a-f0-9]{48}$/, action.approvalId) || !matches(gitReviewHash, action.reviewSha256)) {
    throw new Error("The Mac did not return the exact prepared branch, source issue, and checked file for publication.");
  }
  const { owner, repo, issueNumber, files, patchSha256 } = review;
  const proposal = Object.fromEntries(issuePublicationProposalFields.map(field => [field, review[field]]));
  const tests = review.checks.map(check => Object.fromEntries(issuePublicationCheckFields.map(field => [field, check[field]])));
  const encoder = new TextEncoder();
  const patch = encoder.encode(review.patch);
  if (patch.length > 480_000) throw new Error("The returned patch exceeds the review size limit.");
  const canonical = encoder.encode(JSON.stringify({ repository: `${owner}/${repo}`, issueNumber, ...proposal, files, patchSha256, tests }));
  const [patchHash, reviewHash] = await Promise.all([patch, canonical].map(async bytes => {
    const result = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(result, byte => byte.toString(16).padStart(2, "0")).join("");
  }));
  if (githubIssuePublicationPanel !== panel) return;
  if (patchHash !== patchSha256 || reviewHash !== action.reviewSha256) throw new Error("The displayed patch or verified check does not match the publication review hash.");
  panel.approval = { action, requestId: crypto.randomUUID(), attempted: false };
  setMetadata("github-issue-publication-details", [...gitTargetMetadata(review), ["Source issue", `#${issueNumber}`],
    ["Issue body SHA-256", issue.issueBodySha256], ...tests.flatMap(test => [["Changed file", test.path], ["File SHA-256", test.sha256]]), ["Patch SHA-256", patchSha256]]);
  setText("github-issue-publication-title", review.title);
  setText("github-issue-publication-body", review.body);
  byId("github-issue-publication-empty-body").hidden = !!review.body;
  setList("github-issue-publication-checks", tests.map(check => `${check.path} · ${check.name}`));
  setText("github-issue-publication-patch", review.patch);
  showIssuePublicationControls();
  byId("github-issue-publication-preview-heading").focus();
}

function verifiedGitHubBranch(task) {
  const action = task?.action;
  if (action?.operation !== githubBranchOperation || !githubBranchTarget(action)) return false;
  const { owner, repo, repositoryId, actor, branch, headSha } = action;
  const receipt = task.result?.receipt;
  const location = `https://github.com/${owner}/${repo}`;
  return task.result?.verified === true && receipt?.provider === "github" && receipt.owner === owner && receipt.repo === repo &&
    receipt.repositoryId === repositoryId && validGitActor(receipt.actor) && ["appId", "appSlug", "installationId"].every(key => receipt.actor[key] === actor[key]) &&
    receipt.ref === `refs/heads/${branch}` && receipt.sha === headSha && receipt.url === `${location}/tree/${branch}` &&
    receipt.commitUrl === `${location}/commit/${headSha}` && receipt.reviewedCompareUrl === gitComparePath(action);
}

function renderGitHubBranchReceipt(task, target) {
  const action = task.action;
  if (action?.operation !== githubBranchOperation || !githubBranchTarget(action)) return;
  const { owner, repo, branch, headSha } = action;
  const base = `https://github.com/${owner}/${repo}`;
  const url = `${base}/tree/${branch}`;
  const commitUrl = `${base}/commit/${headSha}`;
  const reviewedCompareUrl = gitComparePath(action);
  if (verifiedGitHubBranch(task)) {
    for (const [label, href] of [[task.result.receipt.observed === true ? "Open observed GitHub branch" : "Open verified GitHub branch", url],
      ["Open reviewed commit", commitUrl], ["Compare the reviewed commits", reviewedCompareUrl]]) {
      if (target.childNodes.length) target.append(document.createTextNode(" · "));
      const link = appendLink(target, label, href);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
    target.hidden = false;
  } else if (task.reason === "action_outcome_unknown") {
    target.textContent = `Check ${owner}/${repo} for refs/heads/${branch} at ${headSha} before approving another publication.`;
    target.hidden = false;
  }
}

function renderGitHubIssueReceipt(task, target) {
  const { action, result } = task;
  const pull = action?.operation === githubPullCommentOperation && githubCommentTarget(action, true);
  const label = action?.operation === githubIssueLabelOperation && githubIssueLabelTarget(action);
  if (!pull && !label && (action?.operation !== githubIssueOperation || !githubIssueTarget(action))) return;
  const receipt = result?.receipt;
  const issueUrl = pull ? gitPullPath(action) : gitIssuePath(action);
  const commentId = positiveId(receipt?.commentId) ? String(receipt.commentId) : receipt?.commentId;
  const commentUrl = matches(/^[1-9][0-9]{0,29}$/, commentId) ? `${issueUrl}#issuecomment-${commentId}` : null;
  let link;
  if (label && result?.verified === true && receipt?.provider === "github" && receipt.operation === githubIssueLabelOperation &&
      receipt.repositoryId === action.repositoryId && receipt.issueNumber === action.issueNumber && receipt.actor?.botLogin === action.botLogin &&
      receipt.labelName === action.labelName && ["added", "already_present"].includes(receipt.outcome) && receipt.url === issueUrl) {
    link = appendLink(target, "Open the verified GitHub issue", issueUrl);
  } else if (!label && result?.verified === true && receipt?.provider === "github" && receipt.operation === action.operation &&
      receipt.repositoryId === action.repositoryId && (pull ? receipt.pullNumber === action.pullNumber : receipt.issueNumber === action.issueNumber) &&
      receipt.actor?.botLogin === action.botLogin && receipt.bodySha256 === action.bodySha256 && commentUrl && receipt.url === commentUrl) {
    link = appendLink(target, pull ? "Open the verified GitHub pull request comment" : "Open the verified GitHub comment", commentUrl);
  } else if (task.reason === "action_outcome_unknown" || (task.reason === "grant_revoked" && task.actionDispatched === true)) {
    link = appendLink(target, pull ? "Check the approved GitHub pull request" : "Check the approved GitHub issue", issueUrl);
  }
  if (!link) return;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  target.hidden = false;
}

function githubDraftPrTarget(value) {
  return value?.operation === githubDraftPrOperation && githubRepositoryTarget(value) && matches(taskIdPattern, value.publicationTaskId) &&
    validGitBranch(value.base) && validGitBranch(value.head) && value.base !== value.head &&
    matches(gitCommit, value.baseSha) && matches(gitCommit, value.headSha) && value.baseSha !== value.headSha &&
    typeof value.title === "string" && !!value.title.trim() && value.title.length <= 256 && value.title.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value.title) &&
    typeof value.body === "string" && value.body.length <= 16_000 && value.body.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value.body) &&
    matches(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?\[bot\]$/, value.botLogin) && positiveId(value.botUserId) &&
    value.compareUrl === gitComparePath(value) && value.acceptMutableRefs === true;
}

function gitDraftPrMetadata(review) {
  return [...gitIssueTargetMetadata(review), ["Bot account ID", review.botUserId], ["State to create", "Draft"],
    ["New branch", review.head], ["Head commit", review.headSha], ["Base branch", review.base], ["Base commit", review.baseSha]];
}

function verifiedGitHubDraftPr(task) {
  const { action, result } = task;
  if (!githubDraftPrTarget(action)) return null;
  const receipt = result?.receipt;
  const url = positiveId(receipt?.number) ? gitPullPath({ ...action, pullNumber: receipt.number }) : null;
  const checkedFields = ["operation", "repositoryId", "head", "headSha", "base", "baseSha", "botLogin", "botUserId"];
  if (result?.verified !== true || receipt?.provider !== "github" || receipt.draft !== true || !positiveId(receipt.id) || !url ||
      typeof receipt.url !== "string" || receipt.url.toLowerCase() !== url || !checkedFields.every(key => receipt[key] === action[key])) return null;
  const { owner, repo, repositoryId, headSha } = action;
  return { owner, repo, repositoryId, number: receipt.number, headSha, url };
}

function renderGitHubDraftPrReceipt(task, target) {
  const { action } = task;
  if (!githubDraftPrTarget(action)) return;
  const verified = verifiedGitHubDraftPr(task);
  const uncertain = task.reason === "action_outcome_unknown" || (task.reason === "grant_revoked" && task.actionDispatched === true);
  if (!verified && !uncertain) return;
  const link = appendLink(target, verified ? "Open the verified GitHub draft pull request" : "Check pull requests in the approved repository",
    verified ? verified.url : `https://github.com/${action.owner}/${action.repo}/pulls`);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  target.hidden = false;
}

function githubPrChecksDetails({ owner, repo, repositoryId, number, headSha }) {
  return [["GitHub repository", `${owner}/${repo}`], ["Repository ID", repositoryId], ["Pull request", `#${number}`], ["Commit", headSha]];
}

function renderGitHubPrChecksPanel(task) {
  const target = matches(taskIdPattern, task?.id) && task.state === "completed" && task.actionDispatched === true && task.grant?.kind === "external-action" &&
    task.grant.revoked_at === null ? verifiedGitHubDraftPr(task) : null;
  const key = target ? JSON.stringify([task.id, target]) : null;
  if ((githubPrChecksPanel?.key ?? null) === key) return;
  githubPrChecksPanel = target ? { key, taskId: task.id, target } : undefined;
  byId("github-pr-checks-options").hidden = !target;
  setText("github-pr-checks-error", "");
  setMetadata("github-pr-checks-details", target ? githubPrChecksDetails(target) : []);
  updateGitHubPrChecksControls();
  if (githubPrChecksPanel) void refreshGitHubPrChecksAccess(githubPrChecksPanel);
}

function updateGitHubPrChecksControls() {
  const panel = githubPrChecksPanel;
  const button = byId("github-pr-checks-start");
  button.hidden = !panel?.access;
  button.disabled = !panel?.access || panel.busy;
  if (!panel) {
    setText("github-pr-checks-status", "");
    return;
  }
  const { target, access, accessError, busy } = panel;
  setText("github-pr-checks-status", accessError || (busy ? "Queuing this read-only check…" : access === undefined ? "Checking GitHub read access…" :
    access ? "Read the check runs and commit statuses GitHub reports for this SHA." :
      `Link the read-only GitHub Checks App for ${target.owner}/${target.repo} in Terminal with npm run github:app -- --pr-checks connect.`));
}

function refreshGitHubPrChecksAccess(panel) {
  if (panel.accessRequest) return panel.accessRequest;
  panel.accessRequest = (async () => {
    try {
      const { githubChecks } = await call("/api/external-actions");
      if (githubPrChecksPanel !== panel) return false;
      panel.accessError = "";
      panel.access = githubChecks?.status === "connected" && gitRepoIdentity.every(key => githubChecks[key] === panel.target[key]);
      return panel.access;
    } catch {
      if (githubPrChecksPanel === panel) {
        panel.access = false;
        panel.accessError = "GitHub read access could not be checked. Refresh the task to try again.";
      }
      return false;
    }
  })().finally(() => {
    panel.accessRequest = null;
    if (githubPrChecksPanel === panel) updateGitHubPrChecksControls();
  });
  return panel.accessRequest;
}

function githubPrChecksTarget(value) {
  return matches(taskIdPattern, value?.sourceTaskId) && matches(gitOwner, value.owner) && matches(gitRepo, value.repo) &&
    ![".", ".."].includes(value.repo) && !value.repo.endsWith(".git") && positiveId(value.repositoryId) && positiveId(value.number) &&
    matches(gitCommit, value.headSha) && typeof value.url === "string" && value.url.toLowerCase() === gitPullPath({ ...value, pullNumber: value.number });
}

const gitCiText = value => typeof value === "string" && !!value.trim() && value.length <= 600 && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);
const githubRunStates = new Set(["queued", "in_progress", "completed", "waiting", "requested", "pending"]);
const githubRunConclusions = new Set(["action_required", "cancelled", "failure", "neutral", "success", "skipped", "stale", "timed_out", "startup_failure"]);
const githubCommitStates = new Set(["pending", "success", "failure", "error"]);

function githubPrChecksEvidence(result, target) {
  const checks = result?.githubChecks;
  if (result?.verified !== true || checks?.headSha !== target.headSha || !validGitBranch(checks.head) || !validGitBranch(checks.base) || !matches(gitCommit, checks.baseSha) ||
      typeof checks.draft !== "boolean" || !["open", "closed"].includes(checks.state) || typeof checks.limited !== "boolean" ||
      !Array.isArray(checks.checkRuns) || !Array.isArray(checks.statuses) || checks.checkRuns.length > 40 || checks.statuses.length > 40 ||
      !checks.checkRuns.every(run => gitCiText(run?.name) && githubRunStates.has(run.status) &&
        (run.status === "completed" ? githubRunConclusions.has(run.conclusion) : run.conclusion === null)) ||
      !checks.statuses.every(status => gitCiText(status?.context) && githubCommitStates.has(status.state))) return null;
  return checks;
}

function renderGitHubPrChecksTask(task) {
  const target = task?.mode === githubPrChecksMode && githubPrChecksTarget(task.githubChecks) ? task.githubChecks : null;
  byId("task-github-pr-checks").hidden = !target;
  if (!target) return;
  const checked = githubPrChecksEvidence(task.result, target);
  setMetadata("task-github-pr-checks-details", [...githubPrChecksDetails(target), ...(checked ? [["Head branch", checked.head], ["Base branch", checked.base],
    ["Observed base commit", checked.baseSha], ["Pull request state", checked.merged === true && checked.state === "closed" ? "Merged" : readable(checked.state)],
    ["Draft", checked.draft ? "Yes" : "No"]] : [])]);
  byId("task-github-pr-checks-source").href = taskLink(target.sourceTaskId);
  byId("task-github-pr-checks-pr").href = gitPullPath({ ...target, pullNumber: target.number });
  const runs = checked?.checkRuns.map(run => [run.name, positiveId(run.appId) ? `App ${run.appId}` : null,
    readable(run.status), readable(run.conclusion)].filter(Boolean).join(" · ")) ?? [];
  const statuses = checked?.statuses.map(status => [status.context, readable(status.state)].join(" · ")) ?? [];
  setList("task-github-pr-checks-runs", runs);
  setList("task-github-pr-checks-statuses", statuses);
  byId("task-github-pr-checks-runs-section").hidden = !runs.length;
  byId("task-github-pr-checks-statuses-section").hidden = !statuses.length;
  setText("task-github-pr-checks-status", checked?.limited ? "GitHub returned a limited list for this commit." : checked && !runs.length && !statuses.length ?
    "GitHub reported no check runs or commit statuses for this commit." : task.state === "completed" && !checked ?
      "The saved response does not establish check results for the approved commit." : "");
}

function resetGitHubDraftPrReview(panel) {
  if (panel) panel.review = undefined;
  byId("github-draft-pr-risk").checked = false;
  byId("github-draft-pr-compare").replaceChildren();
  setMetadata("github-draft-pr-details", []);
  setText("github-draft-pr-title-text", "");
  setText("github-draft-pr-body", "");
  byId("github-draft-pr-empty-body").hidden = true;
}

function renderGitHubDraftPrControls() {
  const panel = githubDraftPrPanel;
  byId("github-draft-pr-options").hidden = !panel;
  if (!panel) return;
  const { access, accessError, publication, review, busy } = panel;
  const available = access === true;
  setText("github-draft-pr-status", accessError || (access === undefined ? "Checking GitHub draft pull request access…" : available ? "" :
    `Link a GitHub App for draft pull requests in the ${publication.owner}/${publication.repo} repository with npm run github:app -- --pull-requests connect.`));
  byId("github-draft-pr-start").hidden = !available || !!review;
  byId("github-draft-pr-risk").disabled = !!busy;
  byId("github-draft-pr-review").disabled = !available || !!busy || !byId("github-draft-pr-risk").checked;
  byId("github-draft-pr-preview").hidden = !review;
  byId("github-draft-pr-approve").disabled = !review || !!busy;
  byId("github-draft-pr-close").disabled = !!busy;
}

function renderGitHubDraftPrPanel(task) {
  const eligible = matches(taskIdPattern, task?.id) && task.state === "completed" && task.grant?.kind === "external-action" &&
    task.grant.revoked_at === null && verifiedGitHubBranch(task);
  const key = eligible ? JSON.stringify([task.id, task.action]) : null;
  if ((githubDraftPrPanel?.key ?? null) === key) return;
  const panel = key ? { key, taskId: task.id, publication: task.action } : undefined;
  resetGitHubDraftPrReview(githubDraftPrPanel);
  githubDraftPrPanel = panel;
  setText("github-draft-pr-error", "");
  renderGitHubDraftPrControls();
  if (panel) void refreshGitHubDraftPrAccess(panel);
}

function refreshGitHubDraftPrAccess(panel) {
  if (panel.accessRequest) return panel.accessRequest;
  panel.accessRequest = (async () => {
    try {
      const { githubPullRequest } = await call("/api/external-actions");
      if (githubDraftPrPanel !== panel) return false;
      const matchesRepo = githubPullRequest?.status === "connected" &&
        gitRepoIdentity.every(key => githubPullRequest[key] === panel.publication[key]);
      panel.accessError = "";
      if (!matchesRepo && panel.access === true && !panel.review?.attempted) {
        resetGitHubDraftPrReview(panel);
        setText("github-draft-pr-error", "GitHub draft pull request access changed. Review again after linking the repository.");
      }
      panel.access = matchesRepo;
      return matchesRepo;
    } catch {
      if (githubDraftPrPanel === panel) panel.accessError = "GitHub draft pull request access could not be checked.";
      return false;
    }
  })().finally(() => {
    panel.accessRequest = null;
    if (githubDraftPrPanel === panel) renderGitHubDraftPrControls();
  });
  return panel.accessRequest;
}

async function reviewGitHubDraftPr(panel) {
  if (!await refreshGitHubDraftPrAccess(panel) || githubDraftPrPanel !== panel || !byId("github-draft-pr-risk").checked) {
    throw new Error("Check the GitHub App access and the branch acknowledgment before reviewing.");
  }
  const { action, review } = await post(taskEndpoint(panel.taskId) + "/draft-pull-request-review", { review: true, acceptMutableRefs: true });
  const source = panel.publication;
  if (!githubDraftPrTarget(review) || review.publicationTaskId !== panel.taskId ||
      ![...gitRepoIdentity, "visibility", "base", "baseSha", "headSha"].every(key => review[key] === source[key]) || review.head !== source.branch ||
      action?.operation !== githubDraftPrOperation || Object.keys(action).length !== 3 ||
      !matches(/^[a-f0-9]{48}$/, action.approvalId) || !matches(gitReviewHash, action.reviewSha256)) {
    throw new Error("The Mac did not return the exact draft pull request for the reviewed branch.");
  }
  const pinned = Object.fromEntries(gitDraftPrFields.map(field => [field, review[field]]));
  const bytes = new TextEncoder().encode(JSON.stringify(pinned));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("") !== action.reviewSha256) {
    throw new Error("The displayed draft does not match its review hash.");
  }
  if (githubDraftPrPanel !== panel || !panel.access || !byId("github-draft-pr-risk").checked) return;
  panel.review = { action, requestId: crypto.randomUUID(), attempted: false };
  setMetadata("github-draft-pr-details", gitDraftPrMetadata(review));
  setText("github-draft-pr-title-text", review.title);
  setText("github-draft-pr-body", review.body);
  byId("github-draft-pr-empty-body").hidden = !!review.body;
  const link = appendLink(byId("github-draft-pr-compare"), "Compare the reviewed commits", review.compareUrl);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  renderGitHubDraftPrControls();
  byId("github-draft-pr-preview-heading").focus();
}

const mergeReviewFields = ["operation", "owner", "repo", "repositoryId", "visibility", "actor", "pullNumber", "pullId", "url", "title", "base", "baseSha", "head", "headSha", "mergeMethod"];
const mergeActorFields = ["type", "appId", "appSlug", "installationId"];
const mergeReviewMatches = (target, writer) => [...gitRepoIdentity, "visibility"].every(key => target?.[key] === writer?.[key]) &&
  mergeActorFields.every(key => target?.actor?.[key] === writer?.actor?.[key]);

function clearGitHubMergeReview() {
  githubMergeRevision++;
  githubMergeReview = undefined;
  byId("github-pr-merge-preview").hidden = true;
  byId("github-pr-merge-grant").checked = false;
  setMetadata("github-pr-merge-details", []);
  byId("github-pr-merge-preview-link").replaceChildren();
  updateGitHubReviewControls();
}

async function refreshGitHubMergeStatus() {
  const request = ++githubMergeStatusRequest;
  let writer;
  let message = "GitHub merge-check access could not be checked.";
  try {
    const { githubMerge } = await call("/api/external-actions");
    if (githubMerge?.status === "connected" && githubRepositoryTarget(githubMerge) && validGitActor(githubMerge.actor)) writer = githubMerge;
    message = writer ? "" : "Link a read-only GitHub merge-check App with npm run github:app -- --pr-merge-check connect.";
  } catch { /* Keep the existing task receipt available for recovery. */ }
  if (request !== githubMergeStatusRequest || !isGitHubMergeMode()) return;
  if (!mergeReviewMatches(writer, githubMergeWriter) && !githubMergeReview?.attempted) clearGitHubMergeReview();
  githubMergeWriter = writer;
  setText("github-pr-merge-status", message);
  setMetadata("github-pr-merge-destination", writer ? [["Repository", `${writer.owner}/${writer.repo}`],
    ["Visibility", writer.visibility], ["GitHub App", writer.actor.appSlug]] : []);
  updateGitHubReviewControls();
  return writer;
}

async function reviewGitHubMerge() {
  const writer = githubMergeWriter;
  const number = byId("github-pr-merge-number").value;
  const pullNumber = Number(number);
  if (!writer || !/^[1-9][0-9]*$/.test(number) || !validGitIssueNumber(pullNumber)) throw new Error("Choose one exact pull request number from the linked repository.");
  clearGitHubMergeReview();
  const revision = githubMergeRevision;
  const { action, review } = await post("/api/github/pr-merge-review", { pullNumber });
  if (revision !== githubMergeRevision || !isGitHubMergeMode()) return;
  if (!githubMergeTarget(review) || !mergeReviewMatches(review, writer) || review.pullNumber !== pullNumber || action?.operation !== githubMergeOperation ||
      Object.keys(action).length !== 3 || !matches(/^[a-f0-9]{48}$/, action.approvalId) || !matches(gitReviewHash, action.reviewSha256)) {
    throw new Error("The Mac did not return the exact GitHub pull request and read account for review.");
  }
  const canonical = Object.fromEntries(mergeReviewFields.map(key => [key, review[key]]));
  canonical.actor = Object.fromEntries(mergeActorFields.map(key => [key, review.actor[key]]));
  const hash = await driveTextDigest(new TextEncoder().encode(JSON.stringify(canonical)));
  if (revision !== githubMergeRevision || !isGitHubMergeMode()) return;
  if (hash !== action.reviewSha256) throw new Error("The GitHub pull request check does not match its review hash.");
  githubMergeReview = { action, requestId: crypto.randomUUID(), attempted: false };
  setMetadata("github-pr-merge-details", [["Pull request", `#${review.pullNumber} · ${review.title}`], ["Repository ID", review.repositoryId],
    ["Read-only App", review.actor.appSlug], ["Reviewed base", `${review.base} · ${review.baseSha}`], ["Reviewed head", `${review.head} · ${review.headSha}`]]);
  const link = appendLink(byId("github-pr-merge-preview-link"), "Open this pull request on GitHub", review.url);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  byId("github-pr-merge-preview").hidden = false;
  updateGitHubReviewControls();
  byId("github-pr-merge-preview-title").focus();
}

function updateGitHubReviewControls() {
  byId("github-pr-merge-review").disabled = githubMergeBusy || !githubMergeWriter;
  byId("github-pr-merge-grant").disabled = !githubMergeReview;
  byId("github-review-branch").disabled = githubBranchReviewBusy || githubBranchStatus !== "connected";
  byId("github-branch-grant").disabled = !githubBranchReview;
  byId("github-issue-comment-number").disabled = !githubIssueWriter;
  byId("github-issue-comment-body").disabled = !githubIssueWriter;
  byId("github-issue-comment-review").disabled = githubIssueReviewBusy || !githubIssueWriter;
  byId("github-issue-comment-grant").disabled = !githubIssueReview;
  byId("github-issue-label-number").disabled = githubIssueWriter?.labels !== true;
  byId("github-issue-label-name").disabled = githubIssueWriter?.labels !== true;
  byId("github-issue-label-review").disabled = githubIssueLabelReviewBusy || githubIssueWriter?.labels !== true;
  byId("github-issue-label-grant").disabled = !githubIssueLabelReview;
  byId("github-pr-comment-number").disabled = githubIssueWriter?.prComments !== true;
  byId("github-pr-comment-body").disabled = githubIssueWriter?.prComments !== true;
  byId("github-pr-comment-review").disabled = githubPullCommentReviewBusy || githubIssueWriter?.prComments !== true;
  byId("github-pr-comment-grant").disabled = !githubPullCommentReview;
  updateComposerSubmit();
}

function updateComposerSubmit() {
  const branch = isGitHubBranchMode();
  const issue = isGitHubIssueMode();
  const label = isGitHubIssueLabelMode();
  const pull = isGitHubPullCommentMode();
  const mergeCheck = isGitHubMergeMode();
  const driveTextEdit = isDriveTextMode();
  const driveTextUpload = isDriveTextUploadMode();
  byId("composer-submit").textContent = branch ? "Approve and publish branch" : issue ? "Approve and post comment" : label ? "Approve and add label" :
    pull ? "Approve and post PR comment" : mergeCheck ? "Approve GitHub merge check" : driveTextEdit ? "Approve and replace Drive text" : driveTextUpload ? "Approve and create Drive text file" :
      byId("task-mode").value === "drive-folder" ? "Approve and create Drive folder" : "Send task";
  byId("composer-submit").hidden = (branch && !githubBranchReview) || (issue && !githubIssueReview) || (label && !githubIssueLabelReview) ||
    (pull && !githubPullCommentReview) || (mergeCheck && !githubMergeReview) || (driveTextEdit && !driveTextReview) || (driveTextUpload && !driveTextUploadReview) ||
    (isSlackComposer() && (slackBatchDrafts.length > 0 || slackHandoffSelected())) ||
    (byId("task-mode").value === "calendar" && (calendarChecking || calendarView?.status !== "connected"));
  if (isGitHubDraftReleaseMode()) {
    byId("composer-submit").textContent = "Approve and create GitHub draft release";
    byId("composer-submit").hidden = !githubDraftReleaseReview;
  } else if (isGitHubRepositoryDescriptionMode()) {
    byId("composer-submit").textContent = "Approve and update GitHub repository description";
    byId("composer-submit").hidden = !githubRepositoryDescriptionReview;
  } else if (isDriveShareMode()) {
    byId("composer-submit").textContent = "Approve and share Drive file";
    byId("composer-submit").hidden = !driveShareReview;
  }
}

function clearGitHubBranchReview() {
  githubBranchRevision++;
  githubBranchReview = undefined;
  byId("github-branch-preview").hidden = true;
  byId("github-branch-grant").checked = false;
  setMetadata("github-branch-details", []);
  byId("github-branch-checks").replaceChildren();
  setText("github-branch-patch", "");
  updateGitHubReviewControls();
}

async function refreshGitHubBranchStatus() {
  const request = ++githubBranchStatusRequest;
  githubBranchStatus = undefined;
  updateGitHubReviewControls();
  setText("github-branch-status", "Checking GitHub App publication access…");
  try {
    const { github } = await call("/api/external-actions");
    if (!isGitHubBranchMode() || request !== githubBranchStatusRequest) return;
    githubBranchStatus = github?.status;
    setText("github-branch-status", githubBranchStatus === "connected" ? "GitHub App publication is available." : "Link the repository-scoped GitHub App on this Mac before reviewing a branch.");
  } catch {
    if (!isGitHubBranchMode() || request !== githubBranchStatusRequest) return;
    setText("github-branch-status", "GitHub App publication access could not be checked.");
  } finally {
    if (request === githubBranchStatusRequest) updateGitHubReviewControls();
  }
}

function parseGitHubReviewRequest(text) {
  const keys = ["repository", "owner", "repo", "issueNumber", "base", "baseSha", "head", "headSha", "title", "body", "checks", "approved"];
  if (new TextEncoder().encode(text).length > 48_000) throw new Error("Choose a UTF-8 review request under 48 KB.");
  let value;
  try { value = JSON.parse(text); } catch { throw new Error("Enter or select a valid GitHub review request JSON file."); }
  if (!value || Array.isArray(value) || typeof value !== "object" || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error("Use the local GitHub review request JSON with the checkout, base, head, and targeted checks.");
  }
  return value;
}

async function reviewGitHubBranch(revision) {
  const branch = byId("github-new-branch").value;
  if (!validGitBranch(branch)) throw new Error("Enter the exact new Git branch name.");
  const reviewRequest = parseGitHubReviewRequest(byId("github-review-request").value);
  if (branch === reviewRequest.base) throw new Error("Choose a branch name different from the reviewed base.");
  const request = { reviewRequest, branch };
  if (new TextEncoder().encode(JSON.stringify(request)).length > 48_000) throw new Error("Choose a shorter GitHub review request.");
  const { action, review } = await post("/api/github/branch-review", request);
  if (!isGitHubBranchMode() || revision !== githubBranchRevision) return;
  const checkFields = ["path", "kind"];
  if (!githubBranchTarget(review) || review.branch !== branch || typeof reviewRequest.owner !== "string" || typeof reviewRequest.repo !== "string" ||
      review.owner !== reviewRequest.owner.toLowerCase() || review.repo !== reviewRequest.repo.toLowerCase() ||
      !["issueNumber", "title", "body", "base", "baseSha", "head", "headSha"].every(key => review[key] === reviewRequest[key]) ||
      !positiveId(review.issueNumber) || !validGitBranch(review.head) || typeof review.title !== "string" || typeof review.body !== "string" ||
      typeof review.patch !== "string" || !review.patch || review.patch.length > 480_000 || !matches(gitReviewHash, review.patchSha256) ||
      !Array.isArray(review.files) || !review.files.length || review.files.length > 100 || review.files.some(file => typeof file !== "string" || !file) ||
      !Array.isArray(review.checks) || !Array.isArray(reviewRequest.checks) || review.checks.length !== reviewRequest.checks.length || !review.checks.length || review.checks.length > 20 ||
      !review.checks.every((check, index) => check?.passed === true && typeof check.name === "string" && check.name && check.commit === review.headSha &&
        checkFields.every(key => typeof check[key] === "string" && check[key] === reviewRequest.checks[index]?.[key]) && review.files.includes(check.path)) ||
      action?.operation !== githubBranchOperation || !matches(/^[a-f0-9]{48}$/, action.approvalId) || !matches(gitReviewHash, action.reviewSha256) ||
      Object.keys(action).length !== 3) throw new Error("The Mac did not return the exact GitHub branch review.");
  const bytes = new TextEncoder().encode(review.patch);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (!isGitHubBranchMode() || revision !== githubBranchRevision) return;
  if (bytes.length > 480_000 || Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("") !== review.patchSha256) {
    throw new Error("The returned patch does not match its review hash.");
  }

  const { issueNumber, title, head, files } = review;
  githubBranchReview = { action, requestId: crypto.randomUUID() };
  setMetadata("github-branch-details", [...gitTargetMetadata(review), ["Issue", `#${issueNumber} · ${title}`], ["Reviewed local head", head],
    ["Patch SHA-256", review.patchSha256], ["Changed files", files.join("\n")]]);
  byId("github-branch-checks").replaceChildren(...review.checks.map(check => element("li", `${check.path} · ${check.name}`)));
  setText("github-branch-patch", review.patch);
  byId("github-branch-preview").hidden = false;
  updateGitHubReviewControls();
  byId("github-branch-preview-title").focus();
}

function clearGitHubIssueReview(pull = false) {
  if (pull) {
    githubPullCommentRevision++;
    githubPullCommentReview = undefined;
  } else {
    githubIssueRevision++;
    githubIssueReview = undefined;
  }
  const prefix = pull ? "github-pr-comment" : "github-issue-comment";
  byId(prefix + "-preview").hidden = true;
  byId(prefix + "-grant").checked = false;
  setMetadata(prefix + "-details", []);
  byId(prefix + "-preview-link").replaceChildren();
  setText(prefix + "-preview-body", "");
  updateGitHubReviewControls();
}

function clearGitHubIssueLabelReview() {
  githubIssueLabelRevision++;
  githubIssueLabelReview = undefined;
  byId("github-issue-label-preview").hidden = true;
  byId("github-issue-label-grant").checked = false;
  setMetadata("github-issue-label-details", []);
  byId("github-issue-label-preview-link").replaceChildren();
  updateGitHubReviewControls();
}

async function refreshGitHubIssueWriter() {
  const request = ++githubIssueWriterRequest;
  let writer;
  let message = "GitHub issue comment access could not be checked. Select this task type again to refresh it.";
  try {
    const { githubIssue } = await call("/api/external-actions");
    if (githubIssue?.status === "connected" && githubRepositoryTarget(githubIssue) &&
        matches(/^[a-f0-9]{48}$/, githubIssue.bindingId) && matches(gitAppSlug, githubIssue.appSlug)) {
      writer = Object.fromEntries(gitIssueBindingFields.map(key => [key, githubIssue[key]]));
      message = "";
    } else {
      message = "Link a repository-scoped GitHub App for issue comments on this Mac with node scripts/github-app-account.mjs --issues connect.";
    }
  } catch { /* The composer shows the connection check failure. */ }
  if (request !== githubIssueWriterRequest || (!isGitHubIssueMode() && !isGitHubIssueLabelMode() && !isGitHubPullCommentMode())) return;
  const changed = gitIssueBindingFields.some(key => writer?.[key] !== githubIssueWriter?.[key]);
  githubIssueWriter = writer;
  if (changed) {
    clearGitHubIssueReview();
    clearGitHubIssueReview(true);
    clearGitHubIssueLabelReview();
  }
  setText("github-issue-comment-status", message);
  setMetadata("github-issue-comment-destination", writer ? gitIssueTargetMetadata({ ...writer, botLogin: `${writer.appSlug}[bot]` }) : []);
  setText("github-issue-label-status", writer ? (writer.labels === true ? "" : "GitHub issue labels are unavailable for the linked App.")
    : message.replace("issue comment", "issue label"));
  setMetadata("github-issue-label-destination", writer?.labels === true ? gitIssueTargetMetadata({ ...writer, botLogin: `${writer.appSlug}[bot]` }) : []);
  setText("github-pr-comment-status", writer ? (writer.prComments === true ? "" : "GitHub pull request comments are unavailable for the linked App.")
    : message.replace("issue comment", "pull request comment"));
  setMetadata("github-pr-comment-destination", writer?.prComments === true ? gitIssueTargetMetadata({ ...writer, botLogin: `${writer.appSlug}[bot]` }) : []);
  updateGitHubReviewControls();
  return writer;
}

async function reviewGitHubIssue(revision, writer, pull = false) {
  const prefix = pull ? "github-pr-comment" : "github-issue-comment";
  const resource = pull ? "pull request" : "issue";
  const numberField = pull ? "pullNumber" : "issueNumber";
  const urlField = pull ? "pullRequestUrl" : "issueUrl";
  const titleField = pull ? "pullRequestTitle" : "issueTitle";
  const operation = pull ? githubPullCommentOperation : githubIssueOperation;
  const current = () => pull ? isGitHubPullCommentMode() && revision === githubPullCommentRevision : isGitHubIssueMode() && revision === githubIssueRevision;
  const numberInput = byId(prefix + "-number").value;
  const number = Number(numberInput);
  const body = byId(prefix + "-body").value;
  if (!matches(/^[1-9][0-9]*$/, numberInput) || !validGitIssueNumber(number)) throw new Error(`Enter the exact GitHub ${resource} number.`);
  if (!body.trim() || !body.isWellFormed()) throw new Error("Enter the exact text of the comment.");
  const { action, review } = await post(`/api/github/${pull ? "pull-request" : "issue"}-comment-review`, { bindingId: writer.bindingId, [numberField]: number, body, review: true });
  if (!current()) return;
  if (!githubCommentTarget(review, pull) || (pull && review.operation !== operation) ||
      !["owner", "repo", "repositoryId", "visibility"].every(key => review[key] === writer[key]) ||
      review.botLogin !== `${writer.appSlug}[bot]` || review[numberField] !== number || review[urlField] !== (pull ? gitPullPath(review) : gitIssuePath(review)) ||
      typeof review[titleField] !== "string" || !review[titleField].trim() || review[titleField].length > 512 || review.body !== body ||
      action?.operation !== operation || Object.keys(action).length !== 3 ||
      !matches(/^[a-f0-9]{48}$/, action.approvalId) || action.bodySha256 !== review.bodySha256) {
    throw new Error(`The Mac did not return the exact GitHub ${resource} comment review.`);
  }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  if (!current()) return;
  if (Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("") !== review.bodySha256) {
    throw new Error("The returned comment does not match its review hash.");
  }

  const approved = { action, requestId: crypto.randomUUID(), attempted: false };
  if (pull) githubPullCommentReview = approved;
  else githubIssueReview = approved;
  setMetadata(prefix + "-details", [...gitIssueTargetMetadata(review), [pull ? "Pull request" : "Issue", `#${number} · ${review[titleField]}`],
    ["Comment SHA-256", review.bodySha256]]);
  const link = appendLink(byId(prefix + "-preview-link"), `Open the reviewed GitHub ${resource}`, review[urlField]);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  setText(prefix + "-preview-body", body);
  byId(prefix + "-preview").hidden = false;
  updateGitHubReviewControls();
  byId(prefix + "-preview-title").focus();
}

async function reviewGitHubIssueLabel(revision, writer) {
  const issue = byId("github-issue-label-number").value;
  const issueNumber = Number(issue);
  const labelName = byId("github-issue-label-name").value;
  if (!matches(/^[1-9][0-9]*$/, issue) || !validGitIssueNumber(issueNumber)) throw new Error("Enter the exact GitHub issue number.");
  if (!validGitHubLabelName(labelName)) throw new Error("Enter the exact existing label name.");
  const { action, review } = await post("/api/github/issue-label-review", { bindingId: writer.bindingId, issueNumber, labelName, review: true });
  if (!isGitHubIssueLabelMode() || revision !== githubIssueLabelRevision) return;
  if (review?.operation !== githubIssueLabelOperation || !githubIssueLabelTarget(review) ||
      !["owner", "repo", "repositoryId", "visibility"].every(key => review[key] === writer[key]) ||
      review.botLogin !== `${writer.appSlug}[bot]` || review.issueNumber !== issueNumber || review.issueUrl !== gitIssuePath(review) ||
      typeof review.issueTitle !== "string" || !review.issueTitle.trim() || review.issueTitle.length > 512 || review.labelName !== labelName ||
      typeof review.alreadyPresent !== "boolean" || action?.operation !== githubIssueLabelOperation || Object.keys(action).length !== 3 ||
      !matches(/^[a-f0-9]{48}$/, action.approvalId) || action.labelSha256 !== review.labelSha256) {
    throw new Error("The Mac did not return the exact GitHub issue label review.");
  }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(labelName)));
  if (!isGitHubIssueLabelMode() || revision !== githubIssueLabelRevision) return;
  if (Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("") !== review.labelSha256) {
    throw new Error("The returned label does not match its review hash.");
  }

  githubIssueLabelReview = { action, requestId: crypto.randomUUID(), attempted: false };
  setMetadata("github-issue-label-details", [...gitIssueTargetMetadata(review), ["Issue", `#${issueNumber} · ${review.issueTitle}`],
    ["Existing label", labelName], ["Label status", review.alreadyPresent ? "Already present" : "Ready to add"], ["Label SHA-256", review.labelSha256]]);
  const link = appendLink(byId("github-issue-label-preview-link"), "Open the reviewed GitHub issue", review.issueUrl);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  byId("github-issue-label-preview").hidden = false;
  updateGitHubReviewControls();
  byId("github-issue-label-preview-title").focus();
}

async function externalRequestId(body) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const digest = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
  const pending = pendingExternalAction(body.action.operation);
  const previous = sessionStorage.getItem(pending);
  if (previous?.startsWith(digest + ":")) return previous.slice(digest.length + 1);
  const requestId = crypto.randomUUID();
  sessionStorage.setItem(pending, `${digest}:${requestId}`);
  return requestId;
}

let slackWriterRefresh = 0;
let slackWriterLoading = false;
let slackMacSubmitting = false;
const slackHandoffEndpoint = "/api/mobile/slack-reply-handoffs";
let slackReplyHandoff;
let slackHandoffBusy = false;
let slackHandoffOptions = "";
let slackHandoffWriter = "";
const isSlackComposer = () => byId("task-mode").value === "external-action";
const slackBatchFieldIds = ["slack-operation", "slack-writer", "slack-thread", "slack-reply", "slack-recipient"];
const slackBatchLabels = new Map([["slack.reply", "Thread reply"], ["slack.post", "Public channel post"], ["slack.dm", "Direct message"]]);
const slackWorkspaceHost = /^[a-z0-9-]+\.slack\.com$/;
const slackTeamId = /^T[A-Z0-9]{5,32}$/;
const slackUserId = /^[UW][A-Z0-9]{5,32}$/;
const slackTs = /^\d{10}\.\d{6}$/;

function slackComposerAction() {
  const writer = byId("slack-writer");
  if (writer.disabled) throw new Error("Wait for the Slack writer check to finish.");
  const operation = byId("slack-operation").value;
  const linkField = operation === "slack.reply" ? "threadLink" : "channelLink";
  return { operation, bindingId: writer.value,
    ...(operation === "slack.reply" ? {} : { userId: writer.selectedOptions[0]?.dataset.userId }),
    ...(operation === "slack.dm" ? { recipientId: byId("slack-recipient").value.trim() } : {}),
    [linkField]: byId("slack-thread").value.trim(), text: byId("slack-reply").value };
}

function slackBatchChannel(operation, link, workspaceLabel, teamId) {
  if (link.length > 240) return null;
  if (operation === "slack.reply") {
    const parent = /^https:\/\/([a-z0-9-]+\.slack\.com)\/archives\/(C[A-Z0-9]{5,32})\/p(\d{10})(\d{6})\/?$/.exec(link);
    return parent?.[1] === workspaceLabel ? { channelId: parent[2], threadTs: `${parent[3]}.${parent[4]}` } : null;
  }
  if (operation === "slack.dm") {
    const direct = /^https:\/\/app\.slack\.com\/client\/(T[A-Z0-9]{5,32})\/(D[A-Z0-9]{5,32})\/?$/.exec(link);
    return direct?.[1] === teamId ? { channelId: direct[2] } : null;
  }
  const archive = /^https:\/\/([a-z0-9-]+\.slack\.com)\/archives\/(C[A-Z0-9]{5,32})\/?$/.exec(link);
  const client = /^https:\/\/app\.slack\.com\/client\/(T[A-Z0-9]{5,32})\/(C[A-Z0-9]{5,32})\/?$/.exec(link);
  if (archive?.[1] === workspaceLabel) return { channelId: archive[2] };
  return client?.[1] === teamId ? { channelId: client[2] } : null;
}

function slackBatchMessageValid(text) {
  return typeof text === "string" && !!text.trim() && text.length <= 3000 && text.isWellFormed() &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text);
}

function slackHandoffDevices(bindingId) {
  if (!matches(/^[a-f0-9]{48}$/, bindingId)) return [];
  return mobileAccess.devices.filter(device => !device.revoked && matches(taskIdPattern, device.id) &&
    typeof device.name === "string" && device.name.trim() && mobileAccess.writerGrants.some(grant =>
      grant.deviceId === device.id && grant.bindingId === bindingId && grant.operation === "slack.reply"));
}

function slackHandoffSelected() {
  return isSlackComposer() && (!!slackReplyHandoff || (byId("slack-operation").value === "slack.reply" && !!byId("slack-handoff-device").value));
}

function renderSlackHandoffControls() {
  const picker = byId("slack-handoff-device");
  const handoff = slackReplyHandoff;
  const active = isSlackComposer() && byId("slack-operation").value === "slack.reply" && !slackBatchDrafts.length;
  const bindingId = active && byId("slack-writer").value;
  const devices = slackHandoffDevices(bindingId);
  if (handoff && !devices.some(device => device.id === handoff.deviceId)) devices.push({ id: handoff.deviceId, name: handoff.deviceName });
  const fingerprint = JSON.stringify(devices.map(device => [device.id, device.name]));
  const selected = handoff?.deviceId ?? (bindingId === slackHandoffWriter ? picker.value : "");
  if (fingerprint !== slackHandoffOptions) {
    picker.replaceChildren(new Option("Send from this Mac", ""), ...devices.map(device => new Option(device.name, device.id)));
    slackHandoffOptions = fingerprint;
  }
  picker.value = devices.some(device => device.id === selected) ? selected : "";
  slackHandoffWriter = bindingId;
  picker.disabled = !!handoff || slackHandoffBusy || slackWriterLoading || slackMacSubmitting;
  byId("slack-handoff").hidden = !active || (!devices.length && !handoff);
  const stage = byId("slack-handoff-stage");
  const phase = handoff?.receipt?.state;
  stage.hidden = !picker.value || !!phase;
  stage.disabled = slackHandoffBusy || slackMacSubmitting || slackWriterLoading;
  stage.textContent = handoff ? "Retry staging for phone approval" : "Send to phone for approval";
  const check = byId("slack-handoff-check");
  check.hidden = !handoff || phase === "approved";
  check.disabled = slackHandoffBusy;
  const cancel = byId("slack-handoff-cancel");
  cancel.hidden = phase !== "pending";
  cancel.disabled = slackHandoffBusy;
  const fresh = byId("slack-handoff-new");
  fresh.hidden = phase !== "approved";
  fresh.disabled = slackHandoffBusy;
  const task = byId("slack-handoff-task");
  task.hidden = phase !== "approved";
  if (phase === "approved") task.href = taskLink(handoff.receipt.taskId);
  else task.removeAttribute("href");
}

function checkedSlackHandoff(handoff, receipt) {
  if (receipt?.requestId !== handoff.requestId || receipt.deviceId !== handoff.deviceId) return null;
  if (receipt.state === "approved") return matches(taskIdPattern, receipt.taskId) ? { state: "approved", taskId: receipt.taskId } : null;
  if (receipt.state !== "pending" || receipt.taskId !== null || !matches(/^[a-f0-9]{64}$/, receipt.digest) ||
      !Number.isSafeInteger(receipt.expiresAt) || receipt.expiresAt <= Date.now()) return null;
  const review = receipt.review;
  const thread = review?.slackThread;
  if (review?.text !== handoff.action.text || thread?.threadLink !== handoff.action.threadLink ||
      thread.workspaceLabel !== handoff.workspaceLabel || thread.userId !== handoff.action.userId ||
      thread.channelId !== handoff.channelId || thread.threadTs !== handoff.threadTs) return null;
  return { state: "pending", expiresAt: receipt.expiresAt };
}

function applySlackHandoffReceipt(handoff, value) {
  const receipt = checkedSlackHandoff(handoff, value);
  if (!receipt) throw new Error("The Mac did not confirm this exact phone approval. Check its status before sending the reply again.");
  handoff.receipt = receipt;
  setText("slack-handoff-status", receipt.state === "approved" ? `${handoff.deviceName} approved the reply. View the task to check its status.`
    : `Pending phone approval on ${handoff.deviceName}. Open Inbox before ${formatDate(receipt.expiresAt)}.`);
}

function clearSlackHandoff(message = "") {
  slackReplyHandoff = undefined;
  byId("slack-handoff-device").value = "";
  byId("slack-thread").value = "";
  byId("slack-reply").value = "";
  byId("slack-send-grant").checked = false;
  composerRevision++;
  setText("slack-handoff-status", message);
  setText("slack-handoff-error", "");
  renderSlackBatchControls();
  byId("slack-thread").focus();
}

function slackBatchDraft() {
  const raw = slackComposerAction();
  const { operation, bindingId, text, recipientId } = raw;
  const { workspaceLabel, teamId, userId } = byId("slack-writer").selectedOptions[0]?.dataset ?? {};
  if (!slackBatchLabels.has(operation) || !matches(/^[a-f0-9]{48}$/, bindingId) || !matches(slackWorkspaceHost, workspaceLabel) ||
      !matches(slackTeamId, teamId) || !matches(slackUserId, userId)) throw new Error("Choose a linked Slack workspace and sender.");
  const channel = slackBatchChannel(operation, raw.threadLink ?? raw.channelLink, workspaceLabel, teamId);
  if (!channel) throw new Error("Enter the exact Slack destination link for the selected workspace.");
  if (operation === "slack.dm" && (!matches(slackUserId, recipientId) || recipientId === userId)) throw new Error("Enter the recipient’s exact Slack member ID.");
  if (!slackBatchMessageValid(text)) throw new Error("Enter a final Slack message of 1 to 3,000 characters.");
  const normalized = { operation, workspaceLabel, teamId, userId, bindingId, ...channel,
    ...(operation === "slack.post" ? { visibility: "workspace-public" } : operation === "slack.dm" ? { recipientId } : {}), text };
  const { bindingId: excludedBinding, visibility, ...visible } = normalized;
  return { raw, normalized, visible };
}

function slackBatchRowValid(row) {
  return slackBatchLabels.has(row?.operation) && matches(slackWorkspaceHost, row.workspaceLabel) && matches(slackTeamId, row.teamId) &&
    matches(slackUserId, row.userId) && slackBatchMessageValid(row.text) &&
    (row.operation === "slack.dm" ? matches(/^D[A-Z0-9]{5,32}$/, row.channelId) && matches(slackUserId, row.recipientId) && row.recipientId !== row.userId
      : matches(/^C[A-Z0-9]{5,32}$/, row.channelId) && (row.operation !== "slack.reply" || matches(slackTs, row.threadTs)));
}

function slackBatchDestination(row) {
  if (row.operation === "slack.dm") return [`https://app.slack.com/client/${row.teamId}/${row.channelId}`, "Open the direct conversation"];
  const archive = `https://${row.workspaceLabel}/archives/${row.channelId}`;
  return row.operation === "slack.reply" ? [`${archive}/p${row.threadTs.replace(".", "")}`, "Open the parent Slack message"]
    : [archive, "Open the public Slack channel"];
}

function slackBatchItem(row, index) {
  const item = element("li", undefined, "entry-row field-stack");
  const details = element("dl", undefined, "metadata");
  details.append(...metadataRows([["Workspace", row.workspaceLabel], ["Team ID", row.teamId], ["Sender’s Slack member ID", row.userId],
    [row.operation === "slack.dm" ? "Conversation ID" : "Channel ID", row.channelId], ["Parent timestamp", row.threadTs], ["Recipient’s Slack member ID", row.recipientId]]));
  const [href, label] = slackBatchDestination(row);
  const destination = element("p");
  const link = appendLink(destination, label, href);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  const text = element("pre", row.text, "command-text");
  text.tabIndex = 0;
  text.setAttribute("aria-label", "Exact Slack message text");
  item.append(element("h4", `${index + 1}. ${slackBatchLabels.get(row.operation)}`), details, destination, text);
  return item;
}

function renderSlackBatchControls() {
  const active = isSlackComposer();
  renderSlackHandoffControls();
  const phone = slackHandoffSelected();
  const locked = slackBatchBusy || !!slackBatchReview || !!slackReplyHandoff || slackMacSubmitting;
  const size = slackBatchDrafts.length;
  const editing = slackBatchEditing !== null;
  for (const id of slackBatchFieldIds) byId(id).disabled = active && (locked || (id === "slack-writer" && slackWriterLoading));
  byId("slack-single-grant").hidden = size > 0 || phone;
  byId("slack-send-grant").disabled = size > 0 || phone;
  byId("slack-send-grant").required = active && !size && !phone;
  byId("slack-batch").hidden = !size;
  byId("slack-batch-add").hidden = phone;
  byId("slack-batch-add").disabled = !active || locked || phone || slackWriterLoading || !byId("slack-writer").value || (!editing && size >= slackBatchLimit);
  byId("slack-batch-add").textContent = editing ? "Update batch step" : "Add to Slack batch";
  byId("slack-batch-cancel-edit").hidden = !editing;
  byId("slack-batch-cancel-edit").disabled = locked;
  byId("slack-batch-drafts").hidden = !!slackBatchReview;
  for (const button of byId("slack-batch-drafts").querySelectorAll("button")) button.disabled = locked;
  byId("slack-batch-review").hidden = !!slackBatchReview;
  byId("slack-batch-review").disabled = locked || editing || size < 2 || !!byId("slack-reply").value.trim();
  byId("slack-batch-preview").hidden = !slackBatchReview;
  byId("slack-batch-approve").disabled = !slackBatchReview || slackBatchBusy;
  byId("slack-batch-close-review").disabled = slackBatchBusy;
  updateComposerSubmit();
}

function clearSlackBatchEditor() {
  slackBatchEditing = null;
  for (const id of ["slack-thread", "slack-recipient", "slack-reply"]) byId(id).value = "";
  byId("slack-send-grant").checked = false;
}

function clearSlackBatchReview() {
  slackBatchRevision++;
  slackBatchReview = undefined;
  byId("slack-batch-review-steps").replaceChildren();
}

function renderSlackBatchDrafts() {
  byId("slack-batch-drafts").replaceChildren(...slackBatchDrafts.map(({ visible }, index) => {
    const item = slackBatchItem(visible, index);
    const actions = element("div", undefined, "task-actions");
    const edit = element("button", `Edit step ${index + 1}`, "text-button");
    const remove = element("button", `Remove step ${index + 1}`, "text-button");
    edit.type = remove.type = "button";
    edit.addEventListener("click", () => void editSlackBatchStep(index));
    remove.addEventListener("click", () => {
      if (slackBatchBusy || slackBatchReview) return;
      if (slackBatchEditing === index) clearSlackBatchEditor();
      else if (slackBatchEditing !== null && slackBatchEditing > index) slackBatchEditing--;
      slackBatchDrafts.splice(index, 1);
      clearSlackBatchReview();
      setText("slack-batch-error", "");
      renderSlackBatchDrafts();
      const next = byId("slack-batch-drafts").children[Math.min(index, slackBatchDrafts.length - 1)];
      (next?.querySelector("button") ?? byId("slack-batch-add")).focus();
    });
    actions.append(edit, remove);
    item.append(actions);
    return item;
  }));
  renderSlackBatchControls();
}

async function editSlackBatchStep(index) {
  const draft = slackBatchDrafts[index];
  if (!draft || slackBatchBusy || slackBatchReview) return;
  clearSlackBatchReview();
  const revision = slackBatchRevision;
  slackBatchEditing = index;
  const { raw } = draft;
  byId("slack-operation").value = raw.operation;
  byId("slack-thread").value = raw.threadLink ?? raw.channelLink;
  byId("slack-recipient").value = raw.recipientId ?? "";
  byId("slack-reply").value = raw.text;
  byId("slack-send-grant").checked = false;
  setText("slack-batch-error", "");
  await refreshSlackWriters();
  if (slackBatchRevision !== revision || slackBatchDrafts[slackBatchEditing] !== draft || !isSlackComposer() ||
      byId("slack-operation").value !== raw.operation) return;
  byId("slack-writer").value = raw.bindingId;
  if (!byId("slack-writer").value) setText("slack-batch-error", "The original Slack writer is unavailable. Choose a linked sender to update this step.");
  renderSlackBatchControls();
  byId("slack-reply").focus();
}

function stageSlackBatchStep() {
  const editing = slackBatchEditing;
  if (editing === null && slackBatchDrafts.length >= slackBatchLimit) return;
  const draft = slackBatchDraft();
  const visible = JSON.stringify(draft.visible);
  if (slackBatchDrafts.some((step, index) => index !== editing && JSON.stringify(step.visible) === visible)) {
    throw new Error("Remove repeated messages to the same Slack destination.");
  }
  if (editing === null) slackBatchDrafts.push(draft);
  else slackBatchDrafts[editing] = draft;
  clearSlackBatchEditor();
  clearSlackBatchReview();
  renderSlackBatchDrafts();
  (slackBatchDrafts.length === slackBatchLimit ? byId("slack-batch-review") : byId("slack-thread")).focus();
}

async function reviewSlackBatch() {
  const requestId = crypto.randomUUID();
  const revision = ++slackBatchRevision;
  const drafts = [...slackBatchDrafts];
  const current = () => isSlackComposer() && slackBatchRevision === revision;
  const review = await post("/api/external-actions/batch/review", { requestId, actions: drafts.map(draft => draft.raw) });
  if (!current()) return;
  const sameStep = ({ visible }, index) => {
    const value = review.batch[index];
    return slackBatchRowValid(value) && Object.keys(value).length === Object.keys(visible).length &&
      Object.keys(visible).every(field => value[field] === visible[field]);
  };
  if (review.requestId !== requestId || !matches(gitReviewHash, review.digest) || !matches(/^[a-f0-9]{48}$/, review.reviewNonce) || !Array.isArray(review.batch) ||
      review.batch.length !== drafts.length || !drafts.every(sameStep)) {
    throw new Error("The Mac did not return the exact Slack accounts, destinations, and messages in the requested order.");
  }
  const digestValue = async value => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
  };
  const scope = await digestValue({ mode: slackBatchMode, batch: drafts.map(draft => draft.normalized) });
  const digest = await digestValue([scope, review.reviewNonce]);
  if (!current()) return;
  if (digest !== review.digest) {
    throw new Error("The reviewed Slack batch does not match its approval digest.");
  }
  slackBatchReview = { requestId, digest: review.digest };
  byId("slack-batch-review-steps").replaceChildren(...review.batch.map(slackBatchItem));
  renderSlackBatchControls();
  byId("slack-batch-preview-heading").focus();
}

function validSlackBatchReceipt(step, row) {
  const receipt = step?.receipt;
  return step?.state === "verified" && receipt?.provider === "slack" && receipt.channelId === row.channelId &&
    matches(slackTs, receipt.timestamp) && (row.operation !== "slack.dm" || receipt.recipientId === row.recipientId);
}

function slackBatchReceiptLink(receipt, row) {
  const url = typeof receipt.permalink === "string" && receipt.permalink.length <= 320 ? URL.parse(receipt.permalink) : null;
  if (!url || url.href !== receipt.permalink || url.origin !== `https://${row.workspaceLabel}` || url.username || url.password || url.hash ||
      url.pathname !== `/archives/${row.channelId}/p${receipt.timestamp.replace(".", "")}`) return null;
  const exact = row.operation === "slack.reply" ? [...url.searchParams].length === 2 && url.searchParams.get("cid") === row.channelId &&
    url.searchParams.get("thread_ts") === row.threadTs : url.search === "";
  return exact ? url.href : null;
}

function renderSlackBatchTask(task) {
  const active = task?.mode === slackBatchMode && Array.isArray(task.batch);
  byId("task-slack-batch").hidden = !active;
  if (!active) {
    setText("task-slack-batch-status", "");
    byId("task-slack-batch-steps").replaceChildren();
    return;
  }
  const progress = new Map();
  const stepRows = Array.isArray(task.batchSteps) ? task.batchSteps : [];
  for (const step of stepRows) progress.set(step?.index, progress.has(step?.index) ? null : step);
  const uncertain = task.state !== "running" && stepRows.some(step => step?.state === "dispatched");
  let verified = 0;
  const rows = task.batch.map((action, index) => {
    if (!slackBatchRowValid(action)) return element("li", "Exact Slack step details are unavailable.");
    const item = slackBatchItem(action, index);
    const step = progress.get(index);
    const checked = validSlackBatchReceipt(step, action);
    const label = checked ? "Verified in Slack" : step?.state === "dispatched" ?
      (task.state === "running" ? "Sent for verification" : "Outcome unverified. Check Slack before sending again.") :
      step?.state === "released" ? "Unsent · skipped" : step?.state === "reserved" ?
        (uncertain ? "Unsent · held after the unverified step" : "Awaiting dispatch") : "Receipt unavailable";
    item.append(element("p", label, "muted"));
    if (checked) {
      verified++;
      item.append(element("p", `Slack message timestamp ${step.receipt.timestamp}`, "muted"));
      const href = slackBatchReceiptLink(step.receipt, action);
      if (href) {
        const link = appendLink(item, "Open the verified Slack message", href);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
    }
    return item;
  });
  setText("task-slack-batch-status", `${verified} of ${task.batch.length} messages verified in Slack.`);
  byId("task-slack-batch-steps").replaceChildren(...rows);
}

async function refreshSlackWriters() {
  const request = ++slackWriterRefresh;
  const posting = byId("slack-operation").value === "slack.post";
  const direct = byId("slack-operation").value === "slack.dm";
  byId("slack-recipient-wrap").hidden = !direct;
  byId("slack-recipient").required = direct && byId("task-mode").value === "external-action";
  setText("slack-destination-label", direct ? "Existing direct conversation link" : posting ? "Public channel link" : "Parent message link");
  setText("slack-message-label", direct ? "Final direct message" : posting ? "Final post" : "Final reply");
  setText("slack-grant-label", direct ? "Send this exact message to the selected Slack member" : posting ? "Post this exact text in the public channel from the selected Slack account"
    : "Send this exact reply from the selected Slack account");
  const select = byId("slack-writer");
  const selected = select.value;
  slackWriterLoading = true;
  renderSlackBatchControls();
  setText("slack-write-status", "Checking Slack write access…");
  try {
    const { destinations } = await call("/api/external-actions");
    if (request !== slackWriterRefresh) return;
    const writers = direct ? destinations.filter(item => item.dm === true) : posting ? destinations.filter(item => item.channelPost === true) : destinations;
    const placeholder = element("option", "Choose a linked Slack writer");
    placeholder.value = "";
    select.replaceChildren(placeholder, ...writers.map(({ bindingId, workspaceLabel, teamId, userId }) => {
      const option = element("option", `${workspaceLabel} · ${userId}`);
      option.value = bindingId;
      option.dataset.userId = userId;
      option.dataset.workspaceLabel = workspaceLabel;
      if (teamId !== undefined) option.dataset.teamId = teamId;
      return option;
    }));
    select.value = writers.some(item => item.bindingId === selected) ? selected : "";
    const guidance = direct ? "Paste the app.slack.com link to your existing conversation and enter the other member’s Slack ID."
      : posting ? "People in this workspace can see this public post. Mentions are sent as literal text."
      : "Paste the link to the parent message and enter your final reply.";
    setText("slack-write-status", writers.length ? guidance : "Link Slack write access on the Mac with node scripts/slack-write-account.mjs " +
      (direct ? "connect-dm." : posting ? "connect-channel-post." : "connect."));
  } catch {
    if (request !== slackWriterRefresh) return;
    select.value = "";
    setText("slack-write-status", "Slack write access could not be checked. Select the message type again to refresh it.");
  } finally {
    if (request === slackWriterRefresh) {
      slackWriterLoading = false;
      if (select.value !== selected) byId("slack-send-grant").checked = false;
      renderSlackBatchControls();
    }
  }
}

let gmailWriter;
let gmailWriterRequest = 0;
async function refreshGmailWriter() {
  const request = ++gmailWriterRequest;
  const previous = gmailWriter?.bindingId;
  gmailWriter = undefined;
  setText("gmail-write-status", "Checking Gmail send access…");
  try {
    const { gmail } = await call("/api/external-actions");
    if (request !== gmailWriterRequest) return;
    gmailWriter = gmail?.status === "connected" ? gmail : undefined;
    const setup = gmail?.status === "gmail_mcp_reconnect" ? "Google rejected this send grant. Run node scripts/gmail-send-account.mjs disconnect, then login again."
      : "Link Gmail send access from the Mac with node scripts/gmail-send-account.mjs login.";
    setText("gmail-write-status", gmailWriter ? `Sending from ${gmailWriter.actor}. Google may ask for one more confirmation.`
      : setup);
  } catch {
    if (request !== gmailWriterRequest) return;
    setText("gmail-write-status", "Gmail send access could not be checked. Select this task type again to refresh it.");
  } finally {
    if (request === gmailWriterRequest && previous !== gmailWriter?.bindingId) {
      byId("gmail-send-grant").checked = false;
      if (previous && gmailMcpReplyDraft?.taskId) clearGmailMcpReply(true);
    }
  }
}

let calendarWriter;
let calendarWriterRequest = 0;
async function refreshCalendarWriter() {
  const request = ++calendarWriterRequest;
  const previous = calendarWriter?.bindingId;
  calendarWriter = undefined;
  setText("calendar-write-status", "Checking Calendar write access…");
  try {
    const { calendar } = await call("/api/external-actions");
    if (request !== calendarWriterRequest) return;
    calendarWriter = calendar?.status === "connected" ? calendar : undefined;
    const setup = calendar?.status === "calendar_mcp_reconnect"
      ? "Google rejected this write grant. Run node scripts/calendar-write-account.mjs disconnect, then login again."
      : "Link Calendar write access from the Mac with node scripts/calendar-write-account.mjs login.";
    setText("calendar-write-status", calendarWriter ? `Private event on ${calendarWriter.calendarId} as ${calendarWriter.actor}.` : setup);
  } catch {
    if (request === calendarWriterRequest) setText("calendar-write-status", "Calendar write access could not be checked. Select this task type again to refresh it.");
  } finally {
    if (request === calendarWriterRequest && previous !== calendarWriter?.bindingId) byId("calendar-create-grant").checked = false;
  }
}

const safeDriveId = value => matches(/^[A-Za-z0-9_-]{1,200}$/, value) && !["root", "appDataFolder"].includes(value);
const isDriveTextMode = () => byId("task-mode").value === "drive-text";
const isDriveTextUploadMode = () => byId("task-mode").value === driveTextUploadMode;
const driveTextMaxBytes = 16_384;
const driveTextBindingFields = ["bindingId", "actor", "fileId", "parentId", "fileName"];
const driveFolderBindingFields = ["bindingId", "actor", "parentId", "parentName"];
const driveTextHash = /^[a-f0-9]{64}$/;

function driveTextBytes(value) {
  if (typeof value !== "string" || value.length > driveTextMaxBytes || !value.isWellFormed() ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value)) return null;
  const bytes = new TextEncoder().encode(value);
  return bytes.length <= driveTextMaxBytes ? bytes : null;
}

function driveTextName(name) {
  return matches(/^[^\p{Cc}\p{Cf}\\/:]+$/u, name) && name.isWellFormed() && name.length <= 120 && name === name.trim() && !name.startsWith(".") &&
    new TextEncoder().encode(name).length <= 300;
}

function driveTextFile(value, name) {
  return matches(/^[^\s@]+@[^\s@]+$/, value?.actor) && safeDriveId(value.fileId) && safeDriveId(value.parentId) && value.fileId !== value.parentId && driveTextName(name);
}

function driveTextUploadTarget(value) {
  return value?.operation === driveTextUploadOperation && matches(/^[^\s@]+@[^\s@]+$/, value.actor) && safeDriveId(value.parentId) &&
    driveTextName(value.parentName) && driveTextName(value.name) && matches(driveTextHash, value.contentSha256) &&
    value.approvedAudience === "owner-only" && value.acceptConcurrentSharingRisk === true;
}

function driveFolderMetadata({ actor, parentName, parentId }) {
  return [["Google account", actor], ["Parent folder", parentName], ["Parent folder ID", parentId]];
}

function driveTextUploadMetadata(value) {
  return [...driveFolderMetadata(value), ["New file name", value.name], ["Text SHA-256", value.contentSha256],
    ["Observed parent access during review", "Owner only"], ["Sharing", "Sharing can change while Drive creates the file"]];
}

function renderDriveTextUploadReceipt(task, target) {
  const { action, result } = task;
  const receipt = result?.receipt;
  const verified = result?.verified === true && receipt?.provider === "drive" && receipt.operation === driveTextUploadOperation &&
    receipt.parentId === action.parentId && safeDriveId(receipt.fileId) && receipt.fileId !== action.parentId && receipt.sha256 === action.contentSha256 &&
    Number.isSafeInteger(receipt.bytes) && receipt.bytes > 0 && receipt.bytes <= driveTextMaxBytes && receipt.approvedAudience === "owner-only";
  const uncertain = task.reason === "action_outcome_unknown" || (task.reason === "grant_revoked" && task.actionDispatched === true);
  if (!verified && !uncertain) return;
  const link = appendLink(target, verified ? "Open the verified Drive text file" : "Check the approved Drive folder", verified ?
    `https://drive.google.com/file/d/${receipt.fileId}/view` : `https://drive.google.com/drive/folders/${action.parentId}`);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  target.hidden = false;
}

const driveTextDigest = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");

function driveTextTarget(action) {
  return action?.operation === driveTextOperation && driveTextFile(action, action.name) && action.approvedAudience === "owner-only" &&
    action.acceptConcurrentSharingRisk === true && matches(driveTextHash, action.previousSha256) && matches(driveTextHash, action.contentSha256) &&
    action.previousSha256 !== action.contentSha256 && (driveTextBytes(action.content)?.length ?? 0) > 0;
}

function driveTextMetadata({ actor, fileId, parentId, name, previousSha256, contentSha256 }) {
  return [["Google account", actor], ["Drive file", name], ["File ID", fileId], ["Parent folder ID", parentId],
    ["Observed access during review", "Owner only"], ["Current text SHA-256", previousSha256], ["Replacement text SHA-256", contentSha256]];
}

function renderDriveTextReceipt(task, target) {
  const { action, result } = task;
  const receipt = result?.receipt;
  let label;
  if (result?.verified === true && receipt?.provider === "drive" && receipt.operation === driveTextOperation &&
      receipt.fileId === action.fileId && receipt.parentId === action.parentId && safeDriveId(receipt.revisionId) &&
      !["head", "latest"].includes(receipt.revisionId) && receipt.previousSha256 === action.previousSha256 && receipt.sha256 === action.contentSha256 &&
      receipt.bytes === driveTextBytes(action.content)?.length && receipt.approvedAudience === "owner-only") {
    label = "Open the verified Drive text file";
  } else if (task.reason === "action_outcome_unknown" || (task.reason === "grant_revoked" && task.actionDispatched === true)) {
    label = "Check the approved Drive text file";
  }
  if (!label) return;
  const link = appendLink(target, label, `https://drive.google.com/file/d/${action.fileId}/view`);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  target.hidden = false;
}

function updateDriveTextControls() {
  const enabled = !!driveTextWriter;
  byId("drive-text-content").disabled = !enabled;
  byId("drive-text-sharing-risk").disabled = !enabled;
  byId("drive-text-review").disabled = !enabled || driveTextReviewBusy || !byId("drive-text-sharing-risk").checked;
  byId("drive-text-grant").disabled = !driveTextReview;
  updateComposerSubmit();
}

function clearDriveTextReview(resetRisk = false) {
  driveTextReviewRevision++;
  driveTextReview = undefined;
  if (resetRisk) byId("drive-text-sharing-risk").checked = false;
  byId("drive-text-grant").checked = false;
  byId("drive-text-preview").hidden = true;
  setMetadata("drive-text-details", []);
  byId("drive-text-before").textContent = "";
  byId("drive-text-after").textContent = "";
  updateDriveTextControls();
}

async function refreshDriveTextWriter() {
  const request = ++driveTextStatusRequest;
  let writer;
  let message = "Drive text replacement access could not be checked. Select this task type again to refresh it.";
  try {
    const { driveText } = await call("/api/external-actions");
    if (driveText?.status === "connected" && matches(/^[a-f0-9]{48}$/, driveText.bindingId) && driveTextFile(driveText, driveText.fileName)) {
      writer = Object.fromEntries(driveTextBindingFields.map(key => [key, driveText[key]]));
      message = "";
    } else {
      message = "Link a Google account and select one Drive text file on this Mac with node scripts/drive-write-account.mjs --text login.";
    }
  } catch { /* Report the connection check failure in the composer. */ }
  if (request !== driveTextStatusRequest || !isDriveTextMode()) return;
  const changed = driveTextBindingFields.some(key => writer?.[key] !== driveTextWriter?.[key]);
  driveTextWriter = writer;
  if (changed) clearDriveTextReview(true);
  setText("drive-text-status", message);
  setMetadata("drive-text-destination", writer ? [["Google account", writer.actor], ["Drive file", writer.fileName], ["File ID", writer.fileId],
    ["Parent folder ID", writer.parentId]] : []);
  updateDriveTextControls();
  return writer;
}

async function reviewDriveText(revision, writer) {
  const content = byId("drive-text-content").value;
  const contentBytes = driveTextBytes(content);
  if (!contentBytes?.length) throw new Error("Enter up to 16 KiB of plain UTF-8 replacement text.");
  const { action, review } = await post("/api/drive/text-revision-review", { bindingId: writer.bindingId, fileId: writer.fileId,
    content, acceptConcurrentSharingRisk: true, review: true });
  if (!isDriveTextMode() || revision !== driveTextReviewRevision) return;
  const previousBytes = driveTextBytes(review?.previousText);
  if (!review || !previousBytes || review.actor !== writer.actor || review.fileId !== writer.fileId || review.parentId !== writer.parentId ||
      review.name !== writer.fileName || review.content !== content || review.approvedAudience !== "owner-only" || review.acceptConcurrentSharingRisk !== true ||
      !matches(driveTextHash, review.previousSha256) || !matches(driveTextHash, review.contentSha256) || review.previousSha256 === review.contentSha256 ||
      action?.operation !== driveTextOperation || Object.keys(action).length !== 3 || !matches(/^[a-f0-9]{48}$/, action.approvalId) ||
      action.contentSha256 !== review.contentSha256) throw new Error("The Mac did not return the exact Drive text replacement review.");
  const [previousSha256, contentSha256] = await Promise.all([driveTextDigest(previousBytes), driveTextDigest(contentBytes)]);
  if (!isDriveTextMode() || revision !== driveTextReviewRevision) return;
  if (previousSha256 !== review.previousSha256 || contentSha256 !== review.contentSha256) {
    throw new Error("The current or replacement text does not match its review hash.");
  }
  driveTextReview = { action, requestId: crypto.randomUUID(), attempted: false };
  setMetadata("drive-text-details", driveTextMetadata(review));
  byId("drive-text-before").textContent = review.previousText;
  byId("drive-text-after").textContent = content;
  byId("drive-text-preview").hidden = false;
  updateDriveTextControls();
  byId("drive-text-preview-title").focus();
}

function clearDriveFolderApproval() {
  byId("drive-folder-visibility").checked = false;
  byId("drive-folder-grant").checked = false;
}

function updateDriveTextUploadControls() {
  const enabled = !!driveFolderWriter;
  for (const suffix of ["name", "content", "sharing-risk"]) byId(`drive-text-upload-${suffix}`).disabled = !enabled;
  byId("drive-text-upload-review").disabled = !enabled || driveTextUploadReviewBusy || !byId("drive-text-upload-sharing-risk").checked;
  byId("drive-text-upload-grant").disabled = !driveTextUploadReview;
  updateComposerSubmit();
}

function clearDriveTextUploadReview(resetRisk = false) {
  driveTextUploadRevision++;
  driveTextUploadReview = undefined;
  if (resetRisk) byId("drive-text-upload-sharing-risk").checked = false;
  byId("drive-text-upload-grant").checked = false;
  byId("drive-text-upload-preview").hidden = true;
  setMetadata("drive-text-upload-details", []);
  byId("drive-text-upload-after").textContent = "";
  updateDriveTextUploadControls();
}

async function reviewDriveTextUpload(revision, writer) {
  const name = byId("drive-text-upload-name").value;
  const content = byId("drive-text-upload-content").value;
  const bytes = driveTextBytes(content);
  if (!driveTextName(name)) throw new Error("Enter an exact plain filename with no leading or trailing whitespace.");
  if (!bytes?.length) throw new Error("Enter up to 16 KiB of plain UTF-8 text.");
  const { approval } = await post("/api/drive/text-upload-review", { bindingId: writer.bindingId, parentId: writer.parentId, name, content,
    acceptConcurrentSharingRisk: true, review: true });
  if (!isDriveTextUploadMode() || revision !== driveTextUploadRevision) return;
  if (!driveTextUploadTarget(approval) || !matches(/^[a-f0-9]{48}$/, approval.approvalId) || approval.actor !== writer.actor ||
      approval.parentId !== writer.parentId || approval.parentName !== writer.parentName || approval.name !== name || approval.content !== content) {
    throw new Error("The Mac did not return the exact Drive folder, filename, and text for review.");
  }
  const contentSha256 = await driveTextDigest(bytes);
  if (!isDriveTextUploadMode() || revision !== driveTextUploadRevision) return;
  if (contentSha256 !== approval.contentSha256) throw new Error("The file text does not match its review hash.");
  const action = { operation: driveTextUploadOperation, approvalId: approval.approvalId, contentSha256 };
  driveTextUploadReview = { action, requestId: crypto.randomUUID(), attempted: false };
  setMetadata("drive-text-upload-details", driveTextUploadMetadata(approval));
  byId("drive-text-upload-after").textContent = content;
  byId("drive-text-upload-preview").hidden = false;
  updateDriveTextUploadControls();
  byId("drive-text-upload-preview-title").focus();
}

async function refreshDriveFolderWriter() {
  const request = ++driveFolderRequest;
  const mode = byId("task-mode").value;
  const upload = mode === driveTextUploadMode;
  let writer;
  let message = "Drive write access could not be checked. Select this task type again to refresh it.";
  try {
    const { drive } = await call("/api/external-actions");
    if (drive?.status === "connected" && matches(/^[a-f0-9]{48}$/, drive.bindingId) &&
        matches(/^[^\s@]+@[^\s@]+$/, drive.actor) && safeDriveId(drive.parentId) && typeof drive.parentName === "string" && drive.parentName.trim()) {
      const { bindingId, actor, parentId, parentName } = drive;
      writer = { bindingId, actor, parentId, parentName };
      message = "";
    } else if (drive?.status === "drive_mcp_reconnect") {
      message = "Reconnect Drive on this Mac with node scripts/drive-write-account.mjs login.";
    } else {
      message = "Link a Google account and select a parent folder on this Mac with node scripts/drive-write-account.mjs login.";
    }
  } catch { /* Display the connection check failure below. */ }
  if (request !== driveFolderRequest || byId("task-mode").value !== mode || (!upload && mode !== "drive-folder")) return;
  const changed = driveFolderBindingFields.some(key => writer?.[key] !== driveFolderWriter?.[key]);
  driveFolderWriter = writer;
  if (changed) {
    clearDriveFolderApproval();
    clearDriveTextUploadReview(true);
    composerRevision++;
  }
  const prefix = upload ? "drive-text-upload" : "drive-folder";
  setText(`${prefix}-status`, message);
  setMetadata(`${prefix}-destination`, writer ? driveFolderMetadata(writer) : []);
  for (const id of ["drive-folder-name", "drive-folder-visibility", "drive-folder-grant"]) byId(id).disabled = !writer;
  updateDriveTextUploadControls();
  return writer;
}

// `turn` is the conversation turn of a safe quick command, which stays on Today instead of opening the task page.
async function submitTask(turn) {
  const revision = composerRevision;
  const prompt = byId("prompt").value;
  const mode = byId("task-mode").value;
  const replySource = mode === "gmail-action" ? gmailMcpReplyDraft : undefined;
  if (mode === "external-action" && slackBatchDrafts.length) throw new Error("Review your Slack batch to approve its staged messages.");
  if (mode === "external-action" && slackHandoffSelected()) throw new Error("Review this reply on the selected phone or start a new reply.");
  const runner = byId("runner").value;
  if (mode === driveShareMode) return submitDriveShare(revision);
  if (mode === githubRepositoryDescriptionMode) return submitGitHubRepositoryDescription(revision);
  if (mode === githubDraftReleaseMode) return submitGitHubDraftRelease(revision);
  if (mode === "drive-text") {
    const review = driveTextReview;
    if (!review || !byId("drive-text-grant").checked || !byId("drive-text-sharing-risk").checked) {
      throw new Error("Review and approve the exact Drive text replacement first.");
    }
    if (!review.attempted) {
      const writer = await refreshDriveTextWriter();
      if (!writer || driveTextReview !== review || revision !== composerRevision) {
        throw new Error("The Drive account, file or replacement changed. Review it again before approving.");
      }
    }
    const { action, requestId } = review;
    review.attempted = true;
    const { taskId } = await post("/api/tasks", { mode: "external-action", runner: "local", grant: true, action, requestId });
    if (!matches(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, taskId)) throw new Error("The Mac did not return a valid task receipt. Check your recent requests.");
    clearDriveTextReview(true);
    location.assign(taskLink(taskId));
    return;
  }
  if (mode === driveTextUploadMode) {
    const review = driveTextUploadReview;
    if (!review || !byId("drive-text-upload-grant").checked || !byId("drive-text-upload-sharing-risk").checked) {
      throw new Error("Review and approve the exact Drive text upload first.");
    }
    if (!review.attempted) {
      const writer = await refreshDriveFolderWriter();
      if (!writer || driveTextUploadReview !== review || revision !== composerRevision || !byId("drive-text-upload-grant").checked) {
        throw new Error("The Drive account, parent folder, or approved upload changed. Review it again before approving.");
      }
    }
    const { action, requestId } = review;
    review.attempted = true;
    try {
      const { taskId } = await post("/api/tasks", { mode: "external-action", runner: "local", grant: true, action, requestId });
      if (!matches(taskIdPattern, taskId)) throw new Error("The Mac did not return a valid task receipt. Retry this approval to recover it.");
      clearDriveTextUploadReview(true);
      location.assign(taskLink(taskId));
    } catch (error) {
      if (driveTextUploadReview === review && [400, 403, 409, 410].includes(error.status)) clearDriveTextUploadReview(true);
      throw error;
    }
    return;
  }
  if (mode === "github-pr-merge") {
    const review = githubMergeReview;
    if (!review || !byId("github-pr-merge-grant").checked) throw new Error("Review and approve the GitHub pull request check first.");
    if (!review.attempted && (!await refreshGitHubMergeStatus() || githubMergeReview !== review || revision !== composerRevision)) {
      throw new Error("The linked GitHub App changed. Review the exact pull request again.");
    }
    review.attempted = true;
    try {
      const { taskId } = await post("/api/tasks", { mode: "external-action", runner: "local", grant: true, action: review.action, requestId: review.requestId });
      if (!matches(taskIdPattern, taskId)) throw new Error("The Mac did not return the check receipt. Retry this approval to recover it.");
      clearGitHubMergeReview();
      location.assign(taskLink(taskId));
    } catch (error) {
      if (githubMergeReview === review && [400, 403, 409, 410].includes(error.status)) clearGitHubMergeReview();
      throw error;
    }
    return;
  }
  if (mode === "github-branch") {
    if (!githubBranchReview || !byId("github-branch-grant").checked) throw new Error("Review and approve the exact GitHub branch first.");
    const { action, requestId } = githubBranchReview;
    const { taskId } = await post("/api/tasks", { mode: "external-action", runner: "local", grant: true, action, requestId });
    if (!matches(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, taskId)) throw new Error("The Mac did not return a valid task receipt. Check your recent requests.");
    clearGitHubBranchReview();
    location.assign(taskLink(taskId));
    return;
  }
  if (["github-issue-comment", "github-issue-label", "github-pr-comment"].includes(mode)) {
    const label = mode === "github-issue-label";
    const pull = mode === "github-pr-comment";
    const currentReview = () => pull ? githubPullCommentReview : label ? githubIssueLabelReview : githubIssueReview;
    const review = currentReview();
    const target = label ? "label" : "comment";
    if (!review || !byId(mode + "-grant").checked) throw new Error(`Review and approve the exact GitHub ${pull ? "pull request" : "issue"} ${target} first.`);
    if (!review.attempted) {
      const writer = await refreshGitHubIssueWriter();
      if (!writer || (label && writer.labels !== true) || (pull && writer.prComments !== true) || currentReview() !== review || revision !== composerRevision) {
        throw new Error(`GitHub access or the ${target} changed. Review the current ${pull ? "pull request" : "issue"} before approving.`);
      }
    }
    const { action, requestId } = review;
    review.attempted = true;
    const { taskId } = await post("/api/tasks", { mode: "external-action", runner: "local", grant: true, action, requestId });
    if (!matches(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, taskId)) throw new Error("The Mac did not return a valid task receipt. Check your recent requests.");
    if (label) clearGitHubIssueLabelReview();
    else clearGitHubIssueReview(pull);
    location.assign(taskLink(taskId));
    return;
  }
  const body = { prompt, mode, runner, allowExternal: runner === "business" && byId("allow-external").checked };
  // Local and cloud answers never take files, saved context or a project; cloud also needs an approved provider.
  const noContext = runner === "local" || runner === "cloud";
  if (runner === "cloud") {
    if (mode !== "chat") throw new Error("Free or own key answers cover plain chat only. Choose Chat, or pick another runner.");
    const ready = modelsView?.providers?.find(provider => provider.ready);
    if (!ready) throw new Error("Save and approve a provider under Connections, Models first.");
    body.cloudProvider = ready.id;
  }
  // A local task still carries its selected project (the Drive read relies on it); only cloud answers never do.
  const projectProfileId = runner === "cloud" ? "" : byId("composer-project").value;
  if (projectProfileId && !["external-action", "gmail-action", "calendar-create", "drive-folder"].includes(mode)) body.projectProfileId = projectProfileId;
  const files = noContext ? [] : [...byId("attachments").files];
  if (!noContext) {
    body.profileContext = byId("profile-context").checked;
    body.memoryContext = byId("memory-context").checked;
    const voice = byId("composer-voice").value;
    const project = projects.find(entry => entry.id === projectProfileId);
    if (mode === "chat" && voice && project) body.projectVoice = { field: voice, revision: project.revision };
  }
  if (mode === "workspace" || mode === "organize") {
    body.workspacePath = byId("workspace-path").value.trim();
    body.grant = byId("workspace-grant").checked;
    if (mode === "organize") body.move = { source: byId("move-source").value.trim(), destination: byId("move-destination").value.trim() };
    else if (runner === "local") {
      body.operation = { path: byId("file-path").value.trim(), content: byId("file-content").value, check: byId("file-check").value };
      if (byId("replace-file").checked) body.operation.previous = byId("file-previous").value;
    } else if (byId("replace-file").checked) {
      body.update = { path: byId("file-path").value.trim(), check: byId("file-check").value, previous: byId("file-previous").value };
    }
  } else if (mode === "native") {
    body.grant = byId("native-grant").checked;
    body.nativeAction = byId("native-action").value;
  } else if (mode === "research") {
    body.urls = byId("research-urls").value.split(/\r?\n/).map(text => text.trim()).filter(Boolean);
    body.grant = byId("research-grant").checked;
  } else if (mode === "calendar") {
    if (calendarChecking) throw new Error("Wait for the calendar connection check to finish.");
    if (calendarView?.status !== "connected") throw new Error("Link Google Calendar on the Mac first.");
    const window = calendarReadWindow();
    if (!window) throw new Error("Choose an end time after the start time and a window of up to 31 days.");
    body.calendar = { calendarId: calendarView.calendarId, bindingId: calendarView.bindingId, ...window,
      ...(calendarSource === "mcp" ? { source: "mcp" } : {}) };
    body.grant = byId("calendar-grant").checked;
  } else if (mode === "connection") {
    const service = selectedConnection();
    if (!service) throw new Error("Choose a connected service in Connections.");
    body.connection = { service: service.id, bindingId: service.bindingId };
    if (isGmailMcpRead(service) || isDriveMcpRead(service)) body.connection.source = "mcp";
    if (service.id === "gmail" && byId("gmail-read-threads").checked) body.connection.includeThreadRefs = true;
    if (service.requiresQuery) body.connection.query = byId("connection-query").value.trim();
    if (service.id === "github") {
      const issueNumber = githubReadIssueNumber();
      if (issueNumber === null || (issueNumber !== undefined && !githubReadRepository(service))) {
        throw new Error("Choose an exact GitHub repository and a positive issue number before approving.");
      }
      if (issueNumber !== undefined) body.connection.issueNumber = issueNumber;
      else if (service.reviewsEnabled && byId("github-read-reviews").checked) body.connection.includeReviews = true;
    }
    if (service.requiresRange) {
      body.connection.timeMin = new Date(byId("connection-start").value).toISOString();
      body.connection.timeMax = new Date(byId("connection-end").value).toISOString();
      if (body.connection.timeMin >= body.connection.timeMax) throw new Error("Choose an end time after the start time.");
    }
    body.grant = byId("connection-grant").checked;
  } else if (mode === "external-action") {
    delete body.prompt;
    body.action = slackComposerAction();
    body.grant = byId("slack-send-grant").checked;
  } else if (mode === "calendar-create") {
    if (!calendarWriter) throw new Error("Link Calendar write access before approving an event.");
    delete body.prompt;
    body.mode = "external-action";
    const allDay = byId("calendar-create-all-day").checked;
    const time = id => {
      const value = byId(id).value;
      return !allDay && value.length === 16 ? `${value}:00` : value;
    };
    const reminder = byId("calendar-create-reminder").value;
    body.action = { operation: "calendar.create", bindingId: calendarWriter.bindingId, actor: calendarWriter.actor, calendarId: calendarWriter.calendarId,
      summary: byId("calendar-create-title").value, start: time("calendar-create-start"), end: time("calendar-create-end"),
      timeZone: byId("calendar-create-zone").value.trim(), allDay,
      attendees: byId("calendar-create-guests").value.split(",").map(value => value.trim()).filter(Boolean),
      notificationLevel: byId("calendar-create-notify").value, useDefaultReminders: reminder === "default",
      overrideReminders: reminder === "popup" ? [{ method: "popup", minutes: byId("calendar-create-minutes").valueAsNumber }] : [] };
    body.grant = byId("calendar-create-grant").checked;
  } else if (mode === "drive-folder") {
    if (!driveFolderWriter) throw new Error("Link Drive write access and select a parent folder first.");
    if (!byId("drive-folder-visibility").checked || !byId("drive-folder-grant").checked) {
      throw new Error("Acknowledge folder name visibility and approve the exact empty folder.");
    }
    const name = byId("drive-folder-name").value;
    if (!name || name !== name.trim() || name !== name.normalize("NFC") || !name.isWellFormed() || name.startsWith(".") ||
        /[\p{Cc}\p{Cf}\\/:]/u.test(name) || name.length > 120 || new TextEncoder().encode(name).length > 300) {
      throw new Error("Enter a plain folder name with no leading or trailing whitespace.");
    }
    const writer = await refreshDriveFolderWriter();
    if (!writer || revision !== composerRevision) throw new Error("Drive account, parent, or details changed. Review the current folder before approving.");
    const { bindingId, actor, parentId } = writer;
    delete body.prompt;
    body.mode = "external-action";
    body.action = { operation: driveFolderOperation, bindingId, actor, parentId, name, acceptParentMetadataVisibility: true };
    body.grant = true;
  } else if (mode === "gmail-action") {
    if (!gmailWriter) throw new Error("Link Gmail send access before approving a message.");
    if (byId("gmail-send-grant").disabled) throw new Error("Wait for the attachment review before sending.");
    delete body.prompt;
    body.mode = "external-action";
    const addresses = field => byId(field).value.split(",").map(value => value.trim()).filter(Boolean);
    const thread = byId("gmail-thread").value.trim();
    if (replySource?.invalidated || (replySource && (thread !== replySource.threadId || !liveMcpExpiry(replySource.expiresAt)))) {
      if (!replySource.invalidated) clearGmailMcpReply(true);
      throw new Error(gmailMcpReplyUnavailable);
    }
    body.action = { operation: "gmail.send", bindingId: gmailWriter.bindingId, actor: gmailWriter.actor, to: addresses("gmail-to"),
      cc: addresses("gmail-cc"), bcc: addresses("gmail-bcc"), subject: byId("gmail-subject").value, body: byId("gmail-body").value,
      ...(thread ? { replyThreadId: thread } : {}), ...(gmailAttachments.length ? { attachments: gmailAttachments.map(({ filename, mimeType, content }) =>
        ({ filename, mimeType, content })) } : {}) };
    if (replySource) body.gmailReplySourceTaskId = replySource.taskId;
    body.grant = byId("gmail-send-grant").checked;
  }
  if (body.action) body.requestId = await externalRequestId(body);
  if (files.length) body.attachments = await chosenAttachments(files);
  if (replySource?.taskId && !await verifyGmailMcpReply(replySource)) throw new Error(gmailMcpReplyUnavailable);
  if (revision !== composerRevision) throw new Error("Task details changed while loading the attachments. Review the selection before sending.");
  if (mode === "external-action" && slackHandoffSelected()) throw new Error("The phone approval selection changed. Review the reply before sending.");
  const slack = mode === "external-action";
  if (slack) {
    slackMacSubmitting = true;
    renderSlackBatchControls();
  }
  try {
    const { taskId } = await post("/api/tasks", body);
    if (body.action) sessionStorage.removeItem(pendingExternalAction(body.action.operation));
    if (turn) {
      thread.link(turn, taskId);
      resetComposer();
      void followTasks();
    } else location.assign(taskLink(taskId));
  } finally {
    if (slack) {
      slackMacSubmitting = false;
      renderSlackBatchControls();
    }
  }
}

// Everything the old page load cleared: the text, files, task type, context boxes and one-time permissions.
// "Let Business understand" is a saved setting, so it keeps its value.
function resetComposer() {
  const understanding = byId("business-understanding").checked;
  byId("composer").reset();
  byId("business-understanding").checked = understanding;
  byId("task-mode").dispatchEvent(new Event("change", { bubbles: true }));
  composerRevision++;
}

function protectedHandler(control, run, errorId, messageId = null) {
  return async event => {
    event.preventDefault();
    const button = event.submitter ?? control;
    if (button.disabled) return;
    button.disabled = true;
    setText(errorId, "");
    if (messageId) setText(messageId, "");
    try {
      const message = await run(event);
      if (messageId) setText(messageId, message ?? "");
    } catch (error) {
      setText(errorId, error.message);
    } finally {
      button.disabled = false;
    }
  };
}

function calendarReadWindow() {
  const start = Date.parse(byId("calendar-start").value);
  const end = Date.parse(byId("calendar-end").value);
  if (!(end > start && end - start <= 31 * 86_400_000)) return null;
  return { timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString() };
}

function renderCalendarScope() {
  const window = calendarReadWindow();
  const ready = !calendarChecking && calendarView?.status === "connected";
  byId("calendar-grant").disabled = !ready || !window;
  setText("calendar-read-scope", ready && window ? `${calendarView.calendarId} · ${window.timeMin} to ${window.timeMax} (UTC, end exclusive)` : "");
}

function selectCalendarSource() {
  const picker = byId("calendar-read-source");
  const mcp = calendarSources.find(item => item.kind === "mcp");
  const options = [new Option("Standard Calendar connection", "rest")];
  if (mcp?.status === "connected" || calendarSource === "mcp") {
    const option = new Option(mcp?.status === "connected" ? "Calendar MCP pilot" : "Calendar MCP pilot (unavailable)", "mcp");
    option.disabled = mcp?.status !== "connected";
    options.push(option);
  }
  picker.replaceChildren(...options);
  picker.value = calendarSource;
  const next = calendarSources.find(item => item.kind === calendarSource);
  if (["kind", "bindingId", "calendarId", "status"].some(field => calendarView?.[field] !== next?.[field])) {
    byId("calendar-grant").checked = false;
    composerRevision++;
  }
  calendarView = next;
  const mcpSetup = mcp?.status === "calendar_mcp_read_reconnect"
    ? "Reconnect the Calendar MCP pilot with npm run calendar:mcp-read-account -- disconnect, then run its login command."
    : "For the separate Calendar MCP pilot run npm run calendar:mcp-read-account -- login on the Mac.";
  setText("calendar-mcp-pilot", mcp?.status === "connected" ?
    (calendarSource === "mcp" ? "Reads return one page of up to 10 events and can omit occurrences of recurring events." : "") : mcpSetup);
  setText("calendar-status", calendarView?.status === "connected" ? "Linked calendar · " + calendarView.calendarId
    : calendarSource === "mcp" ? "The selected Calendar MCP connection is unavailable."
      : "Link one calendar with npm run calendar:account -- login on the Mac.");
  renderCalendarScope();
  updateComposerSubmit();
}

async function refreshCalendarStatus() {
  const request = ++calendarRequest;
  calendarChecking = true;
  byId("calendar-read-refresh").disabled = true;
  setText("calendar-status", "Checking the calendar connection…");
  renderCalendarScope();
  updateComposerSubmit();
  try {
    let view;
    try { view = await call("/api/calendar/read-sources"); }
    catch (error) {
      if (error.status !== 404 || calendarSource !== "rest") throw error;
      view = { sources: [{ ...await call("/api/calendar/status"), kind: "rest" }] };
    }
    if (request !== calendarRequest) return;
    if (!Array.isArray(view.sources)) throw new Error("Calendar connections could not be checked.");
    calendarSources = view.sources;
  } catch (error) {
    if (request !== calendarRequest) return;
    calendarSources = [];
    calendarChecking = false;
    selectCalendarSource();
    setText("calendar-status", error.message);
    return;
  } finally {
    if (request === calendarRequest) {
      calendarChecking = false;
      byId("calendar-read-refresh").disabled = false;
    }
  }
  selectCalendarSource();
}

const readableServices = new Set(["gmail", "contacts", "drive", "slack", "github"]);
const setupOrigins = new Set(["https://console.cloud.google.com", "https://api.slack.com", "https://github.com"]);
let slackChannelLookup;

function selectedConnection() {
  return connectionRows.find(row => connectionOption(row) === byId("connection-service").value &&
    readableServices.has(row.id) && row.state === "connected" && typeof row.bindingId === "string" && row.bindingId);
}

function connectionOption(service) {
  return service.connectionKey || service.id;
}

const isGmailMcpRead = service => service?.id === "gmail" && service.readSource === "mcp";
const isDriveMcpRead = service => service?.id === "drive" && service.readSource === "mcp";

function slackChannelWorkspace() {
  const service = byId("task-mode").value === "connection" && selectedConnection();
  return service?.id === "slack" && service.requiresQuery && service.channelDirectory === true ? service : null;
}

function clearSlackChannelDirectory() {
  slackChannelLookup = undefined;
  const list = byId("slack-channel-results");
  list.replaceChildren();
  list.hidden = true;
  byId("slack-channel-find").disabled = false;
  byId("slack-channel-more").hidden = true;
  byId("slack-channel-more").disabled = false;
  setText("slack-channel-status", "");
}

function showSlackChannelDirectory() {
  const workspace = slackChannelWorkspace();
  byId("slack-channel-directory").hidden = !workspace;
  if (slackChannelLookup && workspace?.bindingId !== slackChannelLookup.bindingId) clearSlackChannelDirectory();
}

function pickSlackChannel(lookup, channel) {
  if (slackChannelLookup !== lookup || slackChannelWorkspace()?.bindingId !== lookup.bindingId) return;
  const query = byId("connection-query");
  query.value = channel.id;
  query.dispatchEvent(new Event("input", { bubbles: true }));
  clearSlackChannelDirectory();
  setText("slack-channel-status", "Channel selected. Review the dates and approve this read.");
  query.focus();
}

async function loadSlackChannels(more) {
  const workspace = slackChannelWorkspace();
  if (!workspace || slackChannelLookup?.loading) return;
  if (!more) {
    clearSlackChannelDirectory();
    slackChannelLookup = { bindingId: workspace.bindingId, cursor: null, seen: new Set(), cursors: new Set() };
  }
  const lookup = slackChannelLookup;
  if (!lookup || lookup.bindingId !== workspace.bindingId || (more && !lookup.cursor)) return;
  const current = () => slackChannelLookup === lookup && slackChannelWorkspace()?.bindingId === lookup.bindingId;
  const find = byId("slack-channel-find");
  const next = byId("slack-channel-more");
  lookup.loading = true;
  find.disabled = true;
  next.disabled = true;
  setText("slack-channel-status", "Looking up channel names…");
  try {
    const page = await post("/api/slack/channel-directory", { bindingId: lookup.bindingId, cursor: lookup.cursor });
    if (!current()) return;
    if (page?.bindingId !== lookup.bindingId || !Array.isArray(page.channels) || page.channels.length > 100 ||
        !(page.cursor === null || (typeof page.cursor === "string" && page.cursor.length > 0 && page.cursor.length <= 512 &&
          page.cursor !== lookup.cursor && !/[\p{Cc}\p{Cf}]/u.test(page.cursor)))) {
      throw new Error("The Mac did not return a matching channel list. Try Find channels again.");
    }
    const items = page.channels.filter(channel => channel && matches(/^[CG][A-Z0-9]{5,32}$/, channel.id) &&
      typeof channel.name === "string" && channel.name.length > 0 && channel.name.length <= 128 && channel.name.trim() === channel.name &&
      !/[\p{Cc}\p{Cf}]/u.test(channel.name) && ["public", "private"].includes(channel.visibility));
    const list = byId("slack-channel-results");
    const firstNew = list.childElementCount;
    for (const channel of items) {
      if (lookup.seen.has(channel.id)) continue;
      lookup.seen.add(channel.id);
      const row = element("li", undefined, "entry-row");
      const label = channel.visibility === "private" ? "Private" : "Public";
      const button = element("button", `#${channel.name} · ${label}`, "text-button");
      button.type = "button";
      button.dataset.channelId = channel.id;
      button.addEventListener("click", () => pickSlackChannel(lookup, channel));
      row.append(button);
      list.append(row);
    }
    const repeatedPage = page.cursor !== null && lookup.cursors.has(page.cursor);
    lookup.cursor = repeatedPage ? null : page.cursor;
    if (lookup.cursor) lookup.cursors.add(lookup.cursor);
    list.hidden = lookup.seen.size === 0;
    next.hidden = !lookup.cursor;
    if (more && next.hidden && (document.activeElement === next || document.activeElement === document.body)) {
      find.disabled = false;
      (list.children[firstNew]?.firstElementChild ?? find).focus();
    }
    setText("slack-channel-status", repeatedPage ? "Slack repeated a directory page. Choose a channel shown here or start a new search."
      : lookup.seen.size ? `${lookup.seen.size} ${lookup.seen.size === 1 ? "channel" : "channels"} shown. Choose a channel for this read.`
      : lookup.cursor ? "No channels on this page. More channels are available." : "No channels returned for this workspace. You can still enter a channel link or ID.");
  } catch (error) {
    if (current()) setText("slack-channel-status", error.message);
  } finally {
    if (current()) {
      lookup.loading = false;
      find.disabled = false;
      next.disabled = false;
    }
  }
}

byId("slack-channel-find").addEventListener("click", () => void loadSlackChannels(false));
byId("slack-channel-more").addEventListener("click", () => void loadSlackChannels(true));

function githubReadIssueNumber() {
  const value = byId("github-read-issue-number").value;
  if (!value) return undefined;
  const number = Number(value);
  return /^\d{1,10}$/.test(value) && validGitIssueNumber(number) ? number : null;
}

function githubReadRepository(service) {
  const destination = service.requiresQuery ? byId("connection-query").value.trim() : service.target;
  const [owner, repo, extra] = typeof destination === "string" ? destination.toLowerCase().split("/") : [];
  if (extra !== undefined || !matches(gitOwner, owner) || !matches(gitRepo, repo) || [".", ".."].includes(repo) || repo.endsWith(".git")) return null;
  if (service.requiresQuery && typeof service.target === "string" && service.target.endsWith(" repositories") &&
      service.target.slice(0, -" repositories".length).toLowerCase() !== owner) return null;
  return `${owner}/${repo}`;
}

function showConnectionScope() {
  const visible = byId("task-mode").value === "connection";
  const service = visible && selectedConnection();
  const query = !!service?.requiresQuery;
  const range = !!service?.requiresRange;
  const github = service?.id === "github";
  const gmailThreads = service?.id === "gmail";
  const gmailPilot = isGmailMcpRead(service);
  const drivePilot = isDriveMcpRead(service);
  const issueField = byId("github-read-issue-number");
  const exact = github && !!issueField.value;
  const issueNumber = exact ? githubReadIssueNumber() : undefined;
  const repository = exact ? githubReadRepository(service) : null;
  const reviewRequests = github && !exact && service.reviewsEnabled === true;
  byId("connection-service").required = visible;
  byId("connection-query-wrap").hidden = !query;
  byId("connection-query").required = query;
  byId("connection-query").maxLength = service?.queryMaxLength ?? 80;
  byId("connection-query-label").textContent = service?.queryLabel || "Search prefix";
  showSlackChannelDirectory();
  byId("connection-range").hidden = !range;
  for (const id of ["connection-start", "connection-end"]) byId(id).required = range;
  byId("connection-grant-wrap").hidden = !service;
  byId("gmail-read-threads-wrap").hidden = !gmailThreads;
  byId("gmail-read-threads").disabled = !gmailThreads;
  if (!gmailThreads) byId("gmail-read-threads").checked = false;
  byId("gmail-read-pilot-note").hidden = !gmailPilot;
  byId("drive-read-pilot-note").hidden = !drivePilot;
  byId("github-read-issue-number-wrap").hidden = !github;
  issueField.disabled = !github;
  issueField.setCustomValidity(issueNumber === null ? "Enter a positive GitHub issue number up to 2147483647." : "");
  byId("github-read-reviews-wrap").hidden = !reviewRequests;
  byId("github-read-reviews").disabled = !reviewRequests;
  if (exact) byId("github-read-reviews").checked = false;
  const grant = byId("connection-grant");
  grant.disabled = exact && (issueNumber === null || !repository);
  grant.required = !!service && !grant.disabled;
  const recentScope = service ? [gmailPilot || drivePilot ? service.name : null, service.scope, service.target, gmailThreads && byId("gmail-read-threads").checked ? "Gmail thread IDs" : null,
    reviewRequests && byId("github-read-reviews").checked ? "Direct pull request review requests" : null]
    .filter(Boolean).join(" · ") : "Connect a service to read it here.";
  setText("connection-scope", exact ? (issueNumber === null ? "Enter a positive GitHub issue number." : repository ?
    `GitHub · ${repository} · Issue #${issueNumber} · Title, body, and last update` : "Enter the exact GitHub repository before approving the issue read.") : recentScope);
}

function chooseConnection(service) {
  const calendar = service.id === "calendar";
  byId("task-mode").value = calendar ? "calendar" : "connection";
  byId("task-mode").dispatchEvent(new Event("change", { bubbles: true }));
  if (!calendar) {
    byId("connection-service").value = connectionOption(service);
    byId("connection-service").dispatchEvent(new Event("change", { bubbles: true }));
  }
  location.hash = "#chat";
  // Focus the prompt once Chat is shown, unless the person has already moved into a composer field:
  // a late frame would otherwise pull focus back and send their typing into the prompt.
  requestAnimationFrame(() => { if (!byId("composer").contains(document.activeElement)) byId("prompt").focus(); });
}

function connectionCard(service) {
  const item = element("li", undefined, "card inset connection-card");
  item.dataset.connectionId = connectionOption(service);
  const heading = element("div", undefined, "section-title connection-heading");
  const state = element("span", service.stateLabel || readable(service.state), "pill");
  state.dataset.state = service.state;
  heading.append(element("h3", service.name), state);
  item.append(heading);
  if (service.description) item.append(element("p", service.description, "body-text"));
  if (service.scope) item.append(element("p", [service.scope, service.target].filter(Boolean).join(" · "), "connection-scope-note"));
  if (service.state === "connected" && (service.id === "calendar" || (readableServices.has(service.id) && service.bindingId))) {
    const name = service.connectionKey && service.target ? `${service.name} (${service.target})` : service.name;
    const link = appendLink(item, `Use ${name} in Chat`, "#chat");
    link.className = "secondary";
    link.addEventListener("click", event => {
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) chooseConnection(service);
    });
  }
  if (Object.hasOwn(macPluginNotify, service.id) && service.id !== "business") {
    const label = element("label", undefined, "choice plugin-switch");
    const box = element("input");
    box.type = "checkbox";
    box.checked = macPluginNotify[service.id] !== false;
    box.addEventListener("change", async () => {
      box.disabled = true;
      try {
        await saveMacPluginSwitch(service.id, box.checked);
      } catch { box.checked = !box.checked; }
      box.disabled = false;
    });
    label.append(box, document.createTextNode(`Notify me about ${service.name} on this Mac`));
    item.append(label);
  }
  if (service.setup || service.command) {
    const details = element("details", undefined, "connection-details");
    details.append(element("summary", service.state === "connected" ? "Connection instructions" : "Setup instructions"));
    if (service.setup) details.append(element("p", service.setup, "body-text"));
    if (service.setupLink) {
      try {
        const url = new URL(service.setupLink.url);
        if (setupOrigins.has(url.origin) && !url.username && !url.password) {
          const link = appendLink(details, service.setupLink.label, url.href);
          link.target = "_blank";
          link.rel = "noopener noreferrer";
        }
      } catch { /* Broken setup links leave the local command visible. */ }
    }
    if (service.command) {
      const command = element("pre", undefined, "command-text");
      command.append(element("code", service.command));
      details.append(command);
    }
    if (service.guidedCommand) {
      const command = element("pre", undefined, "command-text");
      command.append(element("code", service.guidedCommand));
      details.append(element("p", "To link all Google services from one Terminal session", "muted"), command);
    }
    item.append(details);
  }
  return item;
}

// The connection cards hold the existing setup steps; Plugins sends the owner to the one for this app.
function showConnectionDetails(id) {
  closePluginSheet(byId("plugin-cards"));
  location.hash = "#connections";
  currentSection();
  const card = byId("connection-cards").querySelector(`[data-connection-id="${id}"], [data-connection-id^="${id}:"]`);
  if (!card) return byId("connections").focus();
  const steps = card.querySelector("details");
  if (steps) steps.open = true;
  card.tabIndex = -1;
  card.focus();
  card.scrollIntoView({ block: "start" });
}

// A phone asked this Mac to connect an app. The list closes an offer by itself once the app is linked.
function showOffers(offers) {
  renderOffers(byId("connect-offers"), offers, {
    onDetails: showConnectionDetails,
    onAnswer: async (id, answer) => {
      const { offer } = await post(`/api/connect-offers/${encodeURIComponent(id)}/answer`, { answer });
      showOffers(offers.map(item => item.id === id ? offer : item).filter(item => ["asked", "accepted"].includes(item.state)));
      byId("connect-offers").querySelector("section")?.focus();
    },
  });
}

// Plugins to add. Adding asks the questions the plugin needs, in a sheet.
const catalogApi = {
  start: id => post("/api/plugin-catalog", { op: "start", id }),
  add: (id, answers) => post("/api/plugin-catalog", { op: "add", id, answers }),
  remove: id => post("/api/plugin-catalog", { op: "remove", id }),
  signIn: id => post("/api/plugin-catalog", { op: "signin", id }),
  connect: id => post("/api/plugin-catalog", { op: "connect", id }),
  connection: id => post("/api/plugin-catalog", { op: "connection", id }),
  // The connection records. The same four calls drive the phone page, so both show the same steps.
  link: {
    list: () => call("/api/app-connections"),
    connect: (name, answers) => post("/api/app-connections", { op: "connect", name, answers }),
    settle: () => post("/api/app-connections", { op: "settle" }),
    revoke: name => post("/api/app-connections", { op: "revoke", name }),
    openSetting: step => post("/api/app-connections", { op: "open-setting", pane: /accessib/i.test(step.key) ? "accessibility" : "automation" }),
  },
};
async function loadCatalog() {
  // A redraw would close a sheet the owner is filling in, so an open sheet is left alone.
  if (byId("plugin-catalog").querySelector("dialog[open]")) return;
  try { renderCatalog(byId("plugin-catalog"), (await call("/api/plugin-catalog")).plugins, catalogApi); }
  catch { /* The list stays empty until the next check. */ }
}

async function loadOffers() {
  try { showOffers((await call("/api/connect-offers")).offers); }
  catch { /* The question stays as it was; the next check asks again. */ }
}

function showPlugins() {
  byId("plugins-empty").hidden = macPlugins.length > 0;
  renderPlugins(byId("plugin-cards"), macPlugins, {
    onConnect: showConnectionDetails,
    onManage: id => {
      const link = element("a", "Show connection details", "plugin-extra");
      link.href = "#connections";
      link.addEventListener("click", event => { event.preventDefault(); showConnectionDetails(id); });
      return link;
    },
    onCapabilities: async plugin => pluginCapabilities(plugin, await call("/api/external-actions")),
    onToggleNotify: saveMacPluginSwitch,
  });
}

async function saveMacPluginSwitch(id, notify) {
  await post("/api/plugins/notifications", { id, notify });
  macPluginNotify = { ...macPluginNotify, [id]: notify };
  macPlugins = macPlugins.map(plugin => plugin.id === id ? { ...plugin, notify } : plugin);
  connectionSignature = null;
  renderConnections();
}

function renderConnections() {
  showPlugins();
  const business = accessView?.inventory?.connections?.find(connection => connection.name === "Codex Business");
  const ready = business?.state === "connected";
  const needsSetup = ["setup-required", "account_setup"].includes(business?.state);
  const businessState = ready ? "connected" : needsSetup ? "setup" : "attention";
  const cards = [{
    id: "business",
    name: "ChatGPT Business",
    description: "Default runner for model tasks. Chat shows what you agree to share.",
    state: businessState,
    stateLabel: ready ? "Connected" : needsSetup ? "Setup needed" : business ? "Needs attention" : "Checking status",
    scope: "Your selected Business workspace",
    setup: "Run this in Terminal from the Personal Agent folder, then complete the official sign-in and select your Business workspace.",
    command: "npm run codex:login",
  }, ...connectionRows];
  const signature = JSON.stringify([cards, macPluginNotify]);
  if (connectionSignature !== signature) {
    const list = byId("connection-cards");
    const expanded = new Set([...list.querySelectorAll("li:has(details[open])")].map(card => card.dataset.connectionId));
    const active = document.activeElement;
    const activeId = list.contains(active) ? active.closest(".connection-card")?.dataset.connectionId : null;
    const items = cards.map(service => {
      const item = connectionCard(service);
      const setup = item.querySelector("details");
      if (setup) setup.open = expanded.has(connectionOption(service));
      return item;
    });
    list.replaceChildren(...items);
    if (activeId) items.find(card => card.dataset.connectionId === activeId)?.querySelector(active.tagName)?.focus();
    connectionSignature = signature;
  }
}

// Standing reads: the apps and folders the owner lets the agent read without a card each time.
async function showStandingAccess() {
  const error = byId("standing-error");
  const apply = async body => {
    try { error.hidden = true; render(await post("/api/standing-access", body)); return true; }
    catch (failure) { error.textContent = failure.message; error.hidden = false; return false; }
  };
  const render = view => renderStandingAccess(view, apply);
  try { render(await call("/api/standing-access")); } catch (failure) { error.textContent = failure.message; error.hidden = false; }
  standingApply = apply;
}
let standingApply = null;

function renderStandingAccess(view, apply = standingApply) {
  const reads = byId("standing-reads");
  function scopedControl(source, binding) {
    const slack = source === "slack";
    const row = element("li", null, "field-stack");
    row.append(element("strong", binding.label));
    const form = element("form", null, "field-stack");
    const query = element("input");
    query.type = "text";
    query.maxLength = slack ? 240 : 140;
    query.required = true;
    query.spellcheck = false;
    const label = element("label", slack ? "Exact Slack channel ID or link" : "Exact GitHub repository (owner/name)");
    label.append(query);
    const add = element("button", "Allow this read", "secondary");
    add.type = "submit";
    form.append(label, element("p", slack ? "Read the last 24 hours for this channel when requested." : "Read the repository’s open issue titles when requested.", "muted"), add);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      add.disabled = true;
      if (!await apply({ op: "grant-read", source, bindingId: binding.bindingId, query: query.value.trim() })) add.disabled = false;
    });
    row.append(form);
    for (const target of binding.targets ?? []) {
      const name = slack ? target.channelId : `${target.owner}/${target.repo}`;
      const remove = element("button", `Revoke ${name}`, "secondary");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        remove.disabled = true;
        if (!await apply({ op: "revoke-read", source, bindingId: binding.bindingId, target })) remove.disabled = false;
      });
      row.append(remove);
    }
    return row;
  }
  function control(source, binding) {
    const on = binding?.granted ?? view.reads.includes(source);
    const label = element("label", ` Read ${binding?.label ?? source} without asking`);
    const box = element("input");
    box.type = "checkbox";
    box.checked = on;
    const row = element("li");
    label.prepend(box);
    row.append(label);
    const project = source === "gcp" ? element("input") : null;
    if (project) {
      project.type = "text";
      project.placeholder = "Leave blank to allow listing projects only";
      project.value = view.gcpProject ?? "";
      project.disabled = on;
      const projectLabel = element("label", " Google Cloud project ID ");
      projectLabel.append(project);
      row.append(projectLabel);
    }
    box.addEventListener("change", async () => {
      const enabled = box.checked;
      box.disabled = true;
      const ok = await apply({ op: enabled ? "grant-read" : "revoke-read", source,
        ...(binding ? { bindingId: binding.bindingId } : {}), ...(project?.value.trim() ? { project: project.value.trim() } : {}) });
      if (!ok) { box.checked = on; box.disabled = false; }
    });
    return row;
  }
  reads.replaceChildren(...view.sources.flatMap(source => {
    if (["files", "gcp"].includes(source)) return [control(source)];
    const linked = (view.bindings ?? []).filter(binding => binding.source === source);
    return linked.length ? linked.map(binding => ["slack", "github"].includes(source) ? scopedControl(source, binding) : control(source, binding)) :
      [element("li", `Link ${source} to allow standing reads.`)];
  }));
  byId("standing-roots").replaceChildren(...view.roots.map(path => {
    const li = element("li", path + " ");
    const remove = element("button", "Stop reading this folder", "secondary");
    remove.type = "button";
    remove.addEventListener("click", () => apply({ op: "revoke-root", path }));
    li.append(remove);
    return li;
  }));
}

byId("standing-root-form").addEventListener("submit", async event => {
  event.preventDefault();
  const input = byId("standing-root-path");
  if (!input.value.trim() || !standingApply) return;
  if (await standingApply({ op: "grant-root", path: input.value.trim() })) input.value = "";
});
byId("standing-access-card").addEventListener("toggle", event => { if (event.target.open) void showStandingAccess(); });

// Apps on this Mac: all of them, with the sensitive categories the owner can allow.
let installedApps = [];
let attachedApps = new Set();
const attachKey = (kind, name) => `${kind}:${name}`;
async function changeAttachment(op, app) {
  const error = byId("apps-error");
  try {
    error.hidden = true;
    await post("/api/app-plugins", { op, device: app.kind, name: app.name });
    await showApps();
  } catch (failure) { error.textContent = failure.message; error.hidden = false; }
}
function renderAppInventory() {
  const filter = byId("app-filter").value.trim().toLocaleLowerCase();
  const rows = installedApps.filter(app => `${app.name} ${app.device}`.toLocaleLowerCase().includes(filter));
  byId("app-list").replaceChildren(...rows.map(app => {
    const state = app.state === "allow-first" ? "Allow its category first" : "Installed";
    const detail = app.moneyAlwaysAsks ? " · Money moves always ask" : "";
    const attached = attachedApps.has(attachKey(app.kind, app.name));
    const item = element("li", `${app.name} · ${app.device} · ${state}${detail}${attached ? " · Attached as a plugin" : ""} `);
    const button = element("button", attached ? "Detach plugin" : "Attach plugin");
    button.type = "button";
    button.setAttribute("aria-label", `${attached ? "Detach" : "Attach"} ${app.name} on ${app.device}`);
    button.addEventListener("click", () => void changeAttachment(attached ? "detach" : "attach", app));
    item.append(button);
    return item;
  }));
  byId("app-list-empty").hidden = rows.length !== 0;
}

async function showApps(change) {
  const error = byId("apps-error");
  try {
    error.hidden = true;
    const view = change ? await post("/api/apps", change) : await call("/api/apps");
    let termsBox;
    const termsItem = element("li");
    if (view.terms) {
      termsBox = element("input");
      termsBox.type = "checkbox";
      termsBox.id = "app-terms-accept";
      const termsLabel = element("label", ` I have read and accept: ${view.terms.text}`);
      termsLabel.prepend(termsBox);
      termsItem.append(termsLabel);
    }
    byId("app-categories").replaceChildren(termsItem, ...view.categories.map(category => {
      const box = element("input");
      box.type = "checkbox";
      box.checked = view.allowed.includes(category);
      box.dataset.category = category;
      box.addEventListener("change", async () => {
        const enabled = box.checked;
        if (enabled && termsBox && !termsBox.checked) {
          box.checked = false;
          error.textContent = "Tick the terms first to allow this category.";
          error.hidden = false;
          termsBox.focus();
          return;
        }
        box.disabled = true;
        const ok = await showApps(enabled ? { op: "allow", category, acceptTerms: true, termsVersion: view.terms?.version } : { op: "block", category });
        if (!ok) {
          box.checked = !enabled;
          box.disabled = false;
        }
        Array.from(byId("app-categories").querySelectorAll("input")).find(input => input.dataset.category === category)?.focus();
      });
      const label = element("label", ` Allow ${category.replace(/-/g, " ")} apps`);
      label.prepend(box);
      const item = element("li");
      item.append(label);
      return item;
    }));
    installedApps = [...view.apps.map(app => ({ ...app, device: "This Mac", kind: "mac" })),
      ...(view.phone ?? []).map(app => ({ ...app, device: app.device || "Paired phone", kind: "phone" }))];
    attachedApps = new Set((await call("/api/app-plugins")).plugins.map(plugin => attachKey(plugin.device, plugin.label)));
    renderAppInventory();
    return true;
  } catch (failure) { error.textContent = failure.message; error.hidden = false; return false; }
}
byId("apps-card").addEventListener("toggle", event => { if (event.target.open) void showApps(); });
byId("app-filter").addEventListener("input", renderAppInventory);

async function showAgents() {
  const { agents } = await call("/api/agents");
  const changed = async work => {
    await work;
    await showAgents();
    if (hostedMcpVisible()) void loadHostedMcp();
  };
  renderAgents(byId("agent-list"), agents, {
    folders: true,
    onPreview: source => post("/api/agents/preview", source),
    onAdd: body => changed(post("/api/agents", body)),
    onRemove: id => changed(call(`/api/agents/${id}`, { method: "DELETE" })),
    onEnable: (id, enabled) => changed(post(`/api/agents/${id}/enabled`, { enabled })),
  });
}

let hostedMcpRows = [];
let hostedMcpRead = 0;
let hostedMcpPoll;
let hostedMcpUnlink = null;
const hostedMcpLinks = new Map();
const hostedMcpStatus = {
  configured: "Ready to link. You'll review the grant at the provider. Each tool request still needs its own approval.",
  "awaiting-sign-in": "Waiting for sign-in. Finish in your browser, then return here.",
  connected: "Linked. Each tool request still needs its own approval.",
  "refresh-needed": "Linked. The saved access will refresh when a reviewed tool runs.",
  disabled: "Linked and turned off. Turn it on under Your agents to use its tools.",
  "configuration-changed": "The reviewed configuration changed. Unlink this connection and review it again.",
  "sign-in-cancelled": "Sign-in was cancelled. You can prepare it again.",
  "link-failed": "The connector could not be verified. Check its setup before trying again.",
  oauth_identity: "The provider did not verify the configured account. Check the account selected at sign-in.",
  oauth_scope: "The provider did not grant the displayed scopes. Review its access and try again.",
  oauth_expired: "The sign-in expired. Prepare a new sign-in.",
  oauth_reconnect: "Sign-in needs to be renewed. Unlink the saved connection and prepare it again.",
};
const hostedMcpVisible = () => byId("hosted-mcp-card").open && byId("main").dataset.view === "plugins" && !document.hidden && !dashboardRetired;
const chosenHostedMcp = () => hostedMcpRows.find(row => row.connectorId === byId("hosted-mcp-select").value);

function hideHostedUnlink() {
  hostedMcpUnlink = null;
  byId("hosted-mcp-confirm").hidden = true;
}

function renderHostedMcp() {
  const row = chosenHostedMcp();
  const review = byId("hosted-mcp-review");
  review.hidden = !row;
  if (!row) { hideHostedUnlink(); return; }
  if (review.dataset.digest !== row.digest) {
    review.dataset.digest = row.digest;
    setText("hosted-mcp-resource", row.resource);
    setText("hosted-mcp-issuer", row.issuer);
    byId("hosted-mcp-scopes").replaceChildren(...row.scopes.map(value => element("li", value)));
    byId("hosted-mcp-tools").replaceChildren(...row.tools.map(value => element("li", value)));
  }
  const reopened = hostedMcpLinks.get(row.connectorId);
  const showLink = row.status === "awaiting-sign-in" && reopened?.digest === row.digest && reopened.expiresAt > Date.now();
  const open = byId("hosted-mcp-open");
  const focusedLink = document.activeElement === open;
  if (showLink) {
    open.href = reopened.url;
    open.hidden = false;
  } else {
    open.hidden = true;
    open.removeAttribute("href");
    hostedMcpLinks.delete(row.connectorId);
  }
  byId("hosted-mcp-start").hidden = !!row.agentId || row.status === "awaiting-sign-in";
  byId("hosted-mcp-unlink").hidden = !row.agentId;
  if (hostedMcpUnlink && hostedMcpUnlink.agentId !== row.agentId) hideHostedUnlink();
  const status = Object.hasOwn(hostedMcpStatus, row.status) ? hostedMcpStatus[row.status] : "Sign-in could not be verified. Review the connector setup and try again.";
  setText("hosted-mcp-status", row.status === "awaiting-sign-in" && !showLink ? "Sign-in is already waiting. Finish it in the browser that opened it, or refresh after it expires." : status);
  if (focusedLink && !showLink && hostedMcpVisible()) byId("hosted-mcp-status").focus();
}

function scheduleHostedMcp() {
  clearTimeout(hostedMcpPoll);
  const nextExpiry = Math.min(...[...hostedMcpLinks.values()].map(link => link.expiresAt));
  if (hostedMcpVisible() && Number.isFinite(nextExpiry)) {
    hostedMcpPoll = setTimeout(() => { renderHostedMcp(); void loadHostedMcp(); }, Math.max(0, Math.min(nextExpiry - Date.now(), 3000)));
  }
}

async function loadHostedMcp() {
  const read = ++hostedMcpRead;
  try {
    const { connectors } = await call("/api/agents/hosted");
    if (read !== hostedMcpRead || dashboardRetired) return;
    if (!Array.isArray(connectors)) throw new Error("The hosted connector list could not be loaded.");
    const priorAgents = hostedMcpRows.map(row => row.agentId).filter(Boolean).join(",");
    const select = byId("hosted-mcp-select");
    const selection = select.value;
    const choicesChanged = connectors.length !== select.options.length || connectors.some((row, index) =>
      select.options[index].value !== row.connectorId || select.options[index].textContent !== row.name);
    hostedMcpRows = connectors;
    if (choicesChanged) {
      select.replaceChildren(...connectors.map(row => Object.assign(element("option", row.name), { value: row.connectorId })));
      if (connectors.some(row => row.connectorId === selection)) select.value = selection;
    }
    for (const [id, link] of hostedMcpLinks) {
      if (!connectors.some(row => row.connectorId === id && row.digest === link.digest && row.status === "awaiting-sign-in") || link.expiresAt <= Date.now()) {
        hostedMcpLinks.delete(id);
      }
    }
    setText("hosted-mcp-message", connectors.length ? "" : "No hosted connectors are configured on this Mac.");
    setText("hosted-mcp-error", "");
    renderHostedMcp();
    if (priorAgents !== connectors.map(row => row.agentId).filter(Boolean).join(",")) void showAgents().catch(() => {});
  } catch (error) {
    if (read === hostedMcpRead) {
      for (const [id, link] of hostedMcpLinks) if (link.expiresAt <= Date.now()) hostedMcpLinks.delete(id);
      renderHostedMcp();
      setText("hosted-mcp-error", error.message);
    }
  } finally {
    if (read === hostedMcpRead) scheduleHostedMcp();
  }
}

byId("hosted-mcp-card").addEventListener("toggle", () => {
  if (hostedMcpVisible()) void loadHostedMcp();
  else { hideHostedUnlink(); scheduleHostedMcp(); }
});
document.addEventListener("visibilitychange", () => {
  if (hostedMcpVisible()) void loadHostedMcp();
  else scheduleHostedMcp();
});
byId("hosted-mcp-refresh").addEventListener("click", protectedHandler(byId("hosted-mcp-refresh"), loadHostedMcp, "hosted-mcp-error"));
byId("hosted-mcp-select").addEventListener("change", () => {
  hideHostedUnlink();
  setText("hosted-mcp-error", "");
  renderHostedMcp();
});
byId("hosted-mcp-start").addEventListener("click", protectedHandler(byId("hosted-mcp-start"), async () => {
  const row = chosenHostedMcp();
  if (!row || row.agentId || row.status === "awaiting-sign-in") return;
  ++hostedMcpRead;
  clearTimeout(hostedMcpPoll);
  const { authorizeUrl, expiresAt } = await post("/api/agents/hosted/start", { connectorId: row.connectorId, digest: row.digest });
  const url = new URL(authorizeUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.origin !== new URL(row.issuer).origin ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
    throw new Error("The sign-in link did not match the reviewed issuer. Refresh the connection status.");
  }
  const current = hostedMcpRows.find(connector => connector.connectorId === row.connectorId);
  if (current?.digest !== row.digest || dashboardRetired) return;
  current.status = "awaiting-sign-in";
  hostedMcpLinks.set(row.connectorId, { url: url.href, digest: row.digest, expiresAt });
  renderHostedMcp();
  if (hostedMcpVisible() && chosenHostedMcp() === current) byId("hosted-mcp-open").focus();
  scheduleHostedMcp();
}, "hosted-mcp-error"));
byId("hosted-mcp-unlink").addEventListener("click", () => {
  const row = chosenHostedMcp();
  if (!row?.agentId) return;
  hostedMcpUnlink = { connectorId: row.connectorId, agentId: row.agentId };
  setText("hosted-mcp-confirm-title", `Unlink ${row.name} from this Mac?`);
  byId("hosted-mcp-confirm").hidden = false;
  byId("hosted-mcp-unlink-cancel").focus();
});
byId("hosted-mcp-unlink-cancel").addEventListener("click", () => {
  hideHostedUnlink();
  byId("hosted-mcp-unlink").focus();
});
byId("hosted-mcp-unlink-confirm").addEventListener("click", protectedHandler(byId("hosted-mcp-unlink-confirm"), async () => {
  const row = chosenHostedMcp();
  if (!row?.agentId || row.connectorId !== hostedMcpUnlink?.connectorId || row.agentId !== hostedMcpUnlink.agentId) return;
  const deleted = await call(`/api/agents/${encodeURIComponent(row.agentId)}`, { method: "DELETE" });
  if (deleted.id !== row.agentId || deleted.removed !== true) throw new Error("The unlink result could not be verified. Refresh the connection status.");
  hideHostedUnlink();
  await loadHostedMcp();
  if (hostedMcpVisible()) byId("hosted-mcp-refresh").focus();
}, "hosted-mcp-error"));

for (const id of ["prompt", "quick-ask-text"]) attachMentions(byId(id), async () => (await call("/api/agents")).agents);

async function refreshConnections() {
  showAgents().catch(() => { /* The list already shown stays. */ });
  if (connectionLoading) {
    // The load in flight may have read the service list before this request, so run one more after it.
    connectionReload ??= connectionLoading.catch(() => {}).then(() => { connectionReload = null; return refreshConnections(); });
    return connectionReload;
  }
  connectionLoading = (async () => {
    try {
      const { connections } = await call("/api/connections");
      if (!Array.isArray(connections)) throw new Error("The service list is unavailable.");
      try {
        macPlugins = (await call("/api/plugins")).plugins;
        macPluginNotify = Object.fromEntries(macPlugins.map(plugin => [plugin.id, plugin.notify]));
      } catch { setText("plugins-empty", "The app list could not be loaded. Reload this page to try again."); }
      const previous = selectedConnection();
      connectionRows = connections;
      const select = byId("connection-service");
      const available = connectionRows.filter(row => readableServices.has(row.id) && row.state === "connected" && row.bindingId);
      select.replaceChildren(element("option", "Choose a connected service"));
      select.firstElementChild.value = "";
      for (const service of available) {
        const option = element("option", service.connectionKey && service.target ? `${service.name} · ${service.target}` : service.name);
        option.value = connectionOption(service);
        select.append(option);
      }
      select.value = previous && available.some(row => connectionOption(row) === connectionOption(previous)) ? connectionOption(previous) : "";
      const current = selectedConnection();
      if (["id", "bindingId", "readSource", "connectionKey", "scope", "target", "requiresQuery", "queryLabel", "queryMaxLength", "requiresRange", "channelDirectory"].some(field => previous?.[field] !== current?.[field])) {
        clearSlackChannelDirectory();
        byId("connection-grant").checked = false;
        if (previous?.id === "gmail" || current?.id === "gmail") byId("gmail-read-threads").checked = false;
        composerRevision++;
      }
      showConnectionScope();
      setText("connection-status", "");
      setText("connection-error", "");
    } catch (error) {
      clearSlackChannelDirectory();
      setText("connection-status", "");
      setText("connection-error", error.message);
      setText("plugins-empty", "Your apps could not be checked. Reload this page to try again.");
    } finally {
      renderConnections();
    }
  })().finally(() => { connectionLoading = null; });
  return connectionLoading;
}

// Suggestions: opt-in, specific to this person, each with the reason it appeared.
async function loadHabits() {
  try {
    const view = await call("/api/habits");
    byId("habit-observe").checked = view.observing;
    setText("habit-summary", view.observing ? (view.suggestions.length ? "" : "Nothing to suggest right now.") : "Off. Nothing is being learned.");
    byId("habit-list").replaceChildren(...view.suggestions.map(item => {
      const li = element("li");
      li.append(element("strong", item.label), element("span", " " + item.reason));
      for (const [label, answer] of [["Do this now", "accept"], ["Skip for now", "dismiss"], ["Stop suggesting this", "never"]]) {
        const button = element("button", label, "secondary");
        button.type = "button";
        button.addEventListener("click", protectedHandler(button, async () => {
          await post("/api/habits/respond", { id: item.id, answer });
          if (answer === "accept") { byId("quick-ask-text").value = item.label; byId("quick-ask-text").focus(); }
          await loadHabits();
        }, "habit-error"));
        li.append(" ", button);
      }
      return li;
    }));
  } catch { /* habit suggestions are unavailable */ }
}
byId("habit-observe").addEventListener("change", async event => {
  try { await post("/api/habits/observe", { on: event.target.checked }); await loadHabits(); }
  catch (error) { setText("habit-error", error.message); event.target.checked = !event.target.checked; }
});
void loadHabits();

// Phone connection: show a pairing code and wait for the phone to join over the direct link.
let linkPoll;
function showLinkCode(uri) {
  byId("link-uri").value = uri;
  byId("link-pairing").hidden = !uri;
  if (!uri) byId("link-code").replaceChildren();
}
async function loadLink() {
  clearTimeout(linkPoll);
  try {
    const status = await call("/api/link");
    setText("link-summary", status.pairing ? "Waiting for your phone to scan the code."
      : status.paired ? (status.state === "connected" ? "Paired. Your phone is connected." : "Paired. Your phone connects when you open the app.")
      : "No phone is paired.");
    const address = byId("link-address");
    if (!address.value && document.activeElement !== address) address.value = status.signalUrl ?? "";
    byId("link-missing").replaceChildren(...status.missing.map(text => Object.assign(document.createElement("li"), { textContent: text })));
    byId("link-missing").hidden = !status.missing.length;
    byId("link-unpair").hidden = !status.paired;
    if (!status.pairing || status.missing.length) showLinkCode("");
    if (byId("relay-card").open) linkPoll = window.setTimeout(loadLink, status.pairing ? 3000 : 15000);
  } catch { /* the pairing service is unavailable */ }
}
const sleepWarnings = {
  "helper-off": "Sleep is switched off and the power helper is not running, so the battery can drain with the lid closed.",
  "battery-low": "Sleep is still switched off at your battery level, so the battery can drain with the lid closed.",
  "away-left-on": "Away mode was left on, so this Mac may not sleep with the lid closed.",
};
function showPower({ helperInstalled, helperLoaded, warning, offerRestore }) {
  const text = sleepWarnings[warning] ?? "";
  setText("sleep-warning-text", text);
  byId("sleep-restore").hidden = !offerRestore;
  byId("sleep-warning").hidden = !text && !offerRestore;
  setText("settings-summary", text || (helperLoaded ? "The Mac can stay awake with the lid closed."
    : helperInstalled ? "The power helper is switched off, so the Mac cannot be kept awake with the lid closed. Allow it in Login Items."
    : "To stay awake with the lid closed, run node scripts/power-helper.mjs install once on this Mac."));
}
async function loadPower() {
  try { showPower(await call("/api/power", { cache: "no-store" })); } catch { /* settings are unavailable */ }
}
function showListener({ enabled, active }) {
  byId("mac-listener").checked = enabled;
  byId("mac-listener").disabled = false;
  setText("mac-listener-state", enabled && !active
    ? "It is not running yet. To use it with the app closed, run node scripts/agent-service.mjs listener-install once on this Mac." : "");
  byId("mac-listener-state").hidden = !enabled || active;
}
async function loadListener() {
  try { showListener(await call("/api/mac-listener", { cache: "no-store" })); } catch { /* settings are unavailable */ }
}
byId("mac-listener").addEventListener("change", async () => {
  setText("settings-error", "");
  try { showListener(await post("/api/mac-listener", { enabled: byId("mac-listener").checked })); }
  catch (error) { setText("settings-error", error.message); void loadListener(); }
});
// A command the background listener asked to have reviewed. It waits on the card and is never run by itself.
async function takeVoiceReview() {
  if (dashboardRetired || document.hidden) return;
  let review;
  try { ({ review } = await post("/api/voice/review/take")); } catch { return; }
  if (!review) return;
  if (review.taskId) return location.assign(taskLink(review.taskId));
  if (location.hash !== "#today" || location.search) {
    history.replaceState(null, "", "/#today");
    currentSection();
  }
  const turn = crypto.randomUUID();
  thread.add(turn, review.text, "Check before running");
  byId("quick-ask-text").value = review.text;
  showCommandConfirm(review.intent, review.text, false);
  pendingCommand.turn = turn;
}
async function loadSettingsCard() {
  void loadListener();
  try {
    const state = await call("/api/power", { cache: "no-store" });
    byId("power-enabled").checked = state.enabled;
    byId("power-threshold").value = String(state.threshold);
    showPower(state);
  } catch { /* settings are unavailable */ }
}
byId("sleep-restore").addEventListener("click", protectedHandler(byId("sleep-restore"), async () => {
  showPower(await post("/api/power/restore"));
}, "sleep-restore-error"));
byId("settings-card").addEventListener("toggle", () => { if (byId("settings-card").open) loadSettingsCard(); });
const memoryApi = { forget: async key => { await post("/api/answer-memory", { op: "forget", key }); await loadMemory(); } };
async function loadMemory() { try { renderMemory(byId("answer-memory-list"), (await call("/api/answer-memory", { cache: "no-store" })).items, memoryApi); } catch { setText("answer-memory-list", "The list is not available right now. Try again in a moment."); } }
byId("answer-memory-card").addEventListener("toggle", () => { if (byId("answer-memory-card").open) loadMemory(); });
byId("power-form").addEventListener("submit", async event => {
  event.preventDefault();
  setText("settings-error", "");
  try {
    await post("/api/power", { enabled: byId("power-enabled").checked, threshold: Number(byId("power-threshold").value) });
    setText("settings-message", "Saved.");
    byId("settings-message").hidden = false;
  } catch (error) { setText("settings-error", error.message); }
});
byId("settings-export").addEventListener("click", protectedHandler(byId("settings-export"), async () => {
  const file = await call("/api/settings/export", { cache: "no-store" });
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: "personal-agent-settings.json" });
  document.body.append(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  byId("settings-message").hidden = false;
  return "Settings downloaded. They hold no keys or provider approvals.";
}, "settings-error", "settings-message"));
byId("settings-import").addEventListener("change", async event => {
  const chosen = event.target.files?.[0];
  setText("settings-error", "");
  if (!chosen) return;
  try {
    if (chosen.size > 100_000) throw new Error("That file is too large to be a settings file.");
    const result = await post("/api/settings/import", JSON.parse(await chosen.text()));
    await loadSettingsCard();
    byId("settings-message").hidden = false;
    setText("settings-message", `Imported ${result.applied.length} setting${result.applied.length === 1 ? "" : "s"}.`);
  } catch (error) { setText("settings-error", error instanceof SyntaxError ? "That file is not valid JSON." : error.message); }
  finally { event.target.value = ""; }
});
byId("relay-card").addEventListener("toggle", () => { if (byId("relay-card").open) loadLink(); });
byId("link-form").addEventListener("submit", protectedHandler(byId("link-form"), async () => {
  showLinkCode("");
  const { uri } = await post("/api/link/pair", { signalUrl: byId("link-address").value.trim() });
  const { qrSvg } = await import("/qr.js");
  byId("link-code").innerHTML = qrSvg(uri, { scale: 5, label: "Pairing code to scan with your phone" });
  showLinkCode(uri);
  await loadLink();
  return "Scan this code with your phone within ten minutes.";
}, "link-error", "link-summary"));
byId("link-unpair").addEventListener("click", protectedHandler(byId("link-unpair"), async () => { await post("/api/link/unpair", {}); showLinkCode(""); await loadLink(); }, "link-error"));

// Stop switch: one click pauses everything and holds queued work; Resume work undoes it. It is not destructive, so it needs no confirmation.
let safetyStopped = false;
function renderSafety(stopped) {
  safetyStopped = !!stopped;
  byId("safety-toggle").textContent = safetyStopped ? "Resume work" : "Stop all work";
  byId("safety-status").hidden = !safetyStopped;
  setText("safety-status", safetyStopped ? "Work is stopped. Nothing new will start until you resume." : "");
}
async function loadSafety() { try { renderSafety((await call("/api/safety")).stopped); } catch { /* the switch is simply unavailable */ } }
byId("safety-toggle").addEventListener("click", protectedHandler(byId("safety-toggle"), async () => {
  renderSafety((await post(safetyStopped ? "/api/safety/resume" : "/api/safety/stop", {})).stopped);
}, "safety-error"));
void loadSafety();

// Local model: the one that fits this Mac, downloaded only when the owner clicks.
let localModelTimer = null;
async function loadLocalModel() {
  try {
    const status = await call("/api/local-model");
    const pick = status.model;
    const button = byId("local-model-install");
    const job = status.job;
    let text;
    if (!pick) text = "This Mac has too little memory for a local model. Use a free or own-key model.";
    else if (job?.state === "running") text = `Downloading ${job.model}: ${job.line}`;
    else if (job?.state === "failed") text = job.line;
    else if (status.ready) text = `Ready: ${status.ready} runs on this Mac and nothing leaves it.`;
    else if (!status.ollama) text = "Install Ollama from ollama.com to run a model on this Mac.";
    else text = `${pick.name} fits this Mac (about ${pick.approxDownloadGb} GB to download).`;
    setText("local-model-summary", text);
    button.hidden = !pick || !status.ollama || !!status.ready || job?.state === "running";
    if (pick) button.textContent = `Download ${pick.name} (${pick.approxDownloadGb} GB)`;
    window.clearTimeout(localModelTimer);
    if (job?.state === "running") localModelTimer = window.setTimeout(loadLocalModel, 2000);
  } catch { /* local models are unavailable */ }
}
byId("local-model-install").addEventListener("click", protectedHandler(byId("local-model-install"), async () => { await post("/api/local-model/install", {}); await loadLocalModel(); }, "models-error"));

// Models: free or own-key providers. Saving a key never approves sending; approval is its own step per provider.
function renderModels() {
  const view = modelsView;
  if (!view) return;
  const list = byId("models-list");
  list.replaceChildren(...view.providers.map(provider => {
    const item = element("li");
    item.append(element("strong", provider.label), element("span", ` · ${provider.model} · ${provider.ready ? "Approved: chats you send with it leave this Mac" : provider.hasKey ? "Key saved, not approved" : "No key"}`));
    const actions = [];
    if (provider.hasKey && !provider.approved) actions.push(["Approve sending chats to " + provider.label, "approve"]);
    if (provider.approved) actions.push(["Revoke approval", "revoke"]);
    actions.push(["Remove provider and key", "remove"]);
    for (const [label, action] of actions) {
      const button = element("button", label, "secondary");
      button.type = "button";
      button.addEventListener("click", protectedHandler(button, async () => { await post("/api/models/" + action, { id: provider.id }); await loadModels(); }, "models-error"));
      item.append(" ", button);
    }
    return item;
  }));
  const local = view.localModel;
  setText("models-summary", `This Mac has ${view.machine.ramGb} GB of memory. ` + (local.tier === "none" ? "Use a free or own key; a local model would slow it down." :
    `A local model of about ${local.paramsB} billion parameters fits. ` + local.speedNote) + (view.providers.some(provider => provider.ready) ? "" : " No cloud provider is approved yet."));
}

async function loadModels() {
  void loadLocalModel();
  try { modelsView = await call("/api/models"); renderModels(); setText("models-error", ""); }
  catch (error) { setText("models-error", error.message); }
}

byId("models-card").addEventListener("toggle", () => { if (byId("models-card").open) loadModels(); });
byId("models-provider").addEventListener("change", () => { byId("models-custom").hidden = byId("models-provider").value !== "custom"; });
byId("models-form").addEventListener("submit", protectedHandler(byId("models-form"), async () => {
  const preset = byId("models-provider").value;
  const body = { id: preset === "custom" ? byId("models-name").value.trim() : preset, model: byId("models-model").value.trim(), key: byId("models-key").value };
  if (preset === "custom") body.baseUrl = byId("models-address").value.trim();
  await post("/api/models/configure", body);
  byId("models-key").value = "";
  await loadModels();
  return "Key saved in your keychain. Approve it above to use it.";
}, "models-error", "models-summary"));

byId("refresh-connections").addEventListener("click", protectedHandler(byId("refresh-connections"), async () => {
  setText("connection-status", "Checking connections…");
  await Promise.all([refreshConnections(), loadAccess({ refreshInventory: true }), loadModels(), loadSafety(),
    byId("morning-brief").open ? loadMorningBrief() : undefined]);
}, "connection-error"));

byId("connection-service").addEventListener("change", () => {
  clearSlackChannelDirectory();
  byId("connection-query").value = "";
  byId("connection-start").value = "";
  byId("connection-end").value = "";
  byId("connection-grant").checked = false;
  byId("gmail-read-threads").checked = false;
  byId("github-read-reviews").checked = false;
  byId("github-read-issue-number").value = "";
  showConnectionScope();
});
for (const id of ["gmail-read-threads", "github-read-reviews"]) byId(id).addEventListener("change", () => {
  byId("connection-grant").checked = false;
  showConnectionScope();
});
for (const id of ["connection-query", "connection-start", "connection-end", "github-read-issue-number"]) {
  byId(id).addEventListener("input", () => {
    byId("connection-grant").checked = false;
    if (id === "connection-query" || id === "github-read-issue-number") showConnectionScope();
  });
}
for (const id of ["slack-writer", "slack-thread", "slack-reply", "slack-recipient"]) {
  byId(id).addEventListener("input", () => {
    byId("slack-send-grant").checked = false;
    renderSlackBatchControls();
  });
}
byId("slack-handoff-device").addEventListener("change", () => {
  byId("slack-send-grant").checked = false;
  setText("slack-handoff-status", "");
  setText("slack-handoff-error", "");
  renderSlackBatchControls();
});
byId("slack-handoff-stage").addEventListener("click", async () => {
  if (!slackHandoffSelected() || slackHandoffBusy || slackWriterLoading || slackMacSubmitting || slackReplyHandoff?.receipt) return;
  setText("slack-handoff-error", "");
  try {
    if (!slackReplyHandoff) {
      const input = slackComposerAction();
      const device = slackHandoffDevices(input.bindingId).find(device => device.id === byId("slack-handoff-device").value);
      const { workspaceLabel, userId } = byId("slack-writer").selectedOptions[0]?.dataset ?? {};
      const thread = slackBatchChannel("slack.reply", input.threadLink, workspaceLabel);
      if (input.operation !== "slack.reply" || !device || !matches(slackWorkspaceHost, workspaceLabel) || !matches(slackUserId, userId)) {
        throw new Error("Choose a phone authorized for the selected Slack account.");
      }
      if (!thread || !slackBatchMessageValid(input.text)) throw new Error("Enter the exact parent link and final Slack reply.");
      const threadLink = `https://${workspaceLabel}/archives/${thread.channelId}/p${thread.threadTs.replace(".", "")}`;
      const action = { ...input, userId, threadLink };
      slackReplyHandoff = { requestId: crypto.randomUUID(), deviceId: device.id, deviceName: device.name, workspaceLabel, ...thread, action };
    }
    const handoff = slackReplyHandoff;
    const { requestId, deviceId, action } = handoff;
    slackHandoffBusy = true;
    composerRevision++;
    byId("slack-send-grant").checked = false;
    setText("slack-handoff-status", `Staging your reply for ${handoff.deviceName}…`);
    renderSlackBatchControls();
    applySlackHandoffReceipt(handoff, await post(slackHandoffEndpoint, { requestId, deviceId, action }));
  } catch (error) {
    if ([400, 403].includes(error.status)) slackReplyHandoff = undefined;
    if (error.status === 410 && slackReplyHandoff) {
      clearSlackHandoff("The phone approval expired. Compose a fresh reply to try again.");
    } else {
      setText("slack-handoff-status", slackReplyHandoff ? "The staging response could not be confirmed. Check the phone approval or retry staging this exact reply." : "");
      setText("slack-handoff-error", error.message);
    }
  } finally {
    slackHandoffBusy = false;
    renderSlackBatchControls();
  }
});
for (const [id, cancel] of [["slack-handoff-check", false], ["slack-handoff-cancel", true]]) {
  byId(id).addEventListener("click", async () => {
    const handoff = slackReplyHandoff;
    if (!handoff || slackHandoffBusy) return;
    slackHandoffBusy = true;
    renderSlackBatchControls();
    setText("slack-handoff-error", "");
    const path = `${slackHandoffEndpoint}/${encodeURIComponent(handoff.requestId)}`;
    try {
      if (cancel) {
        const { changed } = await post(path + "/cancel");
        if (changed !== true) throw new Error("The Mac did not confirm cancellation. Check the phone approval.");
        clearSlackHandoff("Phone approval canceled. No Slack reply was sent from this approval.");
      } else applySlackHandoffReceipt(handoff, await call(path));
    } catch (error) {
      if ([404, 410].includes(error.status)) clearSlackHandoff("The phone approval is unavailable. Check the Slack thread before composing a fresh reply.");
      else setText("slack-handoff-error", error.message);
    } finally {
      slackHandoffBusy = false;
      renderSlackBatchControls();
    }
  });
}
byId("slack-handoff-new").addEventListener("click", () => {
  if (!slackHandoffBusy && slackReplyHandoff?.receipt?.state === "approved") clearSlackHandoff();
});
for (const id of ["gmail-to", "gmail-cc", "gmail-bcc", "gmail-subject", "gmail-thread", "gmail-body"]) {
  byId(id).addEventListener("input", () => { byId("gmail-send-grant").checked = false; });
}
byId("gmail-thread").addEventListener("input", event => {
  if (gmailMcpReplyDraft?.invalidated && event.currentTarget.value.trim()) {
    gmailMcpReplyDraft = undefined;
    setText("gmail-thread-source", "");
  }
});
byId("gmail-attachments").addEventListener("change", () => void reviewGmailAttachments());
for (const id of ["calendar-create-title", "calendar-create-start", "calendar-create-end", "calendar-create-zone", "calendar-create-guests",
  "calendar-create-notify", "calendar-create-reminder", "calendar-create-minutes", "calendar-create-all-day"]) {
  byId(id).addEventListener("input", () => { byId("calendar-create-grant").checked = false; });
}
byId("calendar-create-zone").value = Intl.DateTimeFormat().resolvedOptions().timeZone;
byId("calendar-create-all-day").addEventListener("change", event => {
  for (const id of ["calendar-create-start", "calendar-create-end"]) {
    byId(id).value = "";
    byId(id).type = event.target.checked ? "date" : "datetime-local";
  }
  setText("calendar-create-end-label", event.target.checked ? "End date, exclusive" : "End");
});
byId("calendar-create-reminder").addEventListener("change", event => {
  const custom = event.target.value === "popup";
  byId("calendar-create-minutes-wrap").hidden = !custom;
  byId("calendar-create-minutes").required = custom;
  byId("calendar-create-minutes").disabled = !custom;
});
byId("slack-operation").addEventListener("change", () => {
  byId("slack-thread").value = "";
  byId("slack-recipient").value = "";
  byId("slack-send-grant").checked = false;
  void refreshSlackWriters();
});

byId("slack-batch-add").addEventListener("click", () => {
  if (!isSlackComposer() || byId("slack-batch-add").disabled) return;
  setText("slack-batch-error", "");
  try { stageSlackBatchStep(); } catch (error) { setText("slack-batch-error", error.message); }
});
byId("slack-batch-cancel-edit").addEventListener("click", () => {
  if (slackBatchBusy) return;
  clearSlackBatchEditor();
  setText("slack-batch-error", "");
  renderSlackBatchControls();
  byId("slack-thread").focus();
});

function slackBatchHandler(buttonId, run) {
  return async () => {
    if (!isSlackComposer() || slackBatchBusy || byId(buttonId).disabled) return;
    slackBatchBusy = true;
    setText("slack-batch-error", "");
    renderSlackBatchControls();
    try { await run(); } catch (error) {
      if (isSlackComposer()) setText("slack-batch-error", error.message);
    } finally {
      slackBatchBusy = false;
      renderSlackBatchControls();
    }
  };
}

byId("slack-batch-review").addEventListener("click", slackBatchHandler("slack-batch-review", reviewSlackBatch));
byId("slack-batch-close-review").addEventListener("click", () => {
  if (slackBatchBusy) return;
  clearSlackBatchReview();
  setText("slack-batch-error", "");
  renderSlackBatchControls();
  byId("slack-batch-review").focus();
});
byId("slack-batch-approve").addEventListener("click", slackBatchHandler("slack-batch-approve", async () => {
  const approval = slackBatchReview;
  if (!approval) return;
  const { requestId, digest } = approval;
  approval.attempted = true;
  try {
    const { taskId } = await post("/api/tasks", { mode: slackBatchMode, runner: "local", grant: true, requestId, digest });
    if (!matches(taskIdPattern, taskId)) throw new Error("The Mac did not return a valid batch receipt. Retry this approval to recover it.");
    slackBatchDrafts.length = 0;
    clearSlackBatchReview();
    location.assign(taskLink(taskId));
  } catch (error) {
    if (slackBatchReview === approval && [400, 403, 409, 410].includes(error.status)) clearSlackBatchReview();
    throw error;
  }
}));

for (const id of ["github-review-request", "github-new-branch"]) {
  byId(id).addEventListener("input", () => {
    clearGitHubBranchReview();
    setText("composer-error", "");
  });
}
byId("github-review-file").addEventListener("change", async event => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file) return;
  clearGitHubBranchReview();
  byId("github-review-request").value = "";
  const revision = githubBranchRevision;
  setText("composer-error", "");
  try {
    if (file.size > 48_000) throw new Error("Choose a UTF-8 review request under 48 KB.");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (!isGitHubBranchMode() || revision !== githubBranchRevision) return;
    parseGitHubReviewRequest(text);
    byId("github-review-request").value = text;
  } catch (error) {
    if (isGitHubBranchMode() && revision === githubBranchRevision) setText("composer-error", error.message);
  } finally {
    if (input.files[0] === file) input.value = "";
  }
});
byId("github-review-branch").addEventListener("click", async () => {
  if (githubBranchReviewBusy || githubBranchStatus !== "connected") return;
  githubBranchReviewBusy = true;
  clearGitHubBranchReview();
  const revision = githubBranchRevision;
  setText("composer-error", "");
  try { await reviewGitHubBranch(revision); } catch (error) {
    if (isGitHubBranchMode() && revision === githubBranchRevision) setText("composer-error", error.message);
  } finally {
    githubBranchReviewBusy = false;
    updateGitHubReviewControls();
  }
});

for (const [prefix, pull] of [["github-issue-comment", false], ["github-pr-comment", true]]) {
  for (const field of ["number", "body"]) byId(`${prefix}-${field}`).addEventListener("input", () => {
    clearGitHubIssueReview(pull);
    setText("composer-error", "");
  });
  byId(prefix + "-review").addEventListener("click", async () => {
    const writer = githubIssueWriter;
    if (pull ? githubPullCommentReviewBusy || writer?.prComments !== true : githubIssueReviewBusy || !writer) return;
    if (pull) githubPullCommentReviewBusy = true;
    else githubIssueReviewBusy = true;
    clearGitHubIssueReview(pull);
    const revision = pull ? githubPullCommentRevision : githubIssueRevision;
    setText("composer-error", "");
    try { await reviewGitHubIssue(revision, writer, pull); } catch (error) {
      const current = pull ? isGitHubPullCommentMode() && revision === githubPullCommentRevision : isGitHubIssueMode() && revision === githubIssueRevision;
      if (current) setText("composer-error", error.message);
    } finally {
      if (pull) githubPullCommentReviewBusy = false;
      else githubIssueReviewBusy = false;
      updateGitHubReviewControls();
    }
  });
}
for (const id of ["github-issue-label-number", "github-issue-label-name"]) {
  byId(id).addEventListener("input", () => {
    clearGitHubIssueLabelReview();
    setText("composer-error", "");
  });
}
byId("github-issue-label-review").addEventListener("click", async () => {
  const writer = githubIssueWriter;
  if (githubIssueLabelReviewBusy || writer?.labels !== true) return;
  githubIssueLabelReviewBusy = true;
  clearGitHubIssueLabelReview();
  const revision = githubIssueLabelRevision;
  setText("composer-error", "");
  try { await reviewGitHubIssueLabel(revision, writer); } catch (error) {
    if (isGitHubIssueLabelMode() && revision === githubIssueLabelRevision) setText("composer-error", error.message);
  } finally {
    githubIssueLabelReviewBusy = false;
    updateGitHubReviewControls();
  }
});

byId("task-mode").addEventListener("change", () => {
  clearSlackChannelDirectory();
  if (byId("task-mode").value !== "gmail-action" && gmailMcpReplyDraft) clearGmailMcpReply();
  if (!isSlackComposer() && !slackBatchReview?.attempted) clearSlackBatchReview();
  byId("runner").value = preferredRunner;
  byId("allow-external").checked = false;
  byId("workspace-grant").checked = false;
  byId("native-grant").checked = false;
  byId("research-grant").checked = false;
  byId("calendar-grant").checked = false;
  byId("connection-grant").checked = false;
  byId("slack-send-grant").checked = false;
  byId("gmail-send-grant").checked = false;
  byId("calendar-create-grant").checked = false;
  clearDriveFolderApproval();
  driveFolderWriter = undefined;
  driveFolderRequest++;
  setMetadata("drive-folder-destination", []);
  clearDriveTextUploadReview(true);
  setMetadata("drive-text-upload-destination", []);
  driveTextWriter = undefined;
  driveTextStatusRequest++;
  clearDriveTextReview(true);
  setMetadata("drive-text-destination", []);
  clearGitHubBranchReview();
  githubIssueWriter = undefined;
  githubIssueWriterRequest++;
  clearGitHubIssueReview();
  clearGitHubIssueReview(true);
  clearGitHubIssueLabelReview();
  setMetadata("github-issue-comment-destination", []);
  setMetadata("github-issue-label-destination", []);
  setMetadata("github-pr-comment-destination", []);
  clearGitHubMergeReview();
  showSelection();
  if (byId("task-mode").value === "calendar") void refreshCalendarStatus();
  if (byId("task-mode").value === "connection") void refreshConnections();
  if (byId("task-mode").value === "external-action") void refreshSlackWriters();
  if (byId("task-mode").value === "gmail-action") void refreshGmailWriter();
  if (byId("task-mode").value === "calendar-create") void refreshCalendarWriter();
  if (byId("task-mode").value === "drive-folder") {
    setText("drive-folder-status", "Checking Drive write access…");
    void refreshDriveFolderWriter();
  }
  if (isDriveTextUploadMode()) {
    setText("drive-text-upload-status", "Checking Drive write access…");
    void refreshDriveFolderWriter();
  }
  if (isDriveTextMode()) {
    setText("drive-text-status", "Checking Drive text replacement access…");
    void refreshDriveTextWriter();
  }
  if (isGitHubBranchMode()) void refreshGitHubBranchStatus();
  if (isGitHubMergeMode()) {
    setText("github-pr-merge-status", "Checking read-only GitHub merge access…");
    void refreshGitHubMergeStatus();
  }
  if (isGitHubPullCommentMode()) {
    setText("github-pr-comment-status", "Checking GitHub pull request comment access…");
    void refreshGitHubIssueWriter();
  } else if (isGitHubIssueMode() || isGitHubIssueLabelMode()) {
    const target = isGitHubIssueLabelMode() ? "label" : "comment";
    setText(`github-issue-${target}-status`, `Checking GitHub issue ${target} access…`);
    void refreshGitHubIssueWriter();
  }
});
byId("drive-folder-name").addEventListener("input", clearDriveFolderApproval);
byId("github-pr-merge-number").addEventListener("input", clearGitHubMergeReview);
byId("github-pr-merge-review").addEventListener("click", async () => {
  if (!isGitHubMergeMode() || githubMergeBusy) return;
  githubMergeBusy = true;
  setText("composer-error", "");
  updateGitHubReviewControls();
  try { await reviewGitHubMerge(); }
  catch (error) { if (isGitHubMergeMode()) setText("composer-error", error.message); }
  finally { githubMergeBusy = false; updateGitHubReviewControls(); }
});
byId("drive-folder-visibility").addEventListener("change", () => { byId("drive-folder-grant").checked = false; });
for (const [field, event] of [["name", "input"], ["content", "input"], ["sharing-risk", "change"]]) {
  byId(`drive-text-upload-${field}`).addEventListener(event, () => {
    clearDriveTextUploadReview(field !== "sharing-risk");
    setText("composer-error", "");
  });
}
byId("drive-text-upload-review").addEventListener("click", async () => {
  const writer = driveFolderWriter;
  if (!isDriveTextUploadMode() || !writer || driveTextUploadReviewBusy || !byId("drive-text-upload-sharing-risk").checked) return;
  driveTextUploadReviewBusy = true;
  clearDriveTextUploadReview();
  const revision = driveTextUploadRevision;
  setText("composer-error", "");
  try { await reviewDriveTextUpload(revision, writer); }
  catch (error) {
    if (isDriveTextUploadMode() && revision === driveTextUploadRevision) setText("composer-error", error.message);
  } finally {
    driveTextUploadReviewBusy = false;
    updateDriveTextUploadControls();
  }
});
for (const [id, event] of [["drive-text-content", "input"], ["drive-text-sharing-risk", "change"]]) {
  byId(id).addEventListener(event, () => {
    clearDriveTextReview();
    setText("composer-error", "");
  });
}
byId("drive-text-review").addEventListener("click", async () => {
  const writer = driveTextWriter;
  if (!writer || driveTextReviewBusy || !byId("drive-text-sharing-risk").checked) return;
  driveTextReviewBusy = true;
  clearDriveTextReview();
  const revision = driveTextReviewRevision;
  setText("composer-error", "");
  try { await reviewDriveText(revision, writer); }
  catch (error) {
    if (isDriveTextMode() && revision === driveTextReviewRevision) setText("composer-error", error.message);
  } finally {
    driveTextReviewBusy = false;
    updateDriveTextControls();
  }
});
byId("runner").addEventListener("change", () => {
  if (byId("runner").value !== "local") preferredRunner = byId("runner").value;
  byId("allow-external").checked = false;
  if (byId("replace-file").checked) byId("workspace-grant").checked = false;
  showSelection();
});
byId("native-action").addEventListener("change", () => { byId("native-grant").checked = false; });
for (const id of ["workspace-path", "file-path", "file-check", "file-previous", "replace-file"]) {
  byId(id).addEventListener("input", () => {
    byId("workspace-grant").checked = false;
    byId("allow-external").checked = false;
  });
}
for (const id of ["move-source", "move-destination"]) {
  byId(id).addEventListener("input", () => { byId("workspace-grant").checked = false; });
}
byId("research-urls").addEventListener("input", () => {
  byId("research-grant").checked = false;
  byId("allow-external").checked = false;
});
for (const id of ["calendar-start", "calendar-end"]) {
  byId(id).addEventListener("input", () => { byId("calendar-grant").checked = false; renderCalendarScope(); });
}
byId("calendar-read-source").addEventListener("change", () => {
  calendarSource = byId("calendar-read-source").value;
  selectCalendarSource();
});
byId("calendar-read-refresh").addEventListener("click", () => void refreshCalendarStatus());
for (const id of ["prompt", "attachments", "profile-context", "memory-context"]) {
  byId(id).addEventListener("input", () => { byId("allow-external").checked = false; });
}
byId("replace-file").addEventListener("change", showSelection);
byId("composer").addEventListener("submit", protectedHandler(byId("composer"), async () => {
  if (byId("task-mode").value !== "auto") return submitTask();
  await runCommand(byId("prompt").value.trim(), { fromComposer: true });
}, "composer-error"));
byId("refresh").addEventListener("click", () => {
  void refresh();
  if (githubDraftPrPanel) void refreshGitHubDraftPrAccess(githubDraftPrPanel);
  if (githubPrChecksPanel) void refreshGitHubPrChecksAccess(githubPrChecksPanel);
});

for (const action of ["cancel", "retry", "pause", "resume", "revoke"]) {
  const button = byId(action);
  button.addEventListener("click", protectedHandler(button, async () => {
    if (!selected) return;
    await post(taskEndpoint(selected.id) + "/" + action);
    await refresh();
    if (button.hidden && (document.activeElement === button || document.activeElement === document.body)) byId("task-title").focus();
    if (action === "revoke") {
      await loadAccess();
      return "Task access revoked.";
    }
    return "Task updated.";
  }, "task-error", "task-message"));
}
const githubCheck = byId("github-check-branch");
githubCheck.addEventListener("click", protectedHandler(githubCheck, async () => {
  if (!canCheckGitHubBranch(selected)) return;
  const { status } = await post(taskEndpoint(selected.id) + "/check-branch");
  await refresh();
  if (status === "observed") {
    byId("task-title").focus();
    return "GitHub shows the approved commit on the branch.";
  }
  if (status === "conflict") return "The GitHub branch now points to a different commit.";
  if (status === "unknown") return "GitHub has not confirmed that the approved commit is on the branch.";
  throw new Error("The Mac did not return a branch check result.");
}, "task-error", "task-message"));

function githubDraftPrHandler(run) {
  return async () => {
    const panel = githubDraftPrPanel;
    if (!panel || panel.busy) return;
    panel.busy = true;
    setText("github-draft-pr-error", "");
    renderGitHubDraftPrControls();
    try { await run(panel); } catch (error) {
      if (githubDraftPrPanel === panel) setText("github-draft-pr-error", error.message);
    } finally {
      panel.busy = false;
      if (githubDraftPrPanel === panel) renderGitHubDraftPrControls();
    }
  };
}

byId("github-draft-pr-risk").addEventListener("change", renderGitHubDraftPrControls);
byId("github-draft-pr-review").addEventListener("click", githubDraftPrHandler(reviewGitHubDraftPr));
byId("github-draft-pr-close").addEventListener("click", () => {
  if (!githubDraftPrPanel || githubDraftPrPanel.busy) return;
  resetGitHubDraftPrReview(githubDraftPrPanel);
  setText("github-draft-pr-error", "");
  renderGitHubDraftPrControls();
  if (githubDraftPrPanel.access) byId("github-draft-pr-risk").focus();
});
byId("github-draft-pr-approve").addEventListener("click", githubDraftPrHandler(async panel => {
  const approval = panel.review;
  if (!approval) return;
  if (!approval.attempted && (!await refreshGitHubDraftPrAccess(panel) || githubDraftPrPanel !== panel || panel.review !== approval)) {
    throw new Error("GitHub access or the published branch changed. Review again before approving.");
  }
  const { action, requestId } = approval;
  approval.attempted = true;
  try {
    const { taskId } = await post("/api/tasks", { mode: "external-action", runner: "local", grant: true, action, requestId });
    if (!matches(taskIdPattern, taskId)) throw new Error("The Mac did not return a valid task receipt. Retry this approval to recover it.");
    if (githubDraftPrPanel !== panel) return;
    resetGitHubDraftPrReview(panel);
    location.assign(taskLink(taskId));
  } catch (error) {
    if (githubDraftPrPanel === panel && [400, 403, 409, 410].includes(error.status)) resetGitHubDraftPrReview(panel);
    throw error;
  }
}));

byId("github-pr-checks-start").addEventListener("click", async () => {
  const panel = githubPrChecksPanel;
  if (!panel?.access || panel.busy) return;
  panel.busy = true;
  setText("github-pr-checks-error", "");
  updateGitHubPrChecksControls();
  const storageKey = `personal-agent.github-pr-checks.${panel.taskId}`;
  try {
    if (!panel.requestId) {
      let saved;
      try { saved = sessionStorage.getItem(storageKey); } catch { /* Keep the read request in this page. */ }
      panel.requestId = matches(taskIdPattern, saved) ? saved : crypto.randomUUID();
      try { sessionStorage.setItem(storageKey, panel.requestId); } catch { /* Use the in-memory request on retry. */ }
    }
    const { taskId } = await post(taskEndpoint(panel.taskId) + "/github-checks", { requestId: panel.requestId, grant: true });
    if (!matches(taskIdPattern, taskId) || taskId === panel.taskId) throw new Error("The Mac did not return a valid GitHub check task. Retry to recover it.");
    try { sessionStorage.removeItem(storageKey); } catch { /* The receipt is still available through Tasks. */ }
    panel.requestId = undefined;
    if (githubPrChecksPanel === panel) location.assign(taskLink(taskId));
  } catch (error) {
    if (githubPrChecksPanel === panel) {
      setText("github-pr-checks-error", error.message);
      if (error.status === 409) void refreshGitHubPrChecksAccess(panel);
    }
  } finally {
    panel.busy = false;
    if (githubPrChecksPanel === panel) updateGitHubPrChecksControls();
  }
});

function githubIssueBranchHandler(run) {
  return async event => {
    event.preventDefault();
    const source = githubIssueBranchSource;
    if (!source || githubIssueBranchBusy) return;
    githubIssueBranchBusy = true;
    setText("github-issue-branch-error", "");
    updateGitHubIssueBranchControls();
    try { await run(source); } catch (error) {
      if (githubIssueBranchSource === source) setText("github-issue-branch-error", error.message);
    } finally {
      githubIssueBranchBusy = false;
      updateGitHubIssueBranchControls();
    }
  };
}

const githubIssueBranchForm = byId("github-issue-branch-form");
byId("github-issue-branch-add-file").addEventListener("click", () => {
  const files = byId("github-issue-branch-extra-files");
  if (githubIssueBranchBusy || files.children.length + 1 >= githubIssueBranchMaxFiles) return;
  const file = byId("github-issue-branch-file-template").content.firstElementChild.cloneNode(true);
  file.querySelector("button").addEventListener("click", () => {
    if (githubIssueBranchBusy) return;
    file.remove();
    clearGitHubIssueBranchReview();
    byId("github-issue-branch-add-file").focus();
  });
  files.append(file);
  clearGitHubIssueBranchReview();
  file.querySelector("input").focus();
});
for (const type of ["input", "change"]) githubIssueBranchForm.addEventListener(type, () => {
  clearGitHubIssueBranchReview();
  setText("github-issue-branch-error", "");
});
githubIssueBranchForm.addEventListener("submit", githubIssueBranchHandler(reviewGitHubIssueBranch));
byId("github-issue-branch-approve").addEventListener("click", githubIssueBranchHandler(async source => {
  const review = githubIssueBranchReview;
  if (!review) return;
  const { requestId, action } = review;
  const { approvalId, reviewSha256 } = action;
  try {
    const { taskId } = await post("/api/tasks", { mode: githubIssueBranchMode, runner: "local", grant: true,
      requestId, sourceTaskId: source.taskId, approvalId, reviewSha256 });
    if (!matches(taskIdPattern, taskId) || taskId === source.taskId) throw new Error("The Mac did not return a local branch task receipt. Retry this approval to recover it.");
    if (githubIssueBranchSource !== source) return;
    clearGitHubIssueBranchReview();
    location.assign(taskLink(taskId));
  } catch (error) {
    if (githubIssueBranchReview === review && [400, 403, 409, 410].includes(error.status)) clearGitHubIssueBranchReview();
    throw error;
  }
}));

function issuePublicationHandler(run) {
  return async () => {
    const panel = githubIssuePublicationPanel;
    if (!panel || panel.busy) return;
    panel.busy = true;
    setText("github-issue-publication-error", "");
    showIssuePublicationControls();
    try { await run(panel); } catch (error) {
      if (githubIssuePublicationPanel === panel) setText("github-issue-publication-error", error.message);
    } finally {
      panel.busy = false;
      if (githubIssuePublicationPanel === panel) showIssuePublicationControls();
    }
  };
}

byId("github-issue-publication-review").addEventListener("click", issuePublicationHandler(reviewGitHubIssuePublication));
byId("github-issue-publication-close").addEventListener("click", () => {
  const panel = githubIssuePublicationPanel;
  if (!panel || panel.busy || panel.approval?.attempted) return;
  clearIssuePublicationReview(panel);
  setText("github-issue-publication-error", "");
  showIssuePublicationControls();
  byId("github-issue-publication-review").focus();
});
byId("github-issue-publication-approve").addEventListener("click", issuePublicationHandler(async panel => {
  const approval = panel.approval;
  if (!approval) return;
  const { action, requestId } = approval;
  if (!approval.attempted) {
    const latest = await call(taskEndpoint(panel.taskId));
    if (githubIssuePublicationPanel !== panel) return;
    if (JSON.stringify([latest?.id, issuePublicationTarget(latest)]) !== panel.key) {
      clearIssuePublicationReview(panel);
      void refresh();
      throw new Error("The prepared branch or source issue access changed. Review the current task before approving.");
    }
  }
  approval.attempted = true;
  try {
    const { taskId } = await post("/api/tasks", { mode: "external-action", runner: "local", action, grant: true, requestId });
    if (!matches(taskIdPattern, taskId) || taskId === panel.taskId) throw new Error("The Mac did not return a valid publication task. Retry this approval to recover it.");
    if (githubIssuePublicationPanel !== panel) return;
    clearIssuePublicationReview(panel);
    location.assign(taskLink(taskId));
  } catch (error) {
    if (githubIssuePublicationPanel === panel && [400, 403, 404, 409, 410].includes(error.status)) clearIssuePublicationReview(panel);
    throw error;
  }
}));

for (const [control, decision] of [["gmail-allow-once", "ALLOW_ONCE"], ["gmail-deny-once", "DENY_ONCE"]]) {
  const button = byId(control);
  button.addEventListener("click", protectedHandler(button, async () => {
    if (!selected?.providerApproval) return;
    await post(taskEndpoint(selected.id) + "/provider-approval", { reference: selected.providerApproval.id, decision });
    await refresh();
    byId("task-title").focus();
    return "Provider decision queued.";
  }, "task-error", "task-message"));
}

byId("steer-form").addEventListener("submit", protectedHandler(byId("steer-form"), async () => {
  await post(taskEndpoint(selected.id) + "/steer", {
    prompt: byId("steer-prompt").value, allowExternal: byId("steer-consent").checked,
  });
  byId("steer-form").reset();
  await refresh();
  return "Update sent to the running task.";
}, "task-error", "task-message"));
byId("steer-prompt").addEventListener("input", () => { byId("steer-consent").checked = false; });

byId("feedback-form").addEventListener("submit", protectedHandler(byId("feedback-form"), async () => {
  await post(taskEndpoint(selected.id) + "/feedback", {
    rating: byId("feedback-rating").value,
    correction: byId("feedback-correction").value,
    correctionKind: byId("feedback-kind").value,
    workflowName: byId("feedback-workflow").value,
  });
  byId("feedback-form").reset();
  await Promise.all([loadLearning(), refresh()]);
  return "Feedback saved for review.";
}, "task-error", "task-message"));

function displayInventory(inventory) {
  const system = inventory?.system;
  setText("inventory-summary", system ? [system.platform === "darwin" ? "macOS" : system.platform, system.version,
    system.arch, system.memoryGiB == null ? "" : system.memoryGiB + " GiB memory"].filter(Boolean).join(" · ")
    : "Mac metadata is unavailable.");
  const permissions = inventory?.native?.permissions;
  setMetadata("inventory-status", [
    ["Native bridge", inventory?.native?.available === false ? "Unavailable" : permissions ? "Available" : null],
    ["Accessibility", readable(permissions?.accessibility)],
    ["Screen Recording", readable(permissions?.screenRecording)],
    ["Microphone", readable(permissions?.microphone)],
    ["Speech Recognition", readable(permissions?.speechRecognition)],
    ["Observed", formatDate(inventory?.observedAt)],
  ]);
  setList("inventory-tools", (inventory?.tools ?? []).map(tool => tool.name + " · " +
    (tool.installed ? (tool.version ?? "Installed") : "Unavailable")));
  setList("inventory-apps", inventory?.apps ?? []);
  setList("inventory-skills", inventory?.skills ?? []);
  setList("inventory-connections", [
    ...(inventory?.models ?? []).map(model => [model.name, model.provider, model.scope].filter(Boolean).join(" · ")),
    ...(inventory?.connections ?? []).map(connection => connection.name + " · " + readable(connection.state)),
  ]);
  const business = inventory?.connections?.find(item => item.name === "Codex Business");
  const connectionLabels = {
    connected: "Business connected",
    "setup-required": "Business setup required",
    account_setup: "Business sign-in required",
    account_mismatch: "Business account needs attention",
    runner_unavailable: "Business runner unavailable",
  };
  setText("business-status", business ? (connectionLabels[business.state] ?? readable(business.state)) : "");
}

function displayGrants(grants) {
  byId("grants-empty").hidden = grants.length > 0;
  byId("grants-list").replaceChildren(...grants.map(grant => {
    const item = element("li");
    appendLink(item, grant.title ?? "Task", taskLink(grant.task_id));
    item.append(element("p", [readable(grant.kind), grant.scope, grant.revoked_at ? "Revoked" : "Granted"].filter(Boolean).join(" · "), "muted"));
    if (!grant.revoked_at) {
      const button = element("button", "Revoke access", "text-button");
      button.type = "button";
      button.addEventListener("click", protectedHandler(button, async () => {
        await post(taskEndpoint(grant.task_id) + "/revoke");
        await Promise.all([loadAccess(), refresh()]);
        return "Task access revoked.";
      }, "access-error", "access-message"));
      item.append(button);
    }
    return item;
  }));
}

async function loadAccess({ refreshInventory = false } = {}) {
  accessView = refreshInventory ? await post("/api/inventory/refresh") : await call("/api/access");
  if (!profileChanged) {
    for (const [key, id] of Object.entries(profileFields)) byId(id).value = accessView.profile?.[key] ?? "";
  }
  displayInventory(accessView.inventory);
  displayGrants(accessView.grants ?? []);
  renderConnections();
  renderToday();
}

byId("profile-form").addEventListener("input", () => { profileChanged = true; });
byId("profile-form").addEventListener("submit", protectedHandler(byId("profile-form"), async () => {
  const profile = Object.fromEntries(Object.entries(profileFields).map(([key, id]) => [key, byId(id).value]));
  await post("/api/profile", profile);
  profileChanged = false;
  if (accessView) accessView.profile = profile;
  renderToday();
  return "Local profile saved.";
}, "memory-error", "memory-message"));

byId("refresh-inventory").addEventListener("click", protectedHandler(byId("refresh-inventory"), async () => {
  await loadAccess({ refreshInventory: true });
  return "Mac inventory refreshed.";
}, "access-error", "access-message"));

let learningFingerprint = "";
let learningPending;

async function loadLearning() {
  if (learningPending) return learningPending;
  learningPending = (async () => {
    learningView = await call("/api/learning");
    const { config, schedules = [], workflows = [] } = learningView;
    const entries = learningView.memory ?? learningView.entries ?? [];
    if (config && !reviewSettingsChanged) {
      byId("review-enabled").checked = !!config.enabled;
      byId("review-time").value = config.time ?? "18:00";
      byId("review-auto").checked = !!config.autoApply;
    }
    const sharedRoutines = mobileAccess.grants.map(grant => [grant.id, grant.available]);
    const fingerprint = JSON.stringify([entries, workflows, schedules, sharedRoutines]);
    if (learningFingerprint !== fingerprint) {
      byId("memory-empty").hidden = !!entries.length;
      byId("workflows-empty").hidden = !!workflows.length;
      byId("memory-list").replaceChildren(...entries.map(entry => entryRow(entry, schedules)));
      byId("workflows-list").replaceChildren(...workflows.map(entry => entryRow(entry, schedules)));
      learningFingerprint = fingerprint;
      renderMobileRoutinePicker();
    }
    renderToday();
  })().finally(() => { learningPending = null; });
  return learningPending;
}

function buttonFor(text, action) {
  const button = element("button", text, "secondary");
  button.type = "button";
  button.addEventListener("click", protectedHandler(button, action, "memory-error", "memory-message"));
  return button;
}

function labelledInput(label, input) {
  const wrapper = element("label", label);
  wrapper.append(input);
  return wrapper;
}

function entryRow(entry, schedules) {
  const item = element("li", undefined, "entry-row");
  const workflow = entry.kind === "workflow";
  const state = entry.active ? "Active" : "Inactive";
  item.append(element("h4", entry.title), element("p", state + " · Version " + entry.version, "muted"));
  if (entry.text) item.append(element("p", entry.text, "body-text"));
  if (workflow && entry.files?.length) {
    const files = element("ul", undefined, "info-list");
    files.setAttribute("aria-label", "Files created by this workflow");
    for (const file of entry.files) files.append(element("li", [file.path, readable(file.check)].filter(Boolean).join(" · ")));
    item.append(files);
  }
  if (entry.evidence?.taskId) {
    const evidence = element("p", undefined, "entry-evidence");
    appendLink(evidence, entry.evidence.verified ? "Verified source task" : "Source task", taskLink(entry.evidence.taskId));
    if (entry.evidence.feedbackId) evidence.append(" · User feedback");
    if (entry.evidence.reviewId) evidence.append(" · Daily review");
    item.append(evidence);
  }
  const editor = element("details");
  editor.append(element("summary", "Edit " + (workflow ? "workflow" : "memory")));
  const form = element("form", undefined, "field-stack");
  const name = element("input");
  name.required = true;
  name.maxLength = 100;
  name.value = entry.title;
  const note = element("textarea");
  note.rows = 3;
  note.maxLength = 2000;
  note.value = entry.text ?? "";
  const active = element("input");
  active.type = "checkbox";
  active.checked = !!entry.active;
  const activeLabel = element("label", undefined, "choice");
  activeLabel.append(active, document.createTextNode("Active"));
  const save = element("button", "Save changes", "secondary");
  save.type = "submit";
  form.append(labelledInput("Title", name), labelledInput("Notes", note), activeLabel, save);
  form.addEventListener("submit", protectedHandler(form, async () => {
    await post("/api/learning/edit", { id: entry.id, title: name.value, text: note.value, active: active.checked });
    await loadLearning();
    return "Saved a new version.";
  }, "memory-error", "memory-message"));
  editor.append(form);
  item.append(editor, buttonFor("Undo latest revision", async () => {
    await post("/api/learning/undo", { id: entry.id });
    await loadLearning();
    return "Latest revision undone.";
  }));

  if (workflow) {
    const routines = schedules.filter(schedule => schedule.workflowId === entry.id);
    if (entry.replayable === false) {
      item.append(element("p", "Replay is unavailable because the source task received additional input while running.", "muted"));
    }
    if (entry.active && entry.replayable !== false) {
      item.append(workflowControls(entry, routines));
    } else {
      for (const routine of routines.filter(schedule => schedule.enabled)) {
        const suspended = element("div", undefined, "field-stack scope-box");
        suspended.append(element("p", scheduleCadence(routine) + " · " + routine.time + " · Suspended", "muted"), disableScheduleButton(routine));
        item.append(suspended);
      }
    }
  }
  return item;
}

function workflowControls(entry, schedules) {
  const wrapper = element("details");
  wrapper.append(element("summary", "Replay or schedule"));
  const replay = element("form", undefined, "field-stack");
  const grant = element("input");
  grant.type = "checkbox";
  grant.required = true;
  const grantText = element("label", undefined, "choice");
  grantText.append(grant, document.createTextNode("Grant this replay a fresh isolated folder"));
  const start = element("button", "Replay workflow", "secondary");
  start.type = "submit";
  replay.append(grantText, start);
  replay.addEventListener("submit", protectedHandler(replay, async () => {
    const { taskId } = await post("/api/learning/replay", { id: entry.id, workflowVersion: entry.version, approved: true, grant: grant.checked });
    location.assign(taskLink(taskId));
  }, "memory-error", "memory-message"));
  wrapper.append(replay);

  for (const routine of schedules.length ? schedules : [null]) wrapper.append(workflowScheduleForm(entry, routine));
  return wrapper;
}

function workflowScheduleForm(entry, existing) {
  const schedule = element("form", undefined, "field-stack scope-box");
  const time = element("input");
  time.type = "time";
  time.required = true;
  time.value = existing?.time ?? "09:00";
  const repeat = element("select");
  repeat.append(new Option("Daily", ""), ...weekdays.map((day, index) => new Option(`Every ${day}`, String(index))));
  repeat.value = existing?.weekday == null ? "" : String(existing.weekday);
  const destination = element("select");
  destination.append(new Option("Mac dashboard only", ""));
  for (const grant of mobileAccess.grants) {
    if (!grant.available || grant.workflowId !== entry.id || grant.workflowVersion !== entry.version) continue;
    const device = mobileAccess.devices.find(row => row.id === grant.deviceId);
    if (device) destination.append(new Option(device.name, grant.id));
  }
  if (existing?.mobileRoutineGrantId && ![...destination.options].some(option => option.value === existing.mobileRoutineGrantId)) {
    const unavailable = new Option("Previously approved phone · Unavailable", existing.mobileRoutineGrantId);
    unavailable.disabled = true;
    destination.append(unavailable);
  }
  destination.value = existing?.mobileRoutineGrantId ?? "";
  const consent = element("input");
  consent.type = "checkbox";
  consent.required = true;
  const label = element("label", undefined, "choice");
  label.append(consent, document.createTextNode("Approve this version, schedule, and receipt destination"));
  const scheduleButton = element("button", existing?.enabled ? "Update schedule" : "Schedule replay", "secondary");
  scheduleButton.type = "submit";
  schedule.append(labelledInput("Repeat", repeat), labelledInput("Replay time", time), labelledInput("Send receipt to", destination), label, scheduleButton);
  for (const control of [repeat, time, destination]) control.addEventListener("input", () => { consent.checked = false; });
  schedule.addEventListener("submit", protectedHandler(schedule, async () => {
    await post("/api/learning/schedule", { id: existing?.id, workflowId: entry.id, workflowVersion: entry.version,
      time: time.value, weekday: repeat.value ? Number(repeat.value) : null, mobileRoutineGrantId: destination.value || null,
      enabled: true, approved: consent.checked });
    await loadLearning();
    return "Workflow schedule saved.";
  }, "memory-error", "memory-message"));
  if (existing?.enabled) schedule.append(disableScheduleButton(existing));
  return schedule;
}

function disableScheduleButton(routine) {
  return buttonFor("Disable schedule", async () => {
    await post("/api/learning/schedule", { id: routine.id, enabled: false });
    await loadLearning();
    return "Workflow schedule disabled.";
  });
}

byId("review-settings").addEventListener("input", () => { reviewSettingsChanged = true; });
byId("review-settings").addEventListener("submit", protectedHandler(byId("review-settings"), async () => {
  await post("/api/learning/settings", {
    enabled: byId("review-enabled").checked, time: byId("review-time").value, autoApply: byId("review-auto").checked,
  });
  reviewSettingsChanged = false;
  await loadLearning();
  return "Daily review settings saved.";
}, "memory-error", "memory-message"));

byId("review-now").addEventListener("click", protectedHandler(byId("review-now"), async () => {
  await post("/api/learning/review");
  await loadLearning();
  return "Local review complete.";
}, "memory-error", "memory-message"));

let mobileAccess = { devices: [], grants: [], writers: [], writerGrants: [] };
let mobileAccessRequest = 0;
let mobileFingerprint = "";
let mobilePickerFingerprint = "";
let pairingTimer;
let mobileFileShareScope = "";
let mobileFileShareFingerprint = "";
let mobileFileShareBusy = false;

function taskMobileFileShare(task) {
  const share = task?.mobileFileShare;
  const file = share?.file;
  const files = task?.result?.files;
  if (!matches(taskIdPattern, task?.id) || task.state !== "completed" || task.result?.verified !== true || !file ||
      !Array.isArray(files) || files.length !== 1 || typeof file.name !== "string" || !file.name || files[0] !== file.name ||
      !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !matches(/^[a-f0-9]{64}$/, file.sha256) || !Array.isArray(share.shares)) return null;
  return { file, shares: share.shares.filter(grant => matches(taskIdPattern, grant?.deviceId) &&
    typeof grant.deviceName === "string" && grant.deviceName.trim()) };
}

function mobileFileShareDevices() {
  return mobileAccess.devices.filter(device => !device.revoked && matches(taskIdPattern, device.id) &&
    typeof device.name === "string" && device.name.trim());
}

function updateMobileFileShareControls() {
  const picker = byId("task-mobile-file-share-device");
  picker.disabled = mobileFileShareBusy;
  byId("task-mobile-file-share-grant").disabled = mobileFileShareBusy || !picker.value;
  for (const button of byId("task-mobile-file-share-grants").querySelectorAll("button")) button.disabled = mobileFileShareBusy;
}

function renderTaskMobileFileShare(task) {
  const share = taskMobileFileShare(task);
  byId("task-mobile-file-share").hidden = !share;
  const scope = share ? JSON.stringify([task.id, task.title, share.file.name, share.file.bytes, share.file.sha256]) : "";
  const devices = share ? mobileFileShareDevices() : [];
  const fingerprint = JSON.stringify([scope, devices.map(({ id, name }) => [id, name]), share?.shares]);
  if (fingerprint === mobileFileShareFingerprint) return;
  mobileFileShareFingerprint = fingerprint;

  const picker = byId("task-mobile-file-share-device");
  const previous = picker.selectedOptions[0];
  const file = share?.file;
  const shares = share?.shares ?? [];
  const available = devices.filter(device => !shares.some(grant => grant.deviceId === device.id));
  const deviceLabel = ({ id, name }) => devices.some(device => device.id !== id && device.name === name) ? `${name} · ${id}` : name;
  const options = available.map(device => new Option(deviceLabel(device), device.id));
  picker.replaceChildren(new Option("Choose a paired phone", ""), ...options);
  if (scope === mobileFileShareScope && options.some(option => option.value === previous?.value && option.text === previous?.text)) {
    picker.value = previous.value;
  }
  if (scope !== mobileFileShareScope) {
    setText("task-mobile-file-share-error", "");
    setText("task-mobile-file-share-message", "");
  }
  mobileFileShareScope = scope;
  setMetadata("task-mobile-file-share-file", file ? [["File", file.name], ["Size", `${file.bytes.toLocaleString()} ${file.bytes === 1 ? "byte" : "bytes"}`],
    ["SHA-256", file.sha256]] : []);
  byId("task-mobile-file-share-picker").hidden = !available.length;
  setText("task-mobile-file-share-availability", !share || available.length ? "" :
    devices.length ? "This file is already shared with all paired phones." : "Pair an Android phone in Connections to share this file.");
  const grants = byId("task-mobile-file-share-grants");
  grants.hidden = !shares.length;
  grants.replaceChildren(...shares.map(grant => {
    const item = element("li", undefined, "entry-row");
    item.dataset.deviceId = grant.deviceId;
    const label = deviceLabel({ id: grant.deviceId, name: grant.deviceName });
    const revoke = element("button", "Revoke sharing", "text-button task-mobile-file-share-revoke");
    revoke.type = "button";
    revoke.setAttribute("aria-label", `Revoke sharing with ${label}`);
    revoke.addEventListener("click", () => void changeTaskMobileFileShare(task, grant.deviceId, false));
    item.append(element("h4", label), revoke);
    return item;
  }));
  updateMobileFileShareControls();
}

async function changeTaskMobileFileShare(task, deviceId, allowed) {
  if (mobileFileShareBusy || !task || task.id !== selected?.id) return;
  const share = taskMobileFileShare(task);
  const current = taskMobileFileShare(selected);
  if (!share || !current || share.file.sha256 !== current.file.sha256 || share.file.name !== current.file.name) return;
  const device = mobileFileShareDevices().find(row => row.id === deviceId);
  const grant = current.shares.find(row => row.deviceId === deviceId);
  if (allowed ? !device || grant : !grant) return;

  const focusInShare = byId("task-mobile-file-share").contains(document.activeElement);
  mobileFileShareBusy = true;
  updateMobileFileShareControls();
  setText("task-mobile-file-share-error", "");
  setText("task-mobile-file-share-message", "");
  try {
    const response = await post(taskEndpoint(task.id) + "/mobile-file-share", { deviceId, sha256: share.file.sha256, allowed });
    if (response?.changed !== true) throw new Error("Sharing was not confirmed. Refresh the task to check access.");
    // A background poll may already have requested the receipt before the change.
    if (dashboardRefresh) await dashboardRefresh;
    const updated = await refresh();
    if (selected?.id !== task.id) return;
    const next = taskMobileFileShare(updated);
    if (next?.file.sha256 !== share.file.sha256 || next.shares.some(row => row.deviceId === deviceId) !== allowed) {
      throw new Error("The current task receipt could not confirm access. Refresh the task to check sharing.");
    }
    setText("task-mobile-file-share-message", allowed ? `File shared with ${device.name}.` : `Sharing revoked for ${grant.deviceName}.`);
    if (focusInShare && document.activeElement === document.body) byId("task-mobile-file-share-message").focus();
  } catch (error) {
    if (error.status === 409) await Promise.allSettled([loadMobileAccess(), refresh()]);
    if (selected?.id === task.id) setText("task-mobile-file-share-error", error.message);
  } finally {
    mobileFileShareBusy = false;
    updateMobileFileShareControls();
  }
}

byId("task-mobile-file-share-device").addEventListener("change", updateMobileFileShareControls);
byId("task-mobile-file-share-grant").addEventListener("click", () => {
  void changeTaskMobileFileShare(selected, byId("task-mobile-file-share-device").value, true);
});

function mobileGmailReplyGrant(grant) {
  return matches(taskIdPattern, grant?.id) && matches(taskIdPattern, grant.deviceId) && matches(gmailThreadPattern, grant.threadId) &&
    matches(gmailReplyAddress, grant.to) && typeof grant.subject === "string" && grant.subject.trim() && Number.isSafeInteger(grant.expiresAt);
}

function renderMobileGmailReply(task, threads = (task?.gmailThreads ?? []).filter(row => matches(gmailThreadPattern, row.threadId))) {
  const grants = (task?.mobileGmailReplies ?? []).filter(mobileGmailReplyGrant);
  const ready = task?.mobileGmailReplyEligible === true && threads.length > 0;
  const devices = mobileAccess.devices.filter(device => !device.revoked && matches(taskIdPattern, device.id));
  const available = ready && devices.length > 0;
  byId("task-mobile-gmail-reply").hidden = !ready && !grants.length;
  byId("mobile-gmail-reply-form").hidden = !available;
  setText("mobile-gmail-reply-availability", ready && !devices.length ? "Pair a phone in Connections to allow it to reply." : "");
  const fingerprint = JSON.stringify([task?.id, ready, threads, devices.map(({ id, name }) => [id, name]), grants]);
  if (fingerprint === mobileGmailReplyFingerprint) return;
  mobileGmailReplyFingerprint = fingerprint;
  const form = byId("mobile-gmail-reply-form");
  const changedTask = (task?.id ?? "") !== (form.dataset.taskId ?? "");
  if (changedTask || !ready) form.reset();
  form.dataset.taskId = task?.id ?? "";
  const selectDevice = byId("mobile-gmail-reply-device");
  const selectThread = byId("mobile-gmail-reply-thread");
  const deviceValue = selectDevice.value;
  const threadValue = selectThread.value;
  selectDevice.replaceChildren(new Option("Choose a paired device", ""), ...devices.map(row => new Option(row.name, row.id)));
  selectThread.replaceChildren(new Option("Choose a saved Gmail thread", ""), ...threads.map(row => new Option(
    `${row.subject || "No subject"} · ${row.from || "Sender unavailable"} · ${row.threadId}`, row.threadId)));
  if (!changedTask && devices.some(row => row.id === deviceValue)) selectDevice.value = deviceValue;
  if (!changedTask && threads.some(row => row.threadId === threadValue)) selectThread.value = threadValue;
  byId("mobile-gmail-reply-consent").checked = false;
  byId("mobile-gmail-reply-grants").replaceChildren(...grants.map(grant => {
    const device = devices.find(row => row.id === grant.deviceId);
    const item = element("li", undefined, "entry-row");
    const details = element("dl", undefined, "metadata");
    details.append(...metadataRows([["Paired device", device?.name ?? "Device unavailable"], ["Gmail thread ID", grant.threadId],
      ["To", grant.to], ["Outgoing subject", grant.subject], ["Expires", formatDate(grant.expiresAt)]]));
    const revoke = element("button", "Revoke phone reply access", "text-button");
    revoke.type = "button";
    revoke.setAttribute("aria-label", `Revoke phone reply access for ${device?.name ?? "device"} to ${grant.to} on Gmail thread ${grant.threadId}`);
    revoke.addEventListener("click", protectedHandler(revoke, async () => {
      await post(taskEndpoint(task.id) + "/gmail-reply-access/revoke", { id: grant.id });
      await refresh();
      return "Phone reply access revoked.";
    }, "mobile-gmail-reply-error", "mobile-gmail-reply-message"));
    item.append(details, revoke);
    return item;
  }));
  if (changedTask) {
    setText("mobile-gmail-reply-error", "");
    setText("mobile-gmail-reply-message", "");
  }
}

for (const id of ["mobile-gmail-reply-device", "mobile-gmail-reply-thread", "mobile-gmail-reply-to", "mobile-gmail-reply-subject"]) {
  byId(id).addEventListener("input", () => { byId("mobile-gmail-reply-consent").checked = false; });
}
const mobileGmailReplyForm = byId("mobile-gmail-reply-form");
mobileGmailReplyForm.addEventListener("submit", protectedHandler(byId("mobile-gmail-reply-allow"), async () => {
  if (mobileGmailReplyBusy) return;
  const task = selected;
  const deviceId = byId("mobile-gmail-reply-device").value;
  const threadId = byId("mobile-gmail-reply-thread").value;
  const to = byId("mobile-gmail-reply-to").value.trim();
  const subject = byId("mobile-gmail-reply-subject").value;
  const grant = byId("mobile-gmail-reply-consent").checked;
  if (task?.mobileGmailReplyEligible !== true || !task.gmailThreads?.some(thread => thread.threadId === threadId) ||
      !mobileAccess.devices.some(device => device.id === deviceId && !device.revoked) || !grant || !matches(gmailReplyAddress, to) ||
      !subject.trim() || /[\p{Cc}\p{Cf}]/u.test(subject) || new TextEncoder().encode(subject).length > 240) {
    throw new Error("Review the paired device, saved Gmail thread, final To address, and outgoing subject.");
  }
  mobileGmailReplyBusy = true;
  try {
    const reply = await post(taskEndpoint(task.id) + "/gmail-reply-access", { deviceId, threadId, to, subject, grant: true });
    if (!mobileGmailReplyGrant(reply) || !["deviceId", "threadId", "to", "subject"].every(key => reply[key] === ({ deviceId, threadId, to, subject })[key])) {
      throw new Error("The Mac did not return the exact phone reply access receipt. Refresh the task to check it.");
    }
    if (selected?.id !== task.id) return;
    mobileGmailReplyForm.reset();
    await refresh();
    return "This phone can review and approve replies to the selected Gmail thread until access expires or is revoked.";
  } finally { mobileGmailReplyBusy = false; }
}, "mobile-gmail-reply-error", "mobile-gmail-reply-message"));

function mobileButton(text, action, label) {
  const button = element("button", text, "text-button");
  button.type = "button";
  if (label) button.setAttribute("aria-label", label);
  button.addEventListener("click", protectedHandler(button, action, "mobile-access-error", "mobile-access-message"));
  return button;
}

async function mobileSlackReadAccess() {
  try {
    const { workspaces, grants } = await call("/api/mobile/slack-reads");
    if (!Array.isArray(workspaces) || !Array.isArray(grants)) throw new Error("Missing Slack read access.");
    return {
      workspaces: workspaces.filter(workspace => matches(/^[a-f0-9]{48}$/, workspace?.bindingId) &&
        matches(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.slack\.com$/, workspace.workspaceLabel)),
      grants,
    };
  } catch (error) {
    return { workspaces: [], grants: [], unavailable: error.status !== 404 };
  }
}

function deviceSlackReadAccess(device, { workspaces, grants }) {
  const headingId = `mobile-slack-read-heading-${device.id}`;
  const detailId = `mobile-slack-read-detail-${device.id}`;
  const group = element("section", undefined, "mobile-slack-read-access field-stack scope-box");
  group.setAttribute("aria-labelledby", headingId);
  const heading = element("h5", "Slack history");
  heading.id = headingId;
  const detail = element("p", "Allow access so this phone can approve a read of one channel and date range at a time. Revoking access removes this workspace’s Slack history from the phone.", "muted");
  detail.id = detailId;
  group.append(heading, detail);
  for (const { bindingId, workspaceLabel } of workspaces) {
    const allowed = grants.some(grant => grant?.deviceId === device.id && grant.bindingId === bindingId);
    const label = `${allowed ? "Revoke" : "Allow"} Slack history in ${workspaceLabel}`;
    const button = mobileButton(label, async () => {
      const { changed } = await post("/api/mobile/slack-reads", { deviceId: device.id, bindingId, allowed: !allowed });
      if (changed !== true) throw new Error("The Mac did not confirm the Slack history change. Refresh devices to check this grant.");
      const restoreFocus = document.activeElement === button;
      await loadMobileAccess();
      if (restoreFocus && document.activeElement === document.body) {
        [...byId("devices-list").querySelectorAll("[data-slack-read-binding-id]")].find(control =>
          control.dataset.slackReadBindingId === bindingId && control.dataset.slackReadDeviceId === device.id)?.focus();
      }
      return allowed ? `Slack history in ${workspaceLabel} is no longer available on ${device.name}.`
        : `${device.name} can now approve Slack history reads in ${workspaceLabel}.`;
    }, `${label} on ${device.name}`);
    button.dataset.slackReadBindingId = bindingId;
    button.dataset.slackReadDeviceId = device.id;
    button.setAttribute("aria-describedby", detailId);
    group.append(button);
  }
  return group;
}

function mobileWorkflows() {
  return (learningView?.workflows ?? []).filter(item => item.active && item.replayable !== false && item.evidence?.verified && item.files?.length);
}

function mobileWorkflowSelection() {
  return mobileWorkflows().find(item => `${item.id}:${item.version}` === byId("mobile-routine-workflow").value);
}

function updateMobileRoutineSelection() {
  byId("mobile-routine-consent").checked = false;
  setList("mobile-routine-files", (mobileWorkflowSelection()?.files ?? []).map(file => file.path + " · " + readable(file.check)));
}

function renderMobileRoutinePicker() {
  const devices = mobileAccess.devices.filter(device => device.revoked == null || device.revoked === false);
  const workflows = mobileWorkflows();
  const fingerprint = JSON.stringify([devices, workflows]);
  if (fingerprint === mobilePickerFingerprint) return;
  mobilePickerFingerprint = fingerprint;
  const deviceSelect = byId("mobile-routine-device");
  const workflowSelect = byId("mobile-routine-workflow");
  const selectedDevice = deviceSelect.value;
  const selectedWorkflow = workflowSelect.value;
  const available = devices.length > 0 && workflows.length > 0;
  byId("mobile-routine-form").hidden = !available;
  byId("mobile-routine-empty").hidden = available;
  deviceSelect.replaceChildren(new Option("Choose a device", ""), ...devices.map(device => new Option(device.name, device.id)));
  workflowSelect.replaceChildren(new Option("Choose a workflow", ""), ...workflows.map(workflow =>
    new Option(`${workflow.title} · Revision ${workflow.version}`, `${workflow.id}:${workflow.version}`)));
  if ([...deviceSelect.options].some(option => option.value === selectedDevice)) deviceSelect.value = selectedDevice;
  if ([...workflowSelect.options].some(option => option.value === selectedWorkflow)) workflowSelect.value = selectedWorkflow;
  updateMobileRoutineSelection();
}

async function loadMobileDevices() {
  return call("/api/mobile/devices");
}

const androidNoteForm = byId("android-note-form");
let androidNoteDraft;
androidNoteForm.addEventListener("input", event => {
  if (event.target.id !== "android-note-approve") {
    byId("android-note-approve").checked = false;
    androidNoteDraft = undefined;
  }
});
androidNoteForm.addEventListener("submit", async event => {
  event.preventDefault();
  const button = byId("android-note-submit");
  if (button.disabled || !byId("android-note-approve").checked) return;
  androidNoteDraft ??= { requestId: crypto.randomUUID(), approved: true, deviceId: byId("android-note-device").value,
    title: byId("android-note-title").value, text: byId("android-note-text").value };
  const request = androidNoteDraft;
  button.disabled = true;
  setText("android-note-error", "");
  setText("android-note-status", "");
  try {
    const { taskId } = await post("/api/mobile/android-notes", request);
    if (!matches(taskIdPattern, taskId)) throw new Error("No task receipt arrived. Retry the same approval.");
    if (androidNoteDraft === request) {
      byId("android-note-title").value = byId("android-note-text").value = "";
      byId("android-note-approve").checked = false;
      androidNoteDraft = undefined;
    }
    const status = byId("android-note-status");
    status.replaceChildren(document.createTextNode("Waiting for the selected Android app. "));
    appendLink(status, "Open task receipt", taskLink(taskId));
    status.hidden = false;
  } catch (error) { setText("android-note-error", error.message); }
  finally { button.disabled = false; }
});

function renderAndroidNoteDevices(devices) {
  const select = byId("android-note-device");
  const previous = select.value;
  select.replaceChildren(new Option("Choose a paired device", ""), ...devices.filter(device => !device.revoked)
    .map(device => new Option(device.name, device.id)));
  if ([...select.options].some(option => option.value === previous)) select.value = previous;
  else {
    byId("android-note-approve").checked = false;
    androidNoteDraft = undefined;
  }
}

async function loadMobileAccess() {
  const request = ++mobileAccessRequest;
  const [deviceResponse, routineResponse, writers, slackReads] = await Promise.all([
    loadMobileDevices(), call("/api/mobile/routines"), call("/api/mobile/action-access"), mobileSlackReadAccess(),
  ]);
  if (request !== mobileAccessRequest) return;
  mobileAccess = { devices: deviceResponse.devices, grants: routineResponse.grants, writers: writers.destinations, writerGrants: writers.grants, slackReads,
    slackExactReplies: Array.isArray(writers.slackExactReplies) ? writers.slackExactReplies : [],
    calendar: writers.calendar, gmail: writers.gmail, drive: writers.drive, driveText: writers.driveText,
    driveShare: driveTextFile(writers.driveShare, writers.driveShare?.fileName) && matches(/^[a-f0-9]{48}$/, writers.driveShare.bindingId) ? writers.driveShare : null,
    githubRelease: githubRepositoryTarget(writers.githubRelease) && validGitActor(writers.githubRelease.actor) &&
      matches(/^[a-f0-9]{48}$/, writers.githubRelease.bindingId) ? writers.githubRelease : null };
  if (isSlackComposer()) renderSlackBatchControls();
  renderMobileGmailReply(selected);
  renderTaskMobileFileShare(selected);
  const fingerprint = JSON.stringify(mobileAccess);
  if (fingerprint === mobileFingerprint) return;
  mobileFingerprint = fingerprint;
  renderAndroidNoteDevices(mobileAccess.devices);
  setText("mobile-slack-read-status", slackReads.unavailable ? "Slack history access could not be checked. Refresh devices to try again." : "");
  byId("devices-empty").hidden = mobileAccess.devices.length > 0;
  byId("devices-list").replaceChildren(...mobileAccess.devices.map(device => {
    const item = element("li", undefined, "entry-row");
    const revoked = !!device.revoked;
    item.append(element("h4", device.name), element("p", (revoked ? "Revoked" : "Paired") + " · " + formatDate(revoked ? device.revoked : device.created), "muted"));
    if (!revoked) item.append(mobileButton("Revoke device", async () => {
      await post("/api/mobile/devices/" + encodeURIComponent(device.id) + "/revoke");
      await loadMobileAccess();
      return "Device access revoked.";
    }, "Revoke device " + device.name));
    if (!revoked) {
      if (slackReads.workspaces.length) item.append(deviceSlackReadAccess(device, slackReads));
      for (const { bindingId, workspaceLabel, userId, channelPost, dm } of mobileAccess.writers) {
        const supported = [["slack.reply", "thread replies"]];
        if (channelPost) supported.push(["slack.post", "public channel posts"]);
        if (dm) supported.push(["slack.dm", "existing direct messages"]);
        for (const [operation, capability] of supported) {
          const allowed = mobileAccess.writerGrants.some(grant => grant.deviceId === device.id &&
            grant.bindingId === bindingId && grant.operation === operation);
          const label = `${allowed ? "Revoke" : "Allow"} Slack ${capability} in ${workspaceLabel} as ${userId}`;
          item.append(mobileButton(label, async () => {
            await post("/api/mobile/action-access", { deviceId: device.id, bindingId, operation, allowed: !allowed });
            await loadMobileAccess();
            return allowed ? `This device’s access to Slack ${capability} was revoked.` : `This device can approve Slack ${capability} for this account.`;
          }, `${label} on ${device.name}`));
          if (operation === "slack.reply" && allowed) {
            const enabled = mobileAccess.slackExactReplies.some(policy => policy.deviceId === device.id && policy.bindingId === bindingId);
            const exactLabel = `${enabled ? "Revoke" : "Allow"} exact Slack reply sending in ${workspaceLabel} as ${userId}`;
            const note = element("p", "Pressing Send exact Slack reply on Android approves the entered Slack parent link and final text in one step.", "muted");
            note.id = `slack-exact-reply-${device.id}-${bindingId}`;
            const control = mobileButton(exactLabel, async () => {
              await post("/api/mobile/slack-exact-replies", { deviceId: device.id, bindingId, allowed: !enabled });
              await loadMobileAccess();
              return enabled ? "One-step Slack reply approval revoked." : "This device can approve and send an exact Slack thread reply in one step.";
            }, `${exactLabel} on ${device.name}`);
            control.setAttribute("aria-describedby", note.id);
            item.append(note, control);
          }
        }
      }
      const accountActions = [
        [mobileAccess.calendar, "calendar.create", `private Calendar events on ${mobileAccess.calendar?.calendarId}`, "Calendar write access", "approve private events on this calendar"],
        [mobileAccess.gmail, "gmail.send", `Gmail sends as ${mobileAccess.gmail?.actor}`, "Gmail send access", "approve exact plain-text Gmail sends"],
        [mobileAccess.drive, "drive.folder.createLimited", `limited Drive folders in ${mobileAccess.drive?.parentName} as ${mobileAccess.drive?.actor}`,
          "Drive folder access", "approve empty limited-access folders under this Drive parent"],
        [mobileAccess.driveText, driveTextOperation, `Drive text replacements in ${mobileAccess.driveText?.fileName} as ${mobileAccess.driveText?.actor}`,
          "Drive text access", "approve replacements for this one Drive text file"],
        [mobileAccess.driveShare, driveShareOperation, `Drive viewer sharing for ${mobileAccess.driveShare?.fileName} as ${mobileAccess.driveShare?.actor}`,
          "Drive viewer sharing access", "review and approve Viewer access to this one Drive text file"],
        [mobileAccess.drive, driveTextUploadOperation, `Drive text uploads in ${mobileAccess.drive?.parentName} as ${mobileAccess.drive?.actor}`,
          "Drive text upload access", "review and create plain-text files in this folder while it has owner-only limited access"],
        [mobileAccess.githubRelease, githubDraftReleaseOperation,
          `GitHub draft releases in ${mobileAccess.githubRelease?.owner}/${mobileAccess.githubRelease?.repo} as ${mobileAccess.githubRelease?.actor.appSlug}`,
          "GitHub draft release access", "review and approve unpublished drafts for existing tags in this repository"],
      ];
      for (const [account, operation, capability, access, effect] of accountActions) {
        if (account?.status !== "connected") continue;
        const { bindingId } = account;
        const allowed = mobileAccess.writerGrants.some(grant => grant.deviceId === device.id && grant.bindingId === bindingId && grant.operation === operation);
        const label = `${allowed ? "Revoke" : "Allow"} ${capability}`;
        item.append(mobileButton(label, async () => {
          await post("/api/mobile/action-access", { deviceId: device.id, bindingId, operation, allowed: !allowed });
          await loadMobileAccess();
          return allowed ? `This device’s ${access} was revoked.` : `This device can ${effect}.`;
        }, `${label} from ${device.name}`));
      }
    }
    return item;
  }));
  byId("mobile-routine-grants").replaceChildren(...mobileAccess.grants.map(grant => {
    const item = element("li", undefined, "entry-row");
    const device = mobileAccess.devices.find(row => row.id === grant.deviceId);
    const state = grant.revokedAt != null ? "Revoked" : grant.available ? "Ready" : "Unavailable";
    item.append(element("h4", grant.title), element("p", [device?.name, `Revision ${grant.workflowVersion}`, state].filter(Boolean).join(" · "), "muted"));
    if (grant.files?.length) {
      const files = element("ul", undefined, "info-list");
      for (const file of grant.files) files.append(element("li", file.path + " · " + readable(file.check)));
      item.append(files);
    }
    if (grant.revokedAt == null) item.append(mobileButton("Revoke workflow", async () => {
      await post("/api/mobile/routines/" + encodeURIComponent(grant.id) + "/revoke");
      await loadMobileAccess();
      return "Workflow access revoked.";
    }, "Revoke " + grant.title + (device ? " on " + device.name : "")));
    return item;
  }));
  renderMobileRoutinePicker();
  if (learningView) void loadLearning().catch(error => setText("memory-error", error.message));
}

byId("pair-device").addEventListener("click", protectedHandler(byId("pair-device"), async () => {
  const pairing = await post("/api/mobile/pairing");
  const expires = new Date(pairing.expiresAt).getTime();
  if (!pairing.code || !Number.isFinite(expires) || expires <= Date.now()) throw new Error("The pairing code is unavailable.");
  clearTimeout(pairingTimer);
  byId("pairing-instructions").hidden = false;
  setText("pairing-code", pairing.code);
  setText("pairing-expiry", "Expires " + formatDate(expires));
  pairingTimer = setTimeout(() => {
    setText("pairing-code", "");
    setText("pairing-expiry", "Pairing code expired.");
  }, Math.min(expires - Date.now(), 2_147_483_647));
  return "Pairing code ready.";
}, "mobile-access-error", "mobile-access-message"));
byId("refresh-devices").addEventListener("click", protectedHandler(byId("refresh-devices"), async () => {
  await loadMobileAccess();
  return "Devices refreshed.";
}, "mobile-access-error", "mobile-access-message"));
byId("mobile-routine-device").addEventListener("change", updateMobileRoutineSelection);
byId("mobile-routine-workflow").addEventListener("change", updateMobileRoutineSelection);
byId("mobile-routine-form").addEventListener("submit", protectedHandler(byId("mobile-routine-form"), async () => {
  const workflow = mobileWorkflowSelection();
  const deviceId = byId("mobile-routine-device").value;
  if (!workflow || !deviceId || !byId("mobile-routine-consent").checked) throw new Error("Choose a device and approve the displayed workflow revision.");
  await post("/api/mobile/routines", { deviceId, workflowId: workflow.id, workflowVersion: workflow.version, approved: true });
  byId("mobile-routine-consent").checked = false;
  await loadMobileAccess();
  return "The device can run this workflow revision.";
}, "mobile-access-error", "mobile-access-message"));

const projectFields = { name: "project-name", priorities: "project-priorities", workStyle: "project-work-style", notes: "project-notes",
  emailVoice: "project-email-voice", slackVoice: "project-slack-voice", projectUpdateVoice: "project-update-voice",
  relevantPeople: "project-relevant-people", namingConventions: "project-naming-conventions", sharingPreferences: "project-sharing-preferences" };
const projectFieldLabels = { name: "Name", priorities: "Priorities", workStyle: "Work style", notes: "Notes", emailVoice: "Email guidance",
  slackVoice: "Slack guidance", projectUpdateVoice: "Project update guidance", relevantPeople: "Relevant people and roles",
  namingConventions: "Naming conventions", sharingPreferences: "Sharing preferences", trustedSources: "Trusted sources", destinations: "Saved destinations" };

function showProjectVoice(reset = false) {
  const project = projects.find(entry => entry.id === byId("composer-project").value && !entry.archived);
  byId("composer-project-label").hidden = ["external-action", "gmail-action", "calendar-create", "github-branch", "github-issue-comment", "github-issue-label",
    "github-pr-comment", "github-pr-merge", "drive-folder", "drive-text", driveTextUploadMode].includes(byId("task-mode").value) || !projects.some(entry => !entry.archived);
  if (isGitHubDraftReleaseMode() || isGitHubRepositoryDescriptionMode() || isDriveShareMode()) byId("composer-project-label").hidden = true;
  const allowed = byId("task-mode").value === "chat" && byId("runner").value !== "local";
  const choices = allowed && project ? Object.entries(projectVoices).filter(([key]) => project[key]) : [];
  const select = byId("composer-voice");
  const chosen = reset ? "" : select.value;
  select.replaceChildren(new Option("Use no saved writing style", ""), ...choices.map(([key, label]) => new Option(label, key)));
  select.value = choices.some(([key]) => key === chosen) ? chosen : "";
  byId("composer-voice-fields").hidden = !choices.length;
  setText("composer-voice-preview", select.value ? project[select.value] : "");
}

function projectSelect(id, empty, choices, selected = byId(id).value) {
  const groups = id === "digest-project" ? [new Option("No assigned project", "shared")] : [];
  const placeholder = id === "morning-project" ? new Option("No assigned project", "shared") : new Option(empty, "");
  byId(id).replaceChildren(placeholder, ...groups, ...choices.map(project =>
    new Option(project.name + (project.archived ? " · Archived" : ""), project.id)));
  byId(id).value = [...byId(id).options].some(option => option.value === selected) ? selected : placeholder.value;
}

function projectRow(type, saved = {}) {
  const isSource = type === "source";
  const area = byId(isSource ? "project-sources" : "project-destinations");
  if (area.childElementCount >= 12) {
    setText("project-profile-error", "Each project supports up to 12 sources and 12 destinations.");
    return;
  }
  const row = element("fieldset", undefined, "scope-box field-stack");
  if (saved.id) row.dataset.destinationId = saved.id;
  row.append(element("legend", isSource ? "Trusted source" : "Saved destination"));
  const label = element("input");
  label.required = true;
  label.maxLength = 100;
  label.value = saved.label ?? "";
  label.dataset.field = "label";
  row.append(labelledInput("Label", label));
  if (!isSource) {
    const kind = element("select");
    kind.append(new Option("Folder", "folder"), new Option("HTTPS page", "https"));
    kind.value = saved.kind ?? "folder";
    kind.dataset.field = "kind";
    row.append(labelledInput("Type", kind));
  }
  const location = element("input");
  location.required = true;
  location.type = isSource ? "url" : "text";
  location.spellcheck = false;
  location.maxLength = isSource ? 500 : 800;
  location.value = (isSource ? saved.url : saved.value) ?? "";
  location.dataset.field = isSource ? "url" : "value";
  const remove = element("button", "Remove " + type, "text-button");
  remove.type = "button";
  remove.addEventListener("click", () => {
    row.remove();
    byId("add-project-" + type).focus();
  });
  row.append(labelledInput(isSource ? "Public HTTPS address" : "Folder path or HTTPS address", location), remove);
  area.append(row);
  return label;
}

function selectedProject() {
  return projects.find(project => project.id === byId("project-profile-select").value);
}

let projectReview;
let projectReviewRequest = 0;
function resetProjectReview() {
  projectReviewRequest++;
  projectReview = undefined;
  byId("restore-project-revision").hidden = true;
  byId("project-history-changes").replaceChildren();
}

function renderProjectExamples(project) {
  const list = byId("project-writing-examples");
  const examples = Object.entries(project?.writingExamples ?? {});
  list.replaceChildren(...examples.map(([field, example]) => {
    const row = element("li");
    row.append(element("strong", `${projectVoices[field]} example · ${example.label}`), element("p", example.excerpt, "body-text"));
    if (example.taskId) appendLink(row, `Open source draft · ${formatDate(example.sourceAt)}`, taskLink(example.taskId));
    return row;
  }));
  list.hidden = !examples.length;
  byId("project-writing-example").hidden = !project || project.archived;
  for (const id of ["project-example-field", "project-example-label", "project-example-text", "project-example-task"]) byId(id).value = "";
}

function renderProjectProfile() {
  const project = selectedProject();
  resetProjectReview();
  byId("project-profile-fields").disabled = !!project?.archived;
  byId("project-profile-actions").hidden = !project;
  byId("project-history").hidden = !project || project.revision < 2;
  byId("project-history-number").max = project ? String(project.revision - 1) : "1";
  byId("project-history-number").value = project?.revision > 1 ? String(project.revision - 1) : "";
  setText("project-profile-revision", project ? `Revision ${project.revision}${project.archived ? " · Archived" : ""}` : "");
  for (const [field, id] of Object.entries(projectFields)) byId(id).value = project?.[field] ?? "";
  renderProjectExamples(project);
  byId("project-sources").replaceChildren();
  byId("project-destinations").replaceChildren();
  for (const item of project?.trustedSources ?? []) projectRow("source", item);
  for (const item of project?.destinations ?? []) projectRow("destination", item);
  byId("archive-project").textContent = project?.archived ? "Restore project" : "Archive project";
  if (project) byId("export-project").href = "/api/projects/" + encodeURIComponent(project.id) + "/export";
}

async function loadProjects(preferred) {
  const response = await call("/api/projects?includeArchived=1");
  projects = response.projects ?? response;
  if (!Array.isArray(projects)) throw new Error("Project profiles could not be loaded.");
  projectSelect("project-profile-select", "New project", projects, preferred);
  projectSelect("digest-project", "All projects", projects);
  const active = projects.filter(project => !project.archived);
  projectSelect("composer-project", "No project", active);
  projectSelect("morning-project", "", active);
  showProjectVoice(true);
  renderProjectProfile();
  if (byId("project-digest").open) void loadDigest();
  if (byId("morning-brief").open) void loadMorningBrief();
}

function projectRows(id) {
  return [...byId(id).children].map(row => ({
    ...(row.dataset.destinationId ? { id: row.dataset.destinationId } : {}),
    ...Object.fromEntries([...row.querySelectorAll("[data-field]")].map(field => [field.dataset.field, field.value.trim()])),
  }));
}

function projectWritingExample(input) {
  const field = byId("project-example-field").value;
  const label = byId("project-example-label").value.trim();
  const excerpt = byId("project-example-text").value.trim();
  const source = byId("project-example-task").value.trim();
  if (!field && !label && !excerpt && !source) return undefined;
  if (!Object.hasOwn(projectVoices, field) || !label || !excerpt || !input[field].trim()) {
    throw new Error("Choose a writing style and enter its guidance, source name, and selected excerpt.");
  }
  let taskId;
  if (source) {
    const url = URL.parse(source, location.origin);
    if (url?.origin === location.origin && url.pathname === "/" && !url.username && !url.password && [...url.searchParams].length === 1) {
      taskId = url.searchParams.get("task");
    }
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(taskId ?? "")) throw new Error("Paste the task link for a completed draft from this project.");
  }
  return { field, label, excerpt, ...(taskId ? { taskId } : {}) };
}

byId("project-profile-select").addEventListener("change", renderProjectProfile);
for (const type of ["source", "destination"]) {
  byId("add-project-" + type).addEventListener("click", () => projectRow(type)?.focus());
}
byId("reload-projects").addEventListener("click", protectedHandler(byId("reload-projects"), async () => {
  await loadProjects();
  return "Project profiles refreshed.";
}, "project-profile-error", "project-profile-message"));
byId("project-profile-form").addEventListener("submit", protectedHandler(byId("project-profile-form"), async () => {
  const project = selectedProject();
  const input = { ...Object.fromEntries(Object.entries(projectFields).map(([field, id]) => [field, byId(id).value])),
    trustedSources: projectRows("project-sources"), destinations: projectRows("project-destinations") };
  const example = project && projectWritingExample(input);
  if (example) input.writingExample = example;
  const response = project ? await post("/api/projects/" + encodeURIComponent(project.id), { ...input, revision: project.revision })
    : await post("/api/projects", input);
  await loadProjects((response.project ?? response).id);
  return example ? "Writing example and project revision saved." : "Project profile saved.";
}, "project-profile-error", "project-profile-message"));
byId("archive-project").addEventListener("click", protectedHandler(byId("archive-project"), async () => {
  const project = selectedProject();
  if (!project) return;
  await post("/api/projects/" + encodeURIComponent(project.id) + "/archive", { revision: project.revision, archived: !project.archived });
  await loadProjects(project.id);
  return project.archived ? "Project restored." : "Project archived.";
}, "project-profile-error", "project-profile-message"));

byId("project-history-number").addEventListener("input", resetProjectReview);
byId("preview-project-revision").addEventListener("click", protectedHandler(byId("preview-project-revision"), async () => {
  resetProjectReview();
  const request = projectReviewRequest;
  const project = selectedProject();
  const revision = byId("project-history-number").valueAsNumber;
  if (!project || !Number.isSafeInteger(revision) || revision < 1 || revision >= project.revision) throw new Error("Choose an earlier revision number.");
  const prior = await call(`/api/projects/${encodeURIComponent(project.id)}?revision=${revision}`);
  if (request !== projectReviewRequest) return;
  const changes = Object.entries(projectFieldLabels).filter(([field]) => JSON.stringify(prior[field]) !== JSON.stringify(project[field]));
  const listed = changes.map(([field, label]) => {
    const value = prior[field];
    const text = Array.isArray(value) ? value.map(item => `${item.label} · ${item.url ?? item.value}`).join("\n") : value;
    return [label, text || "Cleared"];
  });
  for (const [field, name] of Object.entries(projectVoices)) {
    const example = prior.writingExamples?.[field];
    if (JSON.stringify(example) === JSON.stringify(project.writingExamples?.[field])) continue;
    listed.push([`${name} example`, example ? [example.label, example.excerpt, formatDate(example.sourceAt)].filter(Boolean).join("\n") : "Cleared"]);
  }
  setMetadata("project-history-changes", [["Reviewed revision", `${prior.revision} · ${formatDate(prior.updatedAt)}`],
    ...(listed.length ? listed : [["Changes", "The saved fields already match."]])]);
  if (!listed.length) return;
  projectReview = { id: project.id, revision: project.revision, fromRevision: prior.revision };
  byId("restore-project-revision").hidden = false;
}, "project-profile-error"));
byId("restore-project-revision").addEventListener("click", protectedHandler(byId("restore-project-revision"), async () => {
  if (!projectReview) return;
  const { id, ...revision } = projectReview;
  const saved = await post(`/api/projects/${encodeURIComponent(id)}/restore`, revision);
  await loadProjects(saved.id);
  return `Restored revision ${revision.fromRevision} as revision ${saved.revision}.`;
}, "project-profile-error", "project-profile-message"));

let digestRequest = 0;
async function loadDigest() {
  const request = ++digestRequest;
  const params = new URLSearchParams({ days: byId("digest-days").value });
  const project = byId("digest-project").value;
  const source = byId("digest-source").value;
  if (project) params.set("projectId", project);
  if (source) params.set("source", source);
  try {
    const response = await call("/api/engagement/digest?" + params);
    if (request !== digestRequest) return;
    const { counts, evidence } = response.digest ?? response;
    setMetadata("digest-counts", [["Completed", counts.completed], ["Verified", counts.verified],
      ["Blocked", counts.blocked], ["Failed", counts.failed], ["Queued or running", counts.queued + counts.running]]);
    byId("digest-evidence").replaceChildren(...evidence.map(row => {
      const item = element("li");
      appendLink(item, `${sourceLabel(row.source)} · ${labels[row.state] ?? readable(row.state)} · ${formatDate(row.at)}`, taskLink(row.id));
      return item;
    }));
    setText("digest-error", "");
  } catch (error) {
    if (request !== digestRequest) return;
    byId("digest-counts").replaceChildren();
    byId("digest-evidence").replaceChildren();
    setText("digest-error", error.message);
  }
}

const briefSourceNames = { calendar: "Google Calendar", gmail: "Gmail", slack: "Slack", github: "GitHub", reelmind: "ReelMind" };
const briefReconnectNames = { calendar: briefSourceNames.calendar, gmail: briefSourceNames.gmail, "gmail:mcp": "Gmail MCP pilot",
  contacts: "Google Contacts", drive: "Google Drive", "drive:mcp": "Drive MCP pilot" };
const briefStatusNames = { ready: "Current evidence", partial: "Partial evidence", stale: "Older evidence", missing: "No saved evidence",
  connector_unavailable: "Unavailable", connector_reauthorization: "Reconnect required" };
const briefNotes = {
  no_linked_connector: "The connection needs attention.", reauthorization_required: "Reconnect on the Mac to refresh this source.",
  gmail_mcp_read_was_limited: "The latest Gmail MCP summary covered a limited set of Inbox threads.",
  no_saved_calendar_read: "Approve a calendar read for this project.",
  calendar_receipt_has_no_event_details: "Run a new calendar read to include event details.",
  calendar_event_details_incomplete: "Some events could not be included.", calendar_read_was_limited: "The saved read returned a limited set of events.",
  calendar_recurrence_not_expanded: "This Calendar MCP read can omit occurrences of recurring events.",
  calendar_read_covers_part_of_day: "The saved calendar read covers part of the day.", all_day_dates_use_calendar_zone: "All-day entries use the calendar’s dates.",
  brief_event_limit: "Open the source receipt for more events.", no_saved_connector_read: "Approve a read for this project.",
  reply_status_unavailable: "The saved read leaves reply status unknown.", pull_request_reviews_unavailable: "This connection has no pull request review data.",
  no_saved_github_review: "Approve a GitHub read with review requests for this project.", github_review_limited: "Some pull requests are outside the saved review.",
  no_direct_github_reviews: "The checked pull requests had no direct review requests for this account.",
  brief_decision_limit: "Open Tasks for more pending decisions.", no_pending_reelmind_review: "No pending ReelMind decisions in this view.",
};
let morningRequest = 0;
let morningRevision = 0;
let morningLoadPending = false;
let morningSnapshot = "";
let morningExpiresAt;
let morningExpiryTimer;
let revalidateMcpMorning = false;

function renderMorningConnectionAttention(attention) {
  const services = new Set(Array.isArray(attention) ? attention.map(item => item?.service) : []);
  const rows = Object.entries(briefReconnectNames).filter(([service]) => services.has(service)).map(([, name]) => {
    const row = element("li");
    appendLink(row, `Reconnect ${name}`, "#connections");
    return row;
  });
  byId("morning-connection-list").replaceChildren(...rows);
  byId("morning-connection-attention").hidden = !rows.length;
}

function clearGmailMcpReply(invalidated = false) {
  clearTimeout(gmailMcpReplyTimer);
  gmailMcpReplyDraft = invalidated ? { invalidated: true } : undefined;
  byId("gmail-thread").value = "";
  byId("gmail-thread").readOnly = false;
  byId("gmail-send-grant").checked = false;
  setText("gmail-thread-source", invalidated ? gmailMcpReplyUnavailable : "");
  composerRevision++;
}

async function verifyGmailMcpReply(source) {
  if (gmailMcpReplyDraft !== source) return false;
  try {
    const current = await freshGet(taskEndpoint(source.taskId));
    if (gmailMcpReplyDraft !== source) return false;
    if (!document.hidden && current.id === source.taskId && availableMcpReceipt(current) &&
        current.googleMcpReceipt.expiresAt === source.expiresAt &&
        current.gmailThreads?.some(row => row.threadId === source.threadId)) return true;
  } catch { /* The source could not be verified. */ }
  if (gmailMcpReplyDraft === source) clearGmailMcpReply(true);
  return false;
}

function refreshGmailMcpReply() {
  const source = gmailMcpReplyDraft;
  if (!source?.taskId || gmailMcpReplyPoll === source) return;
  gmailMcpReplyPoll = source;
  void verifyGmailMcpReply(source).finally(() => {
    if (gmailMcpReplyPoll === source) gmailMcpReplyPoll = undefined;
  });
}

function openGmailReply(threadId, task, generation) {
  const mcp = hasMcpReceipt(task);
  if (mcp && (!availableMcpReceipt(task) || generation !== googleMcpViewGeneration || document.hidden)) {
    throw new Error(gmailMcpReplyUnavailable);
  }
  if (gmailMcpReplyDraft) clearGmailMcpReply();
  byId("task-mode").value = "gmail-action";
  byId("task-mode").dispatchEvent(new Event("change", { bubbles: true }));
  byId("gmail-thread").value = threadId;
  if (mcp) {
    const { expiresAt } = task.googleMcpReceipt;
    const source = { taskId: task.id, threadId, expiresAt };
    gmailMcpReplyDraft = source;
    byId("gmail-thread").readOnly = true;
    setText("gmail-thread-source", "Replying to the thread from this Google MCP read.");
    gmailMcpReplyTimer = setTimeout(() => {
      if (gmailMcpReplyDraft === source) clearGmailMcpReply(true);
    }, mcpExpiryDelay(expiresAt));
  }
  location.hash = "chat";
  byId("gmail-to").focus();
}

function clearMorningBriefEvidence() {
  morningRevision++;
  morningSnapshot = "";
  morningExpiresAt = undefined;
  clearTimeout(morningExpiryTimer);
  for (const id of ["morning-date", "morning-sources", "morning-calendar", "morning-follow-ups"]) byId(id).replaceChildren();
  for (const id of ["morning-agenda", "morning-follow-up"]) byId(id).hidden = true;
}

function invalidateMcpMorningBrief() {
  if (!revalidateMcpMorning) return;
  clearMorningBriefEvidence();
  setText("morning-error", "Google MCP evidence is unavailable. Approve a new read to get fresh evidence.");
}

function refreshMcpMorningBrief() {
  if (revalidateMcpMorning && !morningLoadPending && byId("morning-brief").open && !document.hidden) void loadMorningBrief(true);
}

async function loadMorningBrief(background = false) {
  const request = ++morningRequest;
  const generation = googleMcpViewGeneration;
  morningLoadPending = true;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const url = "/api/engagement/morning-brief?" + new URLSearchParams({ projectId: byId("morning-project").value, timeZone });
  if (!background) {
    clearMorningBriefEvidence();
    renderMorningConnectionAttention();
    setText("morning-error", "");
  }
  try {
    const brief = await freshGet(url);
    if (request !== morningRequest || !byId("morning-brief").open) return;
    const mcpEvidence = Object.hasOwn(brief, "googleMcpExpiresAt");
    if (mcpEvidence) {
      revalidateMcpMorning = true;
      if (generation !== googleMcpViewGeneration || document.hidden || !liveMcpExpiry(brief.googleMcpExpiresAt)) {
        invalidateMcpMorningBrief();
        return;
      }
    }
    clearTimeout(morningExpiryTimer);
    morningExpiresAt = mcpEvidence ? brief.googleMcpExpiresAt : undefined;
    if (mcpEvidence) morningExpiryTimer = setTimeout(invalidateMcpMorningBrief, mcpExpiryDelay(morningExpiresAt));
    setText("morning-error", "");
    renderMorningConnectionAttention(brief.connectionAttention);
    const snapshot = JSON.stringify(brief);
    if (snapshot === morningSnapshot) return;
    const revision = ++morningRevision;
    setText("morning-date", `${brief.day} · ${brief.timeZone}`);
    byId("morning-sources").replaceChildren(...brief.sources.map(source => {
      const pair = element("div");
      const detail = element("dd", briefStatusNames[source.status] ?? readable(source.status));
      for (const note of source.notes) if (briefNotes[note]) detail.append(element("p", briefNotes[note], "muted"));
      if (source.evidence) appendLink(detail, "Source task · " + formatDate(source.lastEvidenceAt), taskLink(source.evidence.taskId));
      pair.append(element("dt", briefSourceNames[source.source]), detail);
      return pair;
    }));
    const eventTime = new Intl.DateTimeFormat(undefined, { timeZone: brief.timeZone, hour: "numeric", minute: "2-digit" });
    byId("morning-agenda").hidden = !brief.calendar.length;
    byId("morning-calendar").replaceChildren(...brief.calendar.map(event => {
      const item = element("li");
      const period = event.allDay ? "All day" : eventTime.formatRange(new Date(event.start), new Date(event.end));
      appendLink(item, `${period} · ${event.title}`, taskLink(event.evidence.taskId));
      return item;
    }));
    byId("morning-follow-up").hidden = !brief.followUps.length;
    byId("morning-follow-ups").replaceChildren(...brief.followUps.map(card => {
      const item = element("li", undefined, "entry-row");
      appendLink(item, card.title, taskLink(card.evidence.taskId));
      item.append(element("p", `${briefSourceNames[card.source]} · ${formatDate(card.at)}`, "muted"));
      const actions = element("div", undefined, "task-actions");
      if (card.action === "prepare_reply" && card.source === "gmail") {
        const reply = element("button", "Prepare reply", "text-button");
        reply.type = "button";
        reply.setAttribute("aria-label", `Prepare reply to ${card.title}`);
        reply.addEventListener("click", protectedHandler(reply, async () => {
          const openedAt = location.href;
          const generation = googleMcpViewGeneration;
          const current = await freshGet(url).catch(error => { invalidateMcpMorningBrief(); throw error; });
          const match = current.followUps.find(item => item.id === card.id && item.action === "prepare_reply" && item.threadId === card.threadId &&
            item.evidence.taskId === card.evidence.taskId);
          if (revision !== morningRevision || !reply.isConnected || !match || (mcpEvidence && !liveMcpExpiry(morningExpiresAt)) ||
              (Object.hasOwn(current, "googleMcpExpiresAt") && !liveMcpExpiry(current.googleMcpExpiresAt))) {
            if (revision === morningRevision) invalidateMcpMorningBrief();
            throw new Error("Refresh the morning brief and review the current Gmail receipt.");
          }
          const sourceTask = await freshGet(taskEndpoint(match.evidence.taskId)).catch(error => {
            if (revision === morningRevision) invalidateMcpMorningBrief();
            throw error;
          });
          if (location.href !== openedAt || revision !== morningRevision || !reply.isConnected) return;
          const mcpReply = /:mcp:\d+$/.test(match.id) || hasMcpReceipt(sourceTask);
          if (sourceTask.id !== match.evidence.taskId || (mcpReply && (!availableMcpReceipt(sourceTask) ||
              !sourceTask.gmailThreads?.some(row => row.threadId === match.threadId)))) {
            invalidateMcpMorningBrief();
            throw new Error("Refresh the morning brief and review the current Gmail receipt.");
          }
          openGmailReply(match.threadId, sourceTask, generation);
        }, "morning-error"));
        actions.append(reply);
      }
      for (const [action, title] of [["dismiss", "Dismiss"], ["snooze", "Snooze for one day"]]) {
        const button = element("button", title, "text-button");
        button.type = "button";
        button.addEventListener("click", protectedHandler(button, async () => {
          const until = new Date();
          until.setDate(until.getDate() + 1);
          await post(url, { id: card.id, action, ...(action === "snooze" ? { until: until.getTime() } : {}) });
          await loadMorningBrief();
          byId("morning-brief").querySelector("summary").focus();
        }, "morning-error"));
        actions.append(button);
      }
      item.append(actions);
      return item;
    }));
    morningSnapshot = snapshot;
    revalidateMcpMorning = mcpEvidence;
  } catch (error) {
    if (request !== morningRequest) return;
    if (revalidateMcpMorning) invalidateMcpMorningBrief();
    else setText("morning-error", error.message);
  } finally {
    if (request === morningRequest) morningLoadPending = false;
  }
}

let suggestionsSnapshot = "";
async function loadSuggestions() {
  try {
    const response = await call("/api/engagement/suggestions");
    const suggestions = response.suggestions ?? response;
    const snapshot = JSON.stringify(suggestions);
    setText("suggestions-error", "");
    if (snapshot === suggestionsSnapshot) return;
    byId("suggestions-empty").hidden = suggestions.length > 0;
    byId("suggestions-list").replaceChildren(...suggestions.map(card => {
      const item = element("li", undefined, "entry-row");
      item.append(element("h4", card.title), element("p", blockerLabels[card.reason] ?? card.reason, "muted"));
      const evidence = element("ul", undefined, "info-list");
      for (const row of card.evidence) {
        const link = element("li");
        appendLink(link, "Source task · " + formatDate(row.at), taskLink(row.taskId));
        evidence.append(link);
      }
      item.append(evidence);
      const actions = element("div", undefined, "task-actions");
      for (const [action, title] of [["dismiss", "Dismiss"], ["snooze", "Snooze for one day"]]) {
        const button = element("button", title, "text-button");
        button.type = "button";
        button.addEventListener("click", protectedHandler(button, async () => {
          const until = new Date();
          until.setDate(until.getDate() + 1);
          await post("/api/engagement/suggestions", { id: card.id, action, ...(action === "snooze" ? { until: until.getTime() } : {}) });
          await loadSuggestions();
          byId("today-suggestions").querySelector("summary").focus();
        }, "suggestions-error"));
        actions.append(button);
      }
      item.append(actions);
      return item;
    }));
    suggestionsSnapshot = snapshot;
  } catch (error) {
    setText("suggestions-error", error.message);
  }
}

for (const id of ["digest-days", "digest-project", "digest-source"]) byId(id).addEventListener("change", () => { void loadDigest(); });
byId("composer-project").addEventListener("change", () => { showProjectVoice(true); byId("allow-external").checked = false; });
byId("composer-voice").addEventListener("change", () => { showProjectVoice(); byId("allow-external").checked = false; });
byId("project-digest").addEventListener("toggle", event => { if (event.currentTarget.open) void loadDigest(); });
byId("morning-project").addEventListener("change", () => { void loadMorningBrief(); });
byId("morning-brief").addEventListener("toggle", event => {
  if (event.currentTarget.open) void loadMorningBrief();
  else if (revalidateMcpMorning) clearMorningBriefEvidence();
});
byId("today-suggestions").addEventListener("toggle", event => { if (event.currentTarget.open) { void loadSuggestions(); void loadHabits(); } });

function currentSection() {
  const target = document.getElementById(location.hash.slice(1));
  const active = target?.closest("main > section")?.id ?? (selectedId ? "tasks" : "today");
  const previous = byId("main").dataset.view;
  if (active !== "chat") clearSlackChannelDirectory();
  // Show one page at a time; the navigation link and the URL hash choose it.
  byId("main").dataset.view = active;
  for (const section of document.querySelectorAll("main > section")) section.toggleAttribute("data-active", section.id === active);
  if (active !== "plugins") {
    closePluginSheet(byId("plugin-cards"));
    closeAgentSheet(byId("agent-list"));
    hideHostedUnlink();
    scheduleHostedMcp();
  } else if (active !== previous && hostedMcpVisible()) {
    void loadHostedMcp();
  }
  const inbox = location.hash === "#today-suggestions";
  if (inbox) byId("today-suggestions").open = true;
  drawer.setCurrent(inbox ? "inbox" : { today: "new-command", chat: "new-command", tasks: "tasks", plugins: "plugins", connections: "plugins", "memory-access": "settings" }[active] ?? "");
}

const githubDraftReleaseMode = "github-draft-release";
const githubDraftReleaseOperation = "github.createDraftRelease";
const githubAppRepoFields = [...gitRepoIdentity, "visibility"];
const githubAppActorFields = ["type", "appId", "appSlug", "installationId"];
const releaseReviewFields = ["operation", ...githubAppRepoFields, "actor", "tag", "tagObjectSha", "commitSha", "title", "body", "prerelease", "draft", "acceptTagRace"];
const releaseExactReceiptFields = ["operation", ...gitRepoIdentity, "tag", "tagObjectSha", "commitSha", "title", "prerelease", "draft"];
const releaseFormFields = ["tag", "title", "body", "prerelease", "risk"];
const releaseField = name => byId(`github-draft-release-${name}`);
const isGitHubDraftReleaseMode = () => byId("task-mode").value === githubDraftReleaseMode;
const sameGitHubAppActor = (first, second) => validGitActor(first) && validGitActor(second) && githubAppActorFields.every(key => first[key] === second[key]);
const sameGitHubAppRepository = (first, second) => !!first && !!second && githubAppRepoFields.every(key => first[key] === second[key]) &&
  sameGitHubAppActor(first.actor, second.actor);
const releaseTargetUrl = ({ owner, repo }) => `https://github.com/${owner}/${repo}/releases`;
let githubDraftReleaseWriter;
let githubDraftReleaseReview;
let githubDraftReleaseRevision = 0;
let githubDraftReleaseStatusRequest = 0;
let githubDraftReleaseReviewBusy = false;

function validDraftReleaseTag(value) {
  return matches(/^[A-Za-z0-9_.+-]+(?:\/[A-Za-z0-9_.+-]+)*$/, value) && value.length <= 200 && !value.startsWith("-") &&
    !value.endsWith(".") && !value.includes("..") && value.split("/").every(part => !part.startsWith(".") && !part.endsWith(".lock"));
}

function validDraftReleaseText({ title, body }) {
  const sizes = new TextEncoder();
  return typeof title === "string" && title.length <= 256 && !!title.trim() && title.isWellFormed() &&
    sizes.encode(title).length <= 1000 && !/[\p{Cc}\p{Cf}]/u.test(title) && typeof body === "string" && body.isWellFormed() &&
    sizes.encode(body).length <= 16_000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(body);
}

function githubDraftReleaseTarget(value) {
  return value?.operation === githubDraftReleaseOperation && githubRepositoryTarget(value) && validGitActor(value.actor) &&
    validDraftReleaseTag(value.tag) && matches(gitCommit, value.tagObjectSha) && matches(gitCommit, value.commitSha) &&
    validDraftReleaseText(value) && typeof value.prerelease === "boolean" && value.draft === true && value.acceptTagRace === true;
}

function githubAppRepositoryMetadata({ owner, repo, repositoryId, visibility, actor }) {
  return [["GitHub repository", `${owner}/${repo}`], ["Repository ID", repositoryId], ["Visibility", visibility],
    ["GitHub App", `${actor.appSlug} · App ${actor.appId} · installation ${actor.installationId}`]];
}

function githubAppReviewDigest(review, fields) {
  const pick = (value, keys) => Object.fromEntries(keys.map(field => [field, value[field]]));
  const pinned = pick(review, fields);
  pinned.actor = pick(review.actor, githubAppActorFields);
  return driveTextDigest(new TextEncoder().encode(JSON.stringify(pinned)));
}

function githubDraftReleaseMetadata(release) {
  return [...githubAppRepositoryMetadata(release), ["Release title", release.title], ["Existing tag", release.tag],
    ["Tag object SHA", release.tagObjectSha], ["Tagged commit SHA", release.commitSha], ["Release state", "Draft"],
    ["Prerelease", release.prerelease ? "Yes" : "No"]];
}

function renderGitHubDraftReleaseReceipt(task, target) {
  const { action, result } = task;
  if (!githubDraftReleaseTarget(action)) return;
  const receipt = result?.receipt;
  const url = releaseTargetUrl(action);
  const verified = task.state === "completed" && result?.verified === true && receipt?.provider === "github" && positiveId(receipt.releaseId) &&
    receipt.url === url && sameGitHubAppActor(receipt.actor, action.actor) && releaseExactReceiptFields.every(key => receipt[key] === action[key]);
  if (verified) target.append(document.createTextNode(`Verified GitHub draft release ${receipt.releaseId} · `));
  else if (task.reason !== "action_outcome_unknown" && (task.reason !== "grant_revoked" || task.actionDispatched !== true)) return;
  const link = appendLink(target, verified ? "Open GitHub releases" : "Check the approved repository’s releases on GitHub", url);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  target.hidden = false;
}

function updateGitHubDraftReleaseControls() {
  const approval = githubDraftReleaseReview;
  for (const field of releaseFormFields) releaseField(field).disabled = !githubDraftReleaseWriter || !!approval?.attempted;
  releaseField("review").disabled = !githubDraftReleaseWriter || !releaseField("risk").checked || githubDraftReleaseReviewBusy || !!approval?.attempted;
  releaseField("grant").disabled = !approval;
  updateComposerSubmit();
}

function clearGitHubDraftReleaseReview() {
  githubDraftReleaseRevision++;
  githubDraftReleaseReview = undefined;
  releaseField("preview").hidden = true;
  releaseField("grant").checked = false;
  releaseField("empty-body").hidden = true;
  setMetadata("github-draft-release-details", []);
  setText("github-draft-release-preview-body", "");
  updateGitHubDraftReleaseControls();
}

async function refreshGitHubDraftReleaseWriter() {
  const request = ++githubDraftReleaseStatusRequest;
  try {
    const { githubRelease } = await call("/api/external-actions");
    if (!isGitHubDraftReleaseMode() || request !== githubDraftReleaseStatusRequest) return null;
    const next = githubRelease?.status === "connected" && githubRepositoryTarget(githubRelease) && validGitActor(githubRelease.actor) ? githubRelease : undefined;
    const previous = githubDraftReleaseWriter;
    githubDraftReleaseWriter = next;
    if (previous && !sameGitHubAppRepository(previous, next) &&
        !githubDraftReleaseReview?.attempted) clearGitHubDraftReleaseReview();
    setText("github-draft-release-status", next ? "" : "Link the repository’s draft-release App with npm run github:app -- --draft-release connect.");
    setMetadata("github-draft-release-destination", next ? githubAppRepositoryMetadata(next) : []);
    return next;
  } catch {
    if (isGitHubDraftReleaseMode() && request === githubDraftReleaseStatusRequest) {
      githubDraftReleaseWriter = undefined;
      if (!githubDraftReleaseReview?.attempted) clearGitHubDraftReleaseReview();
      setMetadata("github-draft-release-destination", []);
      setText("github-draft-release-status", "GitHub draft release access could not be checked.");
    }
    return null;
  } finally {
    if (request === githubDraftReleaseStatusRequest) updateGitHubDraftReleaseControls();
  }
}

async function reviewGitHubDraftRelease(revision, writer) {
  const request = { tag: releaseField("tag").value, title: releaseField("title").value, body: releaseField("body").value,
    prerelease: releaseField("prerelease").checked, acceptTagRace: releaseField("risk").checked };
  if (!validDraftReleaseTag(request.tag)) throw new Error("Enter the exact name of one existing GitHub tag.");
  if (!validDraftReleaseText(request)) throw new Error("Enter a release title and optional notes of up to 16,000 UTF-8 bytes.");
  const { action, review } = await post("/api/github/draft-release-review", request);
  if (!isGitHubDraftReleaseMode() || revision !== githubDraftReleaseRevision) return;
  if (!githubDraftReleaseTarget(review) || !sameGitHubAppRepository(review, writer) ||
      !Object.keys(request).every(key => review[key] === request[key]) || action?.operation !== githubDraftReleaseOperation || Object.keys(action).length !== 3 ||
      !matches(/^[a-f0-9]{48}$/, action.approvalId) || !matches(gitReviewHash, action.reviewSha256)) {
    throw new Error("The Mac did not return the exact GitHub draft release for review.");
  }
  const digest = await githubAppReviewDigest(review, releaseReviewFields);
  if (!isGitHubDraftReleaseMode() || revision !== githubDraftReleaseRevision) return;
  if (digest !== action.reviewSha256) throw new Error("The displayed draft release does not match its review hash.");
  githubDraftReleaseReview = { action, requestId: crypto.randomUUID(), attempted: false };
  setMetadata("github-draft-release-details", githubDraftReleaseMetadata(review));
  setText("github-draft-release-preview-body", review.body);
  releaseField("empty-body").hidden = !!review.body;
  releaseField("preview").hidden = false;
  updateGitHubDraftReleaseControls();
  releaseField("preview-title").focus();
}

async function submitGitHubDraftRelease(revision) {
  const approval = githubDraftReleaseReview;
  if (!approval || !releaseField("grant").checked || !releaseField("risk").checked) throw new Error("Review and approve the exact GitHub draft release first.");
  if (!approval.attempted) {
    const writer = await refreshGitHubDraftReleaseWriter();
    if (!writer || githubDraftReleaseReview !== approval || composerRevision !== revision || !isGitHubDraftReleaseMode()) {
      throw new Error("GitHub access or the draft release changed. Review it again before approving.");
    }
  }
  const { action, requestId } = approval;
  approval.attempted = true;
  updateGitHubDraftReleaseControls();
  try {
    const { taskId } = await post("/api/tasks", { mode: "external-action", runner: "local", grant: true, action, requestId });
    if (!matches(taskIdPattern, taskId)) throw new Error("The Mac did not return a valid draft release task. Retry this approval to recover it.");
    if (githubDraftReleaseReview !== approval) return;
    clearGitHubDraftReleaseReview();
    location.assign(taskLink(taskId));
  } catch (error) {
    if (githubDraftReleaseReview === approval && [400, 403, 404, 409, 410, 422].includes(error.status)) clearGitHubDraftReleaseReview();
    throw error;
  }
}

for (const field of releaseFormFields) releaseField(field).addEventListener(["prerelease", "risk"].includes(field) ? "change" : "input", () => {
  clearGitHubDraftReleaseReview();
  setText("composer-error", "");
});
releaseField("review").addEventListener("click", async () => {
  const writer = githubDraftReleaseWriter;
  if (!writer || !releaseField("risk").checked || githubDraftReleaseReviewBusy || githubDraftReleaseReview?.attempted) return;
  githubDraftReleaseReviewBusy = true;
  clearGitHubDraftReleaseReview();
  const revision = githubDraftReleaseRevision;
  setText("composer-error", "");
  try { await reviewGitHubDraftRelease(revision, writer); } catch (error) {
    if (isGitHubDraftReleaseMode() && revision === githubDraftReleaseRevision) setText("composer-error", error.message);
  } finally {
    githubDraftReleaseReviewBusy = false;
    updateGitHubDraftReleaseControls();
  }
});

byId("task-mode").addEventListener("change", () => {
  githubDraftReleaseStatusRequest++;
  githubDraftReleaseWriter = undefined;
  releaseField("risk").checked = false;
  clearGitHubDraftReleaseReview();
  if (!isGitHubDraftReleaseMode()) return;
  setText("composer-error", "");
  setText("github-draft-release-status", "Checking GitHub draft release access…");
  setMetadata("github-draft-release-destination", []);
  void refreshGitHubDraftReleaseWriter();
});

const githubRepositoryDescriptionMode = "github-repository-description";
const githubRepositoryDescriptionOperation = "github.updateRepositoryDescription";
const descriptionReviewFields = ["operation", ...githubAppRepoFields, "actor", "previousDescription", "description", "acceptConcurrentEdit"];
const descriptionField = name => byId(`github-repository-description-${name}`);
const isGitHubRepositoryDescriptionMode = () => byId("task-mode").value === githubRepositoryDescriptionMode;
let githubRepositoryDescriptionWriter;
let githubRepositoryDescriptionReview;
let githubRepositoryDescriptionRevision = 0;
let githubRepositoryDescriptionStatusRequest = 0;
let githubRepositoryDescriptionReviewBusy = false;

function validGitHubDescription(value, previous = false) {
  const limit = previous ? 4096 : 1400;
  return typeof value === "string" && value.length <= limit && value.isWellFormed() && new TextEncoder().encode(value).length <= limit &&
    !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value) && (previous || ([...value].length <= 350 && value === value.trim()));
}

function githubRepositoryDescriptionTarget(value) {
  return value?.operation === githubRepositoryDescriptionOperation && githubRepositoryTarget(value) && validGitActor(value.actor) &&
    (value.previousDescription === null || validGitHubDescription(value.previousDescription, true)) && validGitHubDescription(value.description) &&
    (value.previousDescription ?? "") !== value.description && value.acceptConcurrentEdit === true;
}

function dispatchedGitHubRepositoryDescription(task) {
  return matches(taskIdPattern, task?.id) && task.mode === "external-action" && githubRepositoryDescriptionTarget(task.action) &&
    task.state === "blocked" && task.actionDispatched === true && task.grant?.kind === "external-action";
}

function canCheckGitHubRepositoryDescription(task) {
  return dispatchedGitHubRepositoryDescription(task) && task.reason === "action_outcome_unknown" && task.grant.revoked_at === null;
}

function renderGitHubRepositoryDescriptionReceipt(task, target) {
  const { action, result } = task;
  if (!githubRepositoryDescriptionTarget(action)) return;
  const receipt = result?.receipt;
  const url = `https://github.com/${action.owner}/${action.repo}`;
  const observed = receipt?.observed === true && !Object.hasOwn(receipt, "actor");
  const recorded = receipt?.observed === undefined && sameGitHubAppActor(receipt?.actor, action.actor);
  const verified = task.state === "completed" && result?.verified === true && receipt?.provider === "github" &&
    (observed || recorded) && githubAppRepoFields.every(field => receipt[field] === action[field]) &&
    receipt.operation === action.operation && receipt.url === url && receipt.description === action.description;
  const unconfirmed = dispatchedGitHubRepositoryDescription(task) &&
    ["action_outcome_unknown", "grant_revoked", "github_description_unconfirmed"].includes(task.reason);
  if (!verified && !unconfirmed) return;
  const link = appendLink(target, verified ? (observed ? "Open the observed GitHub repository" : "Open the verified GitHub repository") :
    "Check the approved repository on GitHub", url);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  target.hidden = false;
}

const githubCheckDescription = byId("github-check-description");
githubCheckDescription.addEventListener("click", protectedHandler(githubCheckDescription, async () => {
  if (!canCheckGitHubRepositoryDescription(selected)) return;
  let status;
  try { ({ status } = await post(taskEndpoint(selected.id) + "/check-description")); } finally { await refresh(); }
  if (status === "observed") {
    byId("task-title").focus();
    return "GitHub shows the approved repository description. The original update acknowledgment is unavailable.";
  }
  if (status === "conflict") return "GitHub shows a different description. Inspect the repository before releasing this reservation.";
  if (status === "unknown") return "GitHub has not confirmed the approved repository description.";
  throw new Error("The Mac did not return a description check result.");
}, "task-error", "task-message"));

const githubDescriptionAcknowledgment = byId("github-description-acknowledgment");
const githubDescriptionConsent = byId("github-description-unconfirmed-consent");
const githubAcknowledgeDescription = byId("github-acknowledge-description");
let githubDescriptionAcknowledgmentKey;
let githubDescriptionAcknowledgmentBusy = false;

function githubDescriptionAcknowledgmentTarget(task) {
  return dispatchedGitHubRepositoryDescription(task) && task.source === "direct" && task.runner === "local" &&
    ["action_outcome_unknown", "grant_revoked"].includes(task.reason)
    ? JSON.stringify([task.id, task.reason, task.action, task.grant.revoked_at]) : null;
}

function renderGitHubDescriptionAcknowledgment(task) {
  const key = githubDescriptionAcknowledgmentTarget(task);
  if (key !== githubDescriptionAcknowledgmentKey) {
    githubDescriptionAcknowledgmentKey = key;
    githubDescriptionAcknowledgment.open = false;
    githubDescriptionConsent.checked = false;
  }
  githubDescriptionAcknowledgment.hidden = !key;
  githubDescriptionConsent.disabled = !key || githubDescriptionAcknowledgmentBusy;
  githubAcknowledgeDescription.disabled = githubDescriptionConsent.disabled || !githubDescriptionConsent.checked;
}

githubDescriptionConsent.addEventListener("change", () => renderGitHubDescriptionAcknowledgment(selected));
githubAcknowledgeDescription.addEventListener("click", async () => {
  const task = selected;
  const key = githubDescriptionAcknowledgmentTarget(task);
  if (!key || key !== githubDescriptionAcknowledgmentKey || !githubDescriptionAcknowledgment.open || !githubDescriptionConsent.checked ||
      githubDescriptionAcknowledgmentBusy) return;
  githubDescriptionAcknowledgmentBusy = true;
  githubDescriptionConsent.checked = false;
  setText("task-error", "");
  setText("task-message", "");
  renderGitHubDescriptionAcknowledgment(task);
  try {
    await post(taskEndpoint(task.id) + "/acknowledge-description", { acceptUnconfirmed: true });
    if (selected?.id === task.id) {
      setText("task-message", "The earlier update stays unconfirmed. You can start a fresh description review.");
      byId("task-title").focus();
    }
  } catch (error) {
    if (selected?.id === task.id) setText("task-error", error.message);
  } finally {
    await refresh();
    githubDescriptionAcknowledgmentBusy = false;
    renderGitHubDescriptionAcknowledgment(selected);
  }
});

function updateGitHubRepositoryDescriptionControls() {
  const approval = githubRepositoryDescriptionReview;
  const disabled = !githubRepositoryDescriptionWriter || !!approval?.attempted;
  descriptionField("text").disabled = disabled || descriptionField("clear").checked;
  descriptionField("clear").disabled = disabled;
  descriptionField("risk").disabled = disabled;
  descriptionField("review").disabled = disabled || !descriptionField("risk").checked || githubRepositoryDescriptionReviewBusy;
  descriptionField("grant").disabled = !approval;
  updateComposerSubmit();
}

function clearGitHubRepositoryDescriptionReview() {
  githubRepositoryDescriptionRevision++;
  githubRepositoryDescriptionReview = undefined;
  descriptionField("preview").hidden = true;
  descriptionField("grant").checked = false;
  setMetadata("github-repository-description-details", []);
  for (const field of ["previous", "next"]) {
    descriptionField(`${field}-empty`).hidden = true;
    setText(`github-repository-description-${field}`, "");
  }
  updateGitHubRepositoryDescriptionControls();
}

async function refreshGitHubRepositoryDescriptionWriter() {
  const request = ++githubRepositoryDescriptionStatusRequest;
  let next;
  let failed = false;
  try {
    const { githubDescription } = await call("/api/external-actions");
    if (githubDescription?.status === "connected" && githubRepositoryTarget(githubDescription) && validGitActor(githubDescription.actor)) next = githubDescription;
  } catch { failed = true; }
  if (!isGitHubRepositoryDescriptionMode() || request !== githubRepositoryDescriptionStatusRequest) return null;
  const previous = githubRepositoryDescriptionWriter;
  githubRepositoryDescriptionWriter = next;
  if (previous && !sameGitHubAppRepository(previous, next) && !githubRepositoryDescriptionReview?.attempted) clearGitHubRepositoryDescriptionReview();
  setText("github-repository-description-status", failed ? "GitHub repository description access could not be checked." : next ? "" :
    "Link the repository description App with npm run github:app -- --repository-description connect.");
  setMetadata("github-repository-description-destination", next ? githubAppRepositoryMetadata(next) : []);
  updateGitHubRepositoryDescriptionControls();
  return next;
}

async function reviewGitHubRepositoryDescription(revision, writer) {
  const clear = descriptionField("clear").checked;
  const description = clear ? "" : descriptionField("text").value;
  if (!validGitHubDescription(description) || (!description && !clear)) throw new Error("Enter one line of up to 350 characters, or choose Clear the repository description.");
  const { action, review } = await post("/api/github/repository-description-review", { description, acceptConcurrentEdit: true });
  if (!isGitHubRepositoryDescriptionMode() || revision !== githubRepositoryDescriptionRevision) return;
  if (!githubRepositoryDescriptionTarget(review) || !sameGitHubAppRepository(review, writer) || review.description !== description ||
      action?.operation !== githubRepositoryDescriptionOperation || Object.keys(action).length !== 3 ||
      !matches(/^[a-f0-9]{48}$/, action.approvalId) || !matches(gitReviewHash, action.reviewSha256)) {
    throw new Error("The Mac did not return the exact GitHub repository description for review.");
  }
  const digest = await githubAppReviewDigest(review, descriptionReviewFields);
  if (!isGitHubRepositoryDescriptionMode() || revision !== githubRepositoryDescriptionRevision) return;
  if (digest !== action.reviewSha256) throw new Error("The displayed repository description does not match its review hash.");
  githubRepositoryDescriptionReview = { action, requestId: crypto.randomUUID(), attempted: false };
  setMetadata("github-repository-description-details", githubAppRepositoryMetadata(review));
  for (const [field, value] of [["previous", review.previousDescription], ["next", description]]) {
    setText(`github-repository-description-${field}`, value);
    descriptionField(`${field}-empty`).hidden = !!value;
  }
  descriptionField("preview").hidden = false;
  updateGitHubRepositoryDescriptionControls();
  descriptionField("preview-title").focus();
}

async function submitGitHubRepositoryDescription(revision) {
  const approval = githubRepositoryDescriptionReview;
  if (!approval || !descriptionField("grant").checked || !descriptionField("risk").checked) {
    throw new Error("Review and approve the exact GitHub repository description first.");
  }
  if (!approval.attempted) {
    const writer = await refreshGitHubRepositoryDescriptionWriter();
    if (!writer || githubRepositoryDescriptionReview !== approval || composerRevision !== revision || !isGitHubRepositoryDescriptionMode()) {
      throw new Error("GitHub access or the description changed. Review it again before approving.");
    }
  }
  const { action, requestId } = approval;
  approval.attempted = true;
  updateGitHubRepositoryDescriptionControls();
  try {
    const { taskId } = await post("/api/tasks", { mode: "external-action", runner: "local", grant: true, action, requestId });
    if (!matches(taskIdPattern, taskId)) throw new Error("The Mac did not return a valid description task. Retry this approval to recover it.");
    if (githubRepositoryDescriptionReview !== approval) return;
    clearGitHubRepositoryDescriptionReview();
    location.assign(taskLink(taskId));
  } catch (error) {
    if (githubRepositoryDescriptionReview === approval && [400, 403, 404, 409, 410, 422].includes(error.status)) clearGitHubRepositoryDescriptionReview();
    throw error;
  }
}

for (const [field, event] of [["text", "input"], ["clear", "change"], ["risk", "change"]]) descriptionField(field).addEventListener(event, () => {
  clearGitHubRepositoryDescriptionReview();
  setText("composer-error", "");
});
descriptionField("review").addEventListener("click", async () => {
  const writer = githubRepositoryDescriptionWriter;
  if (!writer || !descriptionField("risk").checked || githubRepositoryDescriptionReviewBusy || githubRepositoryDescriptionReview?.attempted) return;
  githubRepositoryDescriptionReviewBusy = true;
  clearGitHubRepositoryDescriptionReview();
  const revision = githubRepositoryDescriptionRevision;
  setText("composer-error", "");
  try { await reviewGitHubRepositoryDescription(revision, writer); } catch (error) {
    if (isGitHubRepositoryDescriptionMode() && revision === githubRepositoryDescriptionRevision) setText("composer-error", error.message);
  } finally {
    githubRepositoryDescriptionReviewBusy = false;
    updateGitHubRepositoryDescriptionControls();
  }
});
byId("task-mode").addEventListener("change", () => {
  githubRepositoryDescriptionStatusRequest++;
  githubRepositoryDescriptionWriter = undefined;
  descriptionField("clear").checked = false;
  descriptionField("risk").checked = false;
  clearGitHubRepositoryDescriptionReview();
  if (!isGitHubRepositoryDescriptionMode()) return;
  setText("composer-error", "");
  setText("github-repository-description-status", "Checking GitHub repository description access…");
  setMetadata("github-repository-description-destination", []);
  void refreshGitHubRepositoryDescriptionWriter();
});
byId("refresh").addEventListener("click", () => {
  if (isGitHubRepositoryDescriptionMode()) void refreshGitHubRepositoryDescriptionWriter();
});

const driveShareMode = "drive-file-share";
const driveShareOperation = "drive.file.shareReader";
const driveShareAudience = "address-user-or-group";
const driveShareReviewFields = ["operation", "actor", "fileId", "parentId", "name", "contentSha256", "bytes", "recipientEmail", "recipientAudience", "role", "acceptSharingRisks"];
const driveShareBindingFields = ["bindingId", "actor", "fileId", "parentId", "fileName"];
const driveShareReceiptFields = ["operation", "fileId", "parentId", "recipientEmail", "role", "contentSha256", "bytes"];
const driveShareField = suffix => byId(`drive-file-share-${suffix}`);
const isDriveShareMode = () => byId("task-mode").value === driveShareMode;
const driveShareFileUrl = fileId => `https://drive.google.com/file/d/${fileId}/view`;
let driveShareWriter;
let driveShareReview;
let driveShareRevision = 0;
let driveShareStatusRequest = 0;
let driveShareReviewBusy = false;

function validDriveShareEmail(value) {
  if (typeof value !== "string" || value.length > 254 || value !== value.toLowerCase()) return false;
  const [local, domain, extra] = value.split("@");
  if (extra !== undefined || !domain || local.length > 64 || !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local)) return false;
  const labels = domain.split(".");
  return labels.length > 1 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function driveShareTarget(value) {
  return value?.operation === driveShareOperation && driveTextFile(value, value.name) && matches(driveTextHash, value.contentSha256) &&
    Number.isSafeInteger(value.bytes) && value.bytes >= 0 && value.bytes <= driveTextMaxBytes && validDriveShareEmail(value.recipientEmail) &&
    value.recipientEmail !== value.actor && value.recipientAudience === driveShareAudience && value.role === "reader" && value.acceptSharingRisks === true;
}

function driveShareTargetMetadata({ actor, fileId, parentId }, name) {
  return [["Google account", actor], ["Drive file", name], ["File ID", fileId], ["Parent folder ID", parentId]];
}

function driveShareReviewMetadata(value) {
  return [...driveShareTargetMetadata(value, value.name), ["Reviewed text SHA-256", value.contentSha256], ["Reviewed text size", `${value.bytes} UTF-8 bytes`],
    ["Viewer address", value.recipientEmail], ["Access", "Viewer"], ["Address may resolve to", "A Google user or group"]];
}

function verifiedDriveShareReceipt(task) {
  const { action, result } = task;
  const receipt = result?.receipt;
  return task.state === "completed" && result?.verified === true && receipt?.provider === "drive" &&
    driveShareReceiptFields.every(field => receipt[field] === action[field]) && ["user", "group"].includes(receipt.recipientType) &&
    matches(/^[A-Za-z0-9_-]{1,255}$/, receipt.permissionId) && receipt.permissionId !== "anyoneWithLink" ? receipt : null;
}

function renderDriveShareReceipt(task, target) {
  const { action } = task;
  const verified = verifiedDriveShareReceipt(task);
  const uncertain = task.state === "blocked" && (task.reason === "drive_share_unconfirmed" || (task.actionDispatched === true &&
    ["action_outcome_unknown", "grant_revoked", "provider_approval_expired"].includes(task.reason)));
  if (!verified && !uncertain) return;
  if (verified) target.append(document.createTextNode(`Viewer access verified for Google ${verified.recipientType} · `));
  const link = appendLink(target, verified ? "Open the verified shared Drive file" : "Check the approved Drive file", driveShareFileUrl(action.fileId));
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  target.hidden = false;
}

const driveCheckShare = element("button", "Check Drive viewer access", "text-button");
driveCheckShare.id = "drive-check-share";
driveCheckShare.type = "button";
driveCheckShare.hidden = true;
byId("github-check-description").after(driveCheckShare);

const driveShareAcknowledgment = element("details", undefined, "scope-box");
driveShareAcknowledgment.id = "drive-share-acknowledgment";
driveShareAcknowledgment.hidden = true;
const driveShareReleaseNote = element("p", "Check Manage access on the approved file in Google Drive first. The earlier share could still take effect. Releasing this reservation keeps it unconfirmed. Any new share needs a fresh review.", "muted");
driveShareReleaseNote.id = "drive-share-release-note";
const driveShareReleaseConsent = element("input");
driveShareReleaseConsent.id = "drive-share-unconfirmed-consent";
driveShareReleaseConsent.type = "checkbox";
driveShareReleaseConsent.setAttribute("aria-describedby", driveShareReleaseNote.id);
const driveShareReleaseLabel = element("label", undefined, "choice");
driveShareReleaseLabel.append(driveShareReleaseConsent, " I checked Drive Manage access and accept that the earlier share is unconfirmed");
const driveAcknowledgeShare = element("button", "Release for a new share review", "text-button");
driveAcknowledgeShare.id = "drive-acknowledge-share";
driveAcknowledgeShare.type = "button";
driveAcknowledgeShare.disabled = true;
driveShareAcknowledgment.append(element("summary", "Release this file for a new share review"), driveShareReleaseNote, driveShareReleaseLabel, driveAcknowledgeShare);
byId("github-description-acknowledgment").after(driveShareAcknowledgment);

let driveShareRecoveryBusy = false;
let driveShareReleaseKey;

function driveShareTaskTarget(task) {
  return matches(taskIdPattern, task?.id) && task.source === "direct" && task.mode === "external-action" && task.runner === "local" &&
    task.grant?.kind === "external-action" && driveShareTarget(task.action)
    ? JSON.stringify([task.id, ...driveShareReviewFields.map(field => task.action[field])]) : null;
}

function canCheckDriveShare(task, target = driveShareTaskTarget(task)) {
  return !!target && task.state === "blocked" && task.actionDispatched === true && task.reason === "action_outcome_unknown" && task.grant.revoked_at === null;
}

function driveShareReleaseTarget(task, target = driveShareTaskTarget(task)) {
  if (!target || task.shareReviewPending !== true || task.state !== "blocked" || task.actionDispatched !== true) return null;
  const { reason, grant } = task;
  return canCheckDriveShare(task, target) || (reason === "grant_revoked" && Number.isFinite(grant.revoked_at))
    ? JSON.stringify([target, reason, grant.revoked_at]) : null;
}

function renderDriveShareRecovery(task) {
  const target = driveShareTaskTarget(task);
  const key = driveShareReleaseTarget(task, target);
  if (key !== driveShareReleaseKey) {
    driveShareReleaseKey = key;
    driveShareAcknowledgment.open = false;
    driveShareReleaseConsent.checked = false;
  }
  driveCheckShare.hidden = !canCheckDriveShare(task, target);
  driveCheckShare.disabled = driveShareRecoveryBusy;
  driveShareAcknowledgment.hidden = !key;
  driveShareReleaseConsent.disabled = !key || driveShareRecoveryBusy;
  driveAcknowledgeShare.disabled = driveShareReleaseConsent.disabled || !driveShareReleaseConsent.checked;
}

async function recoverDriveShare(task, release) {
  const target = driveShareTaskTarget(task);
  const key = driveShareReleaseTarget(task, target);
  if (driveShareRecoveryBusy || (release ? !key || key !== driveShareReleaseKey || !driveShareAcknowledgment.open ||
      !driveShareReleaseConsent.checked : !canCheckDriveShare(task, target))) return;
  driveShareRecoveryBusy = true;
  driveShareReleaseConsent.checked = false;
  renderDriveShareRecovery(task);
  setText("task-error", "");
  setText("task-message", "");
  try {
    let reply;
    let refreshed;
    try {
      const path = release ? "/acknowledge-drive-share" : "/check-drive-share";
      reply = await post(taskEndpoint(task.id) + path, release ? { acceptUnconfirmed: true } : {});
    } finally {
      // Let any earlier poll settle, then fetch the task after the action's response.
      if (dashboardRefresh) await dashboardRefresh;
      refreshed = await refresh();
    }
    if (driveShareTaskTarget(refreshed) !== target || driveShareTaskTarget(selected) !== target) return;
    if (release && reply.changed === true && refreshed.reason === "drive_share_unconfirmed" && refreshed.shareReviewPending !== true) {
      setText("task-message", "The earlier share stays unconfirmed. You can start a fresh share review.");
      byId("task-title").focus();
    } else if (!release && reply.status === "verified" && verifiedDriveShareReceipt(refreshed)) {
      setText("task-message", "Google Drive currently shows Viewer access for the approved address.");
      byId("task-title").focus();
    } else if (!release && reply.status === "unconfirmed" && canCheckDriveShare(refreshed, target)) {
      setText("task-message", "Google Drive did not confirm the approved Viewer access. Check Manage access on the approved file.");
    } else {
      throw new Error("Check the task’s current status before taking another step.");
    }
  } catch (error) {
    if (driveShareTaskTarget(selected) === target) setText("task-error", error.message);
  } finally {
    driveShareRecoveryBusy = false;
    renderDriveShareRecovery(selected);
  }
}

driveCheckShare.addEventListener("click", () => { void recoverDriveShare(selected, false); });
driveShareReleaseConsent.addEventListener("change", () => renderDriveShareRecovery(selected));
driveAcknowledgeShare.addEventListener("click", () => { void recoverDriveShare(selected, true); });

function updateDriveShareControls() {
  const approval = driveShareReview;
  const disabled = !driveShareWriter || !!approval?.attempted;
  driveShareField("recipient").disabled = disabled;
  driveShareField("risk").disabled = disabled;
  driveShareField("review").disabled = disabled || !driveShareField("risk").checked || driveShareReviewBusy;
  driveShareField("grant").disabled = !approval;
  updateComposerSubmit();
}

function clearDriveShareReview() {
  driveShareRevision++;
  driveShareReview = undefined;
  driveShareField("preview").hidden = true;
  driveShareField("grant").checked = false;
  driveShareField("preview-link").removeAttribute("href");
  setMetadata("drive-file-share-details", []);
  updateDriveShareControls();
}

async function refreshDriveShareWriter() {
  const request = ++driveShareStatusRequest;
  let next;
  let failed = false;
  try {
    const { driveShare } = await call("/api/external-actions");
    if (driveShare?.status === "connected" && matches(/^[a-f0-9]{48}$/, driveShare.bindingId) && driveTextFile(driveShare, driveShare.fileName)) next = driveShare;
  } catch { failed = true; }
  if (!isDriveShareMode() || request !== driveShareStatusRequest) return null;
  const previous = driveShareWriter;
  driveShareWriter = next;
  if (previous && driveShareBindingFields.some(field => previous[field] !== next?.[field]) && !driveShareReview?.attempted) clearDriveShareReview();
  setText("drive-file-share-status", failed ? "Drive viewer sharing access could not be checked." : next ? "" :
    "Link one Drive text file with node scripts/drive-write-account.mjs --text login.");
  setMetadata("drive-file-share-destination", next ? driveShareTargetMetadata(next, next.fileName) : []);
  updateDriveShareControls();
  return next;
}

async function reviewDriveShare(revision, writer) {
  const recipientEmail = driveShareField("recipient").value.toLowerCase();
  if (!validDriveShareEmail(recipientEmail)) throw new Error("Enter a single email address for the viewer.");
  if (recipientEmail === writer.actor) throw new Error("Choose a viewer address different from the Drive owner’s address.");
  const { bindingId, fileId } = writer;
  const { action, review } = await post("/api/drive/file-share-review", { bindingId, fileId, recipientEmail, recipientAudience: driveShareAudience,
    role: "reader", acceptSharingRisks: true, review: true });
  if (!isDriveShareMode() || revision !== driveShareRevision) return;
  if (!driveShareTarget(review) || ["actor", "fileId", "parentId"].some(field => review[field] !== writer[field]) ||
      review.name !== writer.fileName || review.recipientEmail !== recipientEmail || action?.operation !== driveShareOperation || Object.keys(action).length !== 3 ||
      !matches(/^[a-f0-9]{48}$/, action.approvalId) || !matches(driveTextHash, action.reviewSha256)) {
    throw new Error("The Mac did not return the exact Drive file and recipient for review.");
  }
  const canonical = Object.fromEntries(driveShareReviewFields.map(field => [field, review[field]]));
  const digest = await driveTextDigest(new TextEncoder().encode(JSON.stringify(canonical)));
  if (!isDriveShareMode() || revision !== driveShareRevision) return;
  if (digest !== action.reviewSha256) throw new Error("The displayed Drive sharing review does not match its review hash.");
  driveShareReview = { action, requestId: crypto.randomUUID(), attempted: false };
  setMetadata("drive-file-share-details", driveShareReviewMetadata(review));
  driveShareField("preview-link").href = driveShareFileUrl(fileId);
  driveShareField("preview").hidden = false;
  updateDriveShareControls();
  driveShareField("preview-title").focus();
}

async function submitDriveShare(revision) {
  const approval = driveShareReview;
  if (!approval || !driveShareField("grant").checked || !driveShareField("risk").checked) throw new Error("Review and approve the exact Drive file and viewer first.");
  if (!approval.attempted) {
    const writer = await refreshDriveShareWriter();
    if (!writer || driveShareReview !== approval || composerRevision !== revision || !isDriveShareMode()) {
      throw new Error("Drive access or the proposed viewer changed. Review it again before approving.");
    }
  }
  const { action, requestId } = approval;
  approval.attempted = true;
  updateDriveShareControls();
  try {
    const { taskId } = await post("/api/tasks", { mode: "external-action", runner: "local", grant: true, action, requestId });
    if (!matches(taskIdPattern, taskId)) throw new Error("The Mac did not return a valid Drive sharing task. Retry this approval to recover it.");
    if (driveShareReview !== approval) return;
    clearDriveShareReview();
    location.assign(taskLink(taskId));
  } catch (error) {
    if (driveShareReview === approval && [400, 403, 404, 409, 410, 422].includes(error.status)) clearDriveShareReview();
    throw error;
  }
}

for (const [field, event] of [["recipient", "input"], ["risk", "change"]]) driveShareField(field).addEventListener(event, () => {
  clearDriveShareReview();
  setText("composer-error", "");
});
driveShareField("review").addEventListener("click", async () => {
  const writer = driveShareWriter;
  if (!writer || !driveShareField("risk").checked || driveShareReviewBusy || driveShareReview?.attempted) return;
  driveShareReviewBusy = true;
  clearDriveShareReview();
  const revision = driveShareRevision;
  setText("composer-error", "");
  try { await reviewDriveShare(revision, writer); } catch (error) {
    if (isDriveShareMode() && revision === driveShareRevision) setText("composer-error", error.message);
  } finally {
    driveShareReviewBusy = false;
    updateDriveShareControls();
  }
});
byId("task-mode").addEventListener("change", () => {
  driveShareStatusRequest++;
  driveShareWriter = undefined;
  driveShareField("risk").checked = false;
  clearDriveShareReview();
  if (!isDriveShareMode()) return;
  setText("composer-error", "");
  setText("drive-file-share-status", "Checking Drive viewer sharing access…");
  setMetadata("drive-file-share-destination", []);
  void refreshDriveShareWriter();
});
byId("refresh").addEventListener("click", () => {
  if (isDriveShareMode()) void refreshDriveShareWriter();
});

function hideGoogleMcpEvidence() {
  googleMcpViewGeneration++;
  if (gmailMcpReplyDraft?.taskId) clearGmailMcpReply(true);
  invalidateGoogleMcpTask();
  invalidateMcpMorningBrief();
}

function revalidateGoogleMcpEvidence() {
  void refresh();
  refreshMcpMorningBrief();
  refreshGmailMcpReply();
}

// Automatic command understanding, the confirmation card, and the "Hey Baby" hooks.
// Auto-run only fills and submits the same validated requests as the manual forms.
const commandKindLabels = {
  chat: "Chat", file: "Private file", reminder: "Reminder", research: "Public research", "calendar-read": "Calendar", "app-read": "App read",
  "slack-post": "Slack post", "slack-reply": "Slack reply", "slack-dm": "Slack direct message", "gmail-send": "Email",
  "calendar-create": "Calendar event", "drive-folder": "Drive folder", "drive-text-upload": "Drive file", "folder-read": "Files on this Mac", "gcp-read": "Google Cloud", unknown: "Not sure",
};
const commandFieldLabels = {
  prompt: "Request", name: "File", content: "Content", title: "Title", at: "When", urls: "Pages", timeMin: "From", timeMax: "Until",
  service: "App", query: "Looking for", channel: "Channel", text: "Message", threadLink: "Thread", to: "To", subject: "Subject", body: "Body",
  start: "Starts", end: "Ends", what: "Listing", project: "Project", path: "Folder",
};
const commandTimeFields = new Set(["at", "timeMin", "timeMax", "start", "end"]);
const localSourceKinds = new Set(["folder-read", "gcp-read"]);
const standingReadKinds = new Set([...localSourceKinds, "app-read", "calendar-read"]);
let pendingCommand;
let commandRequest = 0;

function localDateTime(value, seconds = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = number => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}${seconds ? ":00" : ""}`;
}

async function loadCommandSettings() {
  try {
    const settings = await freshGet("/api/commands/settings");
    byId("business-understanding").checked = settings.businessUnderstanding !== false;
  } catch { /* The box keeps its last value; the server enforces the saved setting. */ }
}

function chooseTaskMode(mode) {
  const select = byId("task-mode");
  if (select.value === mode) return;
  select.value = mode;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function setComposerField(id, value) {
  const field = byId(id);
  field.value = value ?? "";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

function checkGrant(id) {
  const box = byId(id);
  if (!box.disabled) box.checked = true;
}

async function startStandingRead(intent, text, turn) {
  const { taskId } = await post("/api/commands/standing-read", { kind: intent.kind, fields: intent.fields ?? {}, prompt: text, requestId: turn });
  if (!taskId) return false;
  thread.link(turn, taskId);
  void followTasks();
  return true;
}

// Fills the existing typed form for an understood command and returns the task mode used.
async function fillCommand(intent, text) {
  const fields = intent.fields ?? {};
  switch (intent.kind) {
    case "chat": {
      const runner = byId("runner").value;
      byId("task-mode").value = "chat";
      showSelection();
      if (runner !== "local") byId("runner").value = runner;
      showSelection();
      setComposerField("prompt", fields.prompt ?? text);
      return "chat";
    }
    case "file":
      chooseTaskMode("workspace");
      setComposerField("runner", "local");
      setComposerField("workspace-path", "");
      setComposerField("file-path", fields.name);
      setComposerField("file-content", fields.content);
      setComposerField("file-check", fields.check ?? "text");
      setComposerField("prompt", text);
      checkGrant("workspace-grant");
      return "workspace";
    case "research":
      chooseTaskMode("research");
      setComposerField("prompt", fields.prompt ?? text);
      setComposerField("research-urls", (fields.urls ?? []).join("\n"));
      checkGrant("research-grant");
      return "research";
    case "calendar-read":
      chooseTaskMode("calendar");
      setComposerField("prompt", text);
      setComposerField("calendar-start", localDateTime(fields.timeMin));
      setComposerField("calendar-end", localDateTime(fields.timeMax));
      await refreshCalendarStatus();
      byId("calendar-grant").checked = false;
      return "calendar";
    case "app-read": {
      chooseTaskMode("connection");
      setComposerField("prompt", text);
      await refreshConnections();
      const rows = connectionRows.filter(entry => entry.id === fields.service && entry.state === "connected" && readableServices.has(entry.id));
      if (!rows.length) throw new Error(`Link ${fields.service} in Connections before asking your agent to read it.`);
      if (rows.length > 1) {
        setComposerField("connection-service", "");
        return "connection";
      }
      const [row] = rows;
      setComposerField("connection-service", connectionOption(row));
      if (row.requiresQuery) setComposerField("connection-query", (fields.query ?? "").slice(0, 80));
      if (row.requiresRange) {
        setComposerField("connection-start", localDateTime(Date.now() - 7 * 86_400_000));
        setComposerField("connection-end", localDateTime(Date.now()));
      }
      byId("connection-grant").checked = false;
      return "connection";
    }
    case "reminder":
    case "calendar-create": {
      chooseTaskMode("calendar-create");
      const start = fields.start ?? fields.at;
      const end = fields.end ?? (start ? new Date(Date.parse(start) + 15 * 60_000).toISOString() : undefined);
      setComposerField("prompt", text);
      setComposerField("calendar-create-title", fields.title);
      if (start) setComposerField("calendar-create-start", localDateTime(start, true));
      if (end) setComposerField("calendar-create-end", localDateTime(end, true));
      if (intent.kind === "reminder") setComposerField("calendar-create-reminder", "popup");
      return "calendar-create";
    }
    case "gmail-send":
      chooseTaskMode("gmail-action");
      setComposerField("prompt", text);
      setComposerField("gmail-to", (fields.to ?? []).join(", "));
      setComposerField("gmail-subject", fields.subject);
      setComposerField("gmail-body", fields.body);
      return "gmail-action";
    case "slack-post":
    case "slack-reply":
    case "slack-dm":
      chooseTaskMode("external-action");
      setComposerField("prompt", text);
      setComposerField("slack-operation", { "slack-post": "slack.post", "slack-reply": "slack.reply", "slack-dm": "slack.dm" }[intent.kind]);
      if (fields.threadLink) setComposerField("slack-thread", fields.threadLink);
      setComposerField("slack-reply", fields.text);
      return "external-action";
    case "drive-folder":
      chooseTaskMode("drive-folder");
      setComposerField("prompt", text);
      setComposerField("drive-folder-name", fields.name);
      return "drive-folder";
    case "drive-text-upload":
      chooseTaskMode(driveTextUploadMode);
      setComposerField("prompt", text);
      return driveTextUploadMode;
    default:
      chooseTaskMode("chat");
      setComposerField("prompt", text);
      return "chat";
  }
}

function placeConfirmCard(fromComposer) {
  const card = byId("command-confirm");
  if (fromComposer) byId("composer").before(card);
  else byId("conversation").after(card);
}

function hideCommandConfirm() {
  pendingCommand = undefined;
  byId("command-confirm").hidden = true;
}

function showCommandConfirm(intent, text, fromComposer) {
  pendingCommand = { intent, text };
  placeConfirmCard(fromComposer);
  setText("command-confirm-kind", commandKindLabels[intent.kind] ?? "Command");
  setText("command-confirm-summary", intent.summary);
  setMetadata("command-confirm-fields", Object.entries(intent.fields ?? {}).filter(([key]) => key !== "check" && key !== "timeZone").map(([key, value]) =>
    [commandFieldLabels[key] ?? key, commandTimeFields.has(key) ? formatDate(value) : Array.isArray(value) ? value.join(", ") : String(value)]));
  const missing = (intent.missing ?? []).map(field => (commandFieldLabels[field] ?? field).toLowerCase());
  const notes = [];
  if (missing.length) notes.push(`Add the ${missing.join(" and ")} before it can run.`);
  if (intent.kind === "reminder") notes.push("On the Mac, reminders are saved as a Google Calendar event with a popup reminder.");
  if (intent.kind === "chat" && byId("runner").value === "business") notes.push("Turn on Business in More options to send chats without this step.");
  if (!intent.safe && intent.kind !== "chat") notes.push("Nothing is sent or changed until you approve the exact details.");
  if (intent.understoodBy === "business") notes.push("Understood with ChatGPT Business.");
  setText("command-confirm-note", notes.join(" "));
  byId("command-confirm").hidden = false;
  byId("command-confirm-summary").focus();
}

async function openPendingCommand(showOptions) {
  const pending = pendingCommand;
  if (!pending) return;
  if (localSourceKinds.has(pending.intent.kind)) {
    if (showOptions) {
      hideCommandConfirm();
      byId("quick-ask-text").focus();
      return;
    }
    if (!await startStandingRead(pending.intent, pending.text, pending.turn)) {
      throw new Error(pending.intent.question || "Choose a precise target and allow that source in Connections first.");
    }
    hideCommandConfirm();
    return;
  }
  hideCommandConfirm();
  thread.step(pending.turn, "Opened for review");
  await fillCommand(pending.intent, pending.text);
  if (showOptions) byId("composer-options").open = true;
  location.hash = "#chat";
  const firstMissing = { to: "gmail-to", subject: "gmail-subject", body: "gmail-body", title: "calendar-create-title", start: "calendar-create-start",
    channel: "slack-thread", threadLink: "slack-thread", text: "slack-reply", name: "file-path", content: "file-content" }[pending.intent.missing?.[0]];
  requestAnimationFrame(() => byId(firstMissing ?? "composer-submit").focus());
}

async function runCommand(text, { source = "typed", utteranceId, heardAt, fromComposer = false } = {}) {
  const request = ++commandRequest;
  const turn = crypto.randomUUID();
  hideCommandConfirm();
  thread.add(turn, text, "Sending to your Mac");
  setText("quick-ask-error", "");
  setText("quick-ask-status", "Understanding…");
  const body = { text, source };
  if (utteranceId) body.utteranceId = utteranceId;
  if (heardAt) body.heardAt = heardAt;
  let result;
  try {
    result = await post("/api/commands/understand", body);
  } catch (error) {
    thread.step(turn, "Not run");
    setText("quick-ask-status", "");
    throw error;
  }
  if (request !== commandRequest) {
    thread.step(turn, "Not run");
    return { status: "error", summary: "A newer command replaced this one." };
  }
  const { intent, duplicateOf } = result;
  if (duplicateOf) {
    const summary = `Already handled on your ${duplicateOf.device === "phone" ? "phone" : "Mac"}.`;
    thread.step(turn, "Already handled");
    setText("quick-ask-status", summary);
    return { status: "duplicate", summary };
  }
  const businessChat = intent.kind === "chat" && byId("runner").value === "business";
  if (intent.safe && intent.kind !== "reminder" && (!businessChat || byId("business-understanding").checked)) {
    setText("quick-ask-status", intent.summary);
    try {
      if (standingReadKinds.has(intent.kind)) {
        if (!await startStandingRead(intent, text, turn)) {
          setText("quick-ask-status", "");
          thread.step(turn, "Check before running");
          showCommandConfirm(intent, text, fromComposer);
          pendingCommand.turn = turn;
          return { status: "confirm", summary: intent.summary };
        }
      } else {
        await fillCommand(intent, text);
        if (businessChat) byId("allow-external").checked = true;
        await submitTask(turn);
      }
      setText("quick-ask-status", "");
      // The thread is on Today: a command sent from the Ask page is shown there, so it is not sent again.
      if (fromComposer) {
        location.hash = "#today";
        currentSection();
        byId("quick-ask-text").focus();
      }
    } catch (error) {
      thread.step(turn, "Not run");
      setText("quick-ask-status", "");
      location.hash = "#chat";
      throw error;
    }
    return { status: "started", summary: intent.summary };
  }
  setText("quick-ask-status", "");
  thread.step(turn, "Check before running");
  showCommandConfirm(intent, text, fromComposer);
  pendingCommand.turn = turn;
  return { status: "confirm", summary: intent.summary };
}

const thread = createThread({ onChange: () => {
  renderThread(byId("conversation"), thread, {
    linkFor: taskLink,
    onStop: async turn => {
      try {
        await post(taskEndpoint(turn.taskId) + "/cancel");
        await followTasks();
      } catch { thread.step(turn.key, "Not stopped. Open the task."); }
    },
  });
}, onFinished: speakFinished("mac") });

// The task list is the one source of progress; a finished or blocked task is then read once.
async function followTasks() {
  if (dashboardRetired) return;
  try {
    const { tasks } = await call("/api/tasks");
    for (const id of thread.update(tasks)) {
      try { thread.result(await freshGet(taskEndpoint(id))); }
      catch { thread.missed(id); }
    }
  } catch { /* The next check reads it again. */ }
}

let chipItems = [];
function paintChips() {
  renderChips(byId("command-chips"), chipItems, {
    empty: !byId("quick-ask-text").value.trim(),
    onChoose: () => {
      location.hash = "#today-suggestions";
      currentSection();
      byId("today-suggestions").querySelector("summary").focus();
    },
  });
}
async function loadChips() {
  try {
    const response = await call("/api/engagement/suggestions");
    chipItems = response.suggestions ?? [];
    // The Mac has no Inbox page: its Inbox is the Suggestions panel on Today.
    drawer.setIndex("Inbox", chipItems.filter(item => typeof item?.title === "string").map(item => ({ title: item.title, href: "#today-suggestions" })));
    paintChips();
  } catch { /* Suggestions are also in their own panel. */ }
}
byId("quick-ask-text").addEventListener("input", paintChips);
byId("first-run-skip").addEventListener("click", () => {
  finishSetup();
  byId("quick-ask-text").focus();
});
byId("first-run-try").addEventListener("click", () => {
  finishSetup();
  byId("quick-ask-text").value = "make a file hello.txt saying hello from Personal Agent";
  paintChips();
  byId("quick-ask-text").focus();
});
byId("first-run-pair").addEventListener("click", () => {
  for (let node = byId("relay-card"); node; node = node.parentElement) if (node.tagName === "DETAILS") node.open = true;
  location.hash = "#relay-card";
  currentSection();
  byId("relay-card").querySelector("summary").focus();
});

const quickAskMenu = open => {
  byId("quick-ask-menu").hidden = !open;
  byId("quick-ask-add").setAttribute("aria-expanded", String(open));
};
byId("quick-ask-add").addEventListener("click", () => quickAskMenu(byId("quick-ask-menu").hidden));
byId("quick-ask-menu").addEventListener("click", () => quickAskMenu(false));
// Attaching uses the full composer's own file input and its review; the typed text goes with it.
// ⌘K goes to the composer and ⌘/ to search from anywhere on the page; Escape closes what is open. A modal dialog
// keeps the keyboard until it is closed, and the locked page has no shortcuts.
byId("quick-ask-text").setAttribute("aria-keyshortcuts", "Meta+K");
byId("quick-ask-text").title = "Ask your agent (⌘K)";
byId("drawer-search").setAttribute("aria-keyshortcuts", "Meta+/");
byId("drawer-search").title = "Search (⌘/)";
document.addEventListener("keydown", event => {
  if (byId("dashboard-layout").hidden) return;
  if (event.key === "Escape" && !byId("quick-ask-menu").hidden) {
    quickAskMenu(false);
    byId("quick-ask-add").focus();
    return;
  }
  if (!event.metaKey || event.shiftKey || event.altKey || event.ctrlKey) return;
  const key = event.key.toLowerCase();
  if (key !== "k" && key !== "/") return;
  if (document.querySelector("dialog[open]:modal")) return;
  event.preventDefault();
  if (key === "/") return drawer.search();
  drawer.close();
  location.hash = "#today";
  currentSection();
  byId("quick-ask-text").focus();
});

byId("quick-ask-attach").addEventListener("click", () => {
  const text = byId("quick-ask-text").value.trim();
  chooseTaskMode("chat");
  if (text) setComposerField("prompt", text);
  location.hash = "#chat";
  currentSection();
  byId("attachments").click();
});

byId("business-understanding").addEventListener("change", async event => {
  const value = event.target.checked;
  try {
    const saved = await post("/api/commands/settings", { businessUnderstanding: value });
    event.target.checked = saved.businessUnderstanding;
  } catch (error) {
    event.target.checked = !value;
    setText("composer-error", error.message);
  }
});
byId("quick-ask").addEventListener("submit", protectedHandler(byId("quick-ask"), async () => {
  const field = byId("quick-ask-text");
  const outcome = await runCommand(field.value.trim());
  if (outcome.status !== "confirm") field.value = "";
  paintChips();
}, "quick-ask-error"));
byId("quick-ask-text").addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    byId("quick-ask").requestSubmit();
  }
});
byId("command-confirm-run").addEventListener("click", () => { void openPendingCommand(false).catch(error => setText("quick-ask-error", error.message)); });
byId("command-confirm-edit").addEventListener("click", () => { void openPendingCommand(true).catch(error => setText("quick-ask-error", error.message)); });
byId("command-confirm-cancel").addEventListener("click", () => {
  thread.step(pendingCommand?.turn, "Cancelled. Nothing was run.");
  hideCommandConfirm();
  setText("quick-ask-status", "Cancelled. Nothing was run.");
});

const wakeLabels = { listening: "Listening for “Hey Baby”", heard: "Listening…", working: "Working on it…" };
window.personalAgentWake = state => {
  const indicator = byId("wake-indicator");
  indicator.hidden = !Object.hasOwn(wakeLabels, state);
  indicator.dataset.state = indicator.hidden ? "off" : state;
  if (!indicator.hidden) setText("wake-text", wakeLabels[state]);
};
window.personalAgentVoice = async (text, meta = {}) => {
  if (dashboardRetired || !dashboardStarted || typeof text !== "string" || !text.trim()) return { status: "error", summary: "The dashboard is not ready." };
  const utteranceId = typeof meta.utteranceId === "string" && /^[0-9a-f-]{36}$/i.test(meta.utteranceId) ? meta.utteranceId : undefined;
  if (location.hash !== "#today" || location.search) {
    history.replaceState(null, "", "/#today");
    currentSection();
  }
  byId("quick-ask-text").value = text.trim().slice(0, 3000);
  paintChips();
  try {
    const outcome = await runCommand(text.trim().slice(0, 3000), { source: "voice", utteranceId, heardAt: Date.now() });
    if (outcome.status !== "confirm") byId("quick-ask-text").value = "";
    return outcome;
  } catch (error) {
    setText("quick-ask-error", error.message);
    return { status: "error", summary: error.message };
  }
};

function startDashboard() {
  if (dashboardStarted) return;
  dashboardStarted = true;
  const date = new Date();
  byId("today-date").dateTime = date.toISOString();
  byId("greeting").textContent = date.getHours() < 12 ? "Good morning" : date.getHours() < 18 ? "Good afternoon" : "Good evening";
  byId("today-date").textContent = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" }).format(date);
  showSelection();
  currentSection();
  setDashboardVisible(true);
  if (ownerBrowser) byId("dashboard-layout").addEventListener("click", browserDownload);
  window.addEventListener("hashchange", () => { if (!dashboardRetired) currentSection(); });
  window.addEventListener("pagehide", () => {
    if (dashboardRetired) return;
    if (ownerBrowser) {
      byId("dashboard-layout").hidden = true;
      byId("dashboard-layout").inert = true;
    }
    hideGoogleMcpEvidence();
    clearSlackChannelDirectory();
    if (!githubDraftPrPanel) return;
    resetGitHubDraftPrReview(githubDraftPrPanel);
    githubDraftPrPanel = undefined;
    renderGitHubDraftPrControls();
  });
  window.addEventListener("pageshow", async event => {
    if (!event.persisted || dashboardRetired) return;
    if (ownerBrowser) {
      const session = ownerSession;
      try { await checkOwnerAccess(session); } catch { lockOwnerSession(session); return; }
      setDashboardVisible(true);
    }
    renderGitHubDraftPrPanel(selected);
    revalidateGoogleMcpEvidence();
  });
  window.addEventListener("offline", () => { if (!dashboardRetired) hideGoogleMcpEvidence(); });
  window.addEventListener("online", () => { if (!dashboardRetired) revalidateGoogleMcpEvidence(); });
  document.addEventListener("visibilitychange", () => {
    if (dashboardRetired) return;
    if (document.hidden) hideGoogleMcpEvidence();
    else { revalidateGoogleMcpEvidence(); void loadOffers(); }
  });
  void refresh();
  void loadCommandSettings();
  void loadAccess().catch(error => setText("access-error", error.message));
  void refreshConnections();
  void loadOffers();
  void loadCatalog();
  void loadPower();
  void loadChips();
  void takeVoiceReview();
  window.addEventListener("focus", () => void takeVoiceReview());
  if (nativeDashboard) setInterval(() => void takeVoiceReview(), 3000);
  setInterval(() => { if (!document.hidden && thread.active()) void followTasks(); }, 1000);
  void loadLearning().catch(error => setText("memory-error", error.message));
  void loadProjects().catch(error => setText("project-profile-error", error.message));
  void loadMobileAccess().catch(error => setText("mobile-access-error", error.message));
  setInterval(() => { if (!dashboardRetired && !document.hidden) revalidateGoogleMcpEvidence(); }, 2000);
  setInterval(() => {
    if (dashboardRetired || document.hidden) return;
    void loadOffers();
    void loadPower();
    void loadChips();
    void loadLearning().catch(error => setText("memory-error", error.message));
    if (githubDraftPrPanel) void refreshGitHubDraftPrAccess(githubDraftPrPanel);
    if (githubPrChecksPanel) void refreshGitHubPrChecksAccess(githubPrChecksPanel);
    if (byId("mobile-routines").open) void loadMobileAccess().catch(error => setText("mobile-access-error", error.message));
    if (byId("project-digest").open) void loadDigest();
    if (byId("today-suggestions").open) void loadSuggestions();
  }, 15_000);
}

if (nativeDashboard) startDashboard();
else if (ownerBrowser) void launchOwnerBrowser();
