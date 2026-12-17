import { createLocalStore, createNotifyLedger, createOutbox, createVoiceReviews, noticeMessage } from "/local-store.js";
import { createNativeLink, createPhoneLink, linkRecordKey, parseLinkUri, phoneJoinV2, readLinkRecord } from "/direct-link.js";
import { diagnose, retryDelay } from "/reach.js";
import { createDrawer, drawerItems } from "/drawer.js";
import { createThread, renderChips, renderThread } from "/conversation.js";
import { speakFinished } from "/completion-notice.js";
import { attachMentions, closeAgentSheet, closePluginSheet, openPluginSheet, pluginCapabilities, renderAgents, renderAgentTask, renderCatalog, renderPlugins } from "/plugins-view.js";

const $ = id => document.getElementById(id);
const authKey = "personal-agent.mobile.device";
// In the Android app the page comes from the WebView asset origin and reaches the Mac only over the direct encrypted link.
const linkMode = location.origin === "https://appassets.androidplatform.net";
const pendingKey = "personal-agent.mobile.approval";
const draftKey = "personal-agent.mobile.draft";
const autoKey = "personal-agent.mobile.auto";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const eventId = /^[0-9a-z_-]{1,120}$/i;
const sha256 = /^[0-9a-f]{64}$/i;
const driveOperation = "drive.folder.createLimited";
const driveTextOperation = "drive.blob.replaceText";
const driveTextUploadOperation = "drive.blob.createText";
const driveTextUploadMode = "drive-text-upload";
const driveShareMode = "drive-file-share";
const driveShareOperation = "drive.file.shareReader";
const driveShareAudience = "address-user-or-group";
const driveShareRequestFields = ["recipientEmail", "recipientAudience", "role", "acceptSharingRisks"];
const driveShareReceiptFields = ["operation", "fileId", "parentId", "contentSha256", "bytes", "recipientEmail", "role"];
const githubDraftReleaseMode = "github-draft-release";
const githubDraftReleaseOperation = "github.createDraftRelease";
const githubReleaseRepoFields = ["owner", "repo", "repositoryId", "visibility"];
const githubReleaseActorFields = ["type", "appId", "appSlug", "installationId"];
const githubReleaseInputFields = ["tag", "title", "body", "prerelease", "acceptTagRace"];
const githubReleaseFormFields = ["tag", "title", "body", "prerelease", "risk"];
const githubReleaseCommit = /^[a-f0-9]{40}$/;
const driveTextFields = ["bindingId", "actor", "fileId", "parentId", "fileName"];
const driveParentFields = ["bindingId", "actor", "parentId", "parentName"];
const driveTextMaxBytes = 16_384;
const gmailReceiptId = /^[A-Za-z0-9_-]{1,100}$/;
const gmailReplyAddress = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/u;
const gmailReplyFields = ["id", "actor", "threadId", "to", "subject", "expiresAt"];
const slackOperations = new Map([["external-action", "slack.reply"], ["slack-post", "slack.post"], ["slack-dm", "slack.dm"]]);
const slackReadMode = "slack-read";
const slackReadBinding = /^[a-f0-9]{48}$/;
const slackReadChannelPattern = /^[CG][A-Z0-9]{5,32}$/;
const slackDirectoryCursor = /^[A-Za-z0-9_+/=-]{1,512}$/;
const slackBatchMode = "external-action-batch";
const slackBatchMax = 5;
const slackHandoffPath = "/api/slack-reply-handoffs";
const slackActionNames = new Map([["slack.reply", "Thread reply"], ["slack.post", "Public channel post"], ["slack.dm", "Direct message"]]);
const slackOperation = mode => slackOperations.get(mode);
const isExternalMode = mode => !!slackOperation(mode) || ["calendar-create", "gmail-send", "gmail-reply", "drive-folder", "drive-text", driveTextUploadMode, driveShareMode, githubDraftReleaseMode].includes(mode);
const firstCommandField = () => ({ "calendar-create": "calendar-title", "gmail-send": "gmail-to", "gmail-reply": "gmail-reply-target", "slack-dm": "slack-workspace",
  [slackReadMode]: "slack-read-workspace",
  "drive-folder": "drive-folder-name", "drive-text": "drive-text-content", [driveTextUploadMode]: "drive-text-upload-name", [driveShareMode]: "drive-file-share-recipient",
  [githubDraftReleaseMode]: "github-draft-release-tag" })[$("mode").value] ?? "prompt";
const usesPrivateDraft = mode => !!slackOperation(mode) || [slackReadMode, "gmail-send", "gmail-reply", "drive-folder", "drive-text", driveTextUploadMode, driveShareMode, githubDraftReleaseMode].includes(mode);
const slackChannelUrl = /^https:\/\/[a-z0-9-]+\.slack\.com\/archives\/C[A-Z0-9]{5,32}$/;
const slackDirectUrl = /^https:\/\/app\.slack\.com\/client\/T[A-Z0-9]{5,32}\/D[A-Z0-9]{5,32}$/;
const slackDirectMessageUrl = /^https:\/\/[a-z0-9-]+\.slack\.com\/archives\/D[A-Z0-9]{5,32}\/p\d{16}$/;
const slackMemberId = /^[UW][A-Z0-9]{5,32}$/;
const slackTeamId = /^T[A-Z0-9]{5,32}$/;
const slackWorkspaceHost = /^[a-z0-9-]+\.slack\.com$/;
const slackTimestamp = /^\d{10}\.\d{6}$/;
const slackMessageUrl = /^https:\/\/[a-z0-9-]+\.slack\.com\/archives\/[CG][A-Z0-9]{5,32}\/p\d{16}(?:\?thread_ts=\d{10}\.\d{6}&cid=[CG][A-Z0-9]{5,32}|\?cid=[CG][A-Z0-9]{5,32}&thread_ts=\d{10}\.\d{6})?$/;
const calendarFields = ["calendar-title", "calendar-start", "calendar-end", "calendar-zone", "calendar-guests", "calendar-notify", "calendar-reminder", "calendar-minutes"];
const calendarNotifications = { NONE: "None requested", ALL: "All guests", EXTERNAL_ONLY: "External guests only" };
const providerDecisions = new Map([["provider-allow", "ALLOW_ONCE"], ["provider-deny", "DENY_ONCE"]]);
const screenNames = ["pair", "command", "today", "task", "inbox", "plugins", "settings"];
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const labels = { queued: "Queued", running: "Running", completed: "Completed", blocked: "Needs attention", failed: "Failed", cancelled: "Cancelled" };
const reasons = {
  paused: "Paused",
  usage_limit: "Business usage limit",
  account_setup: "Business sign-in needed",
  account_mismatch: "Business account needs attention",
  grant_revoked: "Access revoked",
  scope_denied: "Access required",
  consent_required: "Consent required",
  action_outcome_unknown: "Confirmation unavailable",
  provider_approval_required: "Provider decision required",
  provider_approval_expired: "Provider decision expired",
};

function readStorage(storage, key) {
  try { return JSON.parse(window[storage].getItem(key)); }
  catch { return null; }
}

function saveStorage(storage, key, value) {
  try {
    if (value === null) window[storage].removeItem(key);
    else window[storage].setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Private browsing can disable storage; this tab can continue using memory.
    return false;
  }
}

function localKeys(prefix) {
  try { return Object.keys(window.localStorage).filter(key => key.startsWith(prefix)); }
  catch { return []; }
}

const approvalKey = (deviceId, requestId) => [pendingKey, deviceId, requestId].join(".");
const deviceDraftKey = deviceId => draftKey + "." + deviceId;

function readDevice() {
  const device = readStorage("localStorage", authKey);
  return device && typeof device.token === "string" && typeof device.deviceId === "string" ? device : null;
}

function readApproval() {
  if (!device) return null;
  const valid = prior => prior && prior.deviceId === device.deviceId && uuid.test(prior.requestId) &&
    (sha256.test(prior.digest) || uuid.test(prior.routineId));
  const saved = localKeys(approvalKey(device.deviceId, "")).map(key => readStorage("localStorage", key)).filter(valid);
  const legacy = readStorage("sessionStorage", pendingKey);
  if (valid(legacy)) {
    const savedLegacy = { ...legacy, at: legacy.at ?? Date.now() };
    if (saveStorage("localStorage", approvalKey(legacy.deviceId, legacy.requestId), savedLegacy)) {
      saveStorage("sessionStorage", pendingKey, null);
    }
    if (!saved.some(item => item.requestId === savedLegacy.requestId)) saved.push(savedLegacy);
  }
  return saved.sort((first, second) => (first.at ?? 0) - (second.at ?? 0))[0] ?? null;
}

let device = readDevice();
let pending = readApproval();

// This phone's saved copy of the Mac's sections and the commands waiting for the Mac. Both belong to one pairing.
const syncSectionNames = ["today", "inbox", "routines", "habits", "plugins", "notifications"];
const offlineLine = "Your Mac is offline. Commands will send when it is back.";
// Says what is known about why the Mac cannot be reached, and that it keeps trying by itself.
function openSaved(paired) {
  let storage;
  try { storage = window.localStorage; } catch { storage = null; }
  if (!paired || !storage) return null;
  return { store: createLocalStore({ storage, deviceId: paired.deviceId }), outbox: createOutbox({ storage, deviceId: paired.deviceId }),
    notified: createNotifyLedger({ storage, deviceId: paired.deviceId }), voiceReviews: createVoiceReviews({ storage, deviceId: paired.deviceId }) };
}
let saved = openSaved(device);
// The last Today list from the Mac, in memory only. Rows for files shared from the Mac are never saved on the phone.
let syncedToday = null;
// A queued command whose confirmation card is on screen; it leaves the outbox when the owner runs, edits or cancels it.
const saidAtLimitMs = 7 * 86_400_000;
let heldCommand = null;
// Text shared from another app stays marked while it is in the composer: it is never run without the owner's check.
let shared = false;
let retryableHandle = null;
let screen = "";
let drawer = null;
let activeTask = null;
let activeEvent = null;
let eventFocused = false;
let navigation = 0;
let requestId;
let draftId;
let activeVoiceReviewId;
let phoneFileSelection;
let displayedAndroidNote;
let phoneFileBusy;
let preview = null;
let busy = false;
// The command screen's thread. A turn's key is the command's requestId, which its approval and receipt reuse.
const thread = createThread({ onChange: () => paintThread(), onFinished: speakFinished("phone") });
let chipItems = [];
if (linkMode) $("relay-panel").hidden = true;
else import("/relay-ui.js").catch(() => {});
let preferredRunner = "business";
let cloudProvider = null;
let understood = null;
let understoodVisible = false;
let applyingIntent = false;
let autoRun = null;
let todayRequest;
let inboxRequest;
let slackHandoff = null;
let taskRequest;
let shownProviderApproval;
let providerDecision;
let routineRequest;
let routines = [];
let externalActionsRequest;
let slackDestinations;
let slackStatus = "";
let slackReadWorkspaces = [];
let slackReadAccessRequest;
let slackReadAccessError = "";
let slackReadDirectory;
let slackReadVersion = 0;
let slackBatchDrafts = [];
let composerMode = "chat";
let calendarWriter;
let calendarAccessError = "";
let gmailWriter;
let gmailAccessError = "";
let gmailReplyTargets;
let gmailReplyError = "";
let gmailReplyRevision = 0;
let driveWriter;
let driveAccessError = "";
let driveTextWriter;
let driveTextAccessError = "";
let driveTextDraftVersion = 0;
let driveTextUploadWriter;
let driveTextUploadAccessError = "";
let driveTextUploadDraftVersion = 0;
let driveShareWriter;
let driveShareAccessError = "";
let driveShareDraftVersion = 0;
let githubDraftReleaseWriter;
let githubDraftReleaseAccessError = "";
let githubDraftReleaseRevision = 0;
let driveApprovalRequest;
let lastConnection;
let workerOnline;
let lastHeartbeatAt;
let healthRequest = 0;
let healthObserved = 0;
let serviceWorkerRegistration;
let alertPreferences;
let nativeApps = [];
let installedPhoneApps = null;
let alertFormDirty = false;
let habitItems = [];
const androidPush = window.PersonalAgentAndroidPush;
const androidReplies = new Map();
let syncedAndroidToken;
let androidWork;
let androidPushVersion = 0;
let changingAndroidPush = false;
let digestRequest;
const fingerprints = new Map();

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function message(id, text = "") {
  const element = $(id);
  const changed = element.textContent !== text || element.hidden;
  if (element.textContent !== text) element.textContent = text;
  element.hidden = !text;
  // These two sit above a composer that can be taller than the screen, so something new in them is brought into view.
  if (text && changed && (id === "command-status" || id === "command-error")) element.scrollIntoView({ block: "nearest" });
}

function pathFor(view, id) {
  return view === "task" ? "/?task=" + encodeURIComponent(id) : "/?view=" + view;
}

function showConnection(text, status, detail = status === "online" ? "Connected directly" : text) {
  const shown = JSON.stringify([text, status, detail]);
  if (lastConnection === shown) return;
  lastConnection = shown;
  $("connection").textContent = text;
  $("connection").dataset.state = status;
  $("drawer-connection").textContent = detail;
  reportState();
}

// Tells the Android app the connection state and screen when they change, so it never has to poll the page.
function reportState() {
  const bridge = window.PersonalAgentAndroidDevice;
  if (!bridge) return;
  try {
    bridge.postMessage(JSON.stringify({ id: crypto.randomUUID(), action: "state",
      state: $("connection").dataset.state || "", route: typeof screen === "string" && screen === "task" ? "today" : (screen || "command") }));
  } catch { /* The app falls back to reading the page when it loads. */ }
}

function setCloud(next) {
  cloudProvider = next && typeof next.id === "string" ? next : null;
  const option = $("runner").querySelector('[value="cloud"]');
  if (option) option.disabled = !cloudProvider;
  if (!cloudProvider && $("runner").value === "cloud") $("runner").value = "business";
}

let macReachable = true;
function setOnline(online) {
  macReachable = online;
  if (!device || !online) $("battery-line").hidden = $("sleep-line").hidden = true;
  if (!device) return showConnection("Pairing required", "muted");
  if (!online) workerOnline = undefined;
  const link = linkMode ? currentLink() : null;
  const pairedAnswerAt = !keepPageLink && nativeLink ? nativeLink.peerSeenAt?.() : link?.peerSeenAt?.();
  const { code, line } = diagnose({ linkState: online ? "connected" : link?.state() === "connecting" ? "connecting" : "offline",
    lastHeartbeatAt, workerOk: workerOnline, relayPresent: Number.isFinite(pairedAnswerAt), relayObservedAt: pairedAnswerAt, now: Date.now() });
  if (code === "worker_down") return showConnection("Worker unavailable", "offline", line);
  if (online) return showConnection("Connected", "online");
  showConnection("Mac unreachable", "offline", line);
}

function clearDevice({ forgetNative = true } = {}) {
  const oldDeviceId = device?.deviceId;
  saved?.store.clear();
  saved?.outbox.clear();
  saved?.voiceReviews.clear();
  saved?.notified.clear();
  saved = null;
  phoneFileSelection = undefined;
  $("phone-file-picker").value = "";
  $("phone-file-panel").open = false;
  $("phone-file-receipt").hidden = true;
  message("phone-file-status");
  $("android-note-panel").open = false;
  $("android-note-panel").hidden = true;
  $("android-note-list").replaceChildren();
  message("android-note-state");
  syncedToday = null;
  heldCommand = null;
  chipItems = [];
  thread.clear();
  drawer?.setRecents([]);
  drawer?.setIndex("Tasks", []);
  drawer?.setIndex("Inbox", []);
  if (device) {
    for (const key of localKeys(approvalKey(device.deviceId, ""))) saveStorage("localStorage", key, null);
    saveStorage("localStorage", deviceDraftKey(device.deviceId), null);
  }
  device = null;
  if (androidPush) {
    invalidateAndroidPush();
    changingAndroidPush = false;
    void androidPushCommand("disable").catch(() => {});
  }
  pending = null;
  retryableHandle = null;
  providerDecision = null;
  driveApprovalRequest = null;
  $("approve").disabled = false;
  externalActionsRequest = null;
  taskRequest = null;
  workerOnline = undefined;
  lastHeartbeatAt = undefined;
  healthObserved = ++healthRequest;
  alertPreferences = null;
  routines = [];
  slackDestinations = undefined;
  slackStatus = "";
  calendarWriter = undefined;
  calendarAccessError = "";
  message("calendar-access");
  gmailWriter = undefined;
  gmailAccessError = "";
  gmailReplyTargets = undefined;
  gmailReplyError = "";
  message("gmail-access");
  driveWriter = undefined;
  driveAccessError = "";
  driveTextWriter = undefined;
  driveTextAccessError = "";
  driveTextUploadWriter = undefined;
  driveTextUploadAccessError = "";
  driveShareWriter = undefined;
  driveShareAccessError = "";
  githubDraftReleaseWriter = undefined;
  githubDraftReleaseAccessError = "";
  $("slack-workspace").replaceChildren(new Option("Choose a workspace", ""));
  message("slack-action-status");
  saveStorage("localStorage", authKey, null);
  if (forgetNative && oldDeviceId) void nativeLink?.forgetDevice(oldDeviceId);
  saveStorage("sessionStorage", pendingKey, null);
  clearDraft();
  $("receipt").hidden = true;
  $("receipt-link").removeAttribute("href");
  clearSlackHandoff();
  renderSlackHandoffs([]);
  message("slack-handoff-status");
  for (const list of ["task-list", "task-files", "inbox-list", "reminder-list", "routine-list", "habit-list"]) {
    $(list).replaceChildren();
  }
  // Nothing the old Mac said stays on the page for the next pairing.
  habitItems = [];
  $("habits").hidden = true;
  nativeApps = [];
  installedPhoneApps = null;
  $("phone-inventory").open = false;
  $("phone-inventory-filter").value = "";
  renderPhoneInventory();
  showPlugins([]);
  alertFormDirty = false;
  $("notification-settings").hidden = true;
  fingerprints.clear();
  renderTask(null);
}

// Everything the page asks of the Mac (JSON calls and file downloads) goes through macFetch, so both paths behave the same.
let phoneLink = null;
let phoneLinkRecord = "";

// The Android app keeps the pairing in its Keystore and owns the one link; see createNativeLink.
const nativeLink = linkMode && window.PersonalAgentAndroidLink
  ? createNativeLink(window.PersonalAgentAndroidLink, { onPair: code => { deviceCode = code; pairByItself(); } }) : null;
let nativeStartup;
// Set when the app could not take over a pairing saved by an older version: the page's own link keeps working then.
let keepPageLink = false;
const isLinked = () => nativeLink && !keepPageLink ? nativeLink.linked() : !!readLinkRecord(window.localStorage);

function linkChanged(state) {
  if (state !== "connected") {
    if (device) {
      healthObserved = ++healthRequest;
      setOnline(false);
    }
    return;
  }
  pairByItself();
  // The Mac is reachable again: sync and send what waited, without the page's offline back-off.
  refreshFailures = 0;
  void refreshNow();
}

// Moves a pairing saved by an older version into the app once, and only then removes it from page storage.
async function adoptPairing() {
  let old = null;
  try { old = JSON.parse(window.localStorage.getItem(linkRecordKey)); } catch { old = null; }
  let counters = null;
  try { counters = JSON.parse(window.localStorage.getItem(linkRecordKey + ".counters")); } catch { counters = null; }
  if (!await nativeLink.status()) {
    // A bridge that did not answer may still hold a valid pairing. Leave its saved data for the next launch.
    device = null;
    saved = null;
    pending = null;
    message("pair-error", "The app could not verify its saved pairing. Reopen it and try again.");
    return;
  }
  if (old && !nativeLink.managed() && !nativeLink.linked()) {
    if (await nativeLink.save({ ...old, counters }, { migration: true, device })) {
      saveStorage("localStorage", linkRecordKey, null);
      saveStorage("localStorage", linkRecordKey + ".counters", null);
    } else if (await nativeLink.status() && !nativeLink.linked() && !nativeLink.managed()) {
      keepPageLink = !!readLinkRecord(window.localStorage);
    }
  }
  if (!keepPageLink) {
    if (device && device.deviceId !== nativeLink.deviceId()) clearDevice({ forgetNative: false });
    if (nativeLink.managed() || nativeLink.linked()) {
      saveStorage("localStorage", linkRecordKey, null);
      saveStorage("localStorage", linkRecordKey + ".counters", null);
    }
  }
}

// The link for the saved record (pairing writes it), made again when the record changes.
function currentLink() {
  if (!linkMode) return null;
  if (nativeLink && !keepPageLink) return nativeLink;
  const record = readLinkRecord(window.localStorage);
  const recordText = record ? JSON.stringify(record) : "";
  if (recordText !== phoneLinkRecord) {
    phoneLink?.close();
    phoneLinkRecord = recordText;
    phoneLink = null;
    try { phoneLink = record ? createPhoneLink({ ...record, onPair: code => { deviceCode = code; pairByItself(); } }) : null; }
    catch { phoneLink = null; }
    phoneLink?.onState(linkChanged);
  }
  return phoneLink;
}

// The Mac sends its one-time device code sealed over the link, so scanning the code is all the owner does.
let deviceCode = "";
let replacementInProgress = false;
let forgettingInProgress = false;
let stagedDevice;
let nativeReady = !nativeLink;
function pairByItself() {
  if (!nativeReady || replacementInProgress || forgettingInProgress ||
      !deviceCode || device || currentLink()?.state() !== "connected" || !/^[a-f0-9-]{24,29}$/i.test(deviceCode)) return;
  $("pair-code").value = deviceCode;
  deviceCode = "";
  $("device-name").value ||= "Android phone";
  $("pair-form").requestSubmit();
}

// The old pairing stays available until the replacement is durably committed.
async function pairFromCode(uri) {
  await nativeStartup;
  const record = await phoneJoinV2(uri);
  if (nativeLink) {
    if (!await nativeLink.save(record)) throw new Error("The app could not keep this pairing.");
    keepPageLink = false;
    saveStorage("localStorage", linkRecordKey, null);
    saveStorage("localStorage", linkRecordKey + ".counters", null);
  } else localStorage.setItem(linkRecordKey, JSON.stringify(record));
  deviceCode = "";
  stagedDevice = undefined;
  clearDevice({ forgetNative: false });
  currentLink();
  navigate(false);
}
if (linkMode) {
  let resultId;
  let result;
  window.personalAgentPairResult = attemptId => attemptId === resultId ? result : "This pairing attempt expired.";
  window.personalAgentPair = (uri, attemptId) => {
    message("pair-error");
    try { parseLinkUri(uri); } catch (error) { message("pair-error", error.message); return error.message; }
    if (replacementInProgress || forgettingInProgress) return "Wait until the current pairing change finishes.";
    resultId = attemptId;
    result = "pending";
    replacementInProgress = true;
    void pairFromCode(uri).then(() => { result = "ok"; }).catch(() => {
      result = "This phone could not use that code. Show a new one on your Mac.";
      message("pair-error", result);
    }).finally(() => {
      replacementInProgress = false;
      pairByItself();
    });
    return attemptId === undefined ? "ok" : "pending";
  };
}

function renderPairScreen() {
  if (!linkMode) return;
  const linked = isLinked();
  $("pair-scan").hidden = linked;
  $("pair-form").hidden = !linked;
  $("pair-hint").textContent = linked ? "Connecting to your Mac. If pairing does not finish by itself, enter a pairing code from your Mac."
    : "Scan the code shown by Personal Agent on your Mac.";
}

// `timeout` is a total for plain fetch. Over the link it is the longest silence, so a large answer that keeps
// arriving is not cut off.
async function macFetch(path, { timeout, ...init }) {
  if (!linkMode) return fetch(path, { ...init, signal: AbortSignal.timeout(timeout) });
  await nativeStartup;
  if (replacementInProgress || forgettingInProgress) throw new TypeError("The pairing is changing.");
  const link = currentLink();
  if (!link) throw new TypeError("This phone has no link to its Mac.");
  const result = await link.request(init.method ?? "GET", path, init.body, { headers: init.headers, timeout });
  if (result.status < 200) throw new TypeError("Your Mac sent an unexpected answer.");
  const headers = new Headers();
  for (const [name, value] of Object.entries(result.headers ?? {})) {
    try { for (const item of [value].flat()) headers.append(name, item); } catch { /* A header the page cannot hold is left out. */ }
  }
  return new Response([204, 205, 304].includes(result.status) ? null : result.body, { status: result.status, headers });
}

class ApiError extends Error {
  constructor(text, status, code) {
    super(text);
    this.status = status;
    this.code = code;
  }
}

async function api(path, body, { pairing = false, timeout = 15_000, method } = {}) {
  const currentDevice = device;
  const observation = ++healthRequest;
  const headers = { Accept: "application/json" };
  if (!pairing && currentDevice) headers.Authorization = "Bearer " + currentDevice.token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await macFetch(path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      timeout,
    });
  } catch {
    if (device === currentDevice && observation > healthObserved) {
      healthObserved = observation;
      setOnline(false);
    }
    throw new ApiError("Your Mac did not respond. Check the connection and try again.", 0);
  }
  const data = await response.json().catch(() => null);
  if (!pairing && device !== currentDevice) throw new ApiError("The pairing changed. Try again.", 401);
  if (response.status === 401 && !pairing) {
    clearDevice();
    navigate(false);
    throw new ApiError("This device needs to pair again.", 401);
  }
  if (response.ok) {
    if (device === currentDevice && observation > healthObserved) {
      healthObserved = observation;
      if (!pairing && typeof data?.online === "boolean") {
        workerOnline = data.online;
        lastHeartbeatAt = Date.now();
        setCloud(data.cloud ?? null);
        $("battery-line").hidden = data.batteryLow !== true;
        $("sleep-line").hidden = data.sleepStuck !== true;
      }
      setOnline(true);
    }
    if (data && typeof data === "object") return data;
  }
  const failed = new ApiError(typeof data?.error === "string" ? data.error : "Your Mac could not complete that request.", response.status, data?.code);
  if (data?.errors && typeof data.errors === "object") failed.errors = data.errors;
  throw failed;
}

function destination() {
  if (!device) return { view: "pair" };
  const params = new URLSearchParams(location.search);
  const id = params.get("task");
  if (id && uuid.test(id)) return { view: "task", id };
  const event = params.get("event");
  if (event && eventId.test(event)) return { view: "inbox", event };
  const view = params.get("view");
  return { view: ["command", "today", "inbox", "plugins", "settings"].includes(view) ? view : "command" };
}

function navigate(focus = true) {
  const { view, id, event } = destination();
  if (screen === "inbox") {
    clearSlackHandoff();
    if (view !== "inbox") renderSlackHandoffs([]);
    message("slack-handoff-status");
  }
  if (screen === "today" && view !== "today") clearSharedMacRows();
  if (screen === "task") {
    clearSharedMacTask();
    clearSlackReadTask();
    clearSlackHandoffReceipt();
  }
  if (screen === "command" && view !== "command") {
    if ($("mode").value === slackReadMode) {
      closeSlackReadComposer();
      renderCommand();
    }
    if ($("mode").value === driveShareMode) {
      clearDriveShareDraft();
      renderCommand();
    }
    if ($("mode").value === githubDraftReleaseMode) {
      clearGitHubDraftReleaseDraft();
      renderCommand();
    }
    if ($("mode").value === driveTextUploadMode) {
      clearDriveTextUploadDraft();
      renderCommand();
    }
    if ($("mode").value === "drive-text") {
      clearDriveTextDraft();
      renderCommand();
    }
    if (slackOperation($("mode").value)) {
      clearSlackComposer();
      clearSlackBatch();
      renderCommand();
    }
    if ($("mode").value === "gmail-reply") {
      clearGmailReplyDraft(true);
      renderCommand();
    }
  }
  screen = view;
  reportState();
  activeTask = id ?? null;
  activeEvent = event ?? null;
  eventFocused = false;
  navigation++;
  for (const name of screenNames) $(name).hidden = name !== screen;
  $("menu-button").hidden = $("top-new-command").hidden = !device;
  if (!device) drawer.close();
  drawer.setCurrent({ command: "new-command", today: "tasks", task: "tasks", inbox: "inbox", plugins: "plugins", settings: "settings" }[screen] ?? "");
  closePluginSheet($("plugin-cards"));
  closeAgentSheet($("agent-list"));
  if (focus) $(screen + "-title").focus();
  if (screen === "plugins" && device) void refreshPlugins();
  if (view === "pair") {
    showConnection("Pairing required", "muted");
    renderPairScreen();
  }
  if (view === "command") {
    renderCommand();
    renderVoiceReviews();
    renderPhoneFile();
    $("android-note-panel").hidden = !deviceBridge || !device;
    if ($("mode").value === slackReadMode) void loadSlackReadAccess();
    void loadRoutines();
    void loadChips();
    void loadHabits();
    if (!githubDraftReleaseWriter || !driveShareWriter || isExternalMode($("mode").value)) void loadExternalActions();
  }
  if (view === "today") void loadToday();
  if (view === "inbox") {
    message("inbox-event-status");
    void loadInbox();
  }
  if (view === "task") {
    renderTask(null);
    void loadTask();
  } else {
    renderGmailTask(null);
    renderDriveTask(null);
    renderDriveTextTask(null);
    renderDriveTextUploadTask(null);
    renderDriveShareTask(null);
    renderGitHubDraftReleaseTask(null);
    renderProviderApproval(null);
    renderSlackDirectTask(null);
    renderSlackBatchTask(null);
  }
  if (view === "settings") {
    void notificationStatus();
    void loadDigestSettings();
    void macListener();
  }
}

// The Mac's background "Hey Baby" listener. The panel stays hidden while the Mac cannot answer.
async function macListener(change) {
  if (!device) return;
  try {
    const { enabled, active } = await api("/api/mac-listener", change);
    $("mac-voice-panel").hidden = false;
    $("mac-listener").checked = enabled;
    message("mac-listener-state", enabled && !active ? "It is not running on your Mac yet. Set it up there once." : "");
  } catch {
    if (change) {
      $("mac-listener").checked = !change.enabled;
      message("mac-listener-state", "Your Mac did not save that. Try again.");
    }
  }
}
$("mac-listener").addEventListener("change", event => { void macListener({ enabled: event.currentTarget.checked }); });

function formatDate(value) {
  const date = new Date(value);
  return value != null && !Number.isNaN(date.valueOf()) ? dateTime.format(date) : "";
}

function replaceList(id, values) {
  $(id).replaceChildren(...values.map(text => node("li", text)));
}

function metadata(id, entries) {
  const rows = entries.filter(([, value]) => value !== null && value !== undefined && value !== "").map(([label, value]) => {
    const row = node("div");
    row.append(node("dt", label), node("dd", value));
    return row;
  });
  $(id).replaceChildren(...rows);
}

function valueText(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(valueText).filter(Boolean).join(" · ");
  if (!value || typeof value !== "object") return "";
  if (typeof value.name === "string" && typeof value.passed === "boolean") return (value.passed ? "Passed · " : "Failed · ") + value.name;
  return Object.entries(value).map(([key, entry]) => [key, valueText(entry)].filter(Boolean).join(" · ")).join("\n");
}

function stateText(task) {
  return reasons[task.reason] ?? labels[task.state] ?? "Unknown";
}

function formBusy(form, disabled) {
  for (const input of form.elements) input.disabled = disabled;
}

$("pair-form").addEventListener("submit", async event => {
  event.preventDefault();
  const code = $("pair-code").value.trim();
  if (!code || !nativeReady || replacementInProgress || forgettingInProgress) return;
  const name = $("device-name").value.trim();
  const form = event.currentTarget;
  formBusy(form, true);
  message("pair-error");
  try {
    const next = stagedDevice?.code === code ? stagedDevice.next : await api("/api/pair", { code, ...(name ? { name } : {}) }, { pairing: true });
    if (typeof next.token !== "string" || typeof next.deviceId !== "string") throw new Error("The Mac did not return a pairing receipt.");
    stagedDevice = { code, next };
    const paired = { token: next.token, deviceId: next.deviceId };
    if (nativeLink && !keepPageLink && !await nativeLink.setDevice(paired)) throw new Error("The app could not save paired access. Try this code again.");
    if ((nativeLink || linkMode) && !saveStorage("localStorage", authKey, paired)) {
      throw new Error("The app could not save paired access. Try this code again.");
    }
    if (!linkMode) saveStorage("localStorage", authKey, paired);
    device = paired;
    stagedDevice = undefined;
    saved = openSaved(device);
    form.reset();
    setOnline(true);
    restoreDraft();
    navigate();
    void refreshNow();
  } catch (error) {
    message("pair-error", error.message);
  } finally {
    formBusy(form, false);
  }
});

function commandFields() {
  const mode = $("mode").value;
  composerMode = mode;
  const local = mode !== "chat";
  const operation = slackOperation(mode);
  const slackReply = operation === "slack.reply";
  const slackPost = operation === "slack.post";
  const slackDirect = operation === "slack.dm";
  const calendar = mode === "calendar-create";
  const gmail = mode === "gmail-send";
  const gmailReply = mode === "gmail-reply";
  const drive = mode === "drive-folder";
  const driveText = mode === "drive-text";
  const driveUpload = mode === driveTextUploadMode;
  const driveShare = mode === driveShareMode;
  const githubRelease = mode === githubDraftReleaseMode;
  const slackRead = mode === slackReadMode;
  $("runner").querySelector('[value="local"]').disabled = !local;
  $("runner").disabled = local;
  $("runner").value = local ? "local" : preferredRunner;
  $("file-fields").hidden = mode !== "file";
  $("file-path").required = mode === "file";
  $("file-content").required = mode === "file";
  $("reminder-fields").hidden = mode !== "reminder";
  $("reminder-at").required = mode === "reminder";
  $("slack-read-fields").hidden = !slackRead;
  $("slack-read-fields").disabled = !slackRead;
  $("slack-fields").hidden = !operation;
  $("slack-workspace").required = !!operation;
  $("slack-workspace").disabled = !operation;
  $("slack-thread-fields").hidden = !slackReply;
  $("slack-thread").required = slackReply;
  $("slack-thread").disabled = !slackReply;
  $("slack-channel-fields").hidden = !slackPost;
  $("slack-channel").required = slackPost;
  $("slack-channel").disabled = !slackPost;
  $("slack-dm-fields").hidden = !slackDirect;
  $("slack-dm-fields").disabled = !slackDirect;
  $("calendar-fields").hidden = !calendar;
  $("calendar-fields").disabled = !calendar;
  if (calendar && !$("calendar-zone").value) $("calendar-zone").value = thisTimeZone();
  updateCalendarInputs();
  $("gmail-fields").hidden = !gmail;
  $("gmail-fields").disabled = !gmail;
  $("gmail-reply-fields").hidden = !gmailReply;
  $("gmail-reply-fields").disabled = !gmailReply;
  renderGmailReplyAccess();
  $("drive-fields").hidden = !drive;
  $("drive-fields").disabled = !drive;
  $("drive-text-fields").hidden = !driveText;
  $("drive-text-fields").disabled = !driveText;
  $("drive-text-upload-fields").hidden = !driveUpload;
  $("drive-text-upload-fields").disabled = !driveUpload;
  $("drive-file-share-options").hidden = !driveShare;
  $("drive-file-share-options").disabled = !driveShare;
  $("github-draft-release-options").hidden = !githubRelease;
  $("github-draft-release-options").disabled = !githubRelease;
  renderDriveAccess();
  renderDriveTextAccess();
  renderDriveTextUploadAccess();
  renderDriveShareAccess();
  renderGitHubDraftReleaseAccess();
  if (slackRead) renderSlackReadAccess();
  const privateDraft = usesPrivateDraft(mode);
  $("save-draft").hidden = privateDraft;
  $("clear-draft").hidden = privateDraft || !device || !readStorage("localStorage", deviceDraftKey(device.deviceId));
  $("draft-status").hidden = privateDraft || !$("draft-status").textContent;
  const label = $("prompt-label");
  const usePrompt = !calendar && !gmail && !gmailReply && !slackDirect && !drive && !driveText && !driveUpload && !driveShare && !githubRelease && !slackRead;
  label.hidden = !usePrompt;
  $("prompt").hidden = !usePrompt;
  $("prompt").disabled = !usePrompt;
  $("prompt").required = usePrompt;
  label.textContent = slackPost ? "Final Slack post" : slackReply ? "Final Slack reply"
    : mode === "reminder" ? "What should I remind you about?" : "What should your agent do?";
  $("prompt").maxLength = mode === "reminder" ? 160 : 3000;
  if (operation) $("prompt").placeholder = slackPost ? "Enter the exact message to post" : "Enter the exact reply to post";
  else if (mode === "reminder") $("prompt").placeholder = "Check the document before sending it";
  else $("prompt").placeholder = "Type a command or ask a question";
  const automatic = autoActive();
  $("review-command").textContent = automatic ? "Send" : "Review command";
  $("prompt-label").textContent = automatic ? "Ask your agent" : label.textContent;
  $("mic-hint").hidden = mode !== "chat";
  renderSlackBatchControls();
}

function validSlackReadWorkspace(workspace) {
  return typeof workspace?.bindingId === "string" && slackReadBinding.test(workspace.bindingId) &&
    typeof workspace.workspaceLabel === "string" && slackWorkspaceHost.test(workspace.workspaceLabel);
}

function selectedSlackReadWorkspace() {
  const id = $("slack-read-workspace").value;
  return slackReadWorkspaces.find(row => row.bindingId === id);
}

function clearSlackReadDirectory() {
  slackReadDirectory = null;
  const list = $("slack-read-channels");
  list.replaceChildren();
  list.hidden = true;
  $("slack-read-more").hidden = true;
  message("slack-read-directory-status");
}

function clearSlackReadDraft() {
  slackReadVersion++;
  if (preview?.body.mode === slackReadMode) preview = null;
  if ($("mode").value === slackReadMode) requestId = null;
  for (const id of ["slack-read-workspace", "slack-read-channel", "slack-read-start", "slack-read-end"]) $(id).value = "";
  clearSlackReadDirectory();
}

function renderSlackReadAccess() {
  const select = $("slack-read-workspace");
  const previous = select.value;
  const fingerprint = JSON.stringify(slackReadWorkspaces);
  if (fingerprints.get("slack-read-workspaces") !== fingerprint) {
    select.replaceChildren(new Option("Choose a workspace", ""), ...slackReadWorkspaces.map(workspace =>
      new Option(workspace.workspaceLabel, workspace.bindingId)));
    if (slackReadWorkspaces.some(row => row.bindingId === previous)) select.value = previous;
    fingerprints.set("slack-read-workspaces", fingerprint);
  }
  const workspace = selectedSlackReadWorkspace();
  select.disabled = busy || !slackReadWorkspaces.length;
  for (const id of ["slack-read-channel", "slack-read-start", "slack-read-end"]) $(id).disabled = busy || !workspace;
  $("slack-read-find").disabled = busy || !workspace || !!slackReadDirectory?.loading;
  $("slack-read-more").disabled = $("slack-read-find").disabled;
  $("review-command").disabled = busy || !workspace;
  message("slack-read-status", slackReadAccessError || (slackReadWorkspaces.length ? "" : slackReadAccessRequest
    ? "Checking Slack read access on your Mac…" : "Allow Slack history for this phone under Plugins on your Mac."));
}

function loadSlackReadAccess() {
  if (!device || screen !== "command" || $("mode").value !== slackReadMode || document.hidden) return;
  if (slackReadAccessRequest) return slackReadAccessRequest.promise;
  const currentDevice = device;
  const route = navigation;
  const request = {};
  const current = () => slackReadAccessRequest === request && device === currentDevice && navigation === route &&
    screen === "command" && $("mode").value === slackReadMode && !document.hidden;
  slackReadAccessRequest = request;
  renderSlackReadAccess();
  request.promise = (async () => {
    try {
      const { workspaces } = await api("/api/slack-reads");
      if (!current()) return;
      const selected = selectedSlackReadWorkspace();
      slackReadWorkspaces = Array.isArray(workspaces) ? workspaces.filter(validSlackReadWorkspace) : [];
      slackReadAccessError = "";
      if (selected && !slackReadWorkspaces.some(row => row.bindingId === selected.bindingId && row.workspaceLabel === selected.workspaceLabel)) {
        clearSlackReadDraft();
        renderCommand();
        message("command-error", "Slack read access changed. Choose a workspace currently allowed for this phone.");
      }
    } catch (error) {
      if (!current()) return;
      slackReadWorkspaces = [];
      clearSlackReadDraft();
      renderCommand();
      slackReadAccessError = error.message;
    } finally {
      const update = current();
      if (slackReadAccessRequest === request) slackReadAccessRequest = null;
      if (update) renderSlackReadAccess();
    }
  })();
  return request.promise;
}

function closeSlackReadComposer() {
  slackReadAccessRequest = null;
  slackReadWorkspaces = [];
  slackReadAccessError = "";
  clearSlackReadDraft();
  if ($("mode").value === slackReadMode) renderSlackReadAccess();
}

function slackReadChannel(value, workspace) {
  if (slackReadChannelPattern.test(value)) return value;
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) return null;
  if (url.origin === "https://app.slack.com") return /^\/client\/T[A-Z0-9]{5,32}\/([CG][A-Z0-9]{5,32})\/?$/.exec(url.pathname)?.[1] ?? null;
  if (url.origin === `https://${workspace.workspaceLabel}`) {
    return /^\/archives\/([CG][A-Z0-9]{5,32})(?:\/p\d{10,22})?\/?$/.exec(url.pathname)?.[1] ?? null;
  }
  return null;
}

function slackReadDetails(scope) {
  if (!validSlackReadWorkspace(scope) || typeof scope.channelId !== "string" || !slackReadChannelPattern.test(scope.channelId) ||
      ![scope.timeMin, scope.timeMax].every(time => typeof time === "string" && /^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d\.\d{3}Z$/.test(time) && Number.isFinite(Date.parse(time)))) return [];
  const duration = Date.parse(scope.timeMax) - Date.parse(scope.timeMin);
  return duration > 0 && duration <= 7 * 86_400_000 ? [["Workspace", scope.workspaceLabel], ["Channel ID", scope.channelId],
    ["Start on this phone", formatDate(scope.timeMin)], ["End on this phone", formatDate(scope.timeMax)]] : [];
}

async function loadSlackReadChannels(more) {
  const workspace = selectedSlackReadWorkspace();
  if (!workspace || screen !== "command" || $("mode").value !== slackReadMode || document.hidden || busy || slackReadDirectory?.loading) return;
  if (!more) {
    clearSlackReadDirectory();
    slackReadDirectory = { bindingId: workspace.bindingId, cursor: null, cursors: new Set(), seen: new Set() };
  }
  const directory = slackReadDirectory;
  if (directory?.bindingId !== workspace.bindingId || (more && !directory.cursor)) return;
  const current = () => slackReadDirectory === directory && selectedSlackReadWorkspace()?.bindingId === directory.bindingId &&
    screen === "command" && $("mode").value === slackReadMode && !document.hidden;
  directory.loading = true;
  renderSlackReadAccess();
  message("slack-read-directory-status", "Looking up channel names…");
  try {
    const page = await api("/api/slack-reads/channels", { bindingId: directory.bindingId, cursor: directory.cursor }, { timeout: 23_000 });
    if (!current()) return;
    if (page.bindingId !== directory.bindingId || !Array.isArray(page.channels) || page.channels.length > 10 ||
        !(page.cursor === null || (typeof page.cursor === "string" && slackDirectoryCursor.test(page.cursor)))) {
      throw new Error("The Mac did not return a matching Slack channel list.");
    }
    const list = $("slack-read-channels");
    for (const { id, name, visibility } of page.channels.filter(channel => channel && typeof channel.id === "string" &&
      slackReadChannelPattern.test(channel.id) && typeof channel.name === "string" && /^[a-z0-9_-]{1,120}$/.test(channel.name) &&
      ["private", "public"].includes(channel.visibility))) {
      if (directory.seen.has(id)) continue;
      directory.seen.add(id);
      const item = node("li", undefined, "item");
      const choice = node("button", `#${name} · ${visibility === "private" ? "Private" : "Public"}`, "secondary");
      choice.type = "button";
      choice.dataset.channelId = id;
      choice.addEventListener("click", () => {
        if (!current() || busy) return;
        $("slack-read-channel").value = id;
        requestId = null;
        clearSlackReadDirectory();
        $("slack-read-channel").focus();
      });
      item.append(choice);
      list.append(item);
    }
    const repeated = page.cursor !== null && directory.cursors.has(page.cursor);
    directory.cursor = repeated ? null : page.cursor;
    if (directory.cursor) directory.cursors.add(directory.cursor);
    list.hidden = directory.seen.size === 0;
    $("slack-read-more").hidden = !directory.cursor;
    message("slack-read-directory-status", repeated ? "Slack repeated a page. Choose a listed channel or use Find channels again."
      : directory.seen.size ? "Choose a channel to read." : directory.cursor ? "No channels on this page. More channels are available."
        : "No channels returned. You can enter a channel ID or link.");
  } catch (error) {
    if (current()) {
      if ([403, 409, 410].includes(error.status)) {
        clearSlackReadDirectory();
        void loadSlackReadAccess();
      }
      message("slack-read-directory-status", error.message);
    }
  } finally {
    if (current()) directory.loading = false;
    if ($("mode").value === slackReadMode) renderSlackReadAccess();
  }
}

$("slack-read-find").addEventListener("click", () => void loadSlackReadChannels(false));
$("slack-read-more").addEventListener("click", () => void loadSlackReadChannels(true));
$("slack-read-workspace").addEventListener("change", () => {
  slackReadVersion++;
  requestId = null;
  $("slack-read-channel").value = "";
  clearSlackReadDirectory();
  renderSlackReadAccess();
});

function updateCalendarInputs() {
  const allDay = $("calendar-all-day").checked;
  for (const id of ["calendar-start", "calendar-end"]) $(id).type = allDay ? "date" : "datetime-local";
  $("calendar-end-label").textContent = allDay ? "End date (exclusive)" : "End";
  const popup = $("calendar-reminder").value === "popup";
  $("calendar-minutes-wrap").hidden = !popup;
  $("calendar-minutes").disabled = !popup;
  $("calendar-minutes").required = popup;
}

function renderCalendarAccess() {
  message("calendar-access", calendarAccessError || (calendarWriter === undefined ? "Checking Calendar access on your Mac…"
    : calendarWriter ? `Calendar ${calendarWriter.calendarId} · ${calendarWriter.actor}` : "Link Calendar write access on your Mac and allow it for this device."));
}

function renderGmailAccess() {
  message("gmail-access", gmailAccessError || (gmailWriter === undefined ? "Checking Gmail send access on your Mac…"
    : gmailWriter ? `Sending from ${gmailWriter.actor}` : "Link Gmail send access on your Mac and allow it for this device."));
}

function validGmailReplyTarget(row) {
  return typeof row?.id === "string" && uuid.test(row.id) && typeof row.actor === "string" && gmailReplyAddress.test(row.actor) &&
    typeof row.threadId === "string" && gmailReceiptId.test(row.threadId) && typeof row.to === "string" && gmailReplyAddress.test(row.to) &&
    typeof row.subject === "string" && !!row.subject.trim() && !/[\p{Cc}\p{Cf}]/u.test(row.subject) && new TextEncoder().encode(row.subject).length <= 240 &&
    Number.isSafeInteger(row.expiresAt) && row.expiresAt > Date.now();
}

function gmailReplyTarget() {
  const selected = $("gmail-reply-target").value;
  return gmailReplyTargets?.find(row => row.id === selected && validGmailReplyTarget(row));
}

function sameGmailReply(left, right) {
  return !!left && !!right && gmailReplyFields.every(key => left[key] === right[key]);
}

function clearGmailReplyDraft(clearSelection = false) {
  gmailReplyRevision++;
  if (preview?.body.action?.replyAccessId) preview = null;
  if (clearSelection) $("gmail-reply-target").value = "";
  $("gmail-reply-body").value = "";
  requestId = null;
}

function renderGmailReplyAccess() {
  const rows = gmailReplyTargets?.filter(validGmailReplyTarget) ?? [];
  const picker = $("gmail-reply-target");
  const selection = gmailReplyTarget();
  const key = JSON.stringify(rows);
  if (fingerprints.get("gmail-reply-targets") !== key) {
    picker.replaceChildren(new Option("Choose an allowed reply", ""), ...rows.map(row => new Option(`${row.subject} · ${row.to} · ${row.threadId}`, row.id)));
    picker.value = selection?.id ?? "";
    fingerprints.set("gmail-reply-targets", key);
  }
  picker.disabled = busy || !rows.length;
  $("gmail-reply-body").disabled = busy || !selection;
  $("review-command").disabled = busy || ($("mode").value === "gmail-reply" && !selection);
  message("gmail-reply-access", gmailReplyError || (rows.length ? "" : gmailReplyTargets === undefined ? "Checking allowed Gmail replies on your Mac…"
    : "Open a saved Gmail read task on your Mac to allow a reply from this phone."));
  metadata("gmail-reply-details", selection ? [["From", selection.actor], ["To", selection.to], ["Outgoing subject", selection.subject],
    ["Gmail thread ID", selection.threadId], ["Access expires", formatDate(selection.expiresAt)]] : []);
}

function updateGmailReplyAccess(rows) {
  const selectedId = $("gmail-reply-target").value;
  const previous = gmailReplyTargets?.find(row => row.id === selectedId);
  gmailReplyTargets = Array.isArray(rows) ? rows.filter(validGmailReplyTarget) : [];
  if (previous && !sameGmailReply(previous, gmailReplyTarget()) && $("mode").value === "gmail-reply") {
    clearGmailReplyDraft(true);
    renderCommand();
    message("command-error", "Access to that Gmail reply changed or expired. Choose a current reply before approving.");
  }
}

function renderDriveAccess() {
  message("drive-access", driveAccessError || (driveWriter === undefined ? "Checking Drive write access on your Mac…"
    : driveWriter ? "" : "Link Drive write access on your Mac and allow it for this device."));
  metadata("drive-destination", driveWriter ? [["Google account", driveWriter.actor], ["Parent folder", driveWriter.parentName],
    ["Parent folder ID", driveWriter.parentId]] : []);
  for (const id of ["drive-folder-name", "drive-folder-visibility"]) $(id).disabled = !driveWriter;
}

function safeDriveId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value) && !["root", "appDataFolder"].includes(value);
}

function validDriveName(value) {
  return typeof value === "string" && !!value && value.length <= 120 && value === value.trim() && value === value.normalize("NFC") &&
    value.isWellFormed() && !value.startsWith(".") && !/[\p{Cc}\p{Cf}\\/:]/u.test(value) && new TextEncoder().encode(value).length <= 300;
}

function driveAccess(drive) {
  if (drive?.status !== "connected" || typeof drive.bindingId !== "string" || !/^[a-f0-9]{48}$/.test(drive.bindingId) ||
      typeof drive.actor !== "string" || !/^[^\s@]+@[^\s@]+$/.test(drive.actor) || !safeDriveId(drive.parentId) ||
      typeof drive.parentName !== "string" || !drive.parentName.trim()) return null;
  const { bindingId, actor, parentId, parentName } = drive;
  return { bindingId, actor, parentId, parentName };
}

function updateDriveAccess(next) {
  if (driveWriter && driveParentFields.some(key => driveWriter[key] !== next?.[key]) && $("mode").value === "drive-folder") {
    $("drive-folder-visibility").checked = false;
    requestId = null;
    if (preview?.body.action?.operation === driveOperation) {
      preview = null;
      renderCommand();
      message("command-error", "Drive access or the parent folder changed. Review the current destination before approving.");
    }
  }
  driveWriter = next;
}

function driveTextBytes(value) {
  if (typeof value !== "string" || value.length > driveTextMaxBytes || !value.isWellFormed() ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value)) return null;
  const bytes = new TextEncoder().encode(value);
  return bytes.length <= driveTextMaxBytes ? bytes : null;
}

function validDriveTextFile(value, name) {
  return typeof value?.actor === "string" && /^[^\s@]+@[^\s@]+$/.test(value.actor) && safeDriveId(value.fileId) &&
    safeDriveId(value.parentId) && value.fileId !== value.parentId && validDriveTextName(name);
}

function validDriveTextName(name) {
  return typeof name === "string" && !!name && name.isWellFormed() && name.length <= 120 && name === name.trim() &&
    !name.startsWith(".") && !/[\p{Cc}\p{Cf}\\/:]/u.test(name) &&
    new TextEncoder().encode(name).length <= 300;
}

function driveTextAccess(value) {
  return value?.status === "connected" && typeof value.bindingId === "string" && /^[a-f0-9]{48}$/.test(value.bindingId) &&
    validDriveTextFile(value, value.fileName) ? Object.fromEntries(driveTextFields.map(key => [key, value[key]])) : null;
}

function driveTextTargetDetails({ actor, fileId, parentId }, name) {
  return [["Google account", actor], ["Drive file", name], ["File ID", fileId], ["Parent folder ID", parentId]];
}

function renderDriveTextAccess() {
  message("drive-text-access", driveTextAccessError || (driveTextWriter === undefined ? "Checking Drive text replacement access on your Mac…"
    : driveTextWriter ? "" : "Allow this phone to replace the selected Drive text file on your Mac."));
  metadata("drive-text-destination", driveTextWriter ? driveTextTargetDetails(driveTextWriter, driveTextWriter.fileName) : []);
  for (const id of ["drive-text-content", "drive-text-sharing-risk"]) $(id).disabled = !driveTextWriter;
}

function clearDriveTextDraft() {
  driveTextDraftVersion++;
  if (preview?.body.action?.operation === driveTextOperation) preview = null;
  $("drive-text-content").value = "";
  $("drive-text-sharing-risk").checked = false;
  requestId = null;
}

function updateDriveTextAccess(next) {
  const changed = driveTextWriter && driveTextFields.some(key => driveTextWriter[key] !== next?.[key]);
  driveTextWriter = next;
  if (!changed || $("mode").value !== "drive-text") return;
  const reviewing = preview?.body.action?.operation === driveTextOperation;
  clearDriveTextDraft();
  renderCommand();
  message("command-error", "Drive access or the selected file changed. Review the current file before approving.");
  if (reviewing && screen === "command") $("mode").focus();
}

function driveUploadParentDetails({ actor, parentName, parentId }) {
  return [["Google account", actor], ["Parent folder", parentName], ["Parent folder ID", parentId]];
}

function renderDriveTextUploadAccess() {
  const writer = driveTextUploadWriter;
  message("drive-text-upload-access", driveTextUploadAccessError || (writer === undefined ? "Checking Drive text upload access on your Mac…"
    : writer ? "" : "Allow this phone to create text files in the selected Drive folder on your Mac."));
  metadata("drive-text-upload-destination", writer ? driveUploadParentDetails(writer) : []);
  for (const suffix of ["name", "content", "sharing-risk"]) $(`drive-text-upload-${suffix}`).disabled = busy || !writer;
  if ($("mode").value === driveTextUploadMode) $("review-command").disabled = busy || !writer;
}

function clearDriveTextUploadDraft() {
  driveTextUploadDraftVersion++;
  if (preview?.body.action?.operation === driveTextUploadOperation) preview = null;
  $("drive-text-upload-name").value = "";
  $("drive-text-upload-content").value = "";
  $("drive-text-upload-sharing-risk").checked = false;
  requestId = null;
}

function updateDriveTextUploadAccess(value) {
  const next = driveAccess(value);
  const changed = driveTextUploadWriter && driveParentFields.some(key => driveTextUploadWriter[key] !== next?.[key]);
  driveTextUploadWriter = next;
  if (!changed || $("mode").value !== driveTextUploadMode) return;
  const reviewing = preview?.body.action?.operation === driveTextUploadOperation;
  clearDriveTextUploadDraft();
  renderCommand();
  message("command-error", "Drive upload access or the selected folder changed. Review the current folder before approving.");
  if (reviewing && screen === "command") $("mode").focus();
}

function validDriveShareEmail(value) {
  if (typeof value !== "string" || value.length > 254 || value !== value.toLowerCase()) return false;
  const [local, domain, extra] = value.split("@");
  if (extra !== undefined || !domain || local.length > 64 || !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local)) return false;
  const labels = domain.split(".");
  return labels.length > 1 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function isDriveShare(value) {
  return value?.operation === driveShareOperation && validDriveTextFile(value, value.name) && typeof value.contentSha256 === "string" &&
    /^[a-f0-9]{64}$/.test(value.contentSha256) && Number.isSafeInteger(value.bytes) && value.bytes >= 0 && value.bytes <= driveTextMaxBytes &&
    validDriveShareEmail(value.recipientEmail) && value.recipientEmail !== value.actor && value.recipientAudience === driveShareAudience &&
    value.role === "reader" && value.acceptSharingRisks === true;
}

function renderDriveShareAccess() {
  const writer = driveShareWriter;
  const option = $("mode").querySelector(`[value="${driveShareMode}"]`);
  option.hidden = !writer;
  option.disabled = !writer;
  message("drive-file-share-access", driveShareAccessError || (writer ? "" : "Allow Drive viewer sharing for this phone on your Mac."));
  metadata("drive-file-share-destination", writer ? driveTextTargetDetails(writer, writer.fileName) : []);
  for (const field of ["recipient", "risk"]) $(`drive-file-share-${field}`).disabled = busy || !writer;
  if ($("mode").value === driveShareMode) $("review-command").disabled = busy || !writer || !!driveShareAccessError;
}

function clearDriveShareDraft() {
  driveShareDraftVersion++;
  if (preview?.body.action?.operation === driveShareOperation) preview = null;
  $("drive-file-share-recipient").value = "";
  $("drive-file-share-risk").checked = false;
  requestId = null;
}

function updateDriveShareAccess(value) {
  const next = driveTextAccess(value);
  const previous = driveShareWriter;
  driveShareWriter = next;
  if (!previous || !driveTextFields.some(field => previous[field] !== next?.[field]) || $("mode").value !== driveShareMode) return;
  clearDriveShareDraft();
  if (!next) {
    $("mode").value = "chat";
    $("review-command").disabled = busy;
  }
  commandFields();
  renderCommand();
  message("command-error", "Drive viewer sharing access or the approved file changed. Review the current access on your Mac.");
  if (screen === "command") $("mode").focus();
}

const githubReleaseField = suffix => $(`github-draft-release-${suffix}`);
const githubReleaseId = value => Number.isSafeInteger(value) && value > 0;

function githubReleaseRepository(value) {
  const actor = value?.actor;
  return typeof value?.owner === "string" && /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(value.owner) &&
    typeof value.repo === "string" && /^[a-z0-9._-]{1,100}$/.test(value.repo) && ![".", ".."].includes(value.repo) && !value.repo.endsWith(".git") &&
    githubReleaseId(value.repositoryId) && ["private", "public", "internal"].includes(value.visibility) && actor?.type === "github-app" &&
    githubReleaseId(actor.appId) && githubReleaseId(actor.installationId) && typeof actor.appSlug === "string" &&
    /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/.test(actor.appSlug);
}

function sameGitHubReleaseRepository(left, right) {
  return !!left && !!right && githubReleaseRepoFields.every(field => left[field] === right[field]) &&
    githubReleaseActorFields.every(field => left.actor?.[field] === right.actor?.[field]);
}

function validGitHubReleaseTag(tag) {
  return typeof tag === "string" && tag.length <= 200 && /^[A-Za-z0-9_.+-]+(?:\/[A-Za-z0-9_.+-]+)*$/.test(tag) &&
    !tag.startsWith("-") && !tag.endsWith(".") && !tag.includes("..") && tag.split("/").every(part => !part.startsWith(".") && !part.endsWith(".lock"));
}

function validGitHubReleaseText(title, body) {
  const encoder = new TextEncoder();
  return typeof title === "string" && !!title.trim() && title.length <= 256 && title.isWellFormed() && encoder.encode(title).length <= 1000 &&
    !/[\p{Cc}\p{Cf}]/u.test(title) && typeof body === "string" && body.isWellFormed() && encoder.encode(body).length <= 16_000 &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(body);
}

function isGitHubDraftRelease(value) {
  return value?.operation === githubDraftReleaseOperation && githubReleaseRepository(value) && validGitHubReleaseTag(value.tag) &&
    typeof value.tagObjectSha === "string" && githubReleaseCommit.test(value.tagObjectSha) && typeof value.commitSha === "string" && githubReleaseCommit.test(value.commitSha) &&
    validGitHubReleaseText(value.title, value.body) && value.draft === true && typeof value.prerelease === "boolean" && value.acceptTagRace === true;
}

function githubReleaseRepositoryDetails({ owner, repo, repositoryId, visibility, actor }) {
  return [["GitHub repository", `${owner}/${repo}`], ["Repository ID", repositoryId], ["Visibility", visibility],
    ["GitHub App", `${actor.appSlug} · App ${actor.appId} · installation ${actor.installationId}`]];
}

function renderGitHubDraftReleaseAccess() {
  const writer = githubDraftReleaseWriter;
  const option = $("mode").querySelector(`[value="${githubDraftReleaseMode}"]`);
  option.hidden = !writer;
  option.disabled = !writer;
  message("github-draft-release-access", githubDraftReleaseAccessError || (writer ? "" : "Allow GitHub draft releases for this phone on your Mac."));
  metadata("github-draft-release-destination", writer ? githubReleaseRepositoryDetails(writer) : []);
  for (const field of githubReleaseFormFields) githubReleaseField(field).disabled = busy || !writer;
  if ($("mode").value === githubDraftReleaseMode) $("review-command").disabled = busy || !writer || !!githubDraftReleaseAccessError;
}

function clearGitHubDraftReleaseDraft() {
  githubDraftReleaseRevision++;
  if (preview?.body.action?.operation === githubDraftReleaseOperation) preview = null;
  for (const field of ["tag", "title", "body"]) githubReleaseField(field).value = "";
  for (const field of ["prerelease", "risk"]) githubReleaseField(field).checked = false;
  requestId = null;
}

function updateGitHubDraftReleaseAccess(value) {
  const next = value?.status === "connected" && githubReleaseRepository(value) && typeof value.bindingId === "string" && /^[a-f0-9]{48}$/.test(value.bindingId) ? value : null;
  const previous = githubDraftReleaseWriter;
  githubDraftReleaseWriter = next;
  if (!previous || (previous.bindingId === next?.bindingId && sameGitHubReleaseRepository(previous, next)) || $("mode").value !== githubDraftReleaseMode) return;
  clearGitHubDraftReleaseDraft();
  if (!next) {
    $("mode").value = "chat";
    $("review-command").disabled = busy;
  }
  commandFields();
  renderCommand();
  message("command-error", "GitHub draft release access or the approved repository changed. Review the current access on your Mac.");
  if (screen === "command") $("mode").focus();
}

function grantsSlackOperation(account, operation) {
  if (operation === "slack.post") return account.channelPost === true;
  if (operation === "slack.dm") return account.dm === true;
  return operation === "slack.reply" && (account.reply === true ||
    (account.reply === undefined && account.channelPost === undefined && account.dm === undefined));
}

function slackBatchAccount(action, destinations = slackDestinations) {
  return destinations?.find(account => account.bindingId === action.bindingId && grantsSlackOperation(account, action.operation));
}

function matchesSlackBatchAccount(row, account) {
  return account && ["workspaceLabel", "teamId", "userId"].every(key => account[key] === row[key]);
}

function updateSlackDestinations(next) {
  const selected = { bindingId: $("slack-workspace").value, operation: slackOperation($("mode").value) };
  const previous = slackBatchAccount(selected);
  const changed = (previous && !matchesSlackBatchAccount(previous, slackBatchAccount(selected, next))) ||
    slackBatchDrafts.some(({ action, review }) => !matchesSlackBatchAccount(review, slackBatchAccount(action, next)));
  slackDestinations = next;
  if (!changed || screen !== "command") return;
  const reviewing = preview?.body.mode === slackBatchMode;
  clearSlackComposer();
  clearSlackBatch();
  renderCommand();
  message("command-error", "Slack access changed. Review the current sender and destinations before approving.");
  if (reviewing) $("slack-workspace").focus();
}

function clearSlackComposer() {
  for (const id of ["prompt", "slack-thread", "slack-channel", "slack-dm-link", "slack-dm-recipient", "slack-dm-text"]) $(id).value = "";
  requestId = null;
}

function clearSlackBatch() {
  slackBatchDrafts = [];
  if (preview?.body.mode === slackBatchMode) preview = null;
  message("slack-batch-status");
  renderSlackBatchDrafts();
}

function slackBatchRow(action) {
  const account = slackBatchAccount(action);
  if (!slackTeamId.test(account?.teamId ?? "") || !slackWorkspaceHost.test(account.workspaceLabel) || !slackMemberId.test(account.userId)) {
    throw new Error("Choose an approved Slack workspace and sender on your Mac.");
  }
  const { workspaceLabel, teamId, userId } = account;
  const { operation, text, recipientId } = action;
  if (!text.trim() || text.length > 3000 || !text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
    throw new Error("Enter an exact Slack message of 1 to 3,000 characters.");
  }
  const row = { operation, workspaceLabel, teamId, userId, text };
  if (operation === "slack.reply") {
    const match = /^https:\/\/([a-z0-9-]+\.slack\.com)\/archives\/(C[A-Z0-9]{5,32})\/p(\d{10})(\d{6})\/?$/.exec(action.threadLink.trim());
    if (match?.[1] !== workspaceLabel) throw new Error("Enter the parent Slack message link from the selected workspace.");
    return { ...row, channelId: match[2], threadTs: `${match[3]}.${match[4]}` };
  }
  if (operation === "slack.dm") {
    const match = /^https:\/\/app\.slack\.com\/client\/(T[A-Z0-9]{5,32})\/(D[A-Z0-9]{5,32})$/.exec(action.channelLink);
    if (match?.[1] !== teamId || !slackMemberId.test(recipientId) || recipientId === userId) {
      throw new Error("Enter the existing Slack direct conversation and the other person’s member ID.");
    }
    return { ...row, channelId: match[2], recipientId };
  }
  const archive = /^https:\/\/([a-z0-9-]+\.slack\.com)\/archives\/(C[A-Z0-9]{5,32})\/?$/.exec(action.channelLink);
  const client = /^https:\/\/app\.slack\.com\/client\/(T[A-Z0-9]{5,32})\/(C[A-Z0-9]{5,32})\/?$/.exec(action.channelLink);
  const channelId = archive?.[1] === workspaceLabel ? archive[2] : client?.[1] === teamId ? client[2] : null;
  if (!channelId) throw new Error("Enter the public Slack channel link from the selected workspace.");
  return { ...row, channelId };
}

const slackBatchFields = ["operation", "workspaceLabel", "teamId", "userId", "channelId", "threadTs", "recipientId", "text"];
const matchingSlackBatchRow = (first, second) => second && slackBatchFields.every(key => first[key] === second[key]);

function slackBatchItem(row, index) {
  const item = node("li", undefined, "item");
  const heading = node("h4", `${index + 1}. ${slackActionNames.get(row.operation)}`);
  const details = node("p", [`${row.workspaceLabel} (${row.teamId})`, `Sender ${row.userId}`, `Channel ${row.channelId}`,
    row.threadTs && `Parent message ${row.threadTs}`, row.recipientId && `Recipient ${row.recipientId}`].filter(Boolean).join(" · "), "hint");
  const text = node("pre", row.text);
  text.tabIndex = 0;
  text.setAttribute("aria-label", `Message ${index + 1}`);
  item.append(heading, details, text);
  return item;
}

function renderSlackBatchControls() {
  const active = !!slackOperation($("mode").value);
  $("slack-batch").hidden = !active;
  $("review-command").hidden = active && slackBatchDrafts.length > 0;
  $("slack-batch-add").disabled = busy || !slackDestinations?.length || !!slackStatus || slackBatchDrafts.length >= slackBatchMax;
  $("slack-batch-review").disabled = busy || !!slackStatus || slackBatchDrafts.length < 2;
  for (const button of $("slack-batch-drafts").querySelectorAll("button")) button.disabled = busy;
  renderExactSlackReply();
}

function exactSlackReplyAccount() {
  if (slackOperation($("mode").value) !== "slack.reply" || slackBatchDrafts.length || slackStatus) return null;
  const select = $("slack-workspace");
  const account = slackBatchAccount({ operation: "slack.reply", bindingId: select.value });
  return account?.reply === true && account.exactReply === true && account.userId === select.selectedOptions[0]?.dataset.userId ? account : null;
}

function exactSlackReplyDetails(account) {
  const action = slackAction("slack.reply");
  const { channelId, threadTs } = slackBatchRow(action);
  return { action: { ...action, userId: account.userId, threadLink: action.threadLink.replace(/\/$/, "") },
    scope: `Channel ${channelId}, parent message ${threadTs}` };
}

function renderExactSlackReply() {
  const account = exactSlackReplyAccount();
  $("slack-exact-reply").hidden = !account;
  const button = $("slack-exact-reply-send");
  button.disabled = true;
  if (!account || busy || pending || !device) return;
  try {
    exactSlackReplyDetails(account);
    button.disabled = false;
  } catch { /* Keep the explicit send unavailable until the exact reply has been entered. */ }
}

function renderSlackBatchDrafts() {
  $("slack-batch-drafts").replaceChildren(...slackBatchDrafts.map(({ review }, index) => {
    const item = slackBatchItem(review, index);
    const remove = node("button", `Remove step ${index + 1}`, "secondary");
    remove.type = "button";
    remove.addEventListener("click", () => {
      if (busy) return;
      slackBatchDrafts = slackBatchDrafts.filter((_, position) => index !== position);
      renderSlackBatchDrafts();
      const remaining = $("slack-batch-drafts").querySelectorAll("button");
      (remaining[Math.min(index, remaining.length - 1)] ?? $("slack-batch-add")).focus();
      message("slack-batch-status", `Step ${index + 1} removed.`);
    });
    item.append(remove);
    return item;
  }));
  renderSlackBatchControls();
}

function renderSlackDestinations() {
  const operation = slackOperation($("mode").value);
  if (!operation) return;
  const select = $("slack-workspace");
  const posting = operation === "slack.post";
  const direct = operation === "slack.dm";
  const options = (slackDestinations ?? []).filter(item => grantsSlackOperation(item, operation));
  const keys = JSON.stringify([operation, options]);
  const prior = select.value ? { bindingId: select.value, userId: select.selectedOptions[0].dataset.userId } : undefined;
  if (keys !== fingerprints.get("slack-workspace")) {
    const choices = options.map(({ workspaceLabel, userId, bindingId }) => {
      const option = new Option(`${workspaceLabel} as ${userId}`, bindingId);
      option.dataset.userId = userId;
      return option;
    });
    select.replaceChildren(new Option("Choose a workspace", ""), ...choices);
    fingerprints.set("slack-workspace", keys);
  }
  if (prior && slackDestinations) {
    if (options.some(item => item.bindingId === prior.bindingId && (!prior.userId || item.userId === prior.userId))) select.value = prior.bindingId;
    else if (!select.value) requestId = null;
  }
  const setup = direct ? "Link Slack direct-message access on your Mac and allow direct messages for this device."
    : posting ? "Link Slack channel-post access on your Mac and allow public channel posts for this device."
    : "Link Slack reply access on your Mac and allow thread replies for this device.";
  message("slack-action-status", slackStatus || (slackDestinations && !options.length ? setup : ""));
  renderSlackBatchControls();
}

async function loadExternalActions() {
  if (!device) return;
  const currentDevice = device;
  if (externalActionsRequest?.device === currentDevice) return externalActionsRequest.promise;
  if (!slackDestinations) {
    slackStatus = "Checking Slack access on your Mac…";
    renderSlackDestinations();
  }
  renderCalendarAccess();
  renderGmailAccess();
  renderGmailReplyAccess();
  renderDriveAccess();
  renderDriveTextAccess();
  renderDriveTextUploadAccess();
  renderGitHubDraftReleaseAccess();
  renderDriveShareAccess();
  const request = { device: currentDevice };
  externalActionsRequest = request;
  request.promise = (async () => {
    try {
      const { destinations, calendar, gmail, gmailReplies, drive, driveText, driveUpload, driveShare, githubRelease } = await api("/api/external-actions");
      if (device !== currentDevice || externalActionsRequest !== request) return;
      slackStatus = "";
      updateSlackDestinations(Array.isArray(destinations) ? destinations.filter(entry => entry &&
        typeof entry.bindingId === "string" && typeof entry.workspaceLabel === "string" && typeof entry.userId === "string") : []);
      const link = calendar?.status === "connected" && [calendar.bindingId, calendar.actor, calendar.calendarId].every(value => typeof value === "string" && value);
      if (calendarWriter && (!link || ["bindingId", "actor", "calendarId"].some(key => calendarWriter[key] !== calendar[key]))) requestId = null;
      calendarWriter = link ? calendar : null;
      calendarAccessError = "";
      const gmailLink = gmail?.status === "connected" && typeof gmail.bindingId === "string" && /^[a-f0-9]{48}$/.test(gmail.bindingId) &&
        typeof gmail.actor === "string" && /^[^\s@]+@[^\s@]+$/.test(gmail.actor);
      if (gmailWriter && (!gmailLink || gmailWriter.bindingId !== gmail.bindingId || gmailWriter.actor !== gmail.actor) && $("mode").value === "gmail-send") {
        requestId = null;
      }
      gmailWriter = gmailLink ? { bindingId: gmail.bindingId, actor: gmail.actor } : null;
      gmailAccessError = "";
      gmailReplyError = "";
      updateGmailReplyAccess(gmailReplies);
      updateDriveAccess(driveAccess(drive));
      driveAccessError = "";
      updateDriveTextAccess(driveTextAccess(driveText));
      driveTextAccessError = "";
      updateDriveTextUploadAccess(driveUpload);
      driveTextUploadAccessError = "";
      driveShareAccessError = "";
      updateDriveShareAccess(driveShare);
      githubDraftReleaseAccessError = "";
      updateGitHubDraftReleaseAccess(githubRelease);
    } catch (error) {
      if (device === currentDevice && externalActionsRequest === request) {
        slackStatus = error.status === 404 ? "Slack write access is unavailable on this Mac." : error.message;
        calendarWriter = null;
        calendarAccessError = error.status === 404 ? "Calendar write access is unavailable on this Mac." : error.message;
        gmailWriter = null;
        gmailAccessError = error.status === 404 ? "Gmail send access is unavailable on this Mac." : error.message;
        if (error.status === 404) updateGmailReplyAccess([]);
        gmailReplyError = error.status === 404 ? "Gmail reply access is unavailable on this Mac." : error.message;
        updateDriveAccess(null);
        driveAccessError = error.status === 404 ? "Drive write access is unavailable on this Mac." : error.message;
        if (error.status === 404) updateDriveTextAccess(null);
        driveTextAccessError = error.status === 404 ? "Drive text replacement is unavailable on this Mac." : error.message;
        if (error.status === 404) updateDriveTextUploadAccess(null);
        driveTextUploadAccessError = error.status === 404 ? "Drive text upload is unavailable on this Mac." : error.message;
        if ([403, 404, 410].includes(error.status)) updateDriveShareAccess(null);
        driveShareAccessError = error.status === 404 ? "Drive viewer sharing is unavailable on this Mac." : error.message;
        if ([403, 404, 410].includes(error.status)) updateGitHubDraftReleaseAccess(null);
        githubDraftReleaseAccessError = error.status === 404 ? "GitHub draft releases are unavailable on this Mac." : error.message;
      }
    }
    if (device === currentDevice && externalActionsRequest === request) {
      renderSlackDestinations();
      renderCalendarAccess();
      renderGmailAccess();
      renderGmailReplyAccess();
      renderDriveAccess();
      renderDriveTextAccess();
      renderDriveTextUploadAccess();
      renderDriveShareAccess();
      renderGitHubDraftReleaseAccess();
    }
  })().finally(() => { if (externalActionsRequest === request) externalActionsRequest = null; });
  return request.promise;
}

function gmailAction() {
  if (!gmailWriter) throw new Error("Allow Gmail send access on your Mac before reviewing a message.");
  const recipients = id => {
    const input = $(id).value.trim();
    return input ? input.split(",").map(address => address.trim()) : [];
  };
  return { operation: "gmail.send", ...gmailWriter, to: recipients("gmail-to"), cc: recipients("gmail-cc"), bcc: recipients("gmail-bcc"),
    subject: $("gmail-subject").value, body: $("gmail-body").value };
}

function gmailReplyAction() {
  const target = gmailReplyTarget();
  if (!target) throw new Error("Choose an allowed Gmail reply on this phone.");
  const body = $("gmail-reply-body").value;
  if (!body.trim() || !body.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(body) ||
      new TextEncoder().encode(body).length > 12_000) throw new Error("Enter up to 12,000 bytes of plain-text Gmail reply.");
  return { operation: "gmail.send", replyAccessId: target.id, body };
}

function driveAction() {
  if (!driveWriter) throw new Error("Allow Drive write access on your Mac before reviewing a folder.");
  const { bindingId, actor, parentId } = driveWriter;
  const name = $("drive-folder-name").value;
  if (!validDriveName(name)) throw new Error("Enter a plain folder name with no leading or trailing whitespace.");
  if (!$("drive-folder-visibility").checked) throw new Error("Acknowledge who can see the folder name and existence.");
  return { operation: driveOperation, bindingId, actor, parentId, name, acceptParentMetadataVisibility: true };
}

function driveTextAction() {
  if (!driveTextWriter) throw new Error("Allow this phone to replace the selected Drive text file on your Mac first.");
  const { bindingId, fileId } = driveTextWriter;
  const content = $("drive-text-content").value;
  if (!driveTextBytes(content)?.length) throw new Error("Enter up to 16 KiB of plain UTF-8 replacement text.");
  if (!$("drive-text-sharing-risk").checked) throw new Error("Acknowledge that sharing can change while Drive saves the file.");
  return { operation: driveTextOperation, bindingId, fileId, content, acceptConcurrentSharingRisk: true };
}

function driveTextUploadAction() {
  if (!driveTextUploadWriter) throw new Error("Allow this phone to upload text in the selected Drive folder on your Mac first.");
  const { bindingId, parentId } = driveTextUploadWriter;
  const name = $("drive-text-upload-name").value;
  const content = $("drive-text-upload-content").value;
  if (!validDriveTextName(name)) throw new Error("Enter an exact plain filename with no leading or trailing whitespace.");
  if (!driveTextBytes(content)?.length) throw new Error("Enter up to 16 KiB of plain UTF-8 text.");
  if (!$("drive-text-upload-sharing-risk").checked) throw new Error("Acknowledge that sharing can change while Drive creates the file.");
  return { operation: driveTextUploadOperation, bindingId, parentId, name, content, acceptConcurrentSharingRisk: true };
}

function githubDraftReleaseAction() {
  if (!githubDraftReleaseWriter || githubDraftReleaseAccessError) throw new Error("Allow GitHub draft releases for this phone on your Mac first.");
  const tag = githubReleaseField("tag").value;
  const title = githubReleaseField("title").value;
  const body = githubReleaseField("body").value;
  if (!validGitHubReleaseTag(tag)) throw new Error("Enter the exact name of one existing GitHub tag.");
  if (!validGitHubReleaseText(title, body)) throw new Error("Enter a release title and optional notes of up to 16,000 UTF-8 bytes.");
  if (!githubReleaseField("risk").checked) throw new Error("Acknowledge that the tag can move during draft creation.");
  return { operation: githubDraftReleaseOperation, bindingId: githubDraftReleaseWriter.bindingId, tag, title, body,
    prerelease: githubReleaseField("prerelease").checked, acceptTagRace: true };
}

function driveShareAction() {
  if (!driveShareWriter || driveShareAccessError) throw new Error("Allow Drive viewer sharing for this phone on your Mac first.");
  const recipientEmail = $("drive-file-share-recipient").value.toLowerCase();
  if (!validDriveShareEmail(recipientEmail)) throw new Error("Enter a single email address for the viewer.");
  if (recipientEmail === driveShareWriter.actor) throw new Error("Choose a viewer address different from the Drive owner’s address.");
  if (!$("drive-file-share-risk").checked) throw new Error("Acknowledge the sharing and notification risks.");
  const { bindingId, fileId } = driveShareWriter;
  return { operation: driveShareOperation, bindingId, fileId, recipientEmail, recipientAudience: driveShareAudience, role: "reader", acceptSharingRisks: true };
}

function calendarAction() {
  if (!calendarWriter) throw new Error("Allow Calendar write access on the Mac before reviewing an event.");
  const { bindingId, actor, calendarId } = calendarWriter;
  const allDay = $("calendar-all-day").checked;
  const time = id => {
    const value = $(id).value;
    return !allDay && value.length === 16 ? `${value}:00` : value;
  };
  const reminder = $("calendar-reminder").value;
  return { operation: "calendar.create", bindingId, actor, calendarId, summary: $("calendar-title").value,
    start: time("calendar-start"), end: time("calendar-end"), timeZone: $("calendar-zone").value.trim(), allDay,
    attendees: $("calendar-guests").value.split(",").map(value => value.trim()).filter(Boolean), notificationLevel: $("calendar-notify").value,
    useDefaultReminders: reminder === "default", overrideReminders: reminder === "popup" ? [{ method: "popup", minutes: $("calendar-minutes").valueAsNumber }] : [] };
}

function slackAction(operation) {
  const select = $("slack-workspace");
  const direct = operation === "slack.dm";
  return { operation, bindingId: select.value, text: $(direct ? "slack-dm-text" : "prompt").value,
    ...(direct ? { userId: select.selectedOptions[0]?.dataset.userId, channelLink: $("slack-dm-link").value.trim().replace(/\/$/, ""),
      recipientId: $("slack-dm-recipient").value }
      : operation === "slack.post" ? { userId: select.selectedOptions[0]?.dataset.userId, channelLink: $("slack-channel").value.trim() }
        : { threadLink: $("slack-thread").value.trim() }) };
}

function commandBody() {
  requestId ??= crypto.randomUUID();
  const prompt = $("prompt").value.trim();
  const mode = $("mode").value;
  const runner = $("runner").value;
  if (mode === slackReadMode) {
    const workspace = selectedSlackReadWorkspace();
    const query = $("slack-read-channel").value.trim();
    if (!workspace || !slackReadChannel(query, workspace)) throw new Error("Choose a channel ID or a link from the selected Slack workspace.");
    const start = new Date($("slack-read-start").value);
    const end = new Date($("slack-read-end").value);
    const duration = end - start;
    if (!(duration > 0 && duration <= 7 * 86_400_000)) throw new Error("Choose a date range of up to seven days.");
    return { requestId, mode, runner, bindingId: workspace.bindingId, query, timeMin: start.toISOString(), timeMax: end.toISOString() };
  }
  if (mode === "calendar-create") return { requestId, mode: "external-action", runner, action: calendarAction() };
  if (mode === "gmail-send") return { requestId, mode: "external-action", runner, action: gmailAction() };
  if (mode === "gmail-reply") return { requestId, mode: "external-action", runner, action: gmailReplyAction() };
  if (mode === "drive-folder") return { requestId, mode: "external-action", runner, action: driveAction() };
  if (mode === "drive-text") return { requestId, mode: "external-action", runner, action: driveTextAction() };
  if (mode === driveTextUploadMode) return { requestId, mode: "external-action", runner, action: driveTextUploadAction() };
  if (mode === driveShareMode) return { requestId, mode: "external-action", runner, action: driveShareAction() };
  if (mode === githubDraftReleaseMode) return { requestId, mode: "external-action", runner, action: githubDraftReleaseAction() };
  const operation = slackOperation(mode);
  if (operation) return { requestId, mode: "external-action", runner, action: slackAction(operation) };
  const body = { requestId, prompt, mode, runner };
  if (runner === "cloud") {
    if (mode !== "chat" || !cloudProvider) throw new Error("Free or own key answers cover plain chat, after you approve a provider on the Mac.");
    body.cloudProvider = cloudProvider.id;
  }
  if (mode === "file") body.operation = { path: $("file-path").value.trim(), content: $("file-content").value, check: $("file-check").value };
  if (mode === "reminder") {
    const at = new Date($("reminder-at").value).getTime();
    if (!Number.isFinite(at) || at <= Date.now()) throw new Error("Choose a future reminder time.");
    body.reminder = { title: prompt, at };
  }
  return body;
}

function currentDraft() {
  requestId ??= crypto.randomUUID();
  draftId ??= crypto.randomUUID();
  const mode = $("mode").value;
  return {
    requestId,
    draftId,
    prompt: mode === "calendar-create" ? "" : $("prompt").value,
    mode,
    runner: preferredRunner,
    ...(mode === "file" ? {
      path: $("file-path").value, content: $("file-content").value, check: $("file-check").value,
    } : {}),
    ...(mode === "reminder" ? { reminderAt: $("reminder-at").value } : {}),
    ...(mode === "calendar-create" ? { calendar: { allDay: $("calendar-all-day").checked,
      fields: Object.fromEntries(calendarFields.map(id => [id, $(id).value])) } } : {}),
  };
}

function restoreDraft() {
  if (!device) return;
  const draft = readStorage("localStorage", deviceDraftKey(device.deviceId));
  $("clear-draft").hidden = !draft;
  if (!draft || !["chat", "file", "reminder", "calendar-create"].includes(draft.mode)) return;
  $("mode").value = draft.mode;
  preferredRunner = draft.runner === "ollama" ? "ollama" : "business";
  $("prompt").value = typeof draft.prompt === "string" ? draft.prompt.slice(0, 3000) : "";
  $("file-path").value = typeof draft.path === "string" ? draft.path.slice(0, 120) : "";
  $("file-content").value = typeof draft.content === "string" ? draft.content.slice(0, 60000) : "";
  $("file-check").value = ["text", "json", "javascript"].includes(draft.check) ? draft.check : "text";
  $("reminder-at").value = typeof draft.reminderAt === "string" ? draft.reminderAt : "";
  $("slack-workspace").value = "";
  requestId = uuid.test(draft.requestId) ? draft.requestId : null;
  draftId = uuid.test(draft.draftId) ? draft.draftId : requestId;
  if (draft.mode === "calendar-create" && draft.calendar) {
    $("calendar-all-day").checked = draft.calendar.allDay === true;
    updateCalendarInputs();
    for (const id of calendarFields) {
      const value = draft.calendar.fields?.[id];
      if (typeof value === "string") $(id).value = value.slice(0, $(id).maxLength > 0 ? $(id).maxLength : 100);
    }
  }
  commandFields();
  renderSlackDestinations();
  message("draft-status", "Restored the draft saved on this phone.");
}

$("save-draft").addEventListener("click", () => {
  if (!device || usesPrivateDraft($("mode").value)) return;
  const draft = currentDraft();
  if (!draft.prompt.trim() && !draft.path && !draft.content && !draft.reminderAt &&
      !["calendar-title", "calendar-start", "calendar-end", "calendar-guests"].some(id => draft.calendar?.fields[id])) {
    message("draft-status", "Enter a command before saving a draft.");
    return;
  }
  const saved = saveStorage("localStorage", deviceDraftKey(device.deviceId), draft);
  $("clear-draft").hidden = !saved;
  message("draft-status", saved ? "Saved on this phone. Review it when your Mac is reachable." : "This browser could not save the draft. It is kept in this tab.");
});

$("clear-draft").addEventListener("click", () => {
  if (!device) return;
  const cleared = saveStorage("localStorage", deviceDraftKey(device.deviceId), null);
  $("clear-draft").hidden = cleared;
  message("draft-status", cleared ? "Saved copy cleared. The current draft is kept in this tab." : "This browser could not clear the saved draft.");
});

function calendarReviewDetails(calendar) {
  if (!calendar) return [];
  const reminders = calendar.useDefaultReminders ? "Calendar defaults" : (calendar.overrideReminders ?? [])
    .map(item => `${item.method === "popup" ? "Popup" : "Email"} ${item.minutes} min before the event`).join(", ");
  const eventTime = value => typeof value === "string" ? value.replace("T", " ") : "";
  return [
    ["Calendar", calendar.calendarId], ["Account", calendar.actor], ["Event title", calendar.summary],
    ["Visibility", calendar.visibility === "private" ? "Private" : ""],
    [calendar.allDay ? "Start date" : "Start", eventTime(calendar.start)],
    [calendar.allDay ? "End date (exclusive)" : "End", eventTime(calendar.end)],
    ["Time zone", calendar.timeZone], ["Guests", calendar.attendees?.join(", ") || "None"],
    ["Guest email notifications", calendarNotifications[calendar.notificationLevel]], ["Reminders", reminders || "None"],
  ];
}

function matchingCalendarReview(action, calendar) {
  if (calendar?.visibility !== "private" || !["bindingId", "actor", "calendarId", "summary", "start", "end", "allDay", "notificationLevel", "useDefaultReminders"]
    .every(key => action[key] === calendar[key]) || !Array.isArray(calendar.attendees) || !Array.isArray(calendar.overrideReminders)) return false;
  const reminders = calendar.overrideReminders;
  if (calendar.attendees.length !== action.attendees.length || ![...action.attendees].sort().every((guest, index) => guest === calendar.attendees[index]) ||
      reminders.length !== action.overrideReminders.length || !action.overrideReminders.every((item, index) =>
        item.method === reminders[index]?.method && item.minutes === reminders[index]?.minutes)) return false;
  try {
    const canonical = timeZone => new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone;
    return !!calendar.timeZone && canonical(action.timeZone) === canonical(calendar.timeZone);
  } catch { return false; }
}

const gmailRecipientFields = ["to", "cc", "bcc"];
const gmailMessageFields = ["actor", "subject", "body"];

function hasGmailMessage(gmail) {
  const reply = gmail?.replyThreadId !== undefined;
  return typeof gmail?.bindingId === "string" && /^[a-f0-9]{48}$/.test(gmail.bindingId) && Object.keys(gmail).length === (reply ? 8 : 7) &&
    (!reply || (typeof gmail.replyThreadId === "string" && gmailReceiptId.test(gmail.replyThreadId) && gmail.to?.length === 1 &&
      gmail.cc?.length === 0 && gmail.bcc?.length === 0)) &&
    gmailMessageFields.every(key => typeof gmail[key] === "string" && gmail[key].trim()) && gmail.to?.length > 0 &&
    gmailRecipientFields.every(key => Array.isArray(gmail[key]) && gmail[key].every(address => typeof address === "string" && address));
}

function matchingGmailReview(action, gmail) {
  return hasGmailMessage(gmail) && gmail.replyThreadId === undefined && gmail.bindingId === action.bindingId && gmailMessageFields.every(key => gmail[key] === action[key]) &&
    gmailRecipientFields.every(key => gmail[key].length === action[key].length && gmail[key].every((address, index) => address === action[key][index]));
}

function matchingGmailReplyReview(action, gmail, target) {
  return !!target && target.id === action.replyAccessId && hasGmailMessage(gmail) && gmail.replyThreadId === target.threadId &&
    gmail.actor === target.actor && gmail.to[0] === target.to && gmail.subject === target.subject && gmail.body === action.body;
}

function renderGmailDetails(section, gmail) {
  $(section).hidden = !gmail;
  metadata(section + "-details", gmail ? [["From", gmail.actor], ["To", gmail.to.join(", ")], ["Cc", gmail.cc.join(", ") || "None"],
    ["Bcc", gmail.bcc.join(", ") || "None"], ["Subject", gmail.subject], ["Gmail reply thread ID", gmail.replyThreadId]] : []);
  message(section + "-body", gmail?.body);
}

const driveReviewFields = ["actor", "parentId", "name", "acceptParentMetadataVisibility"];

function hasDriveFolder(drive) {
  return !!drive && Object.keys(drive).length === driveReviewFields.length && typeof drive.actor === "string" &&
    /^[^\s@]+@[^\s@]+$/.test(drive.actor) && safeDriveId(drive.parentId) && validDriveName(drive.name) && drive.acceptParentMetadataVisibility === true;
}

function renderDriveDetails(section, drive, parentName) {
  $(section).hidden = !drive;
  metadata(section + "-details", drive ? [["Google account", drive.actor], ["Parent folder", parentName], ["Parent folder ID", drive.parentId],
    ["New folder name", drive.name], ["Folder contents", "Empty"],
    ["Name visibility", "People with access to the parent may see the folder name and existence"]] : []);
}

function hasDriveTextAction(drive) {
  return drive?.operation === driveTextOperation && validDriveTextFile(drive, drive.name) &&
    drive.approvedAudience === "owner-only" && drive.acceptConcurrentSharingRisk === true &&
    typeof drive.previousSha256 === "string" && sha256.test(drive.previousSha256) &&
    typeof drive.contentSha256 === "string" && sha256.test(drive.contentSha256) &&
    drive.previousSha256 !== drive.contentSha256 && (driveTextBytes(drive.content)?.length ?? 0) > 0;
}

function hasDriveTextUploadAction(drive) {
  return drive?.operation === driveTextUploadOperation && typeof drive.actor === "string" && /^[^\s@]+@[^\s@]+$/.test(drive.actor) &&
    safeDriveId(drive.parentId) && validDriveTextName(drive.parentName) && validDriveTextName(drive.name) &&
    drive.approvedAudience === "owner-only" && drive.acceptConcurrentSharingRisk === true &&
    typeof drive.contentSha256 === "string" && /^[a-f0-9]{64}$/.test(drive.contentSha256);
}

const driveTextDigest = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");

async function matchingDriveTextReview(drive, action, writer) {
  if (!hasDriveTextAction(drive) || !writer || drive.actor !== writer.actor || drive.name !== writer.fileName ||
      drive.fileId !== writer.fileId || drive.parentId !== writer.parentId || drive.content !== action.content) return false;
  const previousBytes = driveTextBytes(drive.previousText);
  if (!previousBytes) return false;
  const [previousSha256, contentSha256] = await Promise.all([driveTextDigest(previousBytes), driveTextDigest(driveTextBytes(action.content))]);
  return previousSha256 === drive.previousSha256 && contentSha256 === drive.contentSha256;
}

function driveTextUploadDetails(drive) {
  return drive ? [...driveUploadParentDetails(drive), ["New file name", drive.name], ["Text SHA-256", drive.contentSha256],
    ["Observed parent access during review", "Owner only"], ["Sharing", "Sharing can change while Drive creates the file"]] : [];
}

function renderDriveTextUploadReview(drive) {
  $("review-drive-text-upload").hidden = !drive;
  metadata("review-drive-text-upload-details", driveTextUploadDetails(drive));
  $("review-drive-text-upload-after").textContent = drive?.content ?? "";
}

function driveTextDetails(drive) {
  return drive ? [...driveTextTargetDetails(drive, drive.name), ["Observed access during review", "Owner only"],
    ["Current text SHA-256", drive.previousSha256], ["Replacement text SHA-256", drive.contentSha256],
    ["Sharing", "Sharing can change while Drive saves the replacement"]] : [];
}

function renderDriveTextReview(drive) {
  $("review-drive-text").hidden = !drive;
  metadata("review-drive-text-details", driveTextDetails(drive));
  $("review-drive-text-before").hidden = !drive?.previousText;
  $("review-drive-text-before").textContent = drive?.previousText ?? "";
  $("review-drive-text-empty").hidden = !drive || drive.previousText !== "";
  $("review-drive-text-after").textContent = drive?.content ?? "";
}

function renderSlackBatchReview(rows) {
  $("review-slack-batch").hidden = !rows;
  $("review-slack-batch-steps").replaceChildren(...(rows ?? []).map(slackBatchItem));
}

function githubDraftReleaseDetails(release) {
  return release ? [...githubReleaseRepositoryDetails(release), ["Release title", release.title], ["Existing tag", release.tag],
    ["Tag object SHA", release.tagObjectSha], ["Tagged commit SHA", release.commitSha], ["Release state", "Draft"],
    ["Prerelease", release.prerelease ? "Yes" : "No"], ["Draft audience", "People with push access to the repository"],
    ["Tag risk", "The tag can move while GitHub creates the draft"]] : [];
}

function renderGitHubDraftReleaseReview(release) {
  $("review-github-draft-release").hidden = !release;
  metadata("review-github-draft-release-details", githubDraftReleaseDetails(release));
  message("review-github-draft-release-body", release?.body);
  $("review-github-draft-release-empty").hidden = !release || !!release.body;
}

function driveShareDetails(share) {
  return share ? [...driveTextTargetDetails(share, share.name), ["Reviewed text SHA-256", share.contentSha256], ["Reviewed text size", `${share.bytes} UTF-8 bytes`],
    ["Viewer address", share.recipientEmail], ["Access", "Viewer"], ["Address may resolve to", "A Google user or group"]] : [];
}

const driveShareFileUrl = fileId => `https://drive.google.com/file/d/${fileId}/view`;

function renderDriveShareReview(share) {
  $("review-drive-file-share").hidden = !share;
  metadata("review-drive-file-share-details", driveShareDetails(share));
  message("review-drive-file-share-risk-note", share ? $("drive-file-share-risk-note").textContent : "");
  const link = $("review-drive-file-share-link");
  if (share) link.href = driveShareFileUrl(share.fileId);
  else link.removeAttribute("href");
}

function paintThread() {
  renderThread($("conversation"), thread, {
    linkFor: id => pathFor("task", id),
    onStop: async turn => {
      try {
        await api("/api/tasks/" + encodeURIComponent(turn.taskId) + "/cancel", {});
        void refreshNow();
      } catch (error) {
        thread.step(turn.key, error.status === 0 ? "Not stopped. Your Mac is offline." : "Not stopped. Open the task.");
      }
    },
  });
}

// A task that finished or stopped for a question is read once, through the same route as its own page.
function followThread(tasks) {
  for (const id of thread.update(tasks)) {
    void api("/api/tasks/" + encodeURIComponent(id)).then(task => thread.result(task), () => thread.missed(id));
  }
}

// Commands still waiting in the outbox are part of the conversation, also after the page was reopened.
function showQueued() {
  for (const { path, body } of saved?.outbox.pending() ?? []) {
    if (path === "/api/commands/understand") thread.add(body.requestId, body.text, "Waiting for your Mac");
  }
}

function paintChips() {
  renderChips($("command-chips"), chipItems, {
    empty: !$("prompt").value.trim() && !$("command-form").hidden,
    onChoose: () => {
      pushPage("/?view=inbox");
      navigate();
      void loadInbox().then(() => { if (screen === "inbox" && !$("suggestion-list-section").hidden) $("suggestions-title").focus(); });
    },
  });
}

async function loadChips() {
  const paired = device;
  try {
    const { items } = await api("/api/suggestions");
    if (device !== paired) return;
    chipItems = Array.isArray(items) ? items : [];
    paintChips();
  } catch { /* Suggestions are also in the Inbox. */ }
}

function renderCommand() {
  const receipt = !$("receipt").hidden;
  const hour = new Date().getHours();
  $("command-title").textContent = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  $("understood").hidden = !understoodVisible || !!preview || !!pending || receipt;
  // The composer stays under the conversation; only an approval in progress takes its place.
  $("command-form").hidden = !!preview || !!pending;
  $("review").hidden = !preview || !!pending || receipt;
  $("pending").hidden = !pending || receipt;
  $("retry-approved").hidden = !pending || retryableHandle !== pending;
  $("routines").hidden = !routines.length || !!pending || !!preview || receipt;
  const gmail = preview?.body.action?.operation === "gmail.send";
  const gmailReply = gmail && !!preview.body.action.replyAccessId;
  const drive = preview?.body.action?.operation === driveOperation;
  const driveText = preview?.body.action?.operation === driveTextOperation;
  const driveTextUpload = preview?.body.action?.operation === driveTextUploadOperation;
  const driveShare = preview?.body.action?.operation === driveShareOperation;
  const githubRelease = preview?.body.action?.operation === githubDraftReleaseOperation;
  const batch = preview?.body.mode === slackBatchMode;
  renderSlackBatchControls();
  renderGmailDetails("review-gmail", gmail ? preview.view.gmail : null);
  $("review-gmail-heading").textContent = gmailReply ? "Exact Gmail thread reply" : "Exact Gmail message";
  renderDriveDetails("review-drive", drive ? preview.view.drive : null, drive ? preview.parentName : null);
  renderDriveTextReview(driveText ? preview.view.driveText : null);
  renderDriveTextUploadReview(driveTextUpload ? preview.view.driveUpload : null);
  renderDriveShareReview(driveShare ? preview.view.driveShare : null);
  renderGitHubDraftReleaseReview(githubRelease ? preview.view.githubRelease : null);
  renderSlackBatchReview(batch ? preview.view.batch : null);
  if (!preview) {
    metadata("review-scope", []);
    message("review-reply-text");
    paintShareChips();
    return;
  }
  const { view, body } = preview;
  const calendar = body.action?.operation === "calendar.create";
  const posting = body.action?.operation === "slack.post";
  const direct = body.action?.operation === "slack.dm";
  const slack = posting || direct || body.action?.operation === "slack.reply";
  message("review-summary", valueText(view.summary) || body.prompt);
  metadata("review-scope", [
    ["Requested work", body.prompt && valueText(view.summary) !== body.prompt ? body.prompt : null],
    ["Scope", valueText(view.scope)],
    ["Destination", body.mode === slackReadMode ? null : valueText(view.destination)],
    ...(body.mode === slackReadMode ? slackReadDetails(view.slackRead) : []),
    ["Slack thread", body.action?.threadLink],
    ["Public Slack channel", posting ? body.action.channelLink : null],
    ["Slack direct conversation", direct ? view.slackDirect.channelLink : null],
    ["Recipient’s Slack member ID", direct ? view.slackDirect.recipientId : null],
    ["Folder", body.operation ? "New isolated task folder on your Mac" : null],
    ["File", body.operation?.path],
    ["Reminder", body.reminder ? formatDate(body.reminder.at) : null],
  ]);
  const checks = Array.isArray(view.checks) ? view.checks.map(valueText).filter(Boolean) : [valueText(view.checks)].filter(Boolean);
  replaceList("review-checks", checks);
  $("review-checks-wrap").hidden = !checks.length;
  $("review-file").hidden = !body.operation;
  message("review-file-content", body.operation?.content);
  $("review-calendar").hidden = !calendar;
  metadata("review-calendar-details", calendarReviewDetails(calendar ? view.calendar : null));
  $("review-reply").hidden = !slack;
  $("review-reply-heading").textContent = direct ? "Exact direct message to send" : posting ? "Exact post to send" : "Exact reply to send";
  message("review-reply-text", slack ? view.text : "");
  $("approve").textContent = body.mode === slackReadMode ? "Approve Slack history read" : driveShare ? "Approve Drive viewer share" : githubRelease ? "Approve GitHub draft release" : batch ? "Approve and send Slack batch" : driveTextUpload ? "Approve Drive text upload" : driveText ? "Approve Drive text replacement" : drive ? "Approve Drive folder" : gmailReply ? "Approve and send Gmail reply" : gmail ? "Approve and send email" : calendar ? "Approve Calendar event" : direct ? "Approve and send Slack DM"
    : posting ? "Approve and post to Slack" : slack ? "Approve and send reply" : "Approve and run";
  paintChips();
  paintShareChips();
}

function clearDraft() {
  activeVoiceReviewId = undefined;
  releaseHold();
  preview = null;
  closeSlackReadComposer();
  clearDriveTextDraft();
  clearDriveTextUploadDraft();
  clearDriveShareDraft();
  clearGitHubDraftReleaseDraft();
  clearGmailReplyDraft(true);
  clearSlackBatch();
  renderGmailDetails("review-gmail", null);
  renderDriveDetails("review-drive", null);
  renderDriveTextReview(null);
  renderDriveTextUploadReview(null);
  renderDriveShareReview(null);
  renderGitHubDraftReleaseReview(null);
  metadata("review-scope", []);
  message("review-reply-text");
  requestId = null;
  draftId = null;
  $("command-form").reset();
  preferredRunner = "business";
  understood = null;
  understoodVisible = false;
  $("auto-understand").checked = autoPreference();
  commandFields();
  $("clear-draft").hidden = !device || !readStorage("localStorage", deviceDraftKey(device.deviceId));
  message("draft-status", "Save only if this device can keep these command contents.");
  message("command-status");
  message("command-error");
}

$("mode").addEventListener("change", () => {
  if (!applyingIntent) {
    understood = null;
    understoodVisible = false;
    releaseHold();
  }
  if (composerMode === slackReadMode) closeSlackReadComposer();
  $("drive-folder-visibility").checked = false;
  clearDriveTextDraft();
  clearDriveTextUploadDraft();
  if ([githubDraftReleaseMode, driveShareMode].includes(composerMode)) $("review-command").disabled = busy;
  clearDriveShareDraft();
  clearGitHubDraftReleaseDraft();
  clearGmailReplyDraft(true);
  if (slackOperation(composerMode) && (composerMode !== "slack-dm" || slackBatchDrafts.length)) clearSlackComposer();
  if (!slackOperation($("mode").value)) clearSlackBatch();
  renderCommand();
  $("slack-workspace").value = "";
  commandFields();
  renderSlackDestinations();
  if (isExternalMode($("mode").value)) void loadExternalActions();
  if ($("mode").value === slackReadMode) void loadSlackReadAccess();
});
$("gmail-reply-target").addEventListener("change", () => {
  clearGmailReplyDraft();
  message("command-error");
  renderGmailReplyAccess();
});
$("drive-folder-name").addEventListener("input", () => { $("drive-folder-visibility").checked = false; });
$("drive-text-content").addEventListener("input", () => { $("drive-text-sharing-risk").checked = false; });
for (const suffix of ["name", "content"]) $(`drive-text-upload-${suffix}`).addEventListener("input", () => {
  $("drive-text-upload-sharing-risk").checked = false;
});
for (const [field, event] of [["recipient", "input"], ["risk", "change"]]) $(`drive-file-share-${field}`).addEventListener(event, () => {
  driveShareDraftVersion++;
  if (field === "recipient") $("drive-file-share-risk").checked = false;
  if (preview?.body.action?.operation === driveShareOperation) {
    preview = null;
    requestId = null;
    renderCommand();
  }
});
for (const field of githubReleaseFormFields) githubReleaseField(field).addEventListener(["prerelease", "risk"].includes(field) ? "change" : "input", () => {
  githubDraftReleaseRevision++;
  if (field !== "risk") githubReleaseField("risk").checked = false;
  if (preview?.body.action?.operation === githubDraftReleaseOperation) {
    preview = null;
    requestId = null;
    renderCommand();
  }
});
$("calendar-all-day").addEventListener("change", updateCalendarInputs);
$("calendar-reminder").addEventListener("change", updateCalendarInputs);
$("runner").addEventListener("change", () => { preferredRunner = $("runner").value; });
function editedDraft(event) {
  requestId = null;
  if (!applyingIntent && event.target.id === "prompt" && understood && $("mode").value === "chat") {
    understood = null;
    understoodVisible = false;
    releaseHold();
    renderCommand();
    commandFields();
  }
  if (["slack-read-channel", "slack-read-start", "slack-read-end"].includes(event.target.id)) slackReadVersion++;
  if (!$("clear-draft").hidden) message("draft-status", "Unsaved changes in this tab. Save again to update the copy on this phone.");
  renderExactSlackReply();
}
// A new review or approval takes the place of the last receipt; otherwise the receipt would keep its card hidden.
for (const [id, type] of [["command-form", "submit"], ["slack-batch-review", "click"], ["slack-exact-reply-send", "click"], ["routine-list", "click"]]) {
  $(id).addEventListener(type, () => { $("receipt").hidden = true; }, true);
}
function paintShareChips() {
  if (!$("prompt").value.trim()) shared = false;
  $("share-chips").hidden = !shared || $("command-form").hidden;
}
for (const chip of $("share-chips").querySelectorAll("button")) {
  chip.addEventListener("click", () => {
    if (!shared || busy || pending) return;
    // A second choice replaces the first line; text the owner edited is kept.
    const body = $("prompt").value.replace(/^(Summarize this|Save this to Drive|Reply to this):\n\n/, "");
    $("prompt").value = `${chip.textContent}:\n\n${body}`.slice(0, 3000);
    $("prompt").dispatchEvent(new Event("input", { bubbles: true }));
    $("prompt").focus();
  });
}
// The Quick Settings tile and widget call this: Command, with the composer ready. Nothing is sent.
window.personalAgentAsk = () => {
  if (!device) return "Pair this phone with your Mac first.";
  drawer.close();
  if (screen !== "command") {
    pushPage("/?view=command");
    navigate(false);
  }
  if (!$("command-form").hidden) $("prompt").focus();
  return "ok";
};

// The Android app calls this. It answers "ok" or why the text was not added, and never sends anything.
window.personalAgentShare = value => {
  const text = typeof value === "string" ? value.trim().slice(0, 3000) : "";
  if (!text) return "There was nothing to add.";
  if (!device) return "Pair this phone with your Mac first.";
  if (busy || pending || preview || autoRun || understoodVisible) return "Finish the current request first.";
  drawer.close();
  if (screen !== "command") {
    pushPage("/?view=command");
    navigate(false);
  }
  const typed = $("mode").value === "chat" ? $("prompt").value.trim() : "";
  if ($("mode").value !== "chat") clearDraft();
  $("receipt").hidden = true;
  shared = true;
  $("prompt").value = (typed ? typed + "\n\n" + text : text).slice(0, 3000);
  $("prompt").dispatchEvent(new Event("input", { bubbles: true }));
  renderCommand();
  message("command-status", "Shared text added. Nothing is sent until you press Send.");
  $("prompt").focus();
  return "ok";
};

$("command-form").addEventListener("input", editedDraft);
$("prompt").addEventListener("input", () => { paintChips(); paintShareChips(); });
$("choose-plugin").addEventListener("click", event => { event.preventDefault(); pushPage("/?view=plugins"); navigate(); });
$("command-form").addEventListener("change", editedDraft);
$("slack-exact-reply-send").addEventListener("click", async event => {
  const account = exactSlackReplyAccount();
  if (!event.isTrusted || !account || !device || busy || pending || preview || screen !== "command") return;
  const currentDevice = device;
  const startedAt = navigation;
  const sendId = crypto.randomUUID();
  requestId = sendId;
  const current = () => device === currentDevice && startedAt === navigation && requestId === sendId &&
    !pending && !preview && matchesSlackBatchAccount(account, exactSlackReplyAccount());
  busy = true;
  let submit = false;
  const form = $("command-form");
  formBusy(form, true);
  message("command-status", "Checking the exact Slack reply…");
  message("command-error");
  try {
    const { action, scope } = exactSlackReplyDetails(account);
    const request = { requestId: sendId, mode: "external-action", runner: "local", action };
    const view = await api("/api/commands/exact-slack-reply", request);
    if (!current()) return;
    const { action: latest } = exactSlackReplyDetails(account);
    if (!["bindingId", "threadLink", "text", "userId"].every(key => latest[key] === action[key])) return;
    const thread = view?.slackThread;
    if (view?.requestId !== sendId || typeof view.digest !== "string" || !sha256.test(view.digest) || view.exactSlackReply !== true ||
        thread?.threadLink !== action.threadLink || thread.workspaceLabel !== account.workspaceLabel || thread.userId !== action.userId ||
        view.text !== action.text || view.destination !== `${account.workspaceLabel} as ${account.userId}` ||
        view.summary !== "Reply to a Slack thread" || view.scope !== scope ||
        !Array.isArray(view.checks) || !view.checks.some(item => typeof item === "string" && item.trim())) {
      throw new Error("The Mac did not confirm the exact Slack sender, thread, and reply.");
    }
    if (view.approvalRequired === false && typeof view.taskId === "string" && uuid.test(view.taskId)) {
      showReceipt({ taskId: view.taskId, created: false }, sendId);
      return;
    }
    if (view.approvalRequired !== true || view.taskId != null) throw new Error("The Mac did not return a matching Slack approval.");
    savePending({ requestId: sendId, digest: view.digest, deviceId: currentDevice.deviceId, at: Date.now() });
    clearSlackComposer();
    submit = true;
  } catch (error) {
    if (current()) {
      message("command-error", error.message);
      if ([403, 409, 410].includes(error.status)) void loadExternalActions();
    }
  } finally {
    formBusy(form, false);
    busy = false;
    commandFields();
    if (!submit && current()) message("command-status");
  }
  if (submit) void checkPending(false);
});
$("slack-batch-add").addEventListener("click", () => {
  const operation = slackOperation($("mode").value);
  if (!operation || busy || pending || slackStatus || slackBatchDrafts.length >= slackBatchMax) return;
  message("command-error");
  try {
    const action = slackAction(operation);
    const review = slackBatchRow(action);
    if (slackBatchDrafts.some(draft => matchingSlackBatchRow(draft.review, review))) throw new Error("This message is already in the batch.");
    slackBatchDrafts = [...slackBatchDrafts, { action, review }];
    clearSlackComposer();
    renderSlackBatchDrafts();
    const count = slackBatchDrafts.length;
    message("slack-batch-status", count === slackBatchMax ? "Five messages ready for review." : `Message ${count} added.`);
    if (count === slackBatchMax) $("slack-batch-review").focus();
  } catch (error) { message("command-error", error.message); }
});

$("slack-batch-review").addEventListener("click", async () => {
  if (busy || pending || !device || !slackOperation($("mode").value) || slackBatchDrafts.length < 2) return;
  const drafts = slackBatchDrafts;
  const startedAt = navigation;
  const currentDevice = device;
  const reviewing = () => device === currentDevice && navigation === startedAt && drafts === slackBatchDrafts;
  busy = true;
  formBusy($("command-form"), true);
  renderSlackBatchControls();
  message("command-status", "Preparing a Slack batch review…");
  message("command-error");
  try {
    await loadExternalActions();
    if (!reviewing()) return;
    if (slackStatus) throw new Error(slackStatus);
    const body = { mode: slackBatchMode, runner: "local", requestId: crypto.randomUUID(), actions: drafts.map(draft => draft.action) };
    const view = await api("/api/commands/preview", body);
    if (!reviewing()) return;
    if (view.requestId !== body.requestId || !sha256.test(view.digest) || view.approvalRequired !== true ||
        !Array.isArray(view.batch) || view.batch.length !== drafts.length ||
        !drafts.every((draft, index) => matchingSlackBatchRow(draft.review, view.batch[index])) ||
        ![view.summary, view.scope, view.destination].every(value => typeof value === "string" && value.trim()) ||
        !Array.isArray(view.checks) || !view.checks.some(item => valueText(item).trim())) {
      throw new Error("The Mac did not return the exact ordered Slack batch for review.");
    }
    preview = { view: { ...view, batch: drafts.map(draft => draft.review) }, body };
    renderCommand();
    $("review-title").focus();
  } catch (error) {
    if (reviewing()) message("command-error", error.message);
  } finally {
    busy = false;
    formBusy($("command-form"), false);
    commandFields();
    if (device === currentDevice && navigation === startedAt) message("command-status");
  }
});

$("command-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (busy || pending || !device) return;
  if (slackOperation($("mode").value) && slackBatchDrafts.length) return;
  if (autoActive()) {
    const text = $("prompt").value.trim();
    if (text) void understandCommand(text, { source: "typed" }, { check: !!shared });
    return;
  }
  const currentDevice = device;
  const slackRead = $("mode").value === slackReadMode;
  const slackVersion = slackReadVersion;
  const route = navigation;
  const requestedWorkspace = slackRead && selectedSlackReadWorkspace();
  const slackReadActive = () => slackReadVersion === slackVersion && navigation === route && !document.hidden &&
    $("mode").value === slackReadMode && selectedSlackReadWorkspace()?.bindingId === requestedWorkspace?.bindingId;
  const replyRevision = gmailReplyRevision;
  const replyMode = $("mode").value === "gmail-reply";
  const uploadRevision = driveTextUploadDraftVersion;
  const uploadMode = $("mode").value === driveTextUploadMode;
  const shareRevision = driveShareDraftVersion;
  const sharing = $("mode").value === driveShareMode;
  const githubReleaseRevision = githubDraftReleaseRevision;
  const githubReleaseMode = $("mode").value === githubDraftReleaseMode;
  const form = event.currentTarget;
  busy = true;
  message("command-status", "Preparing a review…");
  message("command-error");
  try {
    const body = commandBody();
    const calendar = body.action?.operation === "calendar.create";
    const gmail = body.action?.operation === "gmail.send";
    const reviewedGmailReply = replyMode ? gmailReplyTarget() : null;
    const drive = body.action?.operation === driveOperation;
    const driveText = body.action?.operation === driveTextOperation;
    const direct = body.action?.operation === "slack.dm";
    const slack = !!slackOperation($("mode").value);
    const expectedSlackSender = slack && $("slack-workspace").selectedOptions[0]?.textContent;
    const reviewedDrive = drive && driveWriter;
    const reviewedTextWriter = driveText && driveTextWriter;
    const reviewedTextVersion = driveTextDraftVersion;
    const uploadWriter = uploadMode && driveTextUploadWriter;
    const shareWriter = sharing && driveShareWriter;
    const shareReviewActive = () => shareRevision === driveShareDraftVersion && $("mode").value === driveShareMode &&
      driveTextFields.every(field => shareWriter?.[field] === driveShareWriter?.[field]);
    const releaseWriter = githubReleaseMode && githubDraftReleaseWriter;
    const releaseReviewActive = () => githubReleaseRevision === githubDraftReleaseRevision && $("mode").value === githubDraftReleaseMode &&
      releaseWriter?.bindingId === githubDraftReleaseWriter?.bindingId && sameGitHubReleaseRepository(releaseWriter, githubDraftReleaseWriter);
    const uploadReviewActive = () => uploadRevision === driveTextUploadDraftVersion && $("mode").value === driveTextUploadMode &&
      driveParentFields.every(key => uploadWriter?.[key] === driveTextUploadWriter?.[key]);
    const textReviewActive = () => reviewedTextVersion === driveTextDraftVersion && $("mode").value === "drive-text" &&
      driveTextFields.every(key => reviewedTextWriter?.[key] === driveTextWriter?.[key]);
    formBusy(form, true);
    const view = await api("/api/commands/preview", body, driveText || uploadMode || sharing || githubReleaseMode ? { timeout: 50_000 } : undefined);
    if (device !== currentDevice || (slackRead && !slackReadActive()) || (driveText && !textReviewActive()) || (replyMode && (replyRevision !== gmailReplyRevision ||
        $("mode").value !== "gmail-reply" || !sameGmailReply(reviewedGmailReply, gmailReplyTarget()))) || (uploadMode && !uploadReviewActive()) ||
        (sharing && !shareReviewActive()) || (githubReleaseMode && !releaseReviewActive())) return settleAuto("error", "The command changed before it could run.");
    if (view.requestId === body.requestId && view.approvalRequired === false && uuid.test(view.taskId)) {
      showReceipt({ taskId: view.taskId, created: false }, body.requestId, usesPrivateDraft($("mode").value) ? undefined : draftId);
      settleAuto("started");
      return;
    }
    if (view.requestId !== body.requestId || !sha256.test(view.digest) || view.approvalRequired !== true) {
      throw new Error("The Mac did not return a matching review.");
    }
    if (slackRead && (!slackReadDetails(view.slackRead).length || view.slackRead.bindingId !== body.bindingId ||
        view.slackRead.workspaceLabel !== requestedWorkspace.workspaceLabel || view.slackRead.channelId !== slackReadChannel(body.query, requestedWorkspace) ||
        view.slackRead.timeMin !== body.timeMin || view.slackRead.timeMax !== body.timeMax || view.destination !== requestedWorkspace.workspaceLabel ||
        !Array.isArray(view.checks) || !view.checks.some(valueText))) {
      throw new Error("The Mac did not return the exact Slack workspace, channel, and dates for review.");
    }
    if (calendar && (!matchingCalendarReview(body.action, view.calendar) || !Array.isArray(view.checks) || !view.checks.some(valueText))) {
      throw new Error("The Mac did not return the exact Calendar event and checks for review.");
    }
    if (gmail && (!(replyMode ? matchingGmailReplyReview(body.action, view.gmail, reviewedGmailReply) : matchingGmailReview(body.action, view.gmail)) ||
        !Array.isArray(view.checks) || !view.checks.some(item => valueText(item).trim()))) {
      throw new Error(replyMode ? "The Mac did not return the exact Gmail thread, sender, recipient, subject, and reply for review."
        : "The Mac did not return the exact Gmail sender, recipients, subject and message for review.");
    }
    if (drive && (!hasDriveFolder(view.drive) || !driveReviewFields.every(key => view.drive[key] === body.action[key]) ||
        !reviewedDrive || ["bindingId", "actor", "parentId", "parentName"].some(key => reviewedDrive[key] !== driveWriter?.[key]) ||
        !Array.isArray(view.checks) || !view.checks.some(item => valueText(item).trim()))) {
      throw new Error("The Mac did not return the exact Drive parent, account, and folder for review.");
    }
    if (driveText) {
      const exact = await matchingDriveTextReview(view.driveText, body.action, reviewedTextWriter);
      if (device !== currentDevice || !textReviewActive()) return;
      if (view.driveText?.previousText === body.action.content) {
        clearDriveTextDraft();
        throw new Error("The replacement matches the current Drive text. Enter different text to review a change.");
      }
      if (!exact || !Array.isArray(view.checks) || !view.checks.some(item => valueText(item).trim())) {
        throw new Error("The Mac did not return the exact Drive file, text and hashes for review.");
      }
    }
    if (uploadMode) {
      const upload = view.driveUpload;
      if (!hasDriveTextUploadAction(upload) || !uploadWriter || !["actor", "parentId", "parentName"].every(key => upload[key] === uploadWriter[key]) ||
          upload.name !== body.action.name || upload.content !== body.action.content || !Array.isArray(view.checks) || !view.checks.some(item => valueText(item).trim())) {
        throw new Error("The Mac did not return the exact Drive folder, filename, and text for review.");
      }
      const digest = await driveTextDigest(driveTextBytes(body.action.content));
      if (device !== currentDevice || !uploadReviewActive()) return;
      if (digest !== upload.contentSha256) throw new Error("The file text does not match its review hash.");
    }
    if (sharing && (!isDriveShare(view.driveShare) || !shareWriter || !["actor", "fileId", "parentId"].every(field => view.driveShare[field] === shareWriter[field]) ||
        view.driveShare.name !== shareWriter.fileName || !driveShareRequestFields.every(field => view.driveShare[field] === body.action[field]) ||
        !Array.isArray(view.checks) || !view.checks.some(item => valueText(item).trim()))) {
      throw new Error("The Mac did not return the exact Drive file and recipient for review.");
    }
    if (githubReleaseMode && (!isGitHubDraftRelease(view.githubRelease) || !sameGitHubReleaseRepository(view.githubRelease, releaseWriter) ||
        !githubReleaseInputFields.every(field => view.githubRelease[field] === body.action[field]) ||
        !Array.isArray(view.checks) || !view.checks.some(item => valueText(item).trim()))) {
      throw new Error("The Mac did not return the exact GitHub draft release for review.");
    }
    if (direct && (!slackDirectUrl.test(view.slackDirect?.channelLink) || !slackMemberId.test(view.slackDirect?.recipientId) ||
        !["channelLink", "recipientId", "userId"].every(key => view.slackDirect[key] === body.action[key]))) {
      throw new Error("The Mac did not return the exact Slack direct conversation and recipient for review.");
    }
    if (slack && (view.text !== body.action.text || view.destination !== expectedSlackSender || !valueText(view.scope) ||
        !Array.isArray(view.checks) || !view.checks.some(valueText))) {
      throw new Error("The Mac did not return the exact Slack message, sender, and destination for review.");
    }
    preview = { view, body, ...(drive ? { parentName: reviewedDrive.parentName } : {}), ...(replyMode ? { gmailReplyTarget: reviewedGmailReply } : {}) };
    message("command-status");
    renderCommand();
    if (autoRun) {
      // A safe command the owner typed or said is its own approval; the Mac still checks the pinned digest.
      const reviewed = preview;
      reviewed.auto = true;
      settleAuto("started");
      setTimeout(() => { if (preview === reviewed && !busy && !pending) $("approve").click(); }, 0);
    } else if (screen === "command") $("review-title").focus();
  } catch (error) {
    // understandCommand keeps an automatic command that could not reach the Mac in the outbox.
    const waiting = !!autoRun && error.status === 0;
    settleAuto(error.status === 0 ? "offline" : "error", error.message, error.status);
    if (device !== currentDevice || waiting) return;
    if (slackRead && !slackReadActive()) return;
    if (replyMode && replyRevision !== gmailReplyRevision) return;
    if (replyMode && [403, 409, 410].includes(error.status)) {
      clearGmailReplyDraft(true);
      void loadExternalActions();
    }
    if (uploadMode && uploadRevision !== driveTextUploadDraftVersion) return;
    if (uploadMode && [403, 409, 410].includes(error.status)) {
      clearDriveTextUploadDraft();
      void loadExternalActions();
    }
    if (sharing && shareRevision !== driveShareDraftVersion) return;
    if (sharing && [403, 410].includes(error.status)) {
      clearDriveShareDraft();
      void loadExternalActions();
    }
    if (githubReleaseMode && githubReleaseRevision !== githubDraftReleaseRevision) return;
    if (githubReleaseMode && [403, 410].includes(error.status)) {
      clearGitHubDraftReleaseDraft();
      void loadExternalActions();
    }
    if (error.status === 409 || error.status === 410) requestId = null;
    // An unreachable Mac is not an error in the draft: the top bar already says so.
    message("command-status", error.status === 0 ? "Your Mac did not respond. Your draft is kept in this tab." : "");
    message("command-error", error.status === 0 ? "" : error.message);
  } finally {
    formBusy(form, false);
    busy = false;
    commandFields();
  }
});

$("edit").addEventListener("click", () => {
  if (busy) return;
  if (preview?.body.action?.operation === driveTextOperation) $("drive-text-sharing-risk").checked = false;
  if (preview?.body.action?.operation === driveTextUploadOperation) $("drive-text-upload-sharing-risk").checked = false;
  if (preview?.body.action?.operation === driveShareOperation) $("drive-file-share-risk").checked = false;
  if (preview?.body.action?.operation === githubDraftReleaseOperation) githubReleaseField("risk").checked = false;
  preview = null;
  requestId = null;
  renderCommand();
  $(firstCommandField()).focus();
});

function savePending(value) {
  retryableHandle = null;
  if (value) {
    pending = value;
    if (!saveStorage("localStorage", approvalKey(value.deviceId, value.requestId), value)) {
      saveStorage("sessionStorage", pendingKey, value);
    }
  } else if (pending) {
    saveStorage("localStorage", approvalKey(pending.deviceId, pending.requestId), null);
    const legacy = readStorage("sessionStorage", pendingKey);
    if (legacy?.requestId === pending.requestId) saveStorage("sessionStorage", pendingKey, null);
    pending = readApproval();
  }
}

function showReceipt(receipt, approvedRequestId, approvedDraftId, routine = false) {
  if (saved?.voiceReviews.retire(approvedRequestId)) renderVoiceReviews();
  const savedDraft = device && readStorage("localStorage", deviceDraftKey(device.deviceId));
  if (savedDraft && (savedDraft.requestId === approvedRequestId || (approvedDraftId && savedDraft.draftId === approvedDraftId))) {
    saveStorage("localStorage", deviceDraftKey(device.deviceId), null);
  }
  $("receipt").hidden = false;
  $("receipt-link").href = pathFor("task", receipt.taskId);
  message("receipt-message", receipt.created ? "Your Mac saved the command." : "Recovered the existing task.");
  thread.link(approvedRequestId, receipt.taskId);
  if (syncedToday) followThread(syncedToday);
  // A sync only: a full refresh would also send the next queued command and put its card over this receipt.
  void syncSections(15_000);
  if (routine) {
    message("command-status");
    message("command-error");
  } else clearDraft();
  renderCommand();
  if (screen === "command") $("receipt-title").focus();
}

// Sends or checks the pending approval. Returns "done", "offline" (kept in the outbox) or "busy".
// Only an automatic approval of a safe command is resent by the outbox; an owner-reviewed approval that was interrupted
// keeps its explicit receipt check and retry, so the owner decides after an outage.
async function checkPending(lookupOnly, { queued = false } = {}) {
  if (busy || !device || !pending) return "busy";
  const handle = pending;
  const currentDevice = device;
  let offline = false;
  busy = true;
  retryableHandle = null;
  renderCommand();
  $("recover").disabled = true;
  message("command-status", lookupOnly ? "Checking for a saved receipt…" : "Waiting for your Mac to confirm…");
  message("command-error");
  try {
    const { requestId, routineId, digest } = handle;
    const receipt = lookupOnly ? await api("/api/commands/receipt", { requestId, ...(routineId ? { routineId } : { digest }) })
      : routineId ? await api("/api/routines/" + encodeURIComponent(routineId) + "/run", { requestId })
        : await api("/api/commands/approve", { requestId, digest });
    if (device !== currentDevice || pending !== handle) return "done";
    if (lookupOnly && receipt.taskId === null) {
      // The owner now decides whether to send it again, so a copy waiting in the outbox is dropped.
      for (const item of saved?.outbox.pending() ?? []) {
        if (item.path === "/api/commands/approve" && item.body.requestId === handle.requestId) saved.outbox.done(item.key);
      }
      retryableHandle = handle;
      message("command-status", "No receipt found. Retry only if you still want your Mac to run the approved request.");
      renderCommand();
      if (screen === "command") $("retry-approved").focus();
      return "done";
    }
    if (!uuid.test(receipt.taskId)) throw new Error("The Mac did not return a matching task receipt.");
    savePending(null);
    showReceipt(receipt, handle.requestId, handle.draftId, !!handle.routineId);
    return "done";
  } catch (error) {
    if (device !== currentDevice) return "done";
    if (error.status === 0 && (handle.auto || queued) && !handle.routineId && pending === handle &&
        queueCommand(lookupOnly ? "/api/commands/receipt" : "/api/commands/approve", { requestId: handle.requestId, digest: handle.digest })) {
      offline = true;
      message("command-error");
      return "offline";
    }
    message("command-status");
    if (pending === handle && ([403, 409, 410].includes(error.status) || (handle.routineId && error.status === 404))) {
      savePending(null);
      preview = null;
      requestId = null;
      renderCommand();
      message("command-status", handle.routineId ? "Check the routine’s approval on your Mac." : "Review the current scope before approving again.");
    }
    message("command-error", error.message);
    return "done";
  } finally {
    busy = false;
    $("recover").disabled = false;
    if (pending && retryableHandle !== pending) message("command-status", offline ? offlineLine : "Check for a receipt to see whether your Mac saved the task.");
  }
}

$("approve").addEventListener("click", async () => {
  if (busy || !device || pending || !preview) return;
  const reviewed = preview;
  const currentDevice = device;
  const operation = reviewed.body.action?.operation;
  const reply = !!reviewed.body.action?.replyAccessId;
  const batch = reviewed.body.mode === slackBatchMode;
  if (operation === driveOperation || operation === driveTextOperation || operation === driveTextUploadOperation || operation === driveShareOperation ||
      operation === githubDraftReleaseOperation || batch || reply) {
    if (driveApprovalRequest?.device === currentDevice) return;
    const request = { device: currentDevice };
    driveApprovalRequest = request;
    $("approve").disabled = true;
    try { await loadExternalActions(); }
    finally {
      if (driveApprovalRequest === request) {
        driveApprovalRequest = null;
        $("approve").disabled = false;
      }
    }
    if (device !== currentDevice || preview !== reviewed || pending || busy) return;
    if (operation === driveOperation && !driveWriter) return;
    if (operation === driveTextOperation && (!driveTextWriter || driveTextAccessError)) {
      message("command-error", driveTextAccessError || "Review the current Drive file and approve again.");
      return;
    }
    if (operation === driveTextUploadOperation && (!driveTextUploadWriter || driveTextUploadAccessError)) {
      message("command-error", driveTextUploadAccessError || "Review the current Drive folder and approve again.");
      return;
    }
    if (operation === driveShareOperation && (driveShareAccessError || !$("drive-file-share-risk").checked || !driveShareWriter ||
        driveShareWriter.bindingId !== reviewed.body.action.bindingId ||
        !["actor", "fileId", "parentId"].every(field => reviewed.view.driveShare[field] === driveShareWriter[field]) ||
        reviewed.view.driveShare.name !== driveShareWriter.fileName)) {
      message("command-error", driveShareAccessError || "Review the current Drive viewer sharing access before approving.");
      return;
    }
    if (operation === githubDraftReleaseOperation && (githubDraftReleaseAccessError || !githubReleaseField("risk").checked ||
        githubDraftReleaseWriter?.bindingId !== reviewed.body.action.bindingId ||
        !sameGitHubReleaseRepository(reviewed.view.githubRelease, githubDraftReleaseWriter))) {
      message("command-error", githubDraftReleaseAccessError || "Review the current GitHub draft release access before approving.");
      return;
    }
    if (batch && slackStatus) {
      message("command-error", "Slack access could not be checked. Confirm your Mac is connected and try again.");
      return;
    }
    if (reply && (gmailReplyError || !sameGmailReply(reviewed.gmailReplyTarget, gmailReplyTarget()))) {
      message("command-error", gmailReplyError || "Choose a current Gmail reply before approving.");
      return;
    }
  }
  const privateAction = reviewed.body.mode === slackReadMode || batch || slackActionNames.has(operation) || ["gmail.send", driveOperation, driveTextOperation, driveTextUploadOperation, driveShareOperation,
    githubDraftReleaseOperation].includes(operation);
  savePending({ requestId: reviewed.view.requestId, digest: reviewed.view.digest, deviceId: device.deviceId, ...(privateAction ? {} : { draftId }),
    ...(reviewed.auto ? { auto: true } : {}), at: Date.now() });
  if (reviewed.body.mode === slackReadMode) clearSlackReadDraft();
  if (operation === driveTextOperation) clearDriveTextDraft();
  if (operation === driveTextUploadOperation) clearDriveTextUploadDraft();
  if (operation === driveShareOperation) clearDriveShareDraft();
  if (operation === githubDraftReleaseOperation) clearGitHubDraftReleaseDraft();
  if (reply) clearGmailReplyDraft(true);
  if (batch) {
    clearSlackComposer();
    clearSlackBatch();
  }
  void checkPending(false);
});
$("recover").addEventListener("click", () => void checkPending(true));
$("retry-approved").addEventListener("click", () => {
  if (pending && retryableHandle === pending) void checkPending(false);
});
$("new-command").addEventListener("click", () => {
  $("receipt").hidden = true;
  if (!$("prompt").value) restoreDraft();
  renderCommand();
  if (isExternalMode($("mode").value)) void loadExternalActions();
  if (pending) $("pending-title").focus();
  else $(firstCommandField()).focus();
});

function statusForTask(task) {
  if (task.reason === "android_note_waiting") return "Open Notes from your Mac on this phone to save the approved note.";
  if (task.reason === "agent_approval") return "Check the step below, then approve or decline it.";
  if (task.reason === "agent_failed") return "Send the command again when the agent is ready.";
  if (task.reason === "agent_step_unknown") return "Check with the agent before sending this command again.";
  if (task.mode === slackBatchMode) {
    if (task.reason === "action_outcome_unknown" || (task.reason === "grant_revoked" && task.actionDispatched)) {
      return "Check the unconfirmed message in Slack before approving any remaining steps.";
    }
    if (task.state === "running") return "Your Mac is checking each Slack message in order.";
    if (task.reason === "grant_revoked") return "Slack access changed. Review the steps below before approving more messages.";
  }
  const calendar = task.actionOperation === "calendar.create";
  if (calendar && task.reason === "provider_approval_required") return "Review the provider’s decision and the approved event below.";
  if (calendar && task.reason === "provider_approval_expired") return "Review the Calendar before approving a new event.";
  if (calendar && task.reason === "action_outcome_unknown") return "Check the approved calendar for this event before authorizing another one.";
  if (calendar && task.actionDispatched && task.state === "running") return "Waiting for Google Calendar to confirm the event.";
  if (task.actionOperation === "gmail.send") {
    if (task.reason === "provider_approval_required") return "Review Gmail’s decision and the approved message below.";
    if (["provider_approval_expired", "action_outcome_unknown"].includes(task.reason)) return "Check Gmail Sent for this message before approving a new send.";
    if (task.actionDispatched && task.state === "running") return "Waiting for Gmail to confirm the message.";
  }
  if (task.actionOperation === driveOperation) {
    if (task.reason === "provider_approval_required") return "Review Google Drive’s decision and the approved folder below.";
    if (["provider_approval_expired", "action_outcome_unknown"].includes(task.reason)) return "Check the approved parent in Drive before authorizing another folder creation.";
    if (task.actionDispatched && task.state === "running") return "Waiting for Drive to confirm the folder.";
  }
  if (task.actionOperation === driveTextOperation) {
    if (task.reason === "provider_approval_required") return "Review Google Drive’s decision and the approved replacement below.";
    if (["provider_approval_expired", "action_outcome_unknown"].includes(task.reason) || (task.reason === "grant_revoked" && task.actionDispatched)) {
      return "Check the approved file in Drive before authorizing another replacement.";
    }
    if (task.actionDispatched && task.state === "running") return "Waiting for Drive to confirm the saved revision.";
    if (task.reason === "drive_revision_stale") return "Review the current Drive file before approving another replacement.";
  }
  if (task.actionOperation === driveTextUploadOperation) {
    if (task.reason === "provider_approval_required") return "Review Google Drive’s decision and the approved text file below.";
    if (["provider_approval_expired", "action_outcome_unknown"].includes(task.reason) || (task.reason === "grant_revoked" && task.actionDispatched)) {
      return "Check the approved Drive folder before authorizing another upload.";
    }
    if (task.actionDispatched && task.state === "running") return "Waiting for Drive to confirm the new text file.";
    if (task.reason === "drive_upload_stale") return "Review the current Drive folder before approving another upload.";
  }
  if (task.actionOperation === driveShareOperation) {
    if (task.reason === "provider_approval_required") return "Review Google Drive’s decision for the approved file and viewer below.";
    if (task.actionDispatched && task.state === "running") return "Waiting for Drive to confirm viewer access.";
    if (task.reason === "drive_share_stale") return "Review the current Drive file and access before requesting a new share.";
  }
  if (task.actionOperation === githubDraftReleaseOperation) {
    if (task.reason === "action_outcome_unknown" || (task.reason === "grant_revoked" && task.actionDispatched)) {
      return "Check the approved repository’s releases before authorizing another draft.";
    }
    if (task.actionDispatched && task.state === "running") return "Waiting for GitHub to confirm the draft release.";
    if (["github_release_drift", "github_release_scope"].includes(task.reason)) return "Review the current GitHub tag before requesting another draft release.";
  }
  if (task.actionOperation === "slack.dm") {
    if (task.reason === "action_outcome_unknown") return "Check the approved Slack direct conversation before authorizing another message.";
    if (task.actionDispatched && task.state === "running") return "Waiting for Slack to confirm the direct message.";
  }
  const posting = task.actionOperation === "slack.post";
  if (task.reason === "action_outcome_unknown") return posting ? "Check the approved Slack channel for the post before authorizing another one."
    : "Check the original Slack thread for the reply before authorizing another one.";
  if (task.actionDispatched && task.state === "running") return posting ? "Waiting for Slack to confirm the post." : "Waiting for Slack to confirm the reply.";
  if (task.reason === "paused") return "Resume when you’re ready.";
  if (task.reason === "usage_limit") return "Resume when your Business workspace has usage available.";
  if (["account_setup", "account_mismatch", "usage_unverified"].includes(task.reason)) return "Review the Business runner on your Mac.";
  if (task.reason === "grant_revoked") return "The existing grant was revoked. A new task needs new approval.";
  if (task.state === "blocked") return "Open Personal Agent on your Mac to review the next step.";
  return "";
}

function sharedMacBasename(value) {
  return typeof value === "string" && value !== "." && value !== ".." && /^[^/\\\x00-\x1f\x7f]{1,120}$/.test(value) ? value : "";
}

function taskItem(task) {
  const item = node("li");
  const link = node("a", undefined, "item");
  link.href = pathFor("task", task.id);
  const heading = node("div", undefined, "item-heading");
  heading.append(node("strong", task.title), node("span", stateText(task), "badge"));
  link.append(heading);
  if (task.sharedFromMac === true) {
    item.dataset.sharedFromMac = "true";
    link.append(node("span", "Shared from your Mac", "hint"));
    const fileName = sharedMacBasename(task.sharedFileName);
    if (fileName) link.append(node("span", fileName, "shared-mac-file-name"));
  }
  if (task.created_at) link.append(node("span", formatDate(task.created_at), "hint"));
  item.append(link);
  return item;
}

function clearSharedMacRows() {
  const rows = $("task-list").querySelectorAll('[data-shared-from-mac="true"]');
  if (!rows.length) return;
  for (const row of rows) row.remove();
  fingerprints.delete("task-list");
}

function repaintList(id, items, render, prefix = "") {
  const list = $(id);
  const fingerprint = JSON.stringify(items);
  if (fingerprints.get(id) === fingerprint) {
    if (prefix) message(prefix + "-empty", items.length ? "" : prefix === "today" ? "No shared tasks yet." : "No alerts yet.");
    return;
  }
  const focus = list.contains(document.activeElement) && document.activeElement.getAttribute("href");
  list.replaceChildren(...items.map(render));
  fingerprints.set(id, fingerprint);
  if (focus) [...list.querySelectorAll("a")].find(link => link.getAttribute("href") === focus)?.focus();
  if (prefix) message(prefix + "-empty", items.length ? "" : prefix === "today" ? "No shared tasks yet." : "No alerts yet.");
}

function routineItem(routine) {
  const item = node("li", undefined, "item");
  const header = node("div", undefined, "item-heading");
  header.append(node("strong", routine.title), node("span", "Version " + routine.workflowVersion, "hint"));
  item.append(header);
  const files = Array.isArray(routine.files) ? routine.files.map(file => typeof file === "string" ? file : file?.path).filter(Boolean) : [];
  if (files.length) item.append(node("p", files.join(", "), "hint"));
  const button = node("button", "Run routine", "primary");
  button.type = "button";
  button.setAttribute("aria-label", "Run " + routine.title);
  button.addEventListener("click", () => {
    if (!device || busy || pending || preview) return;
    savePending({ deviceId: device.deviceId, requestId: crypto.randomUUID(), routineId: routine.id, at: Date.now() });
    void checkPending(false);
  });
  item.append(button);
  return item;
}

function renderRoutines(items) {
  routines = Array.isArray(items) ? items.filter(item => uuid.test(item?.id) && typeof item.title === "string") : [];
  repaintList("routine-list", routines, routineItem);
  renderCommand();
}

async function loadRoutines() {
  if (routineRequest) return routineRequest;
  routineRequest = (async () => {
    try {
      const { items } = await api("/api/routines");
      if (!device) return;
      renderRoutines(items);
    } catch {
      // Routines are optional on a paired Mac. The command form remains usable.
    }
  })().finally(() => { routineRequest = null; });
  return routineRequest;
}

// First-run setup: shown to a phone with no tasks yet, and never again once finished or skipped.
const setupKey = "personal-agent.setup-done";
function showSetupSteps(show) {
  $("first-run").hidden = !show || !device || readStorage("localStorage", setupKey) === true;
}
function finishSetup() {
  saveStorage("localStorage", setupKey, true);
  showSetupSteps(false);
}
$("first-run-skip").addEventListener("click", () => {
  finishSetup();
  $("prompt").focus();
});
$("first-run-try").addEventListener("click", () => {
  if (busy || pending || preview || $("mode").value !== "chat") return;
  finishSetup();
  $("prompt").value = "make a file hello.txt saying hello from Personal Agent";
  $("prompt").dispatchEvent(new Event("input", { bubbles: true }));
  $("prompt").focus();
});

// Files shared from the Mac are listed only while this screen is open and the Mac answered.
function renderToday(tasks) {
  if (Array.isArray(tasks)) {
    if (tasks.length) finishSetup();
    else showSetupSteps(true);
  }
  followThread(Array.isArray(tasks) ? tasks : []);
  const viewing = screen === "today" && !document.hidden && macReachable;
  const rows = Array.isArray(tasks) ? tasks.filter(task => uuid.test(task?.id) && (viewing || task.sharedFromMac !== true)) : [];
  repaintList("task-list", rows, taskItem, "today");
  // Recent and search in the drawer never list files shared from the Mac: those stay on the Tasks screen only.
  const listed = (Array.isArray(tasks) ? tasks : []).filter(task => uuid.test(task?.id) && task.sharedFromMac !== true)
    .map(task => ({ id: task.id, title: String(task.title ?? "Task"), href: pathFor("task", task.id) }));
  drawer?.setRecents(listed);
  drawer?.setIndex("Tasks", listed);
  message("today-error");
}

async function loadToday() {
  if (todayRequest) return todayRequest;
  const currentDevice = device;
  const viewing = () => currentDevice === device && screen === "today" && !document.hidden;
  todayRequest = (async () => {
    try {
      const { tasks = [] } = await api("/api/today");
      if (!viewing()) return;
      renderToday(tasks);
    } catch (error) {
      if (viewing()) {
        clearSharedMacRows();
        // Offline is not an error: the saved list stays and the top bar says the Mac is unreachable.
        if (error.status === 0) return;
        message("today-empty", "");
        message("today-error", error.message);
      }
    }
  })().finally(() => { todayRequest = null; });
  return todayRequest;
}

async function download(path, fileName, viewing) {
  const paired = device;
  if (!paired) throw new Error("Pair this device before downloading.");
  const response = await macFetch(path, {
    headers: { Authorization: "Bearer " + paired.token },
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    timeout: 15_000,
  });
  if (device !== paired) throw new Error("The pairing changed. Try again.");
  if (response.status === 401) {
    clearDevice();
    navigate();
    throw new Error("This device needs to pair again.");
  }
  if (!response.ok) throw new ApiError("This download is unavailable.", response.status);
  if (!viewing()) return;
  const blob = await response.blob();
  if (device !== paired) throw new Error("The pairing changed. Try again.");
  if (!viewing()) return;
  if (window.PersonalAgentAndroidFiles) {
    const mimeType = blob.type.split(";", 1)[0];
    if (blob.size > 120_000 || !["application/octet-stream", "text/plain", "text/calendar"].includes(mimeType)) {
      throw new Error("This file is unavailable for download in the Android app.");
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (device !== paired) throw new Error("The pairing changed. Try again.");
    if (!viewing()) return;
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    window.PersonalAgentAndroidFiles.postMessage(JSON.stringify({ name: fileName, mimeType, base64: btoa(binary) }));
    return;
  }
  const url = URL.createObjectURL(blob);
  const link = node("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function downloadItem(label, path, fileName, buttonText, errorId, shared = false) {
  const item = node("li", undefined, "item");
  const button = node("button", buttonText, "secondary");
  button.type = "button";
  if (shared) button.setAttribute("aria-label", "Download " + label);
  button.addEventListener("click", async () => {
    if (!device || button.disabled) return;
    const startedAt = navigation;
    const viewing = () => !shared || (startedAt === navigation && !document.hidden && button.isConnected && !$("task-shared-from-mac").hidden);
    button.disabled = true;
    message(errorId);
    try {
      await download(path, fileName, viewing);
    } catch (error) {
      if (!viewing()) return;
      if (shared && [403, 404, 410].includes(error.status)) {
        clearSharedMacTask();
        message(errorId, "This shared file is no longer available.");
      } else {
        message(errorId, error.message);
      }
    } finally {
      button.disabled = false;
    }
  });
  item.append(node("strong", label), button);
  return item;
}

function inboxItem(item) {
  const row = node("li", undefined, "item");
  const header = node("div", undefined, "item-heading");
  header.append(node("strong", item.title), node("time", formatDate(item.createdAt), "hint"));
  row.append(header);
  if (typeof item.id === "string" && eventId.test(item.id)) {
    row.id = "event-" + item.id;
    row.tabIndex = -1;
  }
  if (item.body) row.append(node("p", item.body, "body-text"));
  if (item.kind === "digest") {
    const totals = { ...item.digest?.counts, suggestions: item.digest?.suggestionCount };
    const fields = [
      ["Completed", "completed"], ["Needs attention", "attention"], ["Cancelled", "cancelled"],
      ["Reminders", "reminders"], ["Suggestions", "suggestions"],
    ].filter(([, key]) => Number.isSafeInteger(totals?.[key]) && totals[key] >= 0);
    if (fields.length) {
      const list = node("dl", undefined, "metadata");
      for (const [label, key] of fields) {
        const pair = node("div");
        pair.append(node("dt", label), node("dd", totals[key]));
        list.append(pair);
      }
      row.append(list);
    }
  }
  if (item.kind === "suggestion") {
    const link = node("a", "Review suggestions", "secondary");
    link.href = "#suggestion-list-section";
    link.addEventListener("click", event => {
      event.preventDefault();
      if ($("suggestion-list-section").hidden) {
        message("inbox-event-status", "There are no active suggestions.");
        return;
      }
      $("suggestions-title").focus();
    });
    row.append(link);
  }
  if (item.kind === "decision" && uuid.test(item.id) && uuid.test(item.slackReplyHandoffId)) {
    row.dataset.slackReplyHandoff = item.slackReplyHandoffId;
    const button = node("button", "Open Slack reply review", "secondary");
    button.type = "button";
    button.addEventListener("click", () => void openSlackHandoff(item.slackReplyHandoffId));
    row.append(button);
  }
  if (uuid.test(item.taskId)) {
    const link = node("a", "View task", "secondary");
    link.href = pathFor("task", item.taskId);
    row.append(link);
  }
  return row;
}

function validSlackHandoff(item) {
  return !!device && item?.deviceId === device.deviceId && uuid.test(item.requestId) &&
    Number.isSafeInteger(item.expiresAt) && (item.state === "pending" && item.taskId === null && item.expiresAt > Date.now() ||
      item.state === "approved" && uuid.test(item.taskId));
}

function clearSlackHandoff() {
  slackHandoff = null;
  $("slack-handoff-review").hidden = true;
  $("slack-handoff-approve").disabled = true;
  $("slack-handoff-text").textContent = "";
  metadata("slack-handoff-details", []);
}

function slackHandoffItem(item) {
  const row = node("li", undefined, "item");
  row.append(node("strong", "Approved Slack reply"));
  const link = node("a", "View Slack reply task", "secondary");
  link.href = pathFor("task", item.taskId);
  row.append(link);
  return row;
}

function renderSlackHandoffs(items) {
  const rows = items.filter(validSlackHandoff);
  const opened = slackHandoff;
  if (opened && !opened.approving && !rows.some(item => item.requestId === opened.requestId && item.state === "pending")) {
    clearSlackHandoff();
    message("slack-handoff-status", "This review is no longer pending. Refresh the Inbox to check the reply status.");
  }
  const approved = rows.filter(item => item.state === "approved");
  repaintList("slack-handoff-list", approved, slackHandoffItem);
  $("slack-handoff-section").hidden = approved.length === 0;
}

function handoffScope(thread) {
  if (typeof thread?.threadLink !== "string" || !slackMessageUrl.test(thread.threadLink) ||
      !slackWorkspaceHost.test(thread.workspaceLabel) || !slackMemberId.test(thread.userId) ||
      !slackReadChannelPattern.test(thread.channelId) || !slackTimestamp.test(thread.threadTs)) return [];
  const url = new URL(thread.threadLink);
  if (url.hostname !== thread.workspaceLabel || url.pathname !== `/archives/${thread.channelId}/p${thread.threadTs.replace(".", "")}` || url.search) return [];
  return [["Slack workspace", thread.workspaceLabel], ["Sender", thread.userId], ["Channel", thread.channelId],
    ["Parent timestamp", thread.threadTs], ["Parent message link", thread.threadLink]];
}

async function slackHandoffDigest(detail) {
  const { threadLink, workspaceLabel, userId, channelId, threadTs } = detail.review.slackThread;
  const fields = [detail.requestId, detail.deviceId, detail.reviewNonce, threadLink, workspaceLabel, userId, channelId, threadTs, detail.review.text];
  const input = new TextEncoder().encode(JSON.stringify(fields));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function openSlackHandoff(requestId) {
  clearSlackHandoff();
  const selected = { requestId };
  slackHandoff = selected;
  message("slack-handoff-status", "Loading the exact Slack reply…");
  try {
    const detail = await api(`${slackHandoffPath}/${requestId}`);
    if (slackHandoff !== selected || screen !== "inbox" || document.hidden) return;
    const scope = handoffScope(detail.review?.slackThread);
    if (!validSlackHandoff(detail) || detail.requestId !== requestId || detail.state !== "pending" || !scope.length ||
        typeof detail.review?.text !== "string" || !detail.review.text.trim() || !sha256.test(detail.digest) ||
        !sha256.test(detail.reviewNonce) || await slackHandoffDigest(detail) !== detail.digest) {
      throw new Error("The Mac did not return an exact pending Slack reply. Refresh the Inbox and try again.");
    }
    if (slackHandoff !== selected || screen !== "inbox" || document.hidden) return;
    selected.digest = detail.digest;
    selected.expiresAt = detail.expiresAt;
    metadata("slack-handoff-details", [...scope, ["Review by", formatDate(detail.expiresAt)]]);
    $("slack-handoff-text").textContent = detail.review.text;
    $("slack-handoff-review").hidden = false;
    $("slack-handoff-approve").disabled = false;
    $("slack-handoff-review-title").focus();
    message("slack-handoff-status");
  } catch (error) {
    if (slackHandoff !== selected) return;
    clearSlackHandoff();
    message("slack-handoff-status", error.message);
  }
}

async function approveSlackHandoff(event) {
  const selected = slackHandoff;
  if (!event.isTrusted || !selected?.digest || selected.approving || screen !== "inbox" || document.hidden) return;
  if (selected.expiresAt <= Date.now()) {
    clearSlackHandoff();
    message("slack-handoff-status", "This review expired. Prepare a fresh reply on your Mac.");
    return;
  }
  selected.approving = true;
  $("slack-handoff-approve").disabled = true;
  message("slack-handoff-status", "Waiting for your Mac to confirm the approval…");
  const approval = { requestId: selected.requestId, digest: selected.digest };
  try {
    const receipt = await api("/api/commands/approve", approval);
    if (!uuid.test(receipt.taskId)) throw new Error("The Mac did not return a matching task receipt.");
    if (slackHandoff !== selected) return;
    clearSlackHandoff();
    message("slack-handoff-status", "Slack reply approved. Open its task for the delivery status.");
    await inboxRequest;
    await loadInbox();
  } catch (error) {
    if (slackHandoff !== selected) return;
    clearSlackHandoff();
    message("slack-handoff-status", error.status === 0
      ? "The approval response was interrupted. Refresh the Inbox for the saved task before opening the review again."
      : error.message);
  }
}

$("slack-handoff-approve").addEventListener("click", event => void approveSlackHandoff(event));
$("slack-handoff-close").addEventListener("click", () => {
  const card = slackHandoff && $("inbox-list").querySelector(`[data-slack-reply-handoff="${slackHandoff.requestId}"]`);
  clearSlackHandoff();
  (card?.querySelector("button") ?? $("inbox-title")).focus();
});

function reminderItem(item) {
  const path = "/api/reminders/" + encodeURIComponent(item.id);
  const row = downloadItem(item.title + " · " + formatDate(item.at), path + "/calendar",
    "personal-agent-reminder.ics", "Save to calendar", "inbox-error");
  const actions = node("div", undefined, "button-row");
  const cancel = node("button", "Cancel reminder", "secondary");
  cancel.type = "button";
  cancel.addEventListener("click", async () => {
    cancel.disabled = true;
    message("inbox-error");
    try {
      await api(path + "/cancel", {});
      await inboxRequest;
      await loadInbox();
    } catch (error) {
      message("inbox-error", error.message);
    } finally {
      cancel.disabled = false;
    }
  });
  actions.append(row.querySelector("button"), cancel);
  row.append(actions);
  return row;
}

function suggestionItem(item) {
  const row = node("li", undefined, "item");
  row.append(node("strong", item.title));
  if (item.reason) row.append(node("p", item.reason.replaceAll("_", " "), "body-text"));
  for (const [index, taskId] of item.taskIds.filter(id => uuid.test(id)).entries()) {
    const link = node("a", item.taskIds.length === 1 ? "View evidence task" : `View evidence task ${index + 1}`, "secondary");
    link.href = pathFor("task", taskId);
    row.append(link);
  }
  const actions = node("div", undefined, "button-row");
  for (const [label, action] of [["Snooze one day", "snooze"], ["Dismiss", "dismiss"]]) {
    const button = node("button", label, "secondary");
    button.type = "button";
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      button.disabled = true;
      try {
        const choice = { id: item.id, action, ...(action === "snooze" ? { until: Date.now() + 86_400_000 } : {}) };
        await api("/api/suggestions", choice);
        await inboxRequest;
        await loadInbox();
      } catch (error) {
        message("inbox-error", error.message);
      } finally {
        button.disabled = false;
      }
    });
    actions.append(button);
  }
  row.append(actions);
  return row;
}

function renderInboxItems(view) {
  drawer?.setIndex("Inbox", (Array.isArray(view?.items) ? view.items : []).filter(item => typeof item?.id === "string" && eventId.test(item.id))
    .map(item => ({ title: String((item.title === "Personal Agent" ? item.body : item.title) ?? "Update"), href: "/?event=" + item.id })));
  repaintList("inbox-list", Array.isArray(view?.items) ? view.items : [], inboxItem, "inbox");
  message("inbox-error");
  if (screen !== "inbox" || !activeEvent) return;
  const row = $("event-" + activeEvent);
  message("inbox-event-status", row ? "" : "This update is no longer in your Inbox.");
  if (row) {
    row.dataset.highlight = "true";
    if (!eventFocused) {
      eventFocused = true;
      row.focus();
    }
  }
}

// Inbox items come from /api/sync; reminders, suggestions and Slack handoffs are read only while the Inbox is open.
async function loadInbox({ withItems = true } = {}) {
  if (inboxRequest) return inboxRequest;
  const openedAt = navigation;
  inboxRequest = (async () => {
    try {
      const results = await Promise.allSettled([withItems ? api("/api/inbox") : null, api("/api/reminders"), api("/api/suggestions"), api(slackHandoffPath)]);
      if (screen !== "inbox" || navigation !== openedAt || document.hidden) return;
      const [inbox, reminders, suggestions, handoffs] = results;
      if (inbox.status === "rejected") throw inbox.reason;
      if (withItems) renderInboxItems(inbox.value);
      const items = reminders.status === "fulfilled" && Array.isArray(reminders.value.items)
        ? reminders.value.items.filter(item => uuid.test(item.id))
        : [];
      repaintList("reminder-list", items, reminderItem);
      $("reminder-list-section").hidden = !items.length;
      const cards = suggestions.status === "fulfilled" && Array.isArray(suggestions.value.items) ? suggestions.value.items : [];
      repaintList("suggestion-list", cards, suggestionItem);
      $("suggestion-list-section").hidden = !cards.length;
      renderSlackHandoffs(handoffs.status === "fulfilled" && Array.isArray(handoffs.value.items) ? handoffs.value.items : []);
      message("inbox-error");
    } catch (error) {
      if (screen === "inbox" && navigation === openedAt) {
        clearSlackHandoff();
        renderSlackHandoffs([]);
        if (error.status === 0) return;
        message("inbox-empty", "");
        message("inbox-error", error.message);
      }
    }
  })().finally(() => { inboxRequest = null; });
  return inboxRequest;
}

function renderTask(task) {
  const shared = task?.sharedFromMac === true;
  const details = shared ? null : task;
  renderAndroidNote(details);
  const file = shared && task.state === "completed" && task.result?.verified === true ? task.sharedFile : null;
  const fileName = sharedMacBasename(file?.name);
  const checkedFile = fileName && Number.isSafeInteger(file.bytes) && file.bytes >= 0 &&
    typeof file.sha256 === "string" && sha256.test(file.sha256);
  message("task-title", task?.title || "Task");
  message("task-shared-from-mac", shared ? "Shared from your Mac" : "");
  metadata("task-shared-file-details", checkedFile ? [
    ["File", fileName], ["Size", `${file.bytes.toLocaleString()} ${file.bytes === 1 ? "byte" : "bytes"}`], ["SHA-256", file.sha256],
  ] : []);
  message("task-state", task ? stateText(task) : "");
  $("task-state").dataset.state = task?.state ?? "";
  message("task-next", details ? statusForTask(details) : "");
  metadata("task-meta", [
    ["Runner", details?.mode === "android-note" ? "This Android app" :
      { business: "ChatGPT Business", ollama: "Ollama · offline", cloud: "Free or own key · left the Mac", local: "On the agent host" }[details?.runner]],
    ["Updated", formatDate(task?.updated_at)],
  ]);
  const slackScope = slackReadDetails(details?.slackRead);
  metadata("task-slack-read", slackScope);
  $("task-slack-read").hidden = !slackScope.length;
  message("task-result", details?.result?.text);
  renderAgentTask($("task-agent"), details, { async onDecide(id, digest, decision) {
    await api(`/api/tasks/${encodeURIComponent(id)}/agent-step`, { digest, decision });
    await loadTask(id);
  } });
  const via = details?.result?.via;
  message("task-why-text");
  $("task-why").hidden = !details?.id;
  message("task-via", via ? `Answered by ${via.label} (${via.model}). Your message left the Mac to get this answer.` : "");
  renderSlackHandoffReceipt(details);
  renderCalendarTask(details);
  renderSlackBatchTask(details);
  const gmail = renderGmailTask(details);
  const drive = renderDriveTask(details);
  const driveText = renderDriveTextTask(details);
  const driveTextUpload = renderDriveTextUploadTask(details);
  const driveShare = renderDriveShareTask(details);
  renderGitHubDraftReleaseTask(details);
  renderProviderApproval(details, driveShare ? driveShareMode : driveTextUpload ? driveTextUploadMode : driveText ? "drive-text" : drive ? "drive" : gmail ? (gmail.replyThreadId ? "gmail-reply" : "gmail") :
    details?.actionOperation === "calendar.create" && details.approvedCalendar ? "calendar" : null);
  const receipt = details?.result?.receipt;
  const posting = details?.actionOperation === "slack.post";
  const direct = renderSlackDirectTask(details);
  const confirmed = details?.result?.verified === true && (posting || receipt?.provider === "slack");
  const uncertain = details?.reason === "action_outcome_unknown";
  const destination = details?.actionDestination ?? details?.actionThread;
  const postedLink = confirmed && typeof receipt?.permalink === "string" && (direct ? slackDirectMessageUrl : slackMessageUrl).test(receipt.permalink);
  const destinationLink = (uncertain || (confirmed && (posting || direct))) && typeof destination === "string" &&
    (direct ? slackDirectUrl : posting ? slackChannelUrl : slackMessageUrl).test(destination);
  const slackLink = $("task-slack-link");
  if (postedLink || destinationLink) {
    slackLink.href = postedLink ? receipt.permalink : destination;
    const label = direct ? (postedLink ? "Open direct message in Slack" : "Check the approved Slack direct conversation")
      : postedLink ? (posting ? "Open post in Slack" : "Open reply in Slack")
        : posting ? (confirmed ? "Open the approved Slack channel" : "Check the approved Slack channel") : "Check the original Slack thread";
    message("task-slack-link", label);
  } else {
    slackLink.removeAttribute("href");
    message("task-slack-link");
  }
  const checks = Array.isArray(details?.result?.checks) ? details.result.checks.map(valueText).filter(Boolean) : [];
  if (!checks.length && task?.result?.verified) checks.push("Outcome verified");
  replaceList("task-checks", checks);
  $("task-checks-wrap").hidden = !checks.length;
  const fileList = shared && Array.isArray(task.result?.artifacts) ? task.result.artifacts.map(file => file?.name) : task?.result?.files;
  const canDownload = !shared || (task.state === "completed" && task.result?.verified === true);
  const files = canDownload && Array.isArray(fileList) ? fileList.filter(name => typeof name === "string" && name) : [];
  // Include task identity so the same filename on a different task updates its link.
  repaintList("task-files", files.map(name => ({ id: task.id, name, shared })), ({ id, name }) => downloadItem(name,
    "/api/tasks/" + encodeURIComponent(id) + "/file?name=" + encodeURIComponent(name), name.split("/").at(-1),
    "Download", "task-error", shared));
  $("task-files-wrap").hidden = !files.length;
  $("pause").hidden = details?.actionDispatched || !["queued", "running"].includes(details?.state);
  $("resume").hidden = details?.actionDispatched || details?.state !== "blocked" || !["paused", "usage_limit"].includes(details.reason);
  const batch = details?.mode === slackBatchMode;
  const cancellable = ["queued", "running", "blocked"].includes(details?.state);
  $("cancel").textContent = batch ? "Cancel unsent steps" : "Cancel task";
  $("cancel").hidden = batch ? !(cancellable || details.state === "failed") || !details.batchSteps?.some(step => step?.state === "reserved")
    : details?.actionDispatched || !cancellable;
}

function clearSharedMacTask() {
  if ($("task-shared-from-mac").hidden) return;
  taskRequest = null;
  renderTask(null);
}

function clearSlackReadTask() {
  if ($("task-slack-read").hidden) return;
  taskRequest = null;
  renderTask(null);
}

function renderSlackHandoffReceipt(task) {
  const reply = task?.actionOperation === "slack.reply" && task.approvedSlackReply;
  const scope = reply && typeof reply.text === "string" && handoffScope({ ...reply, threadLink: task.actionThread });
  const visible = !!scope?.length;
  $("task-slack-handoff").hidden = !visible;
  metadata("task-slack-handoff-details", visible ? scope : []);
  $("task-slack-handoff-text").textContent = visible ? reply.text : "";
}

function clearSlackHandoffReceipt() {
  if ($("task-slack-handoff").hidden) return;
  taskRequest = null;
  renderTask(null);
}

function renderSlackDirectTask(task) {
  const direct = task?.actionOperation === "slack.dm" && task.approvedSlackDirect;
  $("task-slack-direct").hidden = !direct;
  metadata("task-slack-direct", direct ? [["Slack sender", direct.userId], ["Slack recipient", direct.recipientId]] : []);
  if (!task) {
    $("task-slack-link").removeAttribute("href");
    message("task-slack-link");
  }
  return direct;
}

function safeSlackBatchRow(row) {
  if (!slackActionNames.has(row?.operation) || !slackWorkspaceHost.test(row.workspaceLabel ?? "") ||
      !slackTeamId.test(row.teamId ?? "") || !slackMemberId.test(row.userId ?? "") || typeof row.text !== "string" ||
      !row.text.trim() || row.text.length > 3000 || !row.text.isWellFormed()) return false;
  if (row.operation === "slack.dm") {
    return /^D[A-Z0-9]{5,32}$/.test(row.channelId ?? "") && slackMemberId.test(row.recipientId ?? "") &&
      row.userId !== row.recipientId && row.threadTs === undefined;
  }
  return /^C[A-Z0-9]{5,32}$/.test(row.channelId ?? "") && row.recipientId === undefined &&
    (row.operation === "slack.reply" ? slackTimestamp.test(row.threadTs ?? "") : row.threadTs === undefined);
}

function slackBatchMessageLink(row, receipt) {
  const { permalink, timestamp } = receipt;
  if (typeof permalink !== "string" || permalink.length > 320) return null;
  const url = URL.parse(permalink);
  const messagePath = `https://${row.workspaceLabel}/archives/${row.channelId}/p${timestamp.replace(".", "")}`;
  if (!url || url.href !== permalink || url.username || url.password || url.hash || url.origin + url.pathname !== messagePath) return null;
  if (row.operation === "slack.reply") {
    if (url.searchParams.get("thread_ts") !== row.threadTs || url.searchParams.get("cid") !== row.channelId || [...url.searchParams].length !== 2) return null;
  } else if (url.search) return null;
  return url.href;
}

function renderSlackBatchTask(task) {
  const rows = task?.mode === slackBatchMode && Array.isArray(task.batch) && task.batch.length >= 2 && task.batch.length <= slackBatchMax &&
    task.batch.every(safeSlackBatchRow) ? task.batch : [];
  $("task-slack-batch").hidden = !rows.length;
  const steps = Array.isArray(task?.batchSteps) ? task.batchSteps : [];
  const states = { reserved: "Waiting to send", dispatched: "Slack confirmation pending", released: "Not sent" };
  $("task-slack-batch-steps").replaceChildren(...rows.map((row, index) => {
    const item = slackBatchItem(row, index);
    const matchingSteps = steps.filter(step => step?.index === index);
    const step = matchingSteps.length === 1 ? matchingSteps[0] : null;
    const receipt = step?.receipt;
    const verified = step?.state === "verified" && receipt?.provider === "slack" && receipt.channelId === row.channelId &&
      typeof receipt.timestamp === "string" && slackTimestamp.test(receipt.timestamp) && receipt.recipientId === row.recipientId;
    const state = verified ? "Verified in Slack" : step?.state === "dispatched" && task.state !== "running" ? "Slack confirmation unavailable"
      : Object.hasOwn(states, step?.state) ? states[step.state] : "Confirmation unavailable";
    item.dataset.state = verified ? "verified" : Object.hasOwn(states, step?.state) ? step.state : "unknown";
    item.append(node("p", state, "hint"));
    const url = verified && slackBatchMessageLink(row, receipt);
    if (url) {
      const link = node("a", "Open verified message in Slack", "secondary");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      item.append(link);
    }
    return item;
  }));
}

function safeCalendarUrl(value) {
  if (typeof value !== "string" || value.length > 3000) return null;
  try {
    const url = new URL(value);
    if (value === url.href && ["https://calendar.google.com", "https://www.google.com"].includes(url.origin) && url.pathname === "/calendar/event" &&
        !url.username && !url.password && !url.hash && [...url.searchParams].length === 1 && /^[A-Za-z0-9_=-]{1,2800}$/.test(url.searchParams.get("eid"))) return url.href;
  } catch { /* Keep the verified event ID visible. */ }
  return null;
}

function renderCalendarTask(task) {
  const calendar = task?.actionOperation === "calendar.create" ? task.approvedCalendar : null;
  $("task-calendar").hidden = !calendar;
  metadata("task-calendar-details", calendarReviewDetails(calendar));
  const receipt = task?.result?.receipt;
  const confirmed = calendar && task.result?.verified === true && receipt?.provider === "calendar" && receipt.calendarId === calendar.calendarId;
  const eventUrl = confirmed ? safeCalendarUrl(receipt.url) : null;
  const link = $("task-calendar-link");
  if (eventUrl) link.href = eventUrl;
  else link.removeAttribute("href");
  message("task-calendar-link", eventUrl ? "Open the verified Calendar event" : "");
  message("task-calendar-receipt", confirmed && typeof receipt.eventId === "string" ? `Google Calendar event ID ${receipt.eventId}` : "");
}

function renderGmailTask(task) {
  const gmail = task?.actionOperation === "gmail.send" && hasGmailMessage(task.approvedGmail) ? task.approvedGmail : null;
  renderGmailDetails("task-gmail", gmail);
  $("task-gmail-heading").textContent = gmail?.replyThreadId ? "Approved Gmail thread reply" : "Approved Gmail message";
  $("task-gmail").dataset.kind = gmail?.replyThreadId ? "reply" : "";
  const receipt = task?.result?.receipt;
  const confirmed = gmail && task.result?.verified === true && receipt?.provider === "gmail" &&
    [receipt.messageId, receipt.threadId].every(value => typeof value === "string" && gmailReceiptId.test(value)) &&
    (!gmail.replyThreadId || gmail.replyThreadId === receipt.threadId);
  metadata("task-gmail-receipt", confirmed ? [["Gmail message ID", receipt.messageId], ["Gmail thread ID", receipt.threadId]] : []);
  const link = $("task-gmail-thread-link");
  const checkedReply = confirmed && !!gmail.replyThreadId;
  if (checkedReply) link.href = `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(gmail.actor)}#all/${gmail.replyThreadId}`;
  else link.removeAttribute("href");
  message("task-gmail-thread-link", checkedReply ? "Open the verified Gmail thread" : "");
  return gmail;
}

function renderDriveTask(task) {
  const drive = task?.actionOperation === driveOperation && hasDriveFolder(task.approvedDrive) ? task.approvedDrive : null;
  renderDriveDetails("task-drive", drive);
  const receipt = task?.result?.receipt;
  const verified = drive && task.result?.verified === true && receipt?.provider === "drive" && receipt.parentId === drive.parentId &&
    safeDriveId(receipt.folderId) && receipt.folderId !== drive.parentId;
  const link = $("task-drive-link");
  if (verified) link.href = `https://drive.google.com/drive/folders/${receipt.folderId}`;
  else link.removeAttribute("href");
  message("task-drive-link", verified ? "Open the verified Drive folder" : "");
  return drive;
}

function renderDriveTextTask(task) {
  const drive = task?.actionOperation === driveTextOperation && hasDriveTextAction(task.approvedDriveText) ? task.approvedDriveText : null;
  $("task-drive-text").hidden = !drive;
  metadata("task-drive-text-details", driveTextDetails(drive));
  $("task-drive-text-content").textContent = drive?.content ?? "";
  const receipt = task?.result?.receipt;
  const verified = drive && task.result?.verified === true && receipt?.provider === "drive" && receipt.operation === driveTextOperation &&
    receipt.fileId === drive.fileId && receipt.parentId === drive.parentId && safeDriveId(receipt.revisionId) &&
    !["head", "latest"].includes(receipt.revisionId) && receipt.previousSha256 === drive.previousSha256 &&
    receipt.sha256 === drive.contentSha256 && receipt.bytes === driveTextBytes(drive.content)?.length && receipt.approvedAudience === "owner-only";
  const uncertain = drive && (task.reason === "action_outcome_unknown" || (task.reason === "grant_revoked" && task.actionDispatched));
  metadata("task-drive-text-receipt", verified ? [["Saved revision ID", receipt.revisionId], ["Saved UTF-8 bytes", String(receipt.bytes)],
    ["Access verified after save", "Owner only"]] : []);
  const link = $("task-drive-text-link");
  if (verified || uncertain) link.href = `https://drive.google.com/open?id=${drive.fileId}`;
  else link.removeAttribute("href");
  message("task-drive-text-link", verified ? "Open the verified Drive text file" : uncertain ? "Check the approved Drive text file" : "");
  return drive;
}

function renderDriveTextUploadTask(task) {
  const drive = task?.actionOperation === driveTextUploadOperation && hasDriveTextUploadAction(task.approvedDriveUpload) ? task.approvedDriveUpload : null;
  $("task-drive-text-upload").hidden = !drive;
  metadata("task-drive-text-upload-details", driveTextUploadDetails(drive));
  const contentSize = driveTextBytes(drive?.content)?.length;
  $("task-drive-text-upload-content-heading").hidden = !contentSize;
  message("task-drive-text-upload-content", contentSize ? drive.content : "");
  const receipt = task?.result?.receipt;
  const verified = drive && task.result?.verified === true && receipt?.provider === "drive" && receipt.operation === driveTextUploadOperation &&
    receipt.parentId === drive.parentId && safeDriveId(receipt.fileId) && receipt.fileId !== drive.parentId && receipt.sha256 === drive.contentSha256 &&
    receipt.approvedAudience === "owner-only" && Number.isSafeInteger(receipt.bytes) && receipt.bytes > 0 && receipt.bytes <= driveTextMaxBytes &&
    (drive.content === undefined || receipt.bytes === contentSize);
  const uncertain = drive && (["action_outcome_unknown", "provider_approval_expired"].includes(task.reason) || (task.reason === "grant_revoked" && task.actionDispatched));
  metadata("task-drive-text-upload-receipt", verified ? [["File ID", receipt.fileId], ["Saved UTF-8 bytes", String(receipt.bytes)],
    ["Access verified after creation", "Owner only"]] : []);
  const link = $("task-drive-text-upload-link");
  if (verified) link.href = `https://drive.google.com/file/d/${receipt.fileId}/view`;
  else if (uncertain) link.href = `https://drive.google.com/drive/folders/${drive.parentId}`;
  else link.removeAttribute("href");
  message("task-drive-text-upload-link", verified ? "Open the verified Drive text file" : uncertain ? "Check the approved Drive folder" : "");
  return drive;
}

function renderGitHubDraftReleaseTask(task) {
  const release = task?.actionOperation === githubDraftReleaseOperation && isGitHubDraftRelease(task.approvedGitHubRelease) ? task.approvedGitHubRelease : null;
  $("task-github-draft-release").hidden = !release;
  metadata("task-github-draft-release-details", githubDraftReleaseDetails(release));
  $("task-github-draft-release-notes").hidden = !release?.body;
  message("task-github-draft-release-body", release?.body);
  const receipt = task?.result?.receipt;
  const url = release && `https://github.com/${release.owner}/${release.repo}/releases`;
  const receiptFields = ["operation", "owner", "repo", "repositoryId", "tag", "tagObjectSha", "commitSha", "title", "prerelease", "draft"];
  const verified = release && task.state === "completed" && task.result?.verified === true && receipt?.provider === "github" &&
    receiptFields.every(field => receipt[field] === release[field]) && githubReleaseActorFields.every(field => receipt.actor?.[field] === release.actor[field]) &&
    githubReleaseId(receipt.releaseId) && receipt.url === url;
  const uncertain = release && task.state === "blocked" && task.actionDispatched === true && ["action_outcome_unknown", "grant_revoked"].includes(task.reason);
  metadata("task-github-draft-release-receipt", verified ? [["GitHub release ID", receipt.releaseId]] : []);
  const link = $("task-github-draft-release-link");
  if (verified || uncertain) link.href = url;
  else link.removeAttribute("href");
  message("task-github-draft-release-link", verified ? "Open GitHub releases" : uncertain ? "Check the approved repository’s releases on GitHub" : "");
}

function renderDriveShareTask(task) {
  const share = task?.actionOperation === driveShareOperation && isDriveShare(task.driveShare) ? task.driveShare : null;
  $("task-drive-file-share").hidden = !share;
  metadata("task-drive-file-share-details", driveShareDetails(share));
  const receipt = task?.result?.receipt;
  const verified = share && task.state === "completed" && task.result?.verified === true && receipt?.provider === "drive" &&
    driveShareReceiptFields.every(field => receipt[field] === share[field]) && ["user", "group"].includes(receipt.recipientType) &&
    typeof receipt.permissionId === "string" && /^[A-Za-z0-9_-]{1,255}$/.test(receipt.permissionId) && receipt.permissionId !== "anyoneWithLink";
  const uncertain = share && task.state === "blocked" && task.actionDispatched === true &&
    ["action_outcome_unknown", "grant_revoked", "provider_approval_expired"].includes(task.reason);
  metadata("task-drive-file-share-receipt", verified ? [["Verified viewer type", receipt.recipientType === "group" ? "Google group" : "Google user"],
    ["Permission ID", receipt.permissionId]] : []);
  message("task-drive-file-share-guidance", uncertain ? "Check Manage access in Drive or open the task on your Mac to verify the current viewer permission." : "");
  const link = $("task-drive-file-share-link");
  if (verified || uncertain) link.href = driveShareFileUrl(share.fileId);
  else link.removeAttribute("href");
  message("task-drive-file-share-link", verified ? "Open the verified shared Drive file" : uncertain ? "Check the approved Drive file" : "");
  return share;
}

function renderProviderApproval(task, provider) {
  const approval = provider && task.state === "blocked" && task.reason === "provider_approval_required" && task.providerApproval;
  shownProviderApproval = approval && typeof approval.id === "string" && uuid.test(approval.id) && Number.isSafeInteger(approval.expiresAt) && approval.expiresAt > Date.now() &&
    Array.isArray(approval.choices) && [...providerDecisions.values()].every(choice => approval.choices.includes(choice))
    ? { ...approval, taskId: task.id } : null;
  $("task-provider-approval").hidden = !shownProviderApproval;
  const drive = ["drive", "drive-text", driveTextUploadMode, driveShareMode].includes(provider);
  const gmail = provider === "gmail" || provider === "gmail-reply";
  const target = provider === driveShareMode ? "file share" : provider === driveTextUploadMode ? "text file" : provider === "drive-text" ? "replacement" : provider === "gmail-reply" ? "reply" : drive ? "folder" : gmail ? "message" : "event";
  $("task-provider-title").textContent = drive ? "Google Drive needs a decision" : gmail ? "Gmail needs a decision" : "Google Calendar needs a decision";
  $("provider-allow").textContent = `Allow this ${target} once`;
  $("provider-deny").textContent = `Deny this ${target}`;
  message("task-provider-question", shownProviderApproval?.question);
  message("task-provider-details", shownProviderApproval?.details);
  message("task-provider-expiry", shownProviderApproval ? `Decision expires ${formatDate(shownProviderApproval.expiresAt)}.` : "");
  for (const control of providerDecisions.keys()) $(control).disabled = !!providerDecision;
}

async function loadTask() {
  if (!activeTask || !device) return;
  const id = activeTask;
  const startedAt = navigation;
  const currentDevice = device;
  if (taskRequest?.id === id && taskRequest.device === currentDevice && taskRequest.startedAt === startedAt) return taskRequest.promise;
  const request = { id, device: currentDevice, startedAt };
  const viewing = () => device === currentDevice && taskRequest === request && startedAt === navigation && screen === "task" && activeTask === id;
  taskRequest = request;
  request.promise = (async () => {
    try {
      const task = await api("/api/tasks/" + encodeURIComponent(id));
      if (!viewing()) return;
      if (task.id !== id) throw new Error("This task is unavailable.");
      if ((task.sharedFromMac === true || task.slackRead || task.approvedSlackReply) && (document.hidden || !navigator.onLine)) return;
      renderTask(task);
      message("task-error");
    } catch (error) {
      if (viewing()) {
        clearSharedMacTask();
        clearSlackReadTask();
        clearSlackHandoffReceipt();
        if ([403, 404, 410].includes(error.status) && (!$("task-drive-text").hidden || !$("task-drive-text-upload").hidden || !$("task-drive-file-share").hidden || !$("task-github-draft-release").hidden ||
            !$("task-slack-batch").hidden || $("task-gmail").dataset.kind === "reply")) renderTask(null);
        message("task-error", error.message);
      }
    }
  })().finally(() => { if (taskRequest === request) taskRequest = null; });
  return request.promise;
}

for (const action of ["pause", "resume", "cancel"]) {
  const button = $(action);
  button.addEventListener("click", async () => {
    if (!activeTask || button.disabled) return;
    const id = activeTask;
    const startedAt = navigation;
    button.disabled = true;
    message("task-error");
    try {
      await api("/api/tasks/" + encodeURIComponent(id) + "/" + action, {});
      if (startedAt === navigation && screen === "task") {
        await taskRequest?.promise;
        await loadTask();
      }
    } catch (error) {
      if (startedAt === navigation && screen === "task") message("task-error", error.message);
    } finally {
      button.disabled = false;
    }
  });
}
for (const [control, decision] of providerDecisions) {
  $(control).addEventListener("click", async () => {
    const approval = shownProviderApproval;
    if (!device || providerDecision || !approval || approval.taskId !== activeTask || approval.expiresAt <= Date.now()) return;
    const currentDevice = device;
    const startedAt = navigation;
    const submission = { id: approval.id };
    const viewing = () => device === currentDevice && startedAt === navigation && screen === "task" && activeTask === approval.taskId;
    providerDecision = submission;
    for (const button of providerDecisions.keys()) $(button).disabled = true;
    message("task-error");
    try {
      await api("/api/tasks/" + encodeURIComponent(approval.taskId) + "/provider-approval", { reference: approval.id, decision });
      if (viewing()) {
        await taskRequest?.promise;
        if (viewing()) await loadTask();
        if (viewing()) $("task-title").focus();
      }
    } catch (error) {
      if (viewing()) message("task-error", error.message);
    } finally {
      if (providerDecision === submission) {
        providerDecision = null;
        for (const button of providerDecisions.keys()) $(button).disabled = false;
      }
    }
  });
}
$("refresh-today").addEventListener("click", () => void loadToday());
$("refresh-inbox").addEventListener("click", () => void loadInbox());
$("refresh-task").addEventListener("click", () => void loadTask());

const thisTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";

async function loadDigestSettings() {
  if (digestRequest) return digestRequest;
  $("digest-save").disabled = true;
  message("digest-status", "Loading digest settings…");
  message("digest-error");
  digestRequest = (async () => {
    try {
      const settings = await api("/api/digest/settings");
      if (!device) return;
      $("digest-daily").checked = !!settings.daily;
      $("digest-weekly").checked = !!settings.weekly;
      $("digest-time").value = settings.time ?? "09:00";
      const zone = thisTimeZone();
      message("digest-zone", settings.timeZone && settings.timeZone !== zone
        ? "Current schedule · " + settings.timeZone + ". Saving uses " + zone + "."
        : "Delivery time zone · " + zone);
      message("digest-status");
      $("digest-save").disabled = false;
    } catch (error) {
      message("digest-status");
      message("digest-error", error.message);
    }
  })().finally(() => { digestRequest = null; });
  return digestRequest;
}

$("digest-form").addEventListener("submit", async event => {
  event.preventDefault();
  const save = $("digest-save");
  if (!device || save.disabled) return;
  save.disabled = true;
  message("digest-error");
  message("digest-status", "Saving digest settings…");
  try {
    await api("/api/digest/settings", {
      daily: $("digest-daily").checked,
      weekly: $("digest-weekly").checked,
      time: $("digest-time").value,
      timeZone: thisTimeZone(),
    });
    message("digest-zone", "Delivery time zone · " + thisTimeZone());
    message("digest-status", "Digest settings saved.");
  } catch (error) {
    message("digest-status");
    message("digest-error", error.message);
  } finally {
    save.disabled = false;
  }
});

function pushCapable() {
  return isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

if (androidPush) {
  androidPush.onmessage = event => {
    try {
      const result = JSON.parse(event.data);
      androidReplies.get(result?.id)?.(result);
    } catch { /* Ignore invalid responses from the app. */ }
  };
}

function androidPushCommand(action) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      androidReplies.delete(id);
      reject(new Error("The Android app did not respond to the notification request."));
    }, 30_000);
    androidReplies.set(id, result => {
      clearTimeout(timer);
      androidReplies.delete(id);
      if (result?.ok === true) {
        if (action === "disable") return resolve();
        if (action === "status" && typeof result.enabled === "boolean" && typeof result.permission === "boolean") {
          return resolve({ enabled: result.enabled, permission: result.permission, configured: result.configured });
        }
        if ((action === "sync" || action === "enable") && typeof result.token === "string" && /^[\x21-\x7e]{20,4096}$/.test(result.token)) {
          return resolve(result.token);
        }
      }
      reject(new Error(result?.error === "permission_denied" ? "Allow notifications in Android settings to receive updates."
        : "Android notifications could not be checked or enabled."));
    });
    try { androidPush.postMessage(JSON.stringify({ id, action })); }
    catch (error) { clearTimeout(timer); androidReplies.delete(id); reject(error); }
  });
}

function invalidateAndroidPush() {
  syncedAndroidToken = undefined;
  for (const reply of androidReplies.values()) reply(null);
  return ++androidPushVersion;
}

async function syncAndroidPush() {
  if (!androidPush || !device || androidWork || changingAndroidPush) return;
  const paired = device;
  const version = androidPushVersion;
  const current = () => device === paired && androidPushVersion === version;
  const work = (async () => {
    const settings = await api("/api/notifications/settings");
    if (!current() || !settings.androidPush || !settings.enabled || (settings.subscribed && settings.transport !== "fcm")) return;
    const token = await androidPushCommand("sync");
    if (!current() || (settings.subscribed && token === syncedAndroidToken)) return;
    await api("/api/notifications/refresh", { kind: "fcm", token });
    if (current()) syncedAndroidToken = token;
  })();
  androidWork = work;
  try { await work; } catch { /* The explicit settings control can reconnect notifications. */ }
  finally { if (androidWork === work) androidWork = null; }
}

async function workerRegistration() {
  if (!pushCapable()) throw new Error("This browser cannot enable notifications. Use the Inbox for updates.");
  if (!serviceWorkerRegistration) throw new Error("The mobile app is still installing. Try again in a moment.");
  return Promise.race([
    serviceWorkerRegistration.then(() => navigator.serviceWorker.ready),
    new Promise((_, reject) => setTimeout(() => reject(new Error("The mobile app is still installing. Try again in a moment.")), 5000)),
  ]);
}

// The Android app also posts its own notices for new Inbox items, with or without push. The owner's off switch is kept
// on the phone, so it works offline and survives pairing again.
const noticesOffKey = "personal-agent.mobile.notices-off";
const localNotices = () => !!window.PersonalAgentAndroidDevice;
const noticesOff = () => readStorage("localStorage", noticesOffKey) === true;
let androidPushSetUp = false;

// "claim" says what pushStatus left open: whether Android allows notices ("granted"), cannot be asked here ("unknown"),
// or a more specific line is already showing (undefined) and stays.
function localNoticeStatus(claim) {
  if (!localNotices()) return;
  if (noticesOff()) {
    $("enable-notifications").hidden = false;
    message("notification-status", "Off on this device.");
    return;
  }
  $("disable-notifications").hidden = false;
  if (!claim) return;
  $("enable-notifications").hidden = !androidPushSetUp;
  message("notification-status", claim === "granted" ? "Push alerts are off. This phone still shows notices while the app is connected."
    : "Push alerts are off. This phone shows notices while connected, if Android allows notifications.");
}

// Fills the alert form from the Mac's settings. A sync never overwrites choices the owner has not saved yet.
function renderAlertSettings(settings, force = false) {
  if (!settings || typeof settings !== "object" || !Array.isArray(settings.kinds) || (!force && alertFormDirty)) return;
  alertFormDirty = false;
  alertPreferences = settings;
  $("notification-settings").hidden = false;
  $("quiet-start").value = settings.quietStart;
  $("quiet-end").value = settings.quietEnd;
  for (const option of $("notification-settings").querySelectorAll('input[name="kind"]')) {
    option.checked = settings.kinds.includes(option.value);
  }
  for (const option of $("notification-settings").querySelectorAll('input[name="source"]')) {
    option.checked = !Array.isArray(settings.sources) || settings.sources.includes(option.value);
  }
}
for (const type of ["input", "change"]) $("notification-settings").addEventListener(type, () => { alertFormDirty = true; });

async function notificationStatus() {
  localNoticeStatus(await pushStatus());
}

async function pushStatus() {
  $("enable-notifications").hidden = true;
  $("disable-notifications").hidden = true;
  $("notification-settings").hidden = !alertPreferences;
  try {
    const settings = await api("/api/notifications/settings");
    renderAlertSettings(settings, true);
    void refreshVoice();
    if (androidPush) {
      const version = androidPushVersion;
      const state = await androidPushCommand("status");
      if (version !== androidPushVersion) return;
      const subscribed = settings.transport === "fcm";
      androidPushSetUp = settings.androidPush === true && state.configured !== false;
      $("disable-notifications").hidden = !subscribed && !state.enabled;
      if (state.configured === false) {
        message("notification-status", "Install the Android build configured for Firebase to receive background alerts. Updates are available in Inbox.");
        return;
      }
      if (!state.permission) {
        $("enable-notifications").hidden = !androidPushSetUp;
        return message("notification-status", "Android notifications are off in device settings.");
      }
      if (!settings.androidPush) {
        message("notification-status", "Set up Firebase on the Mac to receive background alerts. Updates are available in Inbox.");
        return;
      }
      const enabled = subscribed && settings.enabled && state.enabled && state.permission;
      $("enable-notifications").hidden = enabled;
      message("notification-status", enabled ? "Android notifications enabled."
        : subscribed ? "Reconnect notifications for this device." : "Off on this device.");
      return enabled || subscribed ? undefined : "granted";
    }
    if (!pushCapable()) {
      message("notification-status", "Notifications are unavailable here. Use Inbox for updates.");
      return "unknown";
    }
    if (Notification.permission === "denied") return message("notification-status", "Notifications are turned off in your browser settings.");
    const registration = await workerRegistration();
    const subscription = await registration.pushManager.getSubscription();
    const pairedSubscription = !!subscription && settings.subscribed !== false;
    $("enable-notifications").hidden = pairedSubscription && settings.enabled;
    $("disable-notifications").hidden = !subscription;
    message("notification-status", pairedSubscription && settings.enabled ? "Enabled on this device."
      : subscription && !pairedSubscription ? "Reconnect notifications for this device." : "Off on this device.");
  } catch (error) {
    message("notification-status", error.message);
  }
}

function keyBytes(publicKey) {
  if (typeof publicKey !== "string" || !/^[0-9a-z_-]+$/i.test(publicKey)) throw new Error("The Mac did not return a valid notification key.");
  const key = atob(publicKey.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(key, character => character.charCodeAt(0));
}

// Each app's switch lives in Plugins, so saving this form passes those on unchanged.
const pluginSources = ["slack", "calendar", "drive", "gmail", "github"];

function alertSettings(enabled) {
  const checked = name => [...$("notification-settings").querySelectorAll(`input[name="${name}"]:checked`)].map(option => option.value);
  return {
    enabled, kinds: checked("kind"),
    ...(alertPreferences?.sources ? { sources: [...alertPreferences.sources.filter(id => pluginSources.includes(id)), ...checked("source")] } : {}),
    quietStart: $("quiet-start").value, quietEnd: $("quiet-end").value,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
  };
}

$("notification-settings").addEventListener("submit", async event => {
  event.preventDefault();
  if (!alertPreferences) return;
  const button = event.submitter;
  button.disabled = true;
  message("notification-error");
  try {
    await alertSaves;
    alertPreferences = await api("/api/notifications/settings", alertSettings(alertPreferences.enabled));
    alertFormDirty = false;
    keepSection("notifications", alertPreferences);
    message("notification-status", "Notification settings saved.");
  } catch (error) {
    message("notification-error", error.message);
  } finally {
    button.disabled = false;
  }
});

async function enableAndroidPush() {
  if (!device || changingAndroidPush) return;
  const paired = device;
  const previous = androidWork;
  const version = invalidateAndroidPush();
  const current = () => device === paired && androidPushVersion === version;
  changingAndroidPush = true;
  const work = (async () => {
    await previous?.catch(() => {});
    if (!current()) return;
    const token = await androidPushCommand("enable");
    if (!current()) return;
    await api("/api/notifications/subscribe", { kind: "fcm", token });
    if (!current()) return;
    const preferences = await api("/api/notifications/settings", alertSettings(true));
    if (current()) { alertPreferences = preferences; syncedAndroidToken = token; }
  })();
  androidWork = work;
  try { await work; }
  catch (error) {
    if (current()) {
      void androidPushCommand("disable").catch(() => {});
      throw error;
    }
  } finally {
    if (androidWork === work) androidWork = null;
    if (current()) changingAndroidPush = false;
  }
}

$("enable-notifications").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  message("notification-error");
  let created;
  try {
    if (localNotices()) {
      // The owner's choice is kept first: Android's own question may stay open for a long time.
      saveStorage("localStorage", noticesOffKey, null);
      if (androidPush && androidPushSetUp) await enableAndroidPush();
      return;
    }
    if (androidPush) {
      await enableAndroidPush();
      return;
    }
    if (await Notification.requestPermission() !== "granted") return;
    const registration = await workerRegistration();
    const { publicKey } = await api("/api/notifications/key");
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && alertPreferences?.subscribed === false) {
      if (!await subscription.unsubscribe()) throw new Error("Could not reconnect notifications on this device.");
      subscription = null;
    }
    created = subscription ? null : await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
    await api("/api/notifications/subscribe", (created ?? subscription).toJSON());
    alertPreferences = await api("/api/notifications/settings", alertSettings(true));
  } catch (error) {
    message("notification-error", error.message);
    await created?.unsubscribe().catch(() => {});
  } finally {
    await notificationStatus();
    button.disabled = false;
  }
});

async function unsubscribe() {
  if (!pushCapable()) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (subscription && !await subscription.unsubscribe()) throw new Error("Could not turn off notifications.");
}

async function stopNotifications() {
  const paired = device;
  const pending = androidWork;
  const version = androidPush ? invalidateAndroidPush() : androidPushVersion;
  const current = () => device === paired && androidPushVersion === version;
  let disablingAndroid;
  if (androidPush) {
    changingAndroidPush = true;
    disablingAndroid = androidPushCommand("disable").catch(() => {});
  }
  try {
    await pending?.catch(() => {});
    if (!current()) return;
    if (alertPreferences?.enabled) {
      alertPreferences = await api("/api/notifications/settings", { ...alertPreferences, enabled: false });
    }
    if (device && current()) await api("/api/notifications/unsubscribe", {});
  } finally {
    if (disablingAndroid) await disablingAndroid;
    else await unsubscribe();
    if (current()) changingAndroidPush = false;
  }
}

$("disable-notifications").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  message("notification-error");
  if (localNotices()) saveStorage("localStorage", noticesOffKey, true);
  try {
    await stopNotifications();
  } catch (error) {
    message("notification-error", error.message);
  } finally {
    await notificationStatus();
    button.disabled = false;
  }
});

$("forget").addEventListener("click", async () => {
  if (forgettingInProgress || replacementInProgress) return;
  const button = $("forget");
  button.disabled = true;
  forgettingInProgress = true;
  try {
    // Forgetting also drops the link to the Mac. A refused device token (401) keeps it, to pair again over it.
    if (linkMode) {
      if (nativeLink && !keepPageLink && !await nativeLink.forget()) throw new Error("The app could not remove this pairing. Try again.");
      if ((!nativeLink || keepPageLink) && !saveStorage("localStorage", linkRecordKey, null)) {
        throw new Error("The app could not remove this pairing. Try again.");
      }
      deviceCode = "";
      saveStorage("localStorage", linkRecordKey, null);
      saveStorage("localStorage", linkRecordKey + ".counters", null);
      keepPageLink = false;
    } else {
      try { await stopNotifications(); } catch { /* Forget remains available while offline. */ }
    }
    stagedDevice = undefined;
    clearDevice({ forgetNative: false });
    currentLink();
    navigate();
  } catch (error) {
    message("notification-error", error.message);
  } finally {
    forgettingInProgress = false;
    button.disabled = false;
  }
});
$("pair-scan-button").addEventListener("click", () => { void deviceCommand("connection").catch(() => {}); });

document.addEventListener("click", event => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest("a[href]");
  if (!link || link.target || link.hasAttribute("download")) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin || url.pathname !== "/" ||
      !["view", "task", "event"].some(key => url.searchParams.has(key))) return;
  event.preventDefault();
  if (url.href !== location.href) pushPage(url.pathname + url.search);
  navigate();
});
window.addEventListener("popstate", () => { drawer.close(); navigate(); });

// Each page this app opens remembers how many are behind it, so Android's back key knows whether it can step back.
function pushPage(path) {
  history.pushState({ depth: (history.state?.depth ?? 0) + 1 }, "", path);
}

function openFromDrawer(id) {
  const view = { "new-command": "command", tasks: "today", inbox: "inbox", plugins: "plugins", settings: "settings" }[id];
  if (location.search !== "?view=" + view) pushPage("/?view=" + view);
  navigate();
  if (view === "settings") void refreshVoice();
  // "New command" puts away the last receipt and the finished turns, so an empty composer is ready.
  if (id === "new-command") thread.clearFinished();
  if (id === "new-command" && !$("receipt").hidden) $("new-command").click();
}

// Android's back key: close the drawer, else step back inside the page, else let the app close.
window.personalAgentBack = () => {
  if (closeAgentSheet($("agent-list")) || closePluginSheet($("plugin-cards"))) return true;
  if (drawer.isOpen()) {
    drawer.close();
    return true;
  }
  if ((history.state?.depth ?? 0) > 0) {
    history.back();
    return true;
  }
  if (!device || screen === "command") return false;
  history.replaceState(null, "", "/?view=command");
  navigate();
  return true;
};

$("top-new-command").addEventListener("click", event => {
  event.preventDefault();
  openFromDrawer("new-command");
});
$("composer-add").addEventListener("click", () => { $("command-options").open = !$("command-options").open; });
$("command-options").addEventListener("toggle", () => { $("composer-add").setAttribute("aria-expanded", String($("command-options").open)); });

// Habit answers wait in the outbox while the Mac is away; an answered suggestion is not shown again meanwhile.
function renderHabits(items) {
  habitItems = Array.isArray(items) ? items.filter(item => typeof item?.id === "string") : [];
  const waiting = new Set((saved?.outbox.pending() ?? []).filter(entry => entry.path === "/api/habits/respond").map(entry => entry.body.id));
  const shown = habitItems.filter(item => !waiting.has(item.id)).slice(0, 3);
  const list = $("habit-list");
  list.replaceChildren();
  for (const item of shown) {
    const row = document.createElement("li");
    row.className = "stack";
    const title = document.createElement("strong"); title.textContent = item.label;
    const reason = document.createElement("span"); reason.className = "hint"; reason.textContent = item.reason;
    const buttons = document.createElement("div"); buttons.className = "button-row";
    for (const [answer, text, kind] of [["accept", "Use suggestion", "primary"], ["dismiss", "Skip for now", "secondary quiet"], ["never", "Never suggest this", "secondary quiet"]]) {
      const button = document.createElement("button");
      button.type = "button"; button.className = kind; button.textContent = text;
      button.addEventListener("click", async () => {
        button.disabled = true;
        const body = { requestId: crypto.randomUUID(), id: item.id, answer };
        let queued = false;
        try { await api("/api/habits/respond", body); }
        catch (error) {
          queued = error.status === 0 && queueCommand("/api/habits/respond", body);
          if (!queued) { button.disabled = false; return; }
        }
        if (answer === "accept") { const prompt = $("prompt"); prompt.value = item.label; prompt.dispatchEvent(new Event("input", { bubbles: true })); prompt.focus(); }
        if (queued) {
          renderHabits(habitItems);
          message("command-status", offlineLine);
        } else void loadHabits();
      });
      buttons.append(button);
    }
    row.append(title, reason, buttons);
    list.append(row);
  }
  $("habits").hidden = !shown.length;
}

// The command screen asks the Mac for today's suggestions when it opens; background syncs only read what it showed.
async function loadHabits() {
  let items;
  try { items = (await api("/api/habits")).suggestions ?? []; }
  catch (error) {
    if (error.status === 0) return;
    items = [];
  }
  renderHabits(items);
}

function renderSection(name, value) {
  if (name === "today") renderToday(value);
  if (name === "inbox") renderInboxItems(value);
  if (name === "routines") renderRoutines(value?.items);
  if (name === "habits") renderHabits(value?.suggestions);
  if (name === "plugins") showPlugins(value?.plugins);
  if (name === "notifications") renderAlertSettings(value);
}

// Shows what this phone saved last time, before anything is asked of the Mac.
function renderSaved() {
  if (!saved) return;
  showQueued();
  for (const name of syncSectionNames) {
    const value = saved.store.get(name);
    if (value !== undefined) renderSection(name, value);
  }
}

// Saves a section the page read some other way. The empty hash makes the next sync send the Mac's own copy.
function keepSection(name, value) {
  saved?.store.put(name, storable(name, value), "");
}

// A Slack workspace or GitHub owner is shown while the page is open and never saved on the phone.
function storable(name, value) {
  return name === "plugins" && Array.isArray(value?.plugins) ? { ...value, plugins: value.plugins.map(({ account, ...plugin }) => plugin) } : value;
}

// New inbox items go to the Android app as local notifications when their source switch and type are on and it is not
// quiet time. The request id is the item id, so the app also shows each one only once.
function quietNow({ quietStart, quietEnd, timeZone }) {
  if (quietStart === quietEnd) return false;
  let local;
  try {
    local = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      ...(timeZone ? { timeZone } : {}) }).format(Date.now());
  } catch { return false; }
  return quietStart < quietEnd ? local >= quietStart && local < quietEnd : local >= quietStart || local < quietEnd;
}

function notifyNewItems(view, preferences) {
  const bridge = window.PersonalAgentAndroidDevice;
  if (!bridge || !saved || !Array.isArray(view?.items)) return;
  const fresh = saved.notified.fresh(view.items);
  if (noticesOff()) return;
  if (!Array.isArray(preferences?.sources) || !Array.isArray(preferences.kinds) || quietNow(preferences)) return;
  // The Inbox lists newest first; a backlog announces only its newest three.
  for (const item of fresh.filter(entry => preferences.sources.includes(entry.source) && preferences.kinds.includes(entry.kind)).slice(0, 3)) {
    const notice = noticeMessage(item);
    if (!notice) continue;
    try { bridge.postMessage(JSON.stringify(notice)); }
    catch { /* The item stays in the Inbox. */ }
  }
}

// One request brings every section that changed since the hashes this phone holds.
async function syncSections(timeout) {
  const paired = device;
  const have = saved ? Object.entries(saved.store.hashes()).filter(([name]) => syncSectionNames.includes(name)) : [];
  let result;
  try {
    result = await api("/api/sync" + (have.length ? "?have=" + have.map(([name, hash]) => name + ":" + hash).join(",") : ""), undefined, { timeout });
  } catch { return false; }
  if (device !== paired || !result || typeof result.changed !== "object" || !result.changed) return false;
  const hashes = result.hashes && typeof result.hashes === "object" ? result.hashes : {};
  for (const name of syncSectionNames) {
    if (!Object.hasOwn(result.changed, name)) continue;
    const value = result.changed[name];
    const hash = typeof hashes[name] === "string" && /^[0-9a-f]{16}$/.test(hashes[name]) ? hashes[name] : "";
    if (name === "today") {
      syncedToday = Array.isArray(value) ? value : [];
      // Files shared from the Mac stay off the phone's storage, so that copy is saved without a hash and asked for again.
      const kept = syncedToday.filter(task => task?.sharedFromMac !== true);
      saved?.store.put(name, kept, kept.length === syncedToday.length ? hash : "");
    } else {
      const kept = storable(name, value);
      // A copy with names left out has no hash, so the full one is asked for again.
      saved?.store.put(name, kept, JSON.stringify(kept) === JSON.stringify(value) ? hash : "");
    }
    renderSection(name, value);
  }
  // Also on an unchanged Inbox, so the very first sync records what is already there.
  notifyNewItems(result.changed.inbox ?? saved?.store.get("inbox"), result.changed.notifications ?? saved?.store.get("notifications"));
  return true;
}

// Commands that waited for the Mac go out in the order they were made, one at a time, after a successful sync.
// The Mac de-duplicates every one on its requestId, so a command that was sent before a lost answer runs once.
const transientAttempts = 5;
let flushing = null;
function queueCommand(path, body, { held = false } = {}) {
  if (!saved) return false;
  try {
    saved.outbox.add({ path, body, held });
  } catch { return false; }
  return true;
}

function rejectedCommand(reason) {
  message("command-status");
  message("command-error", "Your Mac did not accept a saved command. " + reason);
}

async function sendQueued(item) {
  if (item.path === "/api/commands/understand") {
    // A queued command uses the composer, so it waits while the owner is using it.
    if (busy || pending || preview || autoRun || understoodVisible || heldCommand || $("mode").value !== "chat" || $("prompt").value.trim()) return "wait";
    $("receipt").hidden = true;
    renderCommand();
    const { requestId: commandId, text, ...extra } = item.body;
    const result = await understandCommand(text, extra, { commandId, queued: item });
    if (result.status === "confirm") return "held";
    if (result.status === "offline" || result.status === "busy") return "wait";
    if (result.status === "retry") return saved.outbox.attempt(item.key) >= transientAttempts ? "done" : "wait";
    return "done";
  }
  if (item.path === "/api/commands/approve" || item.path === "/api/commands/receipt") {
    // Only an approval still pending on this phone is sent; one the owner checked or cleared is dropped.
    if (pending?.requestId !== item.body.requestId || pending.digest !== item.body.digest) return "done";
    if (busy) return "wait";
    const outcome = await checkPending(item.path === "/api/commands/receipt", { queued: true });
    return outcome === "offline" || outcome === "busy" ? "wait" : "done";
  }
  try {
    await api(item.path, item.body);
    return "done";
  } catch (error) {
    if (error.status === 0) return "wait";
    if (error.status >= 400 && error.status < 500) {
      rejectedCommand(error.message);
      return "done";
    }
    if (saved.outbox.attempt(item.key) >= transientAttempts) {
      rejectedCommand(error.message);
      return "done";
    }
    return "wait";
  }
}

// The busy marker is cleared by .finally, after it was set, even when there is nothing to send.
function flushOutbox() {
  if (flushing) return flushing;
  flushing = (async () => {
    while (saved && device && macReachable) {
      const outbox = saved.outbox;
      const [item] = outbox.pending().filter(entry => entry.key !== heldCommand?.key);
      if (!item) break;
      const outcome = await sendQueued(item);
      if (saved?.outbox !== outbox) break;
      if (outcome === "held") {
        heldCommand = { key: item.key };
        outbox.hold(item.key);
        break;
      }
      if (outcome !== "done") break;
      outbox.done(item.key);
      if (item.path === "/api/habits/respond") void loadHabits();
    }
  })().finally(() => { flushing = null; });
  return flushing;
}

// A queued command shown on its card leaves the outbox only when the owner runs, edits or cancels that card.
function finishHeldCommand() {
  if (!heldCommand) return;
  saved?.outbox.done(heldCommand.key);
  heldCommand = null;
}

// Changing the card's text or task type, clearing the form or a new command lets go of the card. The queued command
// stays in the outbox and is offered again as a card once the composer is free.
function releaseHold() {
  heldCommand = null;
}

// One background refresh at a time. While the Mac cannot be reached, only a single light check runs, with growing gaps
// (2 s, 4 s … 60 s), so a slow link is never flooded and the page stays smooth.
let refreshing = null;
let refreshTimer = 0;
let refreshFailures = 0;
// The busy marker is cleared by .finally, after it was set, so an early return while unpaired cannot leave it stuck.
function refreshNow() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    if (!device) return;
    if (!await syncSections(macReachable ? 15_000 : 6_000)) return;
    void flushOutbox();
    await refreshVisible();
  })().finally(() => { refreshing = null; });
  return refreshing;
}
function scheduleRefresh(delay) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    if (!document.hidden) await refreshNow();
    refreshFailures = macReachable ? 0 : refreshFailures + 1;
    scheduleRefresh(macReachable ? (thread.active() ? 2_000 : 8_000) : retryDelay(refreshFailures - 1));
  }, delay);
}

// What a sync does not carry: the open task, the Inbox extras, and the command screen's provider access.
async function refreshVisible() {
  if (!device) return;
  if (screen === "inbox") return loadInbox({ withItems: false });
  if (screen === "task") return loadTask();
  if (screen === "command") {
    const mode = $("mode").value;
    if (mode === slackReadMode) void loadSlackReadAccess();
    if (!pending && (((!githubDraftReleaseWriter || !driveShareWriter) && !preview) || (isExternalMode(mode) &&
        (!preview || ["drive-text", "gmail-reply", driveShareMode, githubDraftReleaseMode].includes(mode) || preview.body.mode === slackBatchMode)))) void loadExternalActions();
  }
}
window.addEventListener("online", () => { refreshFailures = 0; void refreshNow(); });
window.addEventListener("offline", () => {
  setOnline(false);
  clearSlackHandoff();
  renderSlackHandoffs([]);
  clearSharedMacRows();
  clearSharedMacTask();
  clearSlackReadTask();
  clearSlackHandoffReceipt();
  if ($("mode").value === slackReadMode) {
    closeSlackReadComposer();
    renderCommand();
  }
});
window.addEventListener("pagehide", () => {
  clearSlackHandoff();
  renderSlackHandoffs([]);
  clearSharedMacRows();
  clearSharedMacTask();
  clearSlackReadTask();
  clearSlackHandoffReceipt();
  if ($("mode").value === slackReadMode) {
    closeSlackReadComposer();
    renderCommand();
  }
  if ($("mode").value === "drive-text") {
    clearDriveTextDraft();
    renderCommand();
  }
  if ($("mode").value === driveTextUploadMode) {
    clearDriveTextUploadDraft();
    renderCommand();
  }
  if ($("mode").value === driveShareMode) {
    clearDriveShareDraft();
    renderCommand();
  }
  if ($("mode").value === githubDraftReleaseMode) {
    clearGitHubDraftReleaseDraft();
    renderCommand();
  }
  if (slackOperation($("mode").value)) {
    clearSlackComposer();
    clearSlackBatch();
    renderCommand();
  }
  if ($("mode").value === "gmail-reply") {
    clearGmailReplyDraft(true);
    renderCommand();
  }
  if (!$("task-drive-text").hidden || !$("task-slack-batch").hidden || !$("task-drive-file-share").hidden || !$("task-github-draft-release").hidden ||
      $("task-gmail").dataset.kind === "reply") renderTask(null);
});
window.addEventListener("pageshow", event => { if (event.persisted) void refreshNow(); });
window.addEventListener("storage", event => {
  if (event.key === linkRecordKey) currentLink();
  if (event.key === authKey && !event.newValue && device && !readDevice()) {
    clearDevice();
    navigate();
  }
  if (!device || !event.key?.startsWith(approvalKey(device.deviceId, "")) || busy) return;
  pending = readApproval();
  renderCommand();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearSlackHandoff();
    renderSlackHandoffs([]);
    clearSharedMacRows();
    clearSharedMacTask();
    clearSlackReadTask();
    clearSlackHandoffReceipt();
    if ($("mode").value === slackReadMode) {
      closeSlackReadComposer();
      renderCommand();
    }
  } else {
    refreshFailures = 0;
    void refreshNow();
    scheduleRefresh(8_000);
    void syncAndroidPush();
  }
});

const intentKinds = new Set(["chat", "file", "reminder", "research", "calendar-read", "app-read", "slack-post", "slack-reply", "slack-dm",
  "gmail-send", "calendar-create", "drive-folder", "drive-text-upload", "folder-read", "gcp-read", "unknown"]);
const intentModes = { chat: "chat", file: "file", reminder: "reminder", "slack-reply": "external-action", "slack-post": "slack-post", "slack-dm": "slack-dm",
  "gmail-send": "gmail-send", "calendar-create": "calendar-create", "drive-folder": "drive-folder", "drive-text-upload": driveTextUploadMode };
const autoModes = new Set(["chat", "file", "reminder", slackReadMode]);
const serviceNames = { gmail: "Gmail", contacts: "Google Contacts", drive: "Google Drive", github: "GitHub", slack: "Slack" };
const missingNames = { prompt: "what to do", name: "a name", content: "the content", title: "a title", at: "a time", to: "a recipient",
  subject: "a subject", body: "the message", text: "the message", channel: "a channel", threadLink: "the Slack message link", start: "a start time",
  end: "an end time", query: "what to read", timeMin: "a start time", timeMax: "an end time", service: "which app" };
const wakeText = { listening: "Listening for “Hey Baby”", heard: "Listening…", working: "Working on it…" };

function autoPreference() {
  return readStorage("localStorage", autoKey) !== false;
}

function autoActive() {
  return $("auto-understand").checked && $("mode").value === "chat" && !understood && !autoRun;
}

function settleAuto(status, summary, code) {
  if (!autoRun) return;
  const run = autoRun;
  autoRun = null;
  run.resolve({ status, summary: summary ?? run.summary ?? "", ...(code === undefined ? {} : { code }) });
}

function intentText(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function validIntent(intent) {
  if (!intent || typeof intent !== "object" || !intentKinds.has(intent.kind) || typeof intent.safe !== "boolean") return null;
  const fields = intent.fields && typeof intent.fields === "object" && !Array.isArray(intent.fields) ? intent.fields : {};
  const missing = Array.isArray(intent.missing) ? intent.missing.filter(item => typeof item === "string").slice(0, 12) : [];
  return { kind: intent.kind, fields, missing, safe: intent.safe && !missing.length, summary: intentText(intent.summary, 400) };
}

function localInput(value, seconds = false, timeZone) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  if (timeZone) {
    try {
      const format = new Intl.DateTimeFormat("en-CA", { timeZone, calendar: "iso8601", numberingSystem: "latn",
        year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
      const parts = Object.fromEntries(format.formatToParts(date).map(part => [part.type, part.value]));
      return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}${seconds ? ":" + parts.second : ""}`;
    } catch { return ""; }
  }
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, seconds ? 19 : 16);
}

function fileCheckFor(name, check) {
  if (["text", "json", "javascript"].includes(check)) return check;
  if (/\.json$/i.test(name)) return "json";
  if (/\.[cm]?js$/i.test(name)) return "javascript";
  return "text";
}

function applyIntent(intent, text) {
  const fields = intent.fields;
  let mode = intentModes[intent.kind];
  let note = "";
  if (intent.kind === "app-read" && fields.service === "slack") mode = slackReadMode;
  if (!mode) {
    mode = "chat";
    if (intent.kind !== "unknown") note = "This works best on your Mac. Run sends it to your agent as a chat request.";
  }
  if (mode === "chat" && text.trim().startsWith("@")) note = "Review the exact destination and action before using this agent.";
  applyingIntent = true;
  understood = intent;
  requestId = null;
  try {
    if ($("mode").value !== mode) {
      $("mode").value = mode;
      $("mode").dispatchEvent(new Event("change", { bubbles: true }));
    }
    const set = (id, value) => { if (value) $(id).value = value.slice(0, $(id).maxLength > 0 ? $(id).maxLength : 3000); };
    if (mode === "chat") set("prompt", note ? text : intentText(fields.prompt, 3000) || text);
    if (mode === "file") {
      const name = intentText(fields.name, 120);
      set("prompt", text);
      set("file-path", name);
      $("file-content").value = intentText(fields.content, 60000);
      $("file-check").value = fileCheckFor(name, fields.check);
    }
    if (mode === "reminder") {
      set("prompt", intentText(fields.title, 160) || text);
      $("reminder-at").value = localInput(fields.at);
    }
    if (mode === slackReadMode) {
      set("slack-read-channel", intentText(fields.channel ?? fields.query, 240));
      $("slack-read-start").value = localInput(fields.timeMin);
      $("slack-read-end").value = localInput(fields.timeMax);
    }
    if (mode === "external-action") {
      set("prompt", intentText(fields.text, 3000));
      set("slack-thread", intentText(fields.threadLink, 240));
    }
    if (mode === "slack-post") {
      set("prompt", intentText(fields.text, 3000));
      if (/^https:\/\//.test(fields.channel ?? "")) set("slack-channel", intentText(fields.channel, 240));
    }
    if (mode === "slack-dm") {
      set("slack-dm-text", intentText(fields.text, 3000));
      if (slackMemberId.test(fields.to ?? "")) set("slack-dm-recipient", fields.to);
    }
    if (mode === "gmail-send") {
      const to = Array.isArray(fields.to) ? fields.to : typeof fields.to === "string" ? [fields.to] : [];
      set("gmail-to", to.filter(item => typeof item === "string").join(", "));
      set("gmail-subject", intentText(fields.subject, 240));
      set("gmail-body", intentText(fields.body, 12000));
    }
    if (mode === "calendar-create") {
      const zone = intentText(fields.timeZone, 100) || thisTimeZone();
      set("calendar-title", intentText(fields.title, 500));
      $("calendar-start").value = localInput(fields.start, true, zone);
      $("calendar-end").value = localInput(fields.end, true, zone);
      set("calendar-zone", zone);
    }
    if (mode === "drive-folder") set("drive-folder-name", intentText(fields.name, 120));
    if (mode === driveTextUploadMode) {
      set("drive-text-upload-name", intentText(fields.name, 120));
      set("drive-text-upload-content", intentText(fields.content, 16384));
    }
  } finally {
    applyingIntent = false;
  }
  commandFields();
  return { mode, note, auto: autoModes.has(mode) && !note };
}

function showUnderstood(intent, note) {
  understoodVisible = true;
  message("understood-summary", intent.summary || "Review what your agent understood, then run it.");
  const missing = intent.missing.map(item => missingNames[item] ?? item);
  message("understood-missing", missing.length ? "Add " + missing.join(", ") + " below." : "");
  message("understood-note", note);
  $("understood-run").textContent = intent.safe && !note ? "Run" : "Review and run";
  thread.step(requestId, "Check before running");
  renderCommand();
  if (screen === "command") $("understood-title").focus();
}

function hideUnderstood() {
  understoodVisible = false;
  renderCommand();
}

// Understands a typed or spoken command, then runs it the usual way: a safe command runs at once through its pinned
// preview, anything else waits on the confirmation card. When the Mac cannot be reached the command waits in the outbox
// under one requestId, which the later preview and approval reuse, so the Mac runs it once. `queued` is the outbox item
// being sent again; its result tells the outbox whether to keep it.
async function understandCommand(text, extra, { commandId = crypto.randomUUID(), queued = null, check = false, retainOffline = true } = {}) {
  if (busy || pending || !device || autoRun) return { status: queued ? "busy" : "error", summary: "Finish the current request first." };
  const currentDevice = device;
  const route = navigation;
  const form = $("command-form");
  // A new command has its own card, if any, so that card's buttons can never remove a queued one.
  if (!queued) releaseHold();
  // saidAt lets the Mac read "tomorrow" or "in 5 minutes" against when the owner said it, even if it is sent later.
  // A replayed command keeps the time it was saved with; when that is missing the Mac is told it is unknown (null).
  const body = { requestId: commandId, text, saidAt: queued ? null : Date.now(), ...extra };
  // A queued command more than a week old, or whose saved time cannot be read, always waits for the owner.
  const stale = !!queued && !(typeof body.saidAt === "number" && Number.isFinite(body.saidAt) && body.saidAt >= Date.now() - saidAtLimitMs);
  const wait = () => {
    if (!retainOffline) return false;
    if (!queued && !queueCommand("/api/commands/understand", body, { held: check })) return false;
    clearDraft();
    thread.step(commandId, "Waiting for your Mac");
    message("command-error");
    message("command-status", offlineLine);
    if (!queued) {
      refreshFailures = 0;
      scheduleRefresh(2_000);
    }
    return true;
  };
  const unreachable = () => {
    message("command-error");
    message("command-status", "Your Mac did not respond. Your command is kept in this tab.");
    return { status: "error", summary: "Your Mac did not respond." };
  };
  busy = true;
  understoodVisible = false;
  thread.add(commandId, text, "Sending to your Mac");
  $("receipt").hidden = true;
  renderCommand();
  message("command-error");
  message("command-status", "Understanding your command…");
  formBusy(form, true);
  let result;
  let failure;
  try {
    result = await api("/api/commands/understand", body);
  } catch (error) {
    failure = error;
  } finally {
    formBusy(form, false);
    busy = false;
    commandFields();
  }
  if (failure) {
    if (device !== currentDevice) return { status: "error", summary: failure.message };
    if (failure.status === 0) return wait() ? { status: "offline", summary: offlineLine } : unreachable();
    thread.step(commandId, "Not run");
    message("command-status");
    message("command-error", failure.message);
    return { status: queued && failure.status >= 500 ? "retry" : "error", summary: failure.message };
  }
  if (device !== currentDevice || (!queued && navigation !== route)) {
    return { status: queued ? "busy" : "error", summary: "The page changed before the command ran." };
  }
  if (result?.duplicateOf) {
    const where = result.duplicateOf.device === "phone" ? "on your phone" : "on your Mac";
    clearDraft();
    thread.step(commandId, "Already handled");
    message("command-status", `Already handled ${where}.`);
    return { status: "duplicate", summary: `Already handled ${where}.` };
  }
  const intent = validIntent(result?.intent);
  if (!intent) {
    thread.step(commandId, "Not run");
    if (queued) $("prompt").value = text;
    message("command-status");
    message("command-error", "Your agent could not understand that. Choose a task type under More options.");
    return { status: "error", summary: "Your agent could not understand that." };
  }
  const unsupportedSource = { "folder-read": "that Mac folder", "gcp-read": "Google Cloud", "calendar-read": "Calendar",
    "app-read": intent.fields.service !== "slack" ? serviceNames[intent.fields.service] ?? "the selected app" : null }[intent.kind];
  if (unsupportedSource) {
    const summary = `This phone has no read route for ${unsupportedSource}. Run the request on your Mac.`;
    thread.step(commandId, "Not run");
    message("command-status");
    message("command-error", summary);
    return { status: "error", summary };
  }
  const plan = applyIntent(intent, text);
  // The preview and approval reuse this command's requestId, so a resent command finds its first preview or task.
  requestId = commandId;
  const passed = ["at", "start"].some(field => typeof intent.fields[field] === "string" && Date.parse(intent.fields[field]) <= Date.now());
  if (queued) plan.note = [plan.note, "You saved this while your Mac was offline. Run it only if you still need it."].filter(Boolean).join(" ");
  if (passed) plan.note = [plan.note, "The time in this command has already passed. Check it before you run it."].filter(Boolean).join(" ");
  if (check) {
    const why = check === "review" ? "You asked this with the app closed." : "This includes text shared from another app.";
    plan.note = [plan.note, why + " Check it before you run it."].filter(Boolean).join(" ");
  }
  if (stale) plan.note = [plan.note, "This command was saved more than a week ago, or when it was saved is unknown. Check it before you run it."].filter(Boolean).join(" ");
  if (intent.safe && plan.auto && !passed && !stale && !check && !queued?.held && form.checkValidity()) {
    message("command-status", intent.summary || "Working on it…");
    const outcome = await new Promise(resolve => {
      autoRun = { resolve, summary: intent.summary, queued: !!queued };
      form.requestSubmit();
    });
    if (outcome.status === "offline") return wait() ? outcome : unreachable();
    if (outcome.status === "started") await new Promise(resolve => setTimeout(resolve, 0));
    return queued && outcome.status === "error" && outcome.code >= 500 ? { ...outcome, status: "retry" } : outcome;
  }
  message("command-status");
  showUnderstood(intent, plan.note);
  return { status: "confirm", summary: intent.summary };
}

$("auto-understand").addEventListener("change", () => {
  saveStorage("localStorage", autoKey, $("auto-understand").checked);
  commandFields();
});
$("understood-run").addEventListener("click", () => {
  if (busy || pending) return;
  const form = $("command-form");
  finishHeldCommand();
  hideUnderstood();
  if (form.checkValidity()) form.requestSubmit();
  else {
    form.reportValidity();
    form.querySelector(":invalid")?.focus();
  }
});
$("understood-edit").addEventListener("click", () => {
  finishHeldCommand();
  hideUnderstood();
  $(firstCommandField()).focus();
});
$("understood-cancel").addEventListener("click", () => {
  if (busy) return;
  finishHeldCommand();
  thread.step(requestId, "Cancelled. Nothing was run.");
  clearDraft();
  renderCommand();
  $("prompt").focus();
});

// The native app does not wait for this promise, so a refused voice command must show its reason on the page.
function voiceRefused(summary) {
  message("command-error", "Voice command not run. " + summary);
  return { status: "error", summary };
}

function renderVoiceReviews() {
  const reviews = saved?.voiceReviews.pending() ?? [];
  $("voice-reviews").hidden = reviews.length === 0;
  $("voice-review-list").replaceChildren(...reviews.map(review => {
    const row = node("li");
    const buttons = node("div", undefined, "button-row");
    const reviewButton = node("button", "Review", "secondary");
    const dismiss = node("button", "Dismiss", "secondary");
    const time = dateTime.format(review.saidAt);
    for (const [button, action] of [[reviewButton, "Review"], [dismiss, "Dismiss"]]) {
      button.type = "button";
      button.setAttribute("aria-label", `${action} spoken request from ${time}`);
    }
    row.append(node("span", time), buttons);
    buttons.append(reviewButton, dismiss);
    reviewButton.addEventListener("click", async () => {
      message("voice-review-status");
      if (busy || pending || autoRun || preview || $("prompt").value.trim()) {
        message("voice-review-status", "Finish your current command before opening another review.");
        return;
      }
      activeVoiceReviewId = review.id;
      $("prompt").value = review.text;
      renderCommand();
      if (review.text.length > 3000) {
        $("prompt").focus();
        message("voice-review-status", "Shorten the transcript to 3,000 characters to review it.");
        return;
      }
      const paired = device;
      const result = await understandCommand(review.text, { source: "typed", saidAt: review.saidAt },
        { commandId: review.id, check: "review", retainOffline: false });
      if (device === paired && result.status === "error") message("voice-review-status", "This review is still saved on your phone.");
    });
    dismiss.addEventListener("click", () => {
      if (busy || pending?.requestId === review.id) {
        message("voice-review-status", "Finish the current review before dismissing it.");
        return;
      }
      if (saved?.voiceReviews.retire(review.id)) {
        if (requestId === review.id || activeVoiceReviewId === review.id) clearDraft();
        renderVoiceReviews();
        ($("voice-review-list").querySelector("button") ?? $("prompt")).focus();
      } else message("voice-review-status", "The app could not dismiss this review. Try again.");
    });
    return row;
  }));
}

window.personalAgentVoiceReview = (text, meta = {}) => {
  if (!nativeReady || !device || meta?.deviceId !== device.deviceId ||
      !saved?.voiceReviews.add({ id: meta.utteranceId, text, saidAt: meta.saidAt, heardAt: meta.heardAt, timeZone: meta.timeZone })) return "retry";
  const open = meta.open === true && saved.voiceReviews.pending().some(item => item.id === meta.utteranceId);
  if (open && !busy && !pending && !preview && !autoRun && screen !== "command") {
    pushPage("/?view=command");
    navigate(false);
  }
  if (screen === "command") renderVoiceReviews();
  if (open && !busy && !pending && !preview && !autoRun && screen === "command") $("voice-reviews-title").focus();
  return "accepted";
};

window.personalAgentVoice = async (text, meta = {}) => {
  const command = typeof text === "string" ? text.trim() : "";
  await nativeStartup;
  if (!device) return voiceRefused("Pair this phone with your Mac first.");
  // Command is where a refusal is shown, so go there before deciding.
  drawer.close();
  if (screen !== "command") {
    pushPage("/?view=command");
    navigate(false);
  }
  if (!command) return voiceRefused("I didn’t catch a command.");
  // Review on a notification: the app handed this command over, so it is only ever run by the owner, here.
  const review = meta?.review === true && uuid.test(meta.utteranceId);
  const utteranceId = typeof meta?.utteranceId === "string" && uuid.test(meta.utteranceId) ? meta.utteranceId : crypto.randomUUID();
  const captureTime = review && Number.isFinite(meta.saidAt) ? meta.saidAt : review ? null : Date.now();
  const voiceInput = { source: "voice", utteranceId, saidAt: captureTime,
    heardAt: Number.isFinite(meta?.heardAt) ? meta.heardAt : captureTime ?? Date.now() };
  if (busy || pending || autoRun) {
    // Kept as a card for later, under the same requestId, so it is not lost.
    if (review && command.length <= 3000 &&
        queueCommand("/api/commands/understand", { requestId: utteranceId, text: command, ...voiceInput }, { held: true })) {
      return { status: "offline", summary: "Saved to check after the current request." };
    }
    return voiceRefused("Finish the current request first.");
  }
  preview = null;
  $("receipt").hidden = true;
  clearDraft();
  $("prompt").value = command;
  renderCommand();
  if (command.length > 3000) {
    $("prompt").focus();
    return voiceRefused("The complete transcript is in the command box. Shorten it to 3,000 characters to review it.");
  }
  return understandCommand(command, voiceInput,
    review ? { commandId: utteranceId, check: "review" } : {});
};
window.personalAgentWake = state => {
  const indicator = $("wake-indicator");
  const text = wakeText[state];
  indicator.hidden = !text;
  if (text) {
    indicator.textContent = text;
    indicator.dataset.state = state;
  }
  return true;
};

const phoneFileLimit = 50 * 1024 * 1024;
const phoneFileChunk = 192 * 1024;
const phoneFileRoute = "/api/phone-transfers";

function savedPhoneFile() {
  const item = saved?.store.get("filetransfer");
  return item && uuid.test(item.transferId) && sha256.test(item.sha256) && typeof item.name === "string" &&
    Number.isSafeInteger(item.bytes) && item.bytes >= 0 && item.bytes <= phoneFileLimit ? item : null;
}

function renderPhoneFile() {
  const stored = savedPhoneFile();
  $("phone-file-panel").hidden = !device;
  $("phone-file-send").disabled = Boolean(phoneFileBusy || !phoneFileSelection);
  $("phone-file-picker").disabled = Boolean(phoneFileBusy);
  $("phone-file-cancel").hidden = !stored;
  $("phone-file-cancel").disabled = phoneFileBusy?.cancelled === true;
  message("phone-file-selection", stored ? `${stored.name} · ${stored.bytes.toLocaleString()} bytes · private task folder on the Mac` : "");
  if (!stored) $("phone-file-progress").hidden = true;
}

$("phone-file-picker").addEventListener("change", async () => {
  const input = $("phone-file-picker");
  const file = input.files?.[0];
  const paired = device;
  phoneFileSelection = undefined;
  renderPhoneFile();
  $("phone-file-receipt").hidden = true;
  message("phone-file-status");
  if (!file || !paired || phoneFileBusy) return;
  if (file.size > phoneFileLimit) return message("phone-file-status", "Choose a file no larger than 50 MiB.");
  try {
    message("phone-file-status", "Checking the selected file…");
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()))]
      .map(value => value.toString(16).padStart(2, "0")).join("");
    if (device !== paired || input.files?.[0] !== file) return;
    const previous = savedPhoneFile();
    if (previous && (previous.name !== file.name || previous.bytes !== file.size || previous.sha256 !== digest)) {
      return message("phone-file-status", "Select the same file to resume, or cancel that transfer first.");
    }
    const selection = previous ?? { transferId: crypto.randomUUID(), name: file.name, bytes: file.size, sha256: digest };
    if (!saved.store.put("filetransfer", selection, "")) throw new Error("This phone could not save the transfer for retry.");
    phoneFileSelection = file;
    message("phone-file-status", "The file is selected. Upload and save it when ready.");
    renderPhoneFile();
  } catch (error) {
    if (device === paired) message("phone-file-status", error.message || "The selected file could not be read.");
  }
});

$("phone-file-send").addEventListener("click", async () => {
  const paired = device;
  const file = phoneFileSelection;
  const selection = savedPhoneFile();
  if (!paired || !file || !selection || phoneFileBusy) return;
  const work = { cancelled: false };
  phoneFileBusy = work;
  const current = () => device === paired && !work.cancelled;
  const path = `${phoneFileRoute}/${selection.transferId}`;
  const progress = $("phone-file-progress");
  renderPhoneFile();
  try {
    let state = await api(phoneFileRoute, selection);
    if (!current()) return;
    progress.max = Math.max(1, file.size);
    progress.value = state.received;
    progress.hidden = false;
    while (state.received < file.size && current()) {
      const offset = state.received;
      const bytes = new Uint8Array(await file.slice(offset, offset + phoneFileChunk).arrayBuffer());
      if (!current()) return;
      const content = btoa(Array.from(bytes, value => String.fromCharCode(value)).join(""));
      state = await api(path + "/chunk", { offset, content });
      if (!current()) return;
      if (state.received !== offset + bytes.length) throw new Error("The Mac reported a different file offset. Resume from its saved position.");
      progress.value = state.received;
      message("phone-file-status", `Uploaded ${state.received.toLocaleString()} of ${file.size.toLocaleString()} bytes.`);
    }
    if (!current()) return;
    const receipt = state.state === "queued" ? state : await api(path + "/finalize", {});
    if (!current()) return;
    if (!uuid.test(receipt.taskId)) throw new Error("The Mac did not return the file task receipt. Retry the same transfer.");
    if (!saved.store.put("filetransfer", null, "")) throw new Error("The task was saved. Retry to recover the same receipt.");
    phoneFileSelection = undefined;
    $("phone-file-picker").value = "";
    $("phone-file-receipt").href = pathFor("task", receipt.taskId);
    $("phone-file-receipt").hidden = false;
    message("phone-file-status", "The Mac received the verified upload and queued the file task.");
  } catch (error) {
    if (current()) message("phone-file-status", error.status === 0 ? "File transfer paused. Tap Upload and save on the Mac to resume." : error.message);
  } finally {
    if (phoneFileBusy === work) phoneFileBusy = undefined;
    if (device === paired) renderPhoneFile();
  }
});

$("phone-file-cancel").addEventListener("click", async () => {
  const selection = savedPhoneFile();
  const paired = device;
  if (!selection || !paired) return;
  if (phoneFileBusy) phoneFileBusy.cancelled = true;
  const work = { cancelled: true };
  phoneFileBusy = work;
  renderPhoneFile();
  try {
    const path = `${phoneFileRoute}/${selection.transferId}`;
    const receipt = await api(path + "/cancel", {}).catch(async error => {
      if (error.status === 404 || error.status === 410) return null;
      if (error.status === 409) return api(path);
      throw error;
    });
    if (device !== paired) return;
    if (!saved.store.put("filetransfer", null, "")) throw new Error("This phone could not update the saved transfer.");
    phoneFileSelection = undefined;
    $("phone-file-picker").value = "";
    if (uuid.test(receipt?.taskId)) {
      $("phone-file-receipt").href = pathFor("task", receipt.taskId);
      $("phone-file-receipt").hidden = false;
      message("phone-file-status", "The upload has a task. Manage it from the receipt.");
    } else message("phone-file-status", "Transfer cancelled.");
  } catch (error) {
    if (device === paired) message("phone-file-status", error.message || "The transfer could not be cancelled.");
  } finally {
    if (phoneFileBusy === work) phoneFileBusy = undefined;
    if (device === paired) renderPhoneFile();
  }
});

if (isSecureContext && "serviceWorker" in navigator) {
  if (window.PersonalAgentAndroidDevice || window.PersonalAgentAndroidPush) {
    // The Android app keeps the page files itself, so a page service worker only adds a place to get stuck.
    navigator.serviceWorker.getRegistrations().then(list => Promise.all(list.map(item => item.unregister()))).catch(() => {});
  } else {
    serviceWorkerRegistration = navigator.serviceWorker.register("/sw.js").catch(() => {
      serviceWorkerRegistration = null;
    });
  }
}
// Plugins: one card per app. The Android app also reports which of these apps are installed.
const deviceBridge = window.PersonalAgentAndroidDevice;
const deviceReplies = new Map();
let alertSaves = Promise.resolve();
if (deviceBridge) {
  deviceBridge.onmessage = event => {
    try { const result = JSON.parse(event.data); deviceReplies.get(result?.id)?.(result); }
    catch { /* Ignore invalid responses from the app. */ }
  };
}

$("auto-understand").checked = autoPreference();
commandFields();
drawer = createDrawer({ root: $("drawer"), onNavigate: openFromDrawer,
  items: drawerItems.map(item => ({ ...item, href: "/?view=" + ({ "new-command": "command", tasks: "today" }[item.id] ?? item.id) })) });
if (nativeLink) {
  nativeLink.onState(linkChanged);
  // Await the vault before restoring device-scoped data or contacting the Mac.
  nativeStartup = adoptPairing();
  await nativeStartup;
  nativeReady = true;
}
restoreDraft();
renderSaved();
navigate(false);
currentLink();
pairByItself();
void syncAndroidPush();
void refreshNow();
scheduleRefresh(8_000);

function deviceCommand(action, fields = {}) {
  return new Promise((resolve, reject) => {
    if (!deviceBridge) return reject(new Error("This is not the Android app."));
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { deviceReplies.delete(id); reject(new Error("The app did not respond.")); }, 8_000);
    deviceReplies.set(id, result => {
      clearTimeout(timer);
      deviceReplies.delete(id);
      if (result?.ok === true) resolve({ wake: result.wake ?? {}, apps: Array.isArray(result.apps) ? result.apps : [],
        launchable: Array.isArray(result.launchable) ? result.launchable : [], receipt: result.receipt, note: result.note });
      else reject(new Error("The app could not do that."));
    });
    try { deviceBridge.postMessage(JSON.stringify({ ...fields, id, action })); }
    catch (error) { clearTimeout(timer); deviceReplies.delete(id); reject(error); }
  });
}

function renderAndroidNote(task) {
  const note = task?.result?.androidNote;
  const available = deviceBridge && task?.mode === "android-note" && task.state === "completed" && task.result?.verified === true &&
    uuid.test(task.id) && sha256.test(note?.digest);
  const key = available ? `${task.id}:${note.digest}` : null;
  $("task-android-note").hidden = !available;
  if ((displayedAndroidNote?.key ?? null) === key) return;
  displayedAndroidNote = available ? { key, taskId: task.id, digest: note.digest } : null;
  message("task-android-note-text");
}

$("task-android-note-open").addEventListener("click", async () => {
  const current = displayedAndroidNote;
  const paired = device;
  if (!current || !paired) return;
  try {
    const { note } = await deviceCommand("read-note", { taskId: current.taskId, digest: current.digest });
    if (device !== paired || displayedAndroidNote !== current) return;
    if (note?.taskId !== current.taskId || note.digest !== current.digest || typeof note.text !== "string") throw new Error("The saved note is unavailable.");
    message("task-android-note-text", note.text);
    $("task-android-note-text").focus();
  } catch (error) {
    if (device === paired && displayedAndroidNote === current) message("task-error", error.message);
  }
});

$("android-note-panel").addEventListener("toggle", async event => {
  if (!event.currentTarget.open || !device || !deviceBridge) return;
  const paired = device;
  const list = $("android-note-list");
  list.replaceChildren();
  try {
    const { notes } = await api("/api/android-notes");
    if (device !== paired || !$("android-note-panel").open) return;
    message("android-note-state", notes.length ? "" : "No notes waiting for this phone.");
    for (const { taskId, title } of notes) {
      if (!uuid.test(taskId) || typeof title !== "string") continue;
      const item = node("li");
      const save = node("button", "Save on this phone", "secondary");
      save.type = "button";
      save.setAttribute("aria-label", `Save ${title} on this phone`);
      item.append(node("p", title), save);
      let savedDigest;
      function showReceipt() {
        const link = node("a", "Open note receipt");
        link.href = pathFor("task", taskId);
        save.replaceWith(link);
        link.focus();
        message("android-note-state", "Saved and verified on this phone.");
      }
      save.addEventListener("click", async () => {
        if (device !== paired || !save.isConnected) return;
        save.disabled = true;
        const path = `/api/android-notes/${taskId}`;
        try {
          const claim = await api(path + "/claim", {});
          if (device !== paired) return;
          if (claim.taskId !== taskId || claim.deviceId !== paired.deviceId || claim.title !== title ||
              typeof claim.text !== "string" || !sha256.test(claim.digest) || !uuid.test(claim.lease) || !Number.isSafeInteger(claim.expiresAt)) {
            throw new Error("The Mac returned a different note. Open the list again.");
          }
          const { receipt } = await deviceCommand("save-note", claim);
          if (device !== paired) return;
          if (receipt?.taskId !== taskId || receipt.digest !== claim.digest || receipt.saved !== true) throw new Error("The phone could not verify the note.");
          savedDigest = claim.digest;
          const confirmed = await api(path + "/ack", { lease: claim.lease, digest: claim.digest, saved: true });
          if (device !== paired) return;
          if (confirmed.taskId !== taskId) throw new Error("The Mac did not confirm the saved note.");
          showReceipt();
        } catch (error) {
          if (device !== paired) return;
          const current = savedDigest && await api(`/api/tasks/${taskId}`).catch(() => null);
          if (device !== paired) return;
          if (current?.id === taskId && current.state === "completed" && current.result?.verified === true &&
              current.result.androidNote?.digest === savedDigest) showReceipt();
          else message("android-note-state", savedDigest ? "Saved on this phone. Retry to confirm the same note on the Mac." : error.message);
        } finally { if (save.isConnected) save.disabled = false; }
      });
      list.append(item);
    }
  } catch (error) {
    if (device === paired) message("android-note-state", error.message);
  }
});

function installedNote(id) {
  if (!nativeApps.includes(id)) return null;
  const note = document.createElement("p");
  note.className = "plugin-note";
  note.textContent = "Installed on this phone.";
  return note;
}

function renderPhoneInventory() {
  const query = $("phone-inventory-filter").value.trim().toLocaleLowerCase();
  const rows = installedPhoneApps?.filter(name => name.toLocaleLowerCase().includes(query)) ?? [];
  $("phone-inventory-list").replaceChildren(...rows.map(name => node("li", name)));
  message("phone-inventory-status", installedPhoneApps && !rows.length ? "No matching apps." : "");
}

$("phone-inventory-filter").addEventListener("input", renderPhoneInventory);
$("phone-inventory").addEventListener("toggle", async event => {
  if (!event.currentTarget.open || !deviceBridge || !device) return;
  const paired = device;
  message("phone-inventory-status", "Checking installed apps…");
  try {
    const { launchable } = await deviceCommand("share-apps");
    if (device !== paired) return;
    installedPhoneApps = launchable.filter(name => typeof name === "string");
    renderPhoneInventory();
  } catch {
    if (device === paired) message("phone-inventory-status", "Installed apps could not be listed. Close and reopen this section to retry.");
  }
});

// Plugins to add. Adding asks the questions the plugin needs, in a sheet.
const catalogApi = {
  start: id => api("/api/plugin-catalog", { op: "start", id }),
  add: (id, answers) => api("/api/plugin-catalog", { op: "add", id, answers }),
  remove: id => api("/api/plugin-catalog", { op: "remove", id }),
  // The connection records. The phone only asks; the Mac connects and keeps the token.
  link: {
    list: () => api("/api/app-connections"),
    connect: (name, answers) => api("/api/app-connections", { op: "connect", name, answers }),
    settle: () => api("/api/app-connections", { op: "settle" }),
    revoke: name => api("/api/app-connections", { op: "revoke", name }),
  },
};
async function loadCatalog() {
  // A redraw would close a sheet the owner is filling in, so an open sheet is left alone.
  if ($("plugin-catalog").querySelector("dialog[open]")) return;
  try { renderCatalog($("plugin-catalog"), (await api("/api/plugin-catalog")).plugins, catalogApi); }
  catch { /* The list stays as it was. */ }
}

function showPlugins(plugins) {
  if (!Array.isArray(plugins)) return;
  if (!$("plugin-catalog").hasChildNodes()) void loadCatalog();
  $("plugin-empty").hidden = plugins.length > 0;
  renderPlugins($("plugin-cards"), plugins, {
    onConnect: id => openPluginSheet($("plugin-cards"), id, installedNote(id)),
    onManage: installedNote,
    onCapabilities: async plugin => {
      const paired = device;
      const [writes, reads] = await Promise.all([api("/api/external-actions"), plugin.id === "slack" ? api("/api/slack-reads") : null]);
      if (device !== paired) return [];
      return pluginCapabilities(plugin, writes, { phone: true, slackRead: Boolean(reads?.workspaces?.length) });
    },
    onToggleNotify: savePluginSwitch,
    onAsk: async id => {
      await api(`/api/plugins/${id}/connect`, {});
      void refreshPlugins();
    },
  });
}

async function savePluginSwitch(id, notify) {
  const save = alertSaves.then(async () => {
    await api("/api/plugins/notifications", { id, notify });
    if (!alertPreferences?.sources) return;
    const others = alertPreferences.sources.filter(source => source !== id);
    alertPreferences = { ...alertPreferences, sources: notify ? [...others, id] : others };
    keepSection("notifications", alertPreferences);
  });
  alertSaves = save.catch(() => {});
  await save;
  void refreshPlugins();
}

async function showAgents() {
  const paired = device;
  const { agents } = await api("/api/agents");
  if (device !== paired) return;
  const changed = async work => { await work; await showAgents(); };
  renderAgents($("agent-list"), agents, {
    onPreview: source => api("/api/agents/preview", source, { timeout: 25_000 }),
    onAdd: body => changed(api("/api/agents", body, { timeout: 25_000 })),
    onRemove: id => changed(api(`/api/agents/${id}`, undefined, { method: "DELETE" })),
    onEnable: (id, enabled) => changed(api(`/api/agents/${id}/enabled`, { enabled })),
  });
}

attachMentions($("prompt"), async () => (await api("/api/agents")).agents);

async function refreshPlugins() {
  const paired = device;
  $("phone-inventory").hidden = !deviceBridge;
  showAgents().catch(() => { /* The list already shown stays. */ });
  try {
    const [{ plugins }, native] = await Promise.all([api("/api/plugins"), deviceBridge ? deviceCommand("status").catch(() => ({ apps: [] })) : { apps: [] }]);
    if (device !== paired) return;
    nativeApps = native.apps;
    showPlugins(plugins);
    if (deviceBridge) void showPhoneApps();
    keepSection("plugins", { plugins });
  } catch { /* The saved list stays; an empty screen offers to check again. */ }
}

// Only names leave the phone, and only after this tap.
$("share-apps").addEventListener("click", async () => {
  const note = text => { $("share-apps-status").textContent = text; $("share-apps-status").hidden = !text; };
  try {
    note("Reading app names…");
    const { launchable } = await deviceCommand("share-apps");
    const { count } = await api("/api/phone-apps", { apps: launchable.filter(name => typeof name === "string") });
    note(`Your Mac can now list ${count} phone apps.`);
    void showPhoneApps();
  } catch (error) { note(error.message || "The app names could not be sent. Try again."); }
});

// The phone apps the owner shared, each with Attach plugin or Detach plugin. Only attached apps are used for commands.
async function showPhoneApps() {
  const status = text => { $("phone-attach-status").textContent = text; $("phone-attach-status").hidden = !text; };
  try {
    const { apps } = await api("/api/phone-apps");
    $("phone-attach").hidden = apps.length === 0;
    $("phone-attach-list").replaceChildren(...apps.map(app => {
      const row = document.createElement("li");
      const background = app.route === "service" || app.route === "site";
      row.textContent = app.name + (app.attached ? (background ? " · Connected " : " · Allowed ") : " ");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "secondary quiet";
      // Apps with an official service or a website are used in the background on the Mac. Only the rest need this phone's screen.
      button.textContent = app.attached ? (background ? "Disconnect app" : "Stop allowing") : (background ? "Connect app" : "Allow on this phone");
      button.setAttribute("aria-label", `${button.textContent}: ${app.name}`);
      button.addEventListener("click", async () => {
        button.disabled = true;
        try { status(""); await api("/api/phone-apps/attach", { op: app.attached ? "detach" : "attach", name: app.name }); await showPhoneApps(); }
        catch (error) { status(error.message || "That did not work. Try again."); button.disabled = false; }
      });
      row.append(button);
      return row;
    }));
  } catch { /* The list already shown stays. */ }
}

async function refreshVoice() {
  if (!deviceBridge) return;
  try {
    const { wake } = await deviceCommand("status");
    $("voice-panel").hidden = false;
    $("wake-switch").checked = wake.enabled === true;
    $("wake-hint").textContent = wake.microphone === false && wake.enabled !== true
      ? "Allow the microphone when asked, then say “Hey Baby” and give your command."
      : "Say it, then give your command. Listening stays on this phone.";
  } catch { /* Voice stays hidden when the app does not answer. */ }
}

$("plugin-retry").addEventListener("click", () => { void refreshPlugins(); });
$("wake-switch").addEventListener("change", async event => {
  const wanted = event.currentTarget.checked;
  try { await deviceCommand(wanted ? "wake-on" : "wake-off"); }
  catch { event.currentTarget.checked = !wanted; }
  setTimeout(() => void refreshVoice(), 1500);
});
$("connection-change").addEventListener("click", () => { void deviceCommand("connection").catch(() => {}); });

$("task-why")?.addEventListener("click", async () => {
  const id = activeTask;
  if (!id) return;
  try {
    const why = await api("/api/tasks/" + encodeURIComponent(id) + "/why");
    if (activeTask === id) message("task-why-text", why.lines.join(" "));
  } catch { message("task-why-text", "This explanation is unavailable right now. Try again in a moment."); }
});
