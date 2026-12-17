import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateDataDir } from "./data-dir.js";

const credentialsName = ".slack-reader-credentials.json";
const workspaceFile = /^\.slack-reader-credentials-(T[A-Z0-9]{5,32})\.json$/;
const apiBase = "https://slack.com/api/";
const botScopes = ["channels:history", "channels:read"];
const userScopes = [...botScopes, "groups:history", "groups:read"];
const teamPattern = /^T[A-Z0-9]{5,32}$/;
const channelPattern = /^C[A-Z0-9]{5,32}$/;
const workspaceChannelPattern = /^[CG][A-Z0-9]{5,32}$/;
const botPattern = /^B[A-Z0-9]{5,32}$/;
const appUserPattern = /^[UW][A-Z0-9]{5,32}$/;
const tokenPattern = /^xoxb-[A-Za-z0-9-]{10,300}$/;
const userTokenPattern = /^xoxp-[A-Za-z0-9-]{10,300}$/;
const bindingPattern = /^[a-f0-9]{48}$/;
const channelNamePattern = /^[a-z0-9_-]{1,120}$/;
const workspaceHostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.slack\.com$/;
const timestampPattern = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const maxRangeMs = 7 * 86_400_000;
const maxMessages = 15;
const maxDirectoryChannels = 10;
const directoryCursorPattern = /^[A-Za-z0-9_+/=-]{1,512}$/;
const maxResponse = 200_000;

const errors = {
  slack_setup: "Connect the approved Slack workspace and channel from a local Mac terminal first.",
  slack_link: "The Slack connection could not be verified. Check the workspace, read-only scopes and channel access.",
  slack_scope: "Approve an exact Slack channel and a time window of up to seven days.",
  slack_unavailable: "Slack did not return a usable response. Check the connection and retry.",
  slack_quota: "Slack reached its request limit. Try again later.",
  slack_cancelled: "The Slack read stopped.",
  slack_connected: "This Slack workspace already has a local link. Disconnect that link before choosing another.",
  slack_select: "Choose the exact Slack binding to disconnect.",
};

export class SlackError extends Error {
  constructor(code) {
    super(errors[code]);
    this.name = "SlackError";
    this.code = code;
  }
}

function matches(pattern, value) {
  return typeof value === "string" && pattern.test(value);
}

export function slackChannelDirectoryCursor(value) {
  return matches(directoryCursorPattern, value) && !/^xox[baprs]-/i.test(value) ? value : null;
}

function workspaceHost(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname === "/" && !url.username && !url.password &&
      !url.port && !url.search && !url.hash && matches(workspaceHostPattern, url.hostname) ? url.hostname : null;
  } catch {
    return null;
  }
}

export function slackChannelId(value, { teamId, workspaceLabel } = {}) {
  if (typeof value !== "string" || value.length > 320) return null;
  const text = value.trim();
  if (matches(workspaceChannelPattern, text)) return text;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (url.hostname === "app.slack.com" && parts.length === 3 && parts[0] === "client" &&
        matches(teamPattern, teamId) && parts[1] === teamId && matches(workspaceChannelPattern, parts[2])) return parts[2];
    if (matches(workspaceHostPattern, workspaceLabel) && url.hostname === workspaceLabel &&
        parts[0] === "archives" && matches(workspaceChannelPattern, parts[1]) &&
        (parts.length === 2 || (parts.length === 3 && /^p\d{10,22}$/.test(parts[2])))) return parts[1];
  } catch { /* Invalid Slack link. */ }
  return null;
}

function timestamp(value) {
  if (typeof value !== "string") return null;
  const day = timestampPattern.exec(value)?.[1];
  if (!day) return null;
  const midnight = Date.parse(day + "T00:00:00Z");
  const time = Date.parse(value);
  if (!Number.isFinite(midnight) || !new Date(midnight).toISOString().startsWith(day) || !Number.isFinite(time) || time < 0) return null;
  const normalized = new Date(time).toISOString();
  return /^\d{4}-/.test(normalized) ? normalized : null;
}

export function slackRange(input) {
  if (!input) return null;
  const timeMin = timestamp(input.timeMin);
  const timeMax = timestamp(input.timeMax);
  const duration = Date.parse(timeMax) - Date.parse(timeMin);
  return duration > 0 && duration <= maxRangeMs ? { timeMin, timeMax } : null;
}

export function slackScope(input) {
  const range = slackRange(input);
  if (!range || !matches(teamPattern, input.teamId) ||
      !matches(input.allChannels === true ? workspaceChannelPattern : channelPattern, input.channelId)) return null;
  return `${input.teamId} · ${input.channelId} · ${range.timeMin} to ${range.timeMax}`;
}

function readCredentials(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.size > 4096) {
      throw new SlackError("slack_link");
    }
    const saved = JSON.parse(readFileSync(fd, "utf8"));
    if (saved?.version !== 1 || !matches(bindingPattern, saved.bindingId) || !matches(teamPattern, saved.teamId) ||
        (saved.workspaceLabel !== undefined && !matches(workspaceHostPattern, saved.workspaceLabel))) throw new SlackError("slack_link");
    if (saved.allChannels === true) {
      if (!matches(userTokenPattern, saved.token) || !matches(appUserPattern, saved.userId) || !saved.workspaceLabel) throw new SlackError("slack_link");
    } else if (saved.allChannels !== undefined || !matches(tokenPattern, saved.token) || !matches(channelPattern, saved.channelId) ||
        !matches(botPattern, saved.botId) || !matches(channelNamePattern, saved.channelName)) throw new SlackError("slack_link");
    return saved;
  } catch (error) {
    throw new SlackError(error.code === "ENOENT" ? "slack_setup" : "slack_link");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function statusView({ bindingId, teamId, channelId, channelName, workspaceLabel, allChannels }) {
  return { status: "connected", bindingId, teamId, ...(workspaceLabel ? { workspaceLabel } : {}),
    ...(allChannels ? { allChannels: true } : { channelId, channelName }) };
}

function savedBindings(directory) {
  const candidates = [credentialsName, ...readdirSync(directory).filter(file => workspaceFile.test(file)).sort()];
  const records = [];
  let invalid = false;
  for (const name of candidates) {
    const path = join(directory, name);
    try {
      const credentials = readCredentials(path);
      const team = workspaceFile.exec(name)?.[1];
      if (team && credentials.teamId !== team) invalid = true;
      else records.push({ path, credentials });
    } catch (error) {
      if (error.code !== "slack_setup") invalid = true;
    }
  }
  const teams = new Map();
  const ids = new Map();
  for (const { credentials } of records) {
    teams.set(credentials.teamId, (teams.get(credentials.teamId) ?? 0) + 1);
    ids.set(credentials.bindingId, (ids.get(credentials.bindingId) ?? 0) + 1);
  }
  const unique = records.filter(({ credentials }) => teams.get(credentials.teamId) === 1 && ids.get(credentials.bindingId) === 1);
  return { records: unique, invalid: invalid || records.length !== unique.length };
}

function saveCredentials(path, credentials) {
  const staged = path + "." + randomBytes(16).toString("hex");
  try {
    writeFileSync(staged, JSON.stringify(credentials), { mode: 0o600, flag: "wx", flush: true });
    linkSync(staged, path);
  } catch (error) {
    throw new SlackError(error.code === "EEXIST" ? "slack_connected" : "slack_link");
  } finally {
    try { unlinkSync(staged); } catch (error) { if (error.code !== "ENOENT") throw new SlackError("slack_link"); }
  }
}

function checkedScopes(headers, userToken) {
  const value = headers.get("x-oauth-scopes") ?? "";
  const scopes = value.split(",").map(scope => scope.trim()).sort();
  // Slack may report its implicit self-identification permission on user tokens.
  if (userToken && scopes.at(-1) === "identify") scopes.pop();
  return scopes.join(",") === (userToken ? userScopes : botScopes).join(",");
}

async function responseJson(response) {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json" || Number(response.headers.get("content-length")) > maxResponse || !response.body) {
    await response.body?.cancel();
    throw new SlackError("slack_unavailable");
  }
  const stream = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { value, done } = await stream.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponse) {
        await stream.cancel();
        throw new SlackError("slack_unavailable");
      }
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
  } finally {
    stream.releaseLock();
  }
}

function stopIfCancelled(signal) {
  if (signal?.aborted) throw new SlackError("slack_cancelled");
}

function apiError(code) {
  if (["ratelimited", "rate_limited"].includes(code)) return new SlackError("slack_quota");
  if (code === "channel_not_found") return Object.assign(new SlackError("slack_link"), { channelMissing: true });
  return new SlackError(["not_authed", "invalid_auth", "account_inactive", "token_revoked", "token_expired", "missing_scope", "not_allowed_token_type",
    "not_in_channel", "no_permission", "team_access_not_granted"].includes(code) ? "slack_link" : "slack_unavailable");
}

async function slackCall(fetcher, method, token, params, signal) {
  stopIfCancelled(signal);
  const url = new URL(apiBase + method);
  const userToken = matches(userTokenPattern, token);
  const query = userToken && method !== "auth.test";
  if (query) url.search = new URLSearchParams(params);
  try {
    const response = await fetcher(url, {
      method: query ? "GET" : "POST", redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
      headers: { Accept: "application/json", Authorization: "Bearer " + token,
        ...(!query ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
      ...(!query ? { body: new URLSearchParams(params) } : {}),
    });
    stopIfCancelled(signal);
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) throw new SlackError("slack_quota");
      if ([401, 403].includes(response.status)) throw new SlackError("slack_link");
      throw new SlackError("slack_unavailable");
    }
    if (!checkedScopes(response.headers, userToken)) {
      await response.body?.cancel();
      throw new SlackError("slack_link");
    }
    const data = await responseJson(response);
    stopIfCancelled(signal);
    if (data?.ok !== true) throw apiError(data?.error);
    return data;
  } catch (error) {
    stopIfCancelled(signal);
    throw error instanceof SlackError ? error : new SlackError("slack_unavailable");
  }
}

function checkedChannel(value, { channelId, teamId }) {
  const result = value?.channel;
  if (result?.id !== channelId || result.context_team_id !== teamId || result.is_channel !== true || result.is_private !== false ||
      (result.is_member !== undefined && result.is_member !== true) || result.is_shared !== false || result.is_ext_shared !== false || result.is_org_shared === true ||
      result.is_pending_ext_shared === true || result.is_ext_ws_shared === true || result.is_archived !== false ||
      result.is_im === true || result.is_mpim === true || result.is_group === true || result.is_frozen === true ||
      !matches(channelNamePattern, result.name)) throw new SlackError("slack_link");
  return result.name;
}

function workspaceChannelKind(channel) {
  if (channel?.is_private === true && (channel.is_channel === true || channel.is_group === true)) return "private";
  if (channel?.is_channel === true && channel.is_private === false && channel.is_group !== true) return "public";
  return null;
}

function workspaceChannel(value, { channelId, teamId }) {
  const channel = value?.channel;
  const kind = workspaceChannelKind(channel);
  if (channel?.id !== channelId || channel.context_team_id !== teamId || channel.is_im !== false || channel.is_mpim !== false ||
      !matches(channelNamePattern, channel.name) || !kind ||
      (kind === "private" && channel.is_member !== undefined && channel.is_member !== true)) throw new SlackError("slack_link");
  return channel.name;
}

function directoryKind(channel, teamId) {
  const kind = workspaceChannelKind(channel);
  if (!kind || !matches(kind === "public" ? channelPattern : workspaceChannelPattern, channel.id) ||
      !matches(channelNamePattern, channel.name) || channel.is_im !== false || channel.is_mpim !== false || channel.is_archived !== false ||
      (channel.context_team_id !== undefined && channel.context_team_id !== teamId) ||
      (kind === "private" && channel.is_member !== undefined && channel.is_member !== true)) return null;
  return kind;
}

async function verifyMembership(fetcher, token, channelId, userId, signal, check) {
  if (!matches(appUserPattern, userId)) throw new SlackError("slack_link");
  let cursor = "";
  for (let page = 0; page < 3; page++) {
    check?.();
    const result = await slackCall(fetcher, "conversations.members", token, { channel: channelId, limit: "200", ...(cursor ? { cursor } : {}) }, signal);
    if (!Array.isArray(result.members) || result.members.length > 200) break;
    if (result.members.includes(userId)) return;
    const next = result.response_metadata?.next_cursor;
    if (!matches(/^[A-Za-z0-9_+/=-]{1,512}$/, next) || next === cursor) break;
    cursor = next;
  }
  throw new SlackError("slack_link");
}

const micros = iso => BigInt(Date.parse(iso)) * 1000n;

function formattedMicros(value) {
  return (value / 1_000_000n).toString() + "." + (value % 1_000_000n).toString().padStart(6, "0");
}

function messageView(item, first, last, channelId) {
  if (item?.type !== "message" || (item.subtype && !["bot_message", "thread_broadcast"].includes(item.subtype)) || item.hidden === true ||
      (item.channel !== undefined && item.channel !== channelId) ||
      !matches(/^\d{1,12}\.\d{6}$/, item.ts) || typeof item.text !== "string") return null;
  const at = BigInt(item.ts.replace(".", ""));
  if (at < first || at >= last) return null;
  const text = item.text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z ]+ )?PRIVATE KEY-----|$)|\b(?:xox[baprs]-[A-Za-z0-9-]+|xoxe\.[A-Za-z0-9.-]+|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/gi, "[redacted]")
    .trim().slice(0, 700);
  return text ? { ts: item.ts, text } : null;
}

export function createSlackReader({ dataDir, fetcher = fetch, now = Date.now } = {}) {
  const directory = () => privateDataDir(dataDir);
  const bindings = () => savedBindings(directory());

  function checkWorkspace(place, teamId) {
    const { records, invalid } = savedBindings(place);
    if (invalid) throw new SlackError("slack_link");
    if (records.some(({ credentials }) => credentials.teamId === teamId)) throw new SlackError("slack_connected");
  }

  function saveLink(place, credentials) {
    checkWorkspace(place, credentials.teamId);
    const path = join(place, credentialsName.replace(/\.json$/, "-" + credentials.teamId + ".json"));
    const saved = { version: 1, bindingId: randomBytes(24).toString("hex"), ...credentials };
    saveCredentials(path, saved);
    return statusView(saved);
  }

  function status(bindingId) {
    try {
      if (bindingId !== undefined && !matches(bindingPattern, bindingId)) return { status: "slack_link" };
      const { records, invalid } = bindings();
      const row = bindingId === undefined ? records[0] : records.find(({ credentials }) => credentials.bindingId === bindingId);
      return row ? statusView(row.credentials) : { status: invalid ? "slack_link" : "slack_setup" };
    } catch {
      return { status: "slack_link" };
    }
  }

  function list() {
    try {
      return bindings().records.map(({ credentials }) => statusView(credentials));
    } catch {
      return [];
    }
  }

  async function connect({ token, teamId, channelId, workspaceLabel, signal } = {}) {
    if (!matches(tokenPattern, token) || !matches(teamPattern, teamId) || !matches(channelPattern, channelId) ||
        (workspaceLabel !== undefined && !matches(workspaceHostPattern, workspaceLabel))) throw new SlackError("slack_link");
    stopIfCancelled(signal);
    const place = directory();
    checkWorkspace(place, teamId);
    const identity = await slackCall(fetcher, "auth.test", token, {}, signal);
    const host = workspaceHost(identity.url);
    if (identity.team_id !== teamId || identity.is_enterprise_install === true || !matches(botPattern, identity.bot_id) ||
        (workspaceLabel && workspaceLabel !== host)) {
      throw new SlackError("slack_link");
    }
    const channel = await slackCall(fetcher, "conversations.info", token, { channel: channelId }, signal);
    const channelName = checkedChannel(channel, { teamId, channelId });
    if (channel.channel.is_member === undefined) await verifyMembership(fetcher, token, channelId, identity.user_id, signal);
    stopIfCancelled(signal);
    return saveLink(place, { token, teamId, channelId, channelName, botId: identity.bot_id, ...(host ? { workspaceLabel: host } : {}) });
  }

  async function connectWorkspace({ token, teamId, workspaceLabel, signal } = {}) {
    if (!matches(userTokenPattern, token) || (teamId !== undefined && !matches(teamPattern, teamId)) ||
        !matches(workspaceHostPattern, workspaceLabel)) {
      throw new SlackError("slack_link");
    }
    stopIfCancelled(signal);
    const place = directory();
    if (teamId !== undefined) checkWorkspace(place, teamId);
    const identity = await slackCall(fetcher, "auth.test", token, {}, signal);
    if (!matches(teamPattern, identity.team_id) || (teamId !== undefined && identity.team_id !== teamId) ||
        workspaceHost(identity.url) !== workspaceLabel || identity.is_enterprise_install === true ||
        identity.bot_id != null || !matches(appUserPattern, identity.user_id)) throw new SlackError("slack_link");
    stopIfCancelled(signal);
    return saveLink(place, { token, teamId: identity.team_id, workspaceLabel, userId: identity.user_id, allChannels: true });
  }

  function checkSelection({ path, credentials: connection }, signal) {
    stopIfCancelled(signal);
    const current = readCredentials(path);
    if (["bindingId", "teamId", "token", "allChannels", "channelId", "userId", "botId", "workspaceLabel"]
      .some(key => current[key] !== connection[key])) throw new SlackError("slack_scope");
  }

  async function checkIdentity(connection, signal) {
    const { teamId, workspaceLabel, token, allChannels, userId, botId } = connection;
    const identity = await slackCall(fetcher, "auth.test", token, {}, signal);
    const matched = allChannels ? identity.user_id === userId && identity.bot_id == null : identity.bot_id === botId;
    if (identity.team_id !== teamId || !matched || identity.is_enterprise_install === true ||
        (workspaceLabel && workspaceHost(identity.url) !== workspaceLabel)) throw new SlackError("slack_link");
    return identity;
  }

  async function checkReadChannel(connection, approved, signal, check) {
    check();
    const identity = await checkIdentity(connection, signal);
    check();
    const channel = await slackCall(fetcher, "conversations.info", connection.token, { channel: approved.channelId }, signal);
    const workspace = approved.allChannels === true;
    const channelName = workspace ? workspaceChannel(channel, approved) : checkedChannel(channel, approved);
    if ((!workspace || channel.channel.is_private === true) && channel.channel.is_member === undefined) {
      await verifyMembership(fetcher, connection.token, approved.channelId, identity.user_id, signal, check);
    }
    return channelName;
  }

  async function resolveStandingChannel({ bindingId, teamId, channelId, signal } = {}) {
    if (!matches(bindingPattern, bindingId) || !matches(teamPattern, teamId) || !matches(workspaceChannelPattern, channelId)) {
      throw new SlackError("slack_scope");
    }
    stopIfCancelled(signal);
    const selection = bindings().records.find(({ credentials }) => credentials.bindingId === bindingId && credentials.teamId === teamId &&
      (credentials.allChannels === true || credentials.channelId === channelId));
    if (!selection) throw new SlackError("slack_scope");
    const approved = { teamId, channelId, ...(selection.credentials.allChannels === true ? { allChannels: true } : {}) };
    const check = () => checkSelection(selection, signal);
    await checkReadChannel(selection.credentials, approved, signal, check);
    check();
    return { teamId, channelId };
  }

  async function listChannels({ bindingId, cursor, signal } = {}) {
    if (!matches(bindingPattern, bindingId) || (cursor != null && !slackChannelDirectoryCursor(cursor))) {
      throw new SlackError("slack_scope");
    }
    const pageSignal = AbortSignal.any([AbortSignal.timeout(18_000), ...(signal ? [signal] : [])]);
    stopIfCancelled(pageSignal);
    const selection = bindings().records.find(({ credentials }) => credentials.bindingId === bindingId && credentials.allChannels === true);
    if (!selection) throw new SlackError("slack_scope");
    const { credentials } = selection;
    const { token, teamId } = credentials;
    const check = () => checkSelection(selection, pageSignal);
    check();
    await checkIdentity(credentials, pageSignal);
    check();
    const result = await slackCall(fetcher, "conversations.list", token, {
      types: "public_channel,private_channel", exclude_archived: "true", limit: String(maxDirectoryChannels), ...(cursor ? { cursor } : {}),
    }, pageSignal);
    check();
    if (!Array.isArray(result.channels) || result.channels.length > maxDirectoryChannels) throw new SlackError("slack_unavailable");
    const next = result.response_metadata?.next_cursor ?? "";
    if (next !== "" && (!slackChannelDirectoryCursor(next) || cursor === next)) throw new SlackError("slack_unavailable");

    const channels = new Map();
    for (const row of result.channels) {
      const visibility = directoryKind(row, teamId);
      if (!visibility || channels.has(row.id)) continue;
      let channel = row;
      // List pages can omit the workspace or membership metadata. Verify the
      // exact channel before exposing its name instead of assuming either.
      if (row.context_team_id === undefined || (visibility === "private" && row.is_member === undefined)) {
        check();
        try {
          const detail = await slackCall(fetcher, "conversations.info", token, { channel: row.id }, pageSignal);
          channel = detail.channel;
        } catch (error) {
          if (!(error instanceof SlackError) || error.channelMissing !== true) throw error;
          check();
          continue;
        }
        check();
      }
      if (channel?.id === row.id && channel.context_team_id === teamId && directoryKind(channel, teamId) === visibility &&
          (visibility !== "private" || channel.is_member === true)) {
        channels.set(row.id, { id: row.id, name: channel.name, visibility });
      }
    }
    check();
    return { bindingId, channels: [...channels.values()], cursor: next || null };
  }

  async function read({ bindingId, teamId, channelId, timeMin, timeMax, allChannels, signal, authorize } = {}) {
    const range = slackRange({ timeMin, timeMax });
    const workspace = allChannels === true;
    if (!range || typeof authorize !== "function" || !matches(bindingPattern, bindingId) ||
        !matches(teamPattern, teamId) || !matches(workspace ? workspaceChannelPattern : channelPattern, channelId)) throw new SlackError("slack_scope");
    stopIfCancelled(signal);
    const approved = { teamId, channelId, ...range, ...(workspace ? { allChannels: true } : {}) };
    const selection = bindings().records.find(({ credentials }) => credentials.bindingId === bindingId &&
      credentials.teamId === teamId && (workspace ? credentials.allChannels === true : !credentials.allChannels && credentials.channelId === channelId));
    if (!selection) throw new SlackError("slack_scope");
    const { credentials: connection } = selection;
    function check() {
      checkSelection(selection, signal);
      const allowed = authorize(approved);
      if (allowed !== undefined && allowed !== true) throw new SlackError("slack_scope");
    }
    const channelName = await checkReadChannel(connection, approved, signal, check);
    check();
    const first = micros(range.timeMin);
    const last = micros(range.timeMax);
    const result = await slackCall(fetcher, "conversations.history", connection.token, { channel: channelId,
      oldest: formattedMicros(first), latest: formattedMicros(last - 1n), inclusive: "true", limit: String(maxMessages) }, signal);
    check();
    if (!Array.isArray(result.messages) || result.messages.length > maxMessages) throw new SlackError("slack_unavailable");
    const messages = result.messages.map(item => messageView(item, first, last, channelId)).filter(Boolean);
    return { teamId, channelId, channelName, ...range, from: range.timeMin, to: range.timeMax, messages,
      truncated: result.has_more === true || !!result.response_metadata?.next_cursor, verifiedAt: new Date(now()).toISOString() };
  }

  function disconnect(bindingId) {
    if (bindingId !== undefined && !matches(bindingPattern, bindingId)) throw new SlackError("slack_select");
    const { records, invalid } = bindings();
    if (bindingId === undefined && (records.length > 1 || invalid)) throw new SlackError("slack_select");
    const selected = bindingId === undefined ? records[0] : records.find(({ credentials }) => credentials.bindingId === bindingId);
    if (!selected) return false;
    try {
      if (readCredentials(selected.path).bindingId !== selected.credentials.bindingId) throw new SlackError("slack_select");
      unlinkSync(selected.path);
      return true;
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "slack_setup") return false;
      throw new SlackError(error.code === "slack_select" ? "slack_select" : "slack_link");
    }
  }

  return { status, list, listChannels, read, resolveStandingChannel, connect, connectWorkspace, disconnect };
}
