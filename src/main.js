import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { createBusinessClassifier, createCommandUnderstanding, understandLocally } from "./intent.js";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createStore } from "./store.js";
import { createLocalDraftRunner, createWorker } from "./worker.js";
import { createAgentServer, directTask } from "./server.js";
import { startDesktopEndpoint } from "./desktop-endpoint.js";
import { createDashboardOwnerSession } from "./dashboard-owner-session.js";
import { createCodexRunner } from "./codex-runner.js";
import { createInventory } from "./inventory.js";
import { createNativeBridge } from "./native.js";
import { workflowInput } from "./workspace.js";
import { privateDataDir } from "./data-dir.js";
import { createMobileServer } from "./mobile-server.js";
import { createWebPush } from "./web-push.js";
import { createFcmPush } from "./fcm-push.js";
import { createCalendarReader } from "./calendar.js";
import { createConnections } from "./connections.js";
import { createGoogleConnections } from "./google-connections.js";
import { createSlackReader } from "./slack-connection.js";
import { createGitHubReader } from "./github-connection.js";
import { createGitHubAppAccount, createGitHubIssueAppAccount, createGitHubPullRequestAppAccount, createGitHubChecksAppAccount,
  createGitHubDescriptionAppAccount, createGitHubMergeAppAccount, createGitHubReleaseAppAccount } from "./github-app-account.js";
import { createGitHubIssueApproval } from "./github-issue-approval.js";
import { createGitHubIssueComment } from "./github-issue-comment.js";
import { createGitHubIssueLabel } from "./github-issue-label.js";
import { createGitHubPrComment } from "./github-pr-comment.js";
import { createGitHubBranchTransport } from "./github-branch-transport.js";
import { createGitHubHttpsTransfer } from "./github-isolated-transfer.js";
import { createGitHubPublication } from "./github-publication.js";
import { createGitHubDraftPrApproval } from "./github-draft-pr-approval.js";
import { createGitHubPrChecks } from "./github-pr-checks.js";
import { createGitHubIssueBranchApproval } from "./github-issue-branch-approval.js";
import { createGitHubPrMergeApproval } from "./github-pr-merge-approval.js";
import { createGitHubDraftReleaseApproval } from "./github-draft-release-approval.js";
import { createGitHubRepositoryDescriptionApproval } from "./github-repository-description-approval.js";
import { createSlackWriter } from "./slack-writer.js";
import { createExternalActions } from "./external-actions.js";
import { batchWriterCurrent } from "./action-batch.js";
import { createGmailMcpAccount } from "./gmail-mcp-account.js";
import { createGmailMcpReadAccount } from "./gmail-mcp-read-account.js";
import { createGmailMcpReader } from "./gmail-mcp-reader.js";
import { createCalendarMcpAccount, createCalendarMcpReadAccount } from "./calendar-mcp-account.js";
import { createCalendarMcpReader } from "./calendar-mcp-reader.js";
import { createDriveBlobAccount, createDriveMcpAccount } from "./drive-mcp-account.js";
import { createDriveMcpReadAccount } from "./drive-mcp-read-account.js";
import { createDriveMcpReader } from "./drive-mcp-reader.js";
import { createDriveRevisionApproval } from "./drive-revision-approval.js";
import { DatabaseSync } from "node:sqlite";
import { createAuditLog } from "./audit-chain.js";
import { createStoredKillSwitch } from "./permissions.js";
import { createAccessPolicy } from "./access-policy.js";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { createWebReader } from "./web-reader.js";
import { buildGcpBody, createGcpReader } from "./gcp-reader.js";
import { createFolderReader } from "./folder-reader.js";
import { buildFolderBody } from "./folder-request.js";
import { createRelayPairing } from "./relay-pairing.js";
import { createLocalModels, runCommand } from "./local-models.js";
import { describeMachine } from "./hardware.js";
import { createStayAwakeSetting, defaultPowerConfig } from "./away.js";
import { createSuggestionService } from "./suggestion-service.js";
import { defaultOffLimits } from "./permissions.js";
import { createMacPower } from "./mac-power.js";
import { runPowerHelper } from "../scripts/power-helper.mjs";
import { holdReason } from "./power-policy.js";
import { createRelayLink } from "./relay-client.js";
import { createRelayCommandHandler } from "./relay-commands.js";
import { routeCommand } from "./command-router.js";
import { deviceApps } from "./device-apps.js";
import { createMacSpeaker } from "./mac-speak.js";
import { createCloudRuntime } from "./cloud-runtime.js";
import { createKeychainSecrets } from "./secrets.js";
import { executeRun } from "./run-executor.js";
import { planForRun } from "./one-step.js";
import { createAnswerMemory } from "./answer-memory.js";
import { createRecipes } from "./recipes.js";
import { createMcpClient } from "./mcp-client.js";
import { createServiceOAuth } from "./service-oauth.js";
import { createBroker } from "./connection-broker.js";
import { createConnectionSync } from "./connection-sync.js";
import { createOfficialMcp } from "./adapters/official-mcp.js";
import { createDiscoveredMcp } from "./adapters/discovered-mcp.js";
import { createMacNative } from "./adapters/mac-native.js";
import { createAndroidNative } from "./adapters/android-native.js";
import { createFixtureConnect, fixtureEnabled, parseFixtureMap } from "./adapters/fixture-connect.js";
import { createRemoteReturn } from "./oauth-remote.js";
import { createAgentRegistry } from "./agents/registry.js";
import { createHostedMcpOnboarding, loadHostedMcpConfiguration } from "./agents/mcp-onboarding.js";
import { createVoiceRoute } from "./voice-route.js";
import { createDriveFileShareApproval } from "./drive-file-share-approval.js";
import { createLinkPairing } from "./link-pairing.js";
import { createMacInboxAlerts, createMacNotifier, createOfferNotice } from "./mac-notify.js";

function loadToken(path) {
  try {
    writeFileSync(path, randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.mode & 0o077) throw new Error("Integration token permissions are invalid");
  const token = readFileSync(path, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Integration token is invalid");
  return token;
}

async function main() {
  const port = Number(process.env.AGENT_PORT || 4100);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid dashboard port");
  // The phone page lives inside the Android app and reaches this gateway only over the direct link, so the one
  // origin it accepts is the WebView asset origin. AGENT_MOBILE_ORIGIN only still turns the gateway on.
  const origin = "https://appassets.androidplatform.net";
  const mobilePort = Number(process.env.AGENT_MOBILE_PORT || 0);
  const data = privateDataDir();
  const token = loadToken(join(data, "token"));
  const draft = createLocalDraftRunner(process.env.AGENT_OLLAMA_MODEL, Number(process.env.AGENT_OLLAMA_PORT || 11434));
  const codex = createCodexRunner({ dataDir: data, executable: process.env.AGENT_CODEX_EXECUTABLE });
  const native = createNativeBridge(process.env.AGENT_NATIVE_EXECUTABLE);
  const inventory = createInventory({ codex, native, model: process.env.AGENT_OLLAMA_MODEL });
  const google = createGoogleConnections({ dataDir: data });
  const gmailAccount = createGmailMcpAccount({ dataDir: data });
  const gmailReadAccount = createGmailMcpReadAccount({ dataDir: data });
  const gmailMcp = { status: gmailReadAccount.status, ...createGmailMcpReader({ prepareRead: gmailReadAccount.prepareRead }) };
  const calendar = createCalendarReader({ dataDir: data });
  const calendarMcpAccount = createCalendarMcpReadAccount({ dataDir: data });
  const calendarMcp = { status: calendarMcpAccount.status, ...createCalendarMcpReader({ prepareRead: calendarMcpAccount.prepareRead }) };
  const github = createGitHubReader({ dataDir: data });
  const appAccount = createGitHubAppAccount({ dataDir: data });
  const driveReadAccount = createDriveMcpReadAccount({ dataDir: data });
  const driveMcp = { status: driveReadAccount.status, ...createDriveMcpReader({ prepareRead: driveReadAccount.prepareRead }) };
  const connections = createConnections({ calendar, google, gmailMcp, driveMcp, slack: createSlackReader({ dataDir: data }), github });
  const googleReadAccounts = { calendar: calendarMcpAccount, gmail: gmailReadAccount, drive: driveReadAccount };
  const store = createStore(join(data, "tasks.sqlite"), Date.now, { validateWorkflow: workflowInput,
    googleMcpReadStatus: service => googleReadAccounts[service].status(),
    gmailReplyBindings: () => [google.gmailReadIdentity(), gmailAccount.sendIdentity(), gmailReadAccount.readIdentity()],
    slackReadBindingCurrent: connections.slackReadBindingCurrent,
    slackReplyHandoffWriterCurrent: (_bindingId, action) => batchWriterCurrent(actions, action) });
  const githubIssueBranch = createGitHubIssueBranchApproval({ store, connections, dataDir: data });
  const githubPublication = createGitHubPublication({ dataDir: data, reader: github, appAccount,
    sourceCurrent: githubIssueBranch.publicationSourceCurrent,
    transport: createGitHubBranchTransport({ readCredential: github.publicationCredential, appAccount, transfer: createGitHubHttpsTransfer({ dataDir: data }) }) });
  const issueApp = createGitHubIssueAppAccount({ dataDir: data });
  const issueAccess = { appAccount: issueApp, fetcher: fetch };
  const githubIssue = createGitHubIssueApproval({ appAccount: issueApp, comments: createGitHubIssueComment(issueAccess),
    labels: createGitHubIssueLabel(issueAccess), prComments: createGitHubPrComment(issueAccess) });
  const githubDraftPr = createGitHubDraftPrApproval({ account: createGitHubPullRequestAppAccount({ dataDir: data }),
    publicationTask: store.detail, publicationReceipt: store.externalActionReceipt });
  const githubChecks = createGitHubPrChecks({ account: createGitHubChecksAppAccount({ dataDir: data }), sourceTask: store.detail,
    durableReceipt: store.externalActionReceipt });
  const githubMerge = createGitHubPrMergeApproval({ account: createGitHubMergeAppAccount({ dataDir: data }) });
  const githubRelease = createGitHubDraftReleaseApproval({ account: createGitHubReleaseAppAccount({ dataDir: data }) });
  const githubDescription = createGitHubRepositoryDescriptionApproval({ account: createGitHubDescriptionAppAccount({ dataDir: data }) });
  const driveBlobAccount = createDriveBlobAccount({ dataDir: data });
  const driveRevision = createDriveRevisionApproval({ account: driveBlobAccount });
  const driveShare = createDriveFileShareApproval({ account: driveBlobAccount });
  const actions = createExternalActions({ slackWriter: createSlackWriter({ dataDir: data }), gmailAccount,
    calendarAccount: createCalendarMcpAccount({ dataDir: data }), driveAccount: createDriveMcpAccount({ dataDir: data }), driveRevision,
    driveShare, githubPublication, githubIssue, githubDraftPr, githubMerge, githubRelease, githubDescription });
  // Model providers: keys in the keychain, approvals in settings, every change in a tamper-evident log.
  const audit = createAuditLog(new DatabaseSync(join(data, "audit.sqlite"), { timeout: 5000 }));
  const cloud = createCloudRuntime({ store, secrets: createKeychainSecrets(), audit });
  const suggestions = createSuggestionService({ offLimits: defaultOffLimits, settings: { get: name => store.setting("suggest:" + name, null), set: (name, value) => store.saveSetting("suggest:" + name, value) } });
  const safety = { kill: createStoredKillSwitch(store), audit, onStart: task => suggestions.record(task) };
  const settingsAdapter = { get: name => store.setting("relay:" + name, null), set: (name, value) => store.saveSetting("relay:" + name, value) };
  const relaySecrets = createKeychainSecrets();
  const relayPairing = createRelayPairing({ settings: settingsAdapter, secrets: relaySecrets, audit });
  const localModels = createLocalModels({ machine: () => describeMachine(), run: runCommand });
  const macPower = createMacPower({ run: runCommand });
  const powerFile = process.env.AGENT_POWER_CONF || defaultPowerConfig();
  const stayAwake = createStayAwakeSetting({ file: powerFile, audit,
    power: () => ({ source: macPower.source(), percent: macPower.batteryPercent() }),
    away: { get: () => store.setting("away", null), set: value => store.saveSetting("away", value) },
    restore: () => runPowerHelper("uninstall", { file: powerFile }) });
  await macPower.refresh();
  await stayAwake.refresh();
  const powerHold = () => holdReason({ source: macPower.source(), percent: macPower.batteryPercent() }, stayAwake.read());
  let relayLink = null;
  let relayRevision = 0;
  let relayDisabling = false;
  const relay = {
    pairing: relayPairing,
    reset() {
      relayRevision += 1;
      relayLink?.close();
      relayLink = null;
    },
    async unpair() {
      relayDisabling = true;
      relay.reset();
      try { await relayPairing.unpair(); } finally { relayDisabling = false; }
    },
  };
  const accessPolicy = createAccessPolicy({ store });
  const folderReader = createFolderReader({ access: accessPolicy });
  const gcpReader = createGcpReader();
  const sourceReads = { access: accessPolicy, folderReader, gcpReader, home: homedir() };
  // The owner's own agents. A token one needs is in the Keychain entry agent-<id>.
  const agentSecrets = createKeychainSecrets();
  let hosted;
  try { hosted = createHostedMcpOnboarding({ configuration: loadHostedMcpConfiguration(data), secrets: agentSecrets }); }
  catch { console.error("Hosted MCP setup is unavailable. Review the private connector configuration."); }
  const agents = createAgentRegistry({ store, secrets: agentSecrets, hosted, dataDir: data, kill: safety.kill, audit });
  const worker = createWorker(store, draft, { codex, native, dataDir: data, calendar, calendarMcp, connections, actions, githubChecks, githubIssueBranch, cloud, safety, hold: powerHold, agents: { registry: agents }, sourceReads });
  let mobileServer = null;
  const phoneLink = createLinkPairing({ secrets: relaySecrets, audit,
    settings: { get: name => store.setting("link:" + name, null), set: (name, value) => store.saveSetting("link:" + name, value) },
    gateway: () => mobileServer?.listening ? { port: mobilePort, origin } : null,
    deviceCode: () => store.mobile.createPairing().code,
    revokeDevice: id => store.mobile.revoke(id),
    log: message => console.log("Direct phone link: " + message) });
  // Rotate the credential only after the browser port belongs to this worker.
  let dashboardOwner;
  const ownerSession = Object.freeze({
    isCurrent: () => dashboardOwner?.isCurrent() === true,
    consume: (ticket, destination) => dashboardOwner?.consume(ticket, destination) === true,
  });
  const understand = createCommandUnderstanding({ classify: createBusinessClassifier(codex),
    businessEnabled: () => store.setting("commandUnderstanding", {})?.business !== false,
    vocabulary: () => ({ apps: ["Gmail", "Slack", "GitHub", "Drive", "Calendar", "Contacts"], contacts: [] }),
    memory: { load: () => store.setting("voiceHeard", []), save: heard => store.saveSetting("voiceHeard", heard) } });
  // The native listener and phone use the same classifier. Source reads happen in an authorized task.
  const voice = createVoiceRoute({ store, understand, secrets: relaySecrets, paused: () => Boolean(safety.kill.state()) || powerHold() !== null,
    businessAllowed: () => store.setting("commandUnderstanding", {})?.business !== false,
    reads: { rows: () => connections.status(), grant: accessPolicy.readGrant, current: pin => accessPolicy.isCurrentRead(pin),
      configured: source => accessPolicy.reads().includes(source),
      gcpBody: (fields, prompt) => buildGcpBody({ fields, prompt }),
      projects: () => store.projects.list(),
      folderBody: (fields, prompt) => buildFolderBody({ fields, prompt, home: sourceReads.home }) },
    prepare: async (body, pin) => {
      const entry = await directTask(body, store, data, calendar, connections, actions, calendarMcp, cloud, agents, sourceReads);
      if (body.mode === "connection" && pin && accessPolicy.isCurrentRead(pin)) entry.input.standingRead = pin;
      return entry;
    } });
  // Official agent services (Swiggy, Zomato): the owner signs in on the service's page; the token stays in the keychain.
  const serviceOAuth = createServiceOAuth({ fetch, secrets: agentSecrets, openUrl: url => new Promise(resolve => execFile("open", [url], () => resolve())) });
  // The connection broker: one place that knows which apps are connected and through which adapter. Tokens stay in the keychain.
  const mcpClient = createMcpClient({ fetch, getToken: endpoint => serviceOAuth.token(endpoint) });
  if (fixtureEnabled(process.env.AGENT_CONNECT_FIXTURE)) console.warn("AGENT_CONNECT_FIXTURE is on: connections are stand-ins and no real app or service is reached.");
  const connectionBroker = createBroker({ store: store.connectionRecords, device: "mac", audit, allowed: () => store.setting("apps:allowed", []),
    // With AGENT_CONNECT_FIXTURE set (browser checks only) the one stand-in adapter answers and no real app or service is reached.
    adapters: fixtureEnabled(process.env.AGENT_CONNECT_FIXTURE) ? [createFixtureConnect({ map: parseFixtureMap(process.env.AGENT_CONNECT_FIXTURE) })] : [createOfficialMcp({ oauth: serviceOAuth, client: mcpClient, existing: kind => kind === "google" && (connections?.status() ?? []).some(item => ["gmail", "calendar", "drive"].includes(item.kind) && item.status === "connected") }),
      createMacNative({ allowed: () => store.setting("apps:allowed", []), openUrl: url => new Promise(resolve => execFile("open", [url], () => resolve())) }),
      // The channel that carries jobs to the paired phone is not built yet (see docs/universal-connect/prompt-5.md), so a phone app
      // reports "cannot reach your phone" instead of pretending. The adapter is tested against a real emulator by scripts/emulator-fixture.mjs.
      createAndroidNative({ send: async () => { throw new Error("no phone channel"); }, phoneApps: () => Object.values(store.setting("phoneApps", {})).flatMap(item => item?.names ?? []), allowed: () => store.setting("apps:allowed", []) }),
      // Last on purpose: an app installed here or shared by the phone is connected natively, never handed to a third-party registry server.
      createDiscoveredMcp({ oauth: serviceOAuth, client: mcpClient })] });
  const connectionSync = createConnectionSync({ broker: connectionBroker });
  // A sign-in started on the phone returns through the signalling Worker; the Mac reads the pairing from its keychain entry.
  const oauthRemote = createRemoteReturn({ fetch, credentials: async () => { try { return JSON.parse(Buffer.from(await relaySecrets.get("direct-link") ?? "", "base64url").toString()); } catch { return null; } } });
  const dashboard = { voice, store, worker, connectionBroker, oauthRemote, inventory, signInSite: url => webReader()?.signIn(url), serviceOAuth, cloud, safety, relay, localModels, stayAwake, suggestions, dataDir: data, calendar, calendarMcp, connections, actions, githubChecks, githubIssueBranch,
    ownerSession, understand, agents, access: accessPolicy, sourceReads, link: phoneLink };
  const server = createAgentServer({ ...dashboard, token });
  let workerHealthy = false;
  let push = null;
  let androidPush = null;
  const socketsWithoutRequests = new Set();
  function listen(listener, listenPort) {
    listener.on("connection", socket => {
      socketsWithoutRequests.add(socket);
      socket.once("close", () => socketsWithoutRequests.delete(socket));
    });
    listener.on("request", request => socketsWithoutRequests.delete(request.socket));
    return new Promise((ok, fail) => {
      listener.once("error", fail);
      listener.listen(listenPort, "127.0.0.1", () => {
        listener.off("error", fail);
        ok();
      });
    });
  }
  function closeListeners() {
    const closed = [server, mobileServer].filter(Boolean).map(listener => new Promise(done => listener.close(done)));
    // A browser can open a connection without ever sending a request.
    for (const socket of socketsWithoutRequests) socket.destroy();
    return Promise.all(closed);
  }
  let current = Promise.resolve();
  let notifications = Promise.resolve();
  let sending = false;
  let busy = false;
  async function distribute() {
    await Promise.all(store.engagement.dueDeliveries({ limit: 4, web: !!push, android: !!androidPush }).map(deliver));
  }
  async function deliver(delivery) {
    const { id, lease, deviceId, subscription, notification, attempt } = delivery;
    const isCurrent = () => store.mobile.isActive(deviceId) && store.engagement.deliveryCurrent(delivery);
    if (!isCurrent()) return;
    let result;
    const adapter = subscription.kind === "fcm" ? androidPush : push;
    try { result = await adapter.deliver(subscription, notification, { isCurrent, attempt }); }
    catch { result = { success: false }; }
    if (store.engagement.settleDelivery({ id, lease, ...result }) && result.expired) store.engagement.expireSubscription(deviceId, subscription);
  }
  // Test and verification workers turn this off so they never post real notifications.
  const macAlerts = process.platform === "darwin" && process.env.AGENT_MAC_NOTIFICATIONS !== "off"
    ? createMacInboxAlerts({ engagement: store.engagement, settings: store, notifier: createMacNotifier({ run: runCommand, settings: store }), speaker: createMacSpeaker({ run: runCommand, settings: store }) })
    : null;
  const offerNotice = macAlerts ? createOfferNotice({ run: runCommand, settings: store }) : () => {};
  let nextCleanup = 0;
  const step = () => {
    if (!sending) {
      sending = true;
      notifications = Promise.resolve().then(() => {
        if (Date.now() >= nextCleanup) {
          store.mobile.clearExpired();
          store.expireGoogleMcpResults();
          store.expireGmailReplyAccess();
          store.phoneTransfers.cleanup();
          nextCleanup = Date.now() + 60_000;
        }
        store.engagement.tick();
        // Not awaited: a slow notification must not hold up phone deliveries.
        void macAlerts?.tick().catch(() => console.error("The agent could not show a Mac notification."));
        if (push || androidPush) return distribute();
      }).catch(() => console.error("The agent could not process reminder or notification events.")).finally(() => { sending = false; });
    }
    if (busy) return;
    busy = true;
    current = worker.tick().then(() => { workerHealthy = true; }).catch(() => {
      workerHealthy = false;
      console.error("The agent worker could not access its task store.");
    })
      .finally(() => { busy = false; });
  };
  try {
    await listen(server, port);
  } catch (error) {
    await closeListeners();
    store.close();
    throw error;
  }
  try { dashboardOwner = createDashboardOwnerSession({ dataDir: data }); }
  catch { console.error("Owner dashboard sign-in is unavailable. Check the worker's private dashboard credential file."); }
  if (process.env.AGENT_MOBILE_ORIGIN || process.env.AGENT_MOBILE_PORT) {
    try {
      if (!Number.isInteger(mobilePort) || mobilePort < 1024 || mobilePort > 65535 || port === mobilePort) throw new Error("Invalid mobile port");
      try { push = createWebPush({ keyPath: join(data, "mobile-push-key.json"), origin }); }
      catch { console.error("Web Push is unavailable. Check the private Web Push key file."); }
      const fcmKey = join(data, "mobile-fcm-service-account.json");
      try {
        lstatSync(fcmKey);
        androidPush = createFcmPush({ keyPath: fcmKey, packageName: "local.personalagent.android" });
      } catch (error) {
        if (error?.code !== "ENOENT") console.error("Android push is unavailable. Check the private Firebase service account file.");
      }
      mobileServer = createMobileServer({ store, worker, agents, connectionBroker, oauthRemote, port: mobilePort, origin, push, androidPush, actions, connections, cloud, suggestions, audit, understand, relayOrigin: () => relayPairing.status().relayUrl, workerAvailable: () => workerHealthy, batteryLow: () => powerHold() !== null, voice, sleepStuck: () => ["helper-off", "battery-low"].includes(stayAwake.state().warning), onPaired: id => phoneLink.devicePaired(id), onOffer: offer => void offerNotice(offer) });
      await listen(mobileServer, mobilePort);
      console.log("Personal Agent mobile gateway is available on loopback port " + mobilePort);
    } catch {
      push = null;
      androidPush = null;
      console.error("Mobile gateway is unavailable. Check its separate loopback port.");
    }
  }
  // The direct encrypted link carries the phone's /api/ requests to the mobile gateway. It runs only after pairing
  // (node-datachannel loads then). Its state, never its secrets, is written for `npm run mobile:preflight`.
  if (mobileServer?.listening) {
    void phoneLink.start().catch(() => console.error("The direct phone link is unavailable. Check the node-datachannel install."));
  }
  let linkState = "";
  const reportLink = summary => {
    const next = JSON.stringify(summary);
    if (next === linkState) return;
    linkState = next;
    try { writeFileSync(join(data, "direct-link-status.json"), next + "\n", { mode: 0o600 }); } catch { /* Preflight only. */ }
  };
  const linkTimer = setInterval(() => reportLink(phoneLink.summary()), 5000);
  linkTimer.unref();
  // The background website reader needs Playwright. When it is not installed, website routes say they are not available.
  let sharedWebReader;
  const webReader = () => {
    if (sharedWebReader === undefined) {
      try { sharedWebReader = createWebReader({ chromium: createRequire(import.meta.url)(process.env.AGENT_PLAYWRIGHT || "playwright").chromium, profileDir: join(homedir(), ".personal-agent", "web-profile") }); }
      catch { sharedWebReader = null; }
    }
    return sharedWebReader;
  };
  // Commands from a paired phone arrive through the relay. Nothing is polled until the owner pairs a phone.
  const relayHandler = createRelayCommandHandler({
    understand: ({ text }) => ({ intent: understandLocally(text) }),
    route: async ({ text }) => routeCommand({ text, origin: "phone", records: connectionBroker.records(), devices: deviceApps({
      macNames: (await inventory().catch(() => null))?.apps, devices: store.mobile.devices(), phoneApps: store.setting("phoneApps", {}), attached: store.setting("appPlugins", []) }) }),
    // Read-only plans run against the official agent services. No sign-in is stored yet, so a service that needs one is named in the answer.
    execute: routed => executeRun({ routed, client: mcpClient, browser: webReader(), broker: connectionBroker, plan: ({ routed, tools }) => planForRun({ routed, tools, records: connectionBroker.records(), memory: createAnswerMemory(store), recipes: createRecipes(store) }), audit }),
    submitChat: async (prompt, { requestKey, authorize }) => {
      const task = await directTask({ mode: "chat", runner: "ollama", prompt, allowExternal: false }, store, data, calendar, connections, actions, calendarMcp, cloud);
      if (!authorize()) return null;
      return store.enqueue({ ...task, key: requestKey });
    },
    taskForRequest: requestKey => store.relayTaskId(requestKey),
    taskResult: id => store.detail(id),
  });
  let relayBusy = false;
  const relayTimer = setInterval(async () => {
    if (relayBusy || relayDisabling) return;
    relayBusy = true;
    let revision = relayRevision;
    try {
      const linked = await relayPairing.check({ current: () => relayRevision === revision && !relayDisabling });
      if (relayRevision !== revision || relayDisabling) return;
      if (linked) {
        relay.reset();
        revision = relayRevision;
      }
      if (!relayLink) {
        const stored = relayPairing.status().paired ? await relayPairing.link() : null;
        if (relayRevision !== revision || relayDisabling) return;
        if (stored) {
          const candidate = createRelayLink({ ...stored, handleCommand: relayHandler, handleConnections: records => connectionSync.receive(records), kill: safety.kill, audit, retryHandling: true,
            isCurrent: () => relayLink === candidate,
            state: { get: name => store.setting("relay-state:" + name, null) ?? undefined, set: (name, value) => store.saveSetting("relay-state:" + name, value) } });
          relayLink = candidate;
        }
      }
      if (relayLink) await relayLink.poll();
    } catch { /* The relay or the network is unavailable; the next tick tries again. */ }
    finally { relayBusy = false; }
  }, 5000);
  relayTimer.unref();
  // The battery reading decides whether queued work waits; the root helper reads it on the same rhythm.
  const powerTimer = setInterval(() => { void macPower.refresh(); void stayAwake.refresh(); }, 30_000);
  powerTimer.unref();
  const timer = setInterval(step, 500);
  step();
  console.log("Personal Agent dashboard: http://127.0.0.1:" + port);
  const desktopStartup = new AbortController();
  const desktopEndpoint = startDesktopEndpoint({ dataDir: data, browserPort: port, signal: desktopStartup.signal,
    createServer: tls => createAgentServer({ ...dashboard, tls }) }).catch(() => {
    if (!desktopStartup.signal.aborted) console.error("Personal Agent desktop TLS is unavailable. The browser dashboard remains available.");
    return null;
  });
  function stop() {
    clearInterval(timer);
    clearInterval(relayTimer);
    relay.reset();
    hosted?.close();
    clearInterval(powerTimer);
    desktopStartup.abort();
    clearInterval(linkTimer);
    reportLink({ state: "idle", path: null });
    // node-datachannel keeps native threads alive until cleanup().
    void phoneLink.stop().then(async used => { if (used) (await import("node-datachannel")).default.cleanup(); }).catch(() => {});
    dashboardOwner?.close();
    worker.shutdown();
    void Promise.all([closeListeners(), desktopEndpoint.then(endpoint => endpoint?.close()), current, notifications]).finally(() => store.close());
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch(error => {
  const message = { EADDRINUSE: "The local dashboard port is already in use.", EPERM: "The current process is not permitted to listen on loopback." };
  console.error(message[error.code] ?? "Could not start the agent. Check its local port, model settings and private data directory.");
  process.exitCode = 1;
});
