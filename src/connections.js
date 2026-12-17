import { GoogleConnectionError, googleReadRequest, googleReadScope } from "./google-connections.js";
import { SlackError, slackChannelDirectoryCursor, slackChannelId, slackRange, slackScope } from "./slack-connection.js";
import { GitHubError, githubRepositoryRequest, githubScope } from "./github-connection.js";
import { normalizeStandingReadTarget } from "./access-policy.js";

const googleSetup = { label: "Open Google’s Desktop OAuth setup", url: "https://console.cloud.google.com/auth/overview/personal?apis=ws%2Cwsmcp%2Ctasksmcp&clientType=desktop&isAgent=true" };
const slackSetup = { label: "Open Slack app setup", url: "https://api.slack.com/apps" };
const githubSetup = { label: "Open GitHub’s fine-grained token setup", url: "https://github.com/settings/personal-access-tokens/new" };
const slackBindingPattern = /^[a-f0-9]{48}$/;
const slackWorkspacePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.slack\.com$/;

function slackWorkspaceView(account) {
  return account?.status === "connected" && account.allChannels === true &&
    typeof account.bindingId === "string" && slackBindingPattern.test(account.bindingId) &&
    typeof account.workspaceLabel === "string" && slackWorkspacePattern.test(account.workspaceLabel)
    ? { bindingId: account.bindingId, workspaceLabel: account.workspaceLabel } : null;
}

function standingSelection(source, account, query) {
  if (source === "slack") {
    const channelId = query === undefined && account.allChannels !== true ? account.channelId : slackChannelId(query, account);
    if (account.allChannels !== true && channelId !== account.channelId) return null;
    return normalizeStandingReadTarget(source, { teamId: account.teamId, channelId });
  }
  const selected = githubRepositoryRequest(account, query);
  if (!selected) return null;
  if (query !== undefined && account.allRepositories !== true) {
    const explicit = githubRepositoryRequest({ owner: account.owner, allRepositories: true }, query);
    if (explicit?.repo !== selected.repo) return null;
  }
  return { owner: selected.owner, repo: selected.repo };
}

export function standingReadTarget(input) {
  if (input?.service === "slack" && slackScope(input)) {
    return normalizeStandingReadTarget("slack", { teamId: input.teamId, channelId: input.channelId });
  }
  if (input?.service === "github" && input.issueNumber === undefined && input.includeReviews !== true && githubScope(input)) {
    return normalizeStandingReadTarget("github", { owner: input.owner, repo: input.repo,
      repositoryId: input.standingRepositoryId ?? input.repositoryId });
  }
  return null;
}

const catalog = {
  gmail: { name: "Gmail", description: "Review recent inbox headers.", scope: "Sender, subject and date", command: "npm run google:account -- gmail login" },
  contacts: { name: "Google Contacts", description: "Look up phone numbers in the linked Google address book.", scope: "Names and one phone number per matching contact", queryLabel: "Contact name starts with", command: "npm run google:account -- contacts login" },
  calendar: { name: "Google Calendar", description: "Check a date window in one calendar you own.", scope: "Event titles and times", command: "npm run calendar:account -- login" },
  drive: { name: "Google Drive", description: "Find owned files by name.", scope: "File names, formats and modification dates", queryLabel: "File name starts with", command: "npm run google:account -- drive login" },
  slack: { name: "Slack", description: "Read a date window from a channel in a linked workspace.", scope: "Recent messages in the approved channel", requiresRange: true, command: "npm run slack:account -- connect-workspace" },
  github: { name: "GitHub", description: "Review a repository or one open issue.", scope: "One open-issue page or the title, body, and last update of one exact issue.", command: "npm run github:account -- connect-all" },
};

const mcpPilots = {
  gmail: { name: "Gmail MCP pilot", description: "Review sender, subject, and date from the first page of your Inbox threads.",
    scope: "Up to eight Inbox thread summaries" },
  drive: { name: "Drive MCP pilot", description: "Find eligible files you own by the first part of the file name.",
    scope: "File names, formats and modification dates from one page", queryLabel: "File name starts with", queryMaxLength: 100 },
};

export class ConnectionError extends Error {
  constructor(message, { code = "connection_scope", status = 400 } = {}) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function isConnectionError(error) {
  return error instanceof ConnectionError || error instanceof GoogleConnectionError || error instanceof SlackError || error instanceof GitHubError;
}

export function createConnections({ google, calendar, slack, github, gmailMcp, driveMcp } = {}) {
  const mcpReaders = { gmail: gmailMcp, drive: driveMcp };

  function connected(id, bindingId, source) {
    if (source === "mcp") return Object.hasOwn(mcpReaders, id) ? mcpReaders[id]?.status() : undefined;
    switch (id) {
      case "calendar": return calendar?.status();
      case "slack": return slack?.status(bindingId);
      case "github": return github?.status();
      default: return google?.status(id);
    }
  }

  function status() {
    let designated = false;
    try { designated = google?.hasDesignation?.() === true; }
    catch { /* Guidance can fall back to the account setup instructions. */ }
    return Object.entries(catalog).flatMap(([id, item]) => {
      let rows;
      try {
        const accounts = id === "slack" ? slack?.list?.() : null;
        rows = (accounts?.length ? accounts : [connected(id)]).map(account => connectionRow(id, item, account, designated));
      } catch {
        rows = [connectionRow(id, item, { status: "connection_unavailable" }, designated)];
      }
      if (Object.hasOwn(mcpReaders, id) && mcpReaders[id]) {
        let account;
        try { account = connected(id, null, "mcp"); }
        catch { account = { status: "connection_unavailable" }; }
        rows.push(mcpRow(id, account, designated));
      }
      return rows;
    });
  }

  function mcpRow(id, account, designated) {
    const pilot = mcpPilots[id];
    const command = `npm run ${id}:mcp-read-account --`;
    const linked = account?.status === "connected" && /^[a-f0-9]{48}$/.test(account.bindingId ?? "");
    const reconnect = account?.status === `google_${id}_mcp_reconnect`;
    const setup = ["setup", "designation"].some(state => account?.status === `google_${id}_mcp_${state}`);
    const row = { id, connectionKey: `${id}:mcp`, readSource: "mcp", ...pilot, requiresQuery: Boolean(pilot.queryLabel),
      state: linked ? "connected" : setup ? "setup" : "attention",
      stateLabel: linked ? "Linked on Mac" : reconnect ? "Reconnect required" : setup ? "Setup required" : "Needs attention",
      setup: reconnect ? `Google rejected this read authorization. Run ${command} disconnect, then sign in again and approve a fresh read.`
        : designated ? `Use a separate agent-enabled Desktop OAuth client at Standard Tier. To remove this local read link, run ${command} disconnect.`
          : "Save the designated account first with npm run google:account -- designate.",
      command: `${command} login`, setupLink: googleSetup,
    };
    if (linked) row.bindingId = account.bindingId;
    if (setup) Object.defineProperty(row, "reauthorizationRemoved", { value: true });
    if (reconnect && /^[a-f0-9]{48}$/.test(account.reauthorizationBindingId ?? "")) {
      Object.defineProperty(row, "reauthorizationBindingId", { value: account.reauthorizationBindingId });
    }
    return row;
  }

  function connectionRow(id, item, account, designated) {
    const linked = account?.status === "connected" && typeof account.bindingId === "string";
    const state = linked ? "connected" : !account || account.status?.endsWith("_setup") ? "setup" : "attention";
    const githubAccount = linked && id === "github" && account.allRepositories === true;
    const slackWorkspace = linked && id === "slack" && account.allChannels === true;
    const queryLabel = githubAccount ? "Repository (owner/name)" : slackWorkspace ? "Slack channel link or ID" : item.queryLabel;
    const row = { id, ...item, queryLabel, requiresQuery: !!queryLabel, state,
      stateLabel: { connected: "Linked on Mac", setup: "Setup required", attention: "Needs attention" }[state],
      setup: id === "slack" ? "Install and authorize a read-only Slack app for your account in each workspace."
        : id === "github" ? "Use a fine-grained token with All repositories for your selected GitHub resource owner and read-only Issues and Metadata access."
          : designated ? "Your Google email is saved. Use your Desktop OAuth client and approve the requested reads in Google."
            : "Run npm run google:account -- designate once from this project. Then complete Google’s Desktop OAuth setup.",
      setupLink: id === "slack" ? slackSetup : id === "github" ? githubSetup : googleSetup,
    };
    if (["google_setup", "calendar_setup"].includes(account?.status)) Object.defineProperty(row, "reauthorizationRemoved", { value: true });
    if (["google_reconnect", "calendar_reconnect"].includes(account?.status)) {
      const accountCommand = id === "calendar" ? "npm run calendar:account --" : `npm run google:account -- ${id}`;
      row.stateLabel = "Reconnect required";
      row.setup = `Google rejected the saved authorization. Run ${accountCommand} disconnect, run the login command below, then approve a new read.`;
      if (["gmail", "contacts", "calendar", "drive"].includes(id) && /^[a-f0-9]{48}$/.test(account.reauthorizationBindingId ?? "")) {
        Object.defineProperty(row, "reauthorizationBindingId", { value: account.reauthorizationBindingId });
      }
    } else if (designated && id !== "slack" && id !== "github" && !linked) {
      row.guidedCommand = "npm run google:account -- link-all";
    }
    if (!linked) return row;
    row.bindingId = account.bindingId;
    if (id === "slack") {
      row.connectionKey = `slack:${account.bindingId}`;
      const workspace = account.workspaceLabel || account.teamId;
      row.target = !slackWorkspace && account.channelName ? `${workspace} / #${account.channelName.replace(/^#/, "")}` : workspace;
      if (slackWorkspace) {
        row.queryMaxLength = 240;
        if (typeof slack?.listChannels === "function") row.channelDirectory = true;
      }
    } else if (id === "github") {
      row.target = githubAccount ? `${account.owner} repositories` : `${account.owner}/${account.repo}`;
      if (githubAccount) row.queryMaxLength = 140;
      if (account.reviewsEnabled === true) row.reviewsEnabled = true;
    }
    return row;
  }

  // The name of the account the Mac already knows for an app, to show and to pre-select. Never a credential.
  function accountHint(id) {
    try {
      if (id === "slack") return slack?.list?.().find(account => account.workspaceLabel)?.workspaceLabel ?? null;
      if (id === "github") return github?.status()?.owner ?? null;
      return google?.designatedEmail?.() ?? null;
    } catch { return null; }
  }

  // How the Mac links an app. The sign-in scripts ask questions and need a Terminal, so nothing is run from here: the
  // owner gets the existing commands. Google's script already sends the saved email as its account hint.
  function connectSteps(id, { accountHint: hint = null } = {}) {
    const row = status().find(item => item.id === id && !item.readSource);
    if (!row) return null;
    const googleApp = !["slack", "github"].includes(id);
    const commands = [row.command];
    if (googleApp && google?.hasDesignation?.() !== true) commands.unshift("npm run google:account -- designate");
    if (row.stateLabel === "Reconnect required") {
      commands.unshift(id === "calendar" ? "npm run calendar:account -- disconnect" : `npm run google:account -- ${id} disconnect`);
    }
    const note = googleApp ? "It asks for your Google sign-in file, then opens Google’s consent page."
      : id === "slack" ? "It asks for your workspace address, then the read-only access key from your Slack app."
        : "It asks for your GitHub username, the repository owner, then the read-only access key you made on GitHub.";
    return { commands, note, accountHint: hint };
  }

  async function slackChannelDirectory(value, signal) {
    const { bindingId, cursor } = value ?? {};
    if (!value || Object.keys(value).length !== 2 || typeof bindingId !== "string" || !/^[a-f0-9]{48}$/.test(bindingId) ||
        !(cursor === null || slackChannelDirectoryCursor(cursor))) {
      throw new ConnectionError("Select a linked Slack workspace and a valid directory page.");
    }
    const account = connected("slack", bindingId);
    if (account?.status !== "connected" || account.bindingId !== bindingId || account.allChannels !== true ||
        typeof slack?.listChannels !== "function") {
      throw new ConnectionError("Refresh Connections and choose a current Slack workspace link.", { status: 409 });
    }
    try {
      return await slack.listChannels({ bindingId, cursor, signal });
    } catch (error) {
      if (error instanceof SlackError) {
        const status = { slack_scope: 409, slack_link: 409, slack_setup: 409, slack_quota: 429, slack_cancelled: 504 }[error.code] ?? 502;
        throw new ConnectionError(error.message, { code: error.code, status });
      }
      throw error;
    }
  }

  function slackReadBindingCurrent(bindingId) {
    if (typeof bindingId !== "string" || !slackBindingPattern.test(bindingId)) return false;
    return slackWorkspaceView(connected("slack", bindingId))?.bindingId === bindingId;
  }

  function slackReadWorkspaces() {
    return (slack?.list?.() ?? []).map(slackWorkspaceView).filter(Boolean);
  }

  function standingTargetSelection({ source, bindingId, query } = {}) {
    if (!["slack", "github"].includes(source) || typeof bindingId !== "string" || !slackBindingPattern.test(bindingId)) return null;
    const account = connected(source, bindingId);
    return account?.status === "connected" && account.bindingId === bindingId ? standingSelection(source, account, query) : null;
  }

  async function resolveStandingTarget({ source, bindingId, query, signal } = {}) {
    const selection = standingTargetSelection({ source, bindingId, query });
    if (!selection) throw new ConnectionError("Choose one linked workspace channel or repository.", { status: 409 });
    const target = source === "slack" ? await slack.resolveStandingChannel({ ...selection, bindingId, signal })
      : await github.resolveStandingRepository({ ...selection, bindingId, signal });
    const exact = normalizeStandingReadTarget(source, target);
    const current = standingTargetSelection({ source, bindingId, query });
    if (!exact || !current || Object.keys(selection).some(key => exact[key] !== selection[key] || current[key] !== selection[key])) {
      throw new ConnectionError("The read connection or selection changed. Review Connections.", { status: 409 });
    }
    return exact;
  }

  function approve(value, { standingRead } = {}) {
    const { service, bindingId, source } = value ?? {};
    if (!Object.hasOwn(catalog, service ?? "") || service === "calendar" || typeof bindingId !== "string") {
      throw new ConnectionError("Choose one connected app to read from.");
    }
    if (service !== "gmail" && value.includeThreadRefs !== undefined) throw new ConnectionError("Thread references are available with the Gmail Inbox read.");
    if (service !== "github" && value.includeReviews !== undefined) throw new ConnectionError("Pull request reviews are available with a GitHub repository read.");
    if (service !== "github" && value.issueNumber !== undefined) throw new ConnectionError("An issue number requires the linked GitHub account.");
    if (source !== undefined && (source !== "mcp" || !Object.hasOwn(mcpPilots, service))) throw new ConnectionError("Choose a supported read connection.");
    if (source === "mcp" && service === "drive" && Object.keys(value).some(key => !["service", "source", "bindingId", "query"].includes(key))) {
      throw new ConnectionError("Approve only the linked Drive MCP account and exact file name prefix.");
    }
    const account = connected(service, bindingId, source);
    if (account?.status !== "connected" || account.bindingId !== bindingId) {
      throw new ConnectionError("Reload Connections and review the currently linked app.", { status: 409 });
    }
    let exact;
    if (standingRead !== undefined && ["slack", "github"].includes(service)) {
      exact = normalizeStandingReadTarget(service, standingRead?.target);
      const selected = standingSelection(service, account, value.query);
      if (!exact || !selected || standingRead.source !== service || standingRead.bindingId !== bindingId ||
          Object.keys(selected).some(key => selected[key] !== exact[key]) ||
          (service === "github" && (value.includeReviews === true || value.issueNumber !== undefined ||
            (account.allRepositories !== true && account.repositoryId !== exact.repositoryId)))) {
        throw new ConnectionError("The selected read does not match the standing channel or repository.", { status: 409 });
      }
    }
    let input = { service, bindingId, ...(source === "mcp" ? { source } : {}) };
    if (service === "slack") {
      const range = slackRange({ timeMin: value.timeMin, timeMax: value.timeMax });
      if (!range) throw new ConnectionError("Choose a valid date window for this Slack channel.");
      const channelId = account.allChannels ? slackChannelId(value.query, account) : account.channelId;
      if (!channelId) throw new ConnectionError("Enter a channel link or ID from the linked Slack workspace.");
      input = { ...input, ...range, teamId: account.teamId, channelId };
      if (account.allChannels) input.allChannels = true;
    } else if (service === "github") {
      if (value.issueNumber !== undefined && (!Number.isSafeInteger(value.issueNumber) || value.issueNumber < 1 || value.includeReviews === true)) {
        throw new ConnectionError("Choose one positive issue number, or leave it empty to include repository review requests.");
      }
      if (value.includeReviews === true && account.reviewsEnabled !== true) {
        throw new ConnectionError("Link GitHub pull-request read access before including review requests.", { status: 409 });
      }
      const repository = githubRepositoryRequest(account, value.query, { includeReviews: value.includeReviews, issueNumber: value.issueNumber });
      if (!repository) throw new ConnectionError("Enter an exact owner/name in the linked GitHub account.");
      input = { ...input, ...repository, ...(exact && repository.allRepositories ? { standingRepositoryId: exact.repositoryId } : {}) };
    } else {
      const request = googleReadRequest(value);
      if (!request) throw new ConnectionError(catalog[service].queryLabel ? "Enter the first part of the name you want to find." : "Choose the Gmail Inbox read.");
      if (request.query) input.query = request.query;
      if (request.includeThreadRefs) input.includeThreadRefs = true;
    }
    const scope = scopeFor(input);
    if (!scope) throw new ConnectionError("Review the app and exact read scope.");
    return { input, grant: { kind: "connection-read", scope } };
  }

  async function read(input, signal, authorize) {
    const { service, bindingId, source } = input;
    if (source !== undefined && (source !== "mcp" || !Object.hasOwn(mcpPilots, service))) {
      throw new ConnectionError("Choose a supported read connection.");
    }
    const account = connected(service, bindingId, source);
    if (account?.status !== "connected" || account.bindingId !== bindingId) {
      throw new ConnectionError("The connection changed. Approve a new read from the current account.", { code: "connection_changed" });
    }
    const mcp = source === "mcp";
    const expectedScope = mcp ? scopeFor(input) : null;
    const authorizeMcp = request => Boolean(expectedScope && request && scopeFor({ ...request, bindingId, source }) === expectedScope &&
      typeof authorize === "function" && authorize(request) === true);
    if (!mcp) authorize();
    if (service === "github") {
      const result = await github.read({ ...input, signal, authorize });
      authorize();
      if (input.issueNumber !== undefined) {
        const issue = result.issue;
        if (issue?.number !== input.issueNumber || issue.owner !== input.owner || issue.repo !== input.repo ||
            (input.repositoryId !== undefined && issue.repositoryId !== input.repositoryId)) throw new GitHubError("github_issue_unavailable", "issue");
        return { text: `Read ${input.owner}/${input.repo} issue #${input.issueNumber}.`, verified: true,
          checks: [{ name: "Repository and exact open issue matched the approved scope", passed: true }], githubIssue: issue };
      }
      const { repository, issues, truncated, reviewEvidence } = result;
      const summary = [`${repository.owner}/${repository.repo}`, repository.visibility, repository.defaultBranch].filter(Boolean).join(" · ");
      const details = [summary, repository.description, ...issues.map(issue => `#${issue.number} ${issue.title}`)].filter(Boolean);
      if (input.includeReviews && reviewEvidence) {
        const requested = reviewEvidence.items;
        details.push(requested.length ? "Direct review requests in checked pull requests"
          : "No direct review requests in the checked pull requests.");
        details.push(...requested.map(pull => `#${pull.number} ${pull.title}`));
      }
      return { text: [truncated ? "Showing a limited set of open issues." : "Read the approved GitHub repository.", ...details].join("\n\n"),
        verified: !truncated && !reviewEvidence?.truncated, checks: [{ name: "Repository matched the approved identity", passed: true }],
        ...(input.includeReviews && reviewEvidence ? { githubReviewEvidence: reviewEvidence } : {}) };
    }
    const result = mcp ? await mcpReaders[service].read({ ...input, signal, authorize: authorizeMcp })
      : service === "slack" ? await slack.read({ ...input, signal, authorize }) : await google.read({ ...input, signal, authorize });
    if (mcp) {
      if (!authorizeMcp(googleReadRequest(input))) throw new GoogleConnectionError("google_scope", service);
    } else authorize();
    const messages = service === "slack" ? result.messages : result.items;
    const lines = messages.map(entry => {
      switch (service) {
        case "gmail": return [entry.date, entry.from, entry.subject].filter(Boolean).join(" · ");
        case "contacts": return [entry.name, entry.phone].filter(Boolean).join(" · ");
        case "drive": return [entry.name, entry.mimeType, entry.modifiedTime].filter(Boolean).join(" · ");
        case "slack": return [new Date(Number(entry.ts) * 1000).toISOString(), entry.text].join(" · ");
      }
    });
    const label = catalog[service].name;
    const summary = service === "gmail" ? gmailMcpSummary : driveMcpSummary;
    const message = mcp ? summary(result.coverage, lines.length) : result.truncated ? `Showing a limited set of ${label} results.`
      : lines.length ? `Read ${label} within the approved scope.` : `No ${label} results matched this scope.`;
    const gmailThreads = service === "gmail" && input.includeThreadRefs === true
      ? messages.map(({ threadId, subject, from, date }) => ({ threadId, subject, from, date })) : null;
    return { text: [message, ...lines].join("\n\n"), verified: !result.truncated,
      checks: [{ name: "Connection and requested scope matched the approval", passed: true }],
      ...(gmailThreads ? { gmailThreads } : {}), ...(mcp && service === "gmail" ? { gmailMcpLimited: result.truncated } : {}) };
  }

  return { status, accountHint, connectSteps, startConnect: connectSteps, approve, read, standingTargetSelection, resolveStandingTarget,
    slackChannelDirectory, slackReadBindingCurrent, slackReadWorkspaces, githubIssueBindingCurrent(bindingId) {
    const account = connected("github", bindingId);
    return typeof bindingId === "string" && account?.status === "connected" && account.bindingId === bindingId;
  } };
}

const gmailOmissionReasons = {
  OMISSION_REASON_UNSPECIFIED: "reason unavailable", SPAM: "spam", CONFIDENTIAL: "confidential mail", ENCRYPTED: "encrypted mail",
  SUSPICIOUS_SENDER: "suspicious sender", SUSPICIOUS_CONTENT: "suspicious content", PROMPT_INJECTION_SUSPECTED: "suspected prompt injection",
  DATA_PROTECTION_POLICY: "data protection policy",
};

function gmailMcpSummary({ hasMore, skippedThreads, omissions }, count) {
  const notes = [count ? "Read the first page of Gmail MCP Inbox thread summaries." : "The first Gmail MCP page contained no verified Inbox headers."];
  if (hasMore) notes.push("Google reported another page.");
  if (skippedThreads) notes.push(`Threads skipped because a current Inbox header could not be verified (${skippedThreads}).`);
  if (omissions.length) notes.push("Gmail reported omissions · " + omissions.map(({ reason, count: omitted }) =>
    `${Object.hasOwn(gmailOmissionReasons, reason) ? gmailOmissionReasons[reason] : "reason unavailable"} (${omitted})`).join(", ") + ".");
  return notes.join(" ");
}

function driveMcpSummary({ hasMore, skippedFiles }, count) {
  const notes = ["Drive MCP checked one page of eligible files. Google may omit files under its eligibility rules."];
  if (!count) notes.push("This page contained no verified files matching the approved prefix.");
  if (hasMore) notes.push("Google reported another page.");
  if (skippedFiles) notes.push(`Files skipped because ownership, state, or prefix could not be verified (${skippedFiles}).`);
  return notes.join(" ");
}

export function scopeFor(input) {
  if (input.service === "slack") return slackScope(input);
  if (input.service === "github") return githubScope(input);
  return googleReadScope(input);
}
