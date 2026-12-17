import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateDataDir } from "./data-dir.js";

const teamPattern = /^T[A-Z0-9]{5,32}$/;
const userPattern = /^[UW][A-Z0-9]{5,32}$/;
// Slack also uses the G prefix for group DMs.
const channelPattern = /^C[A-Z0-9]{5,32}$/;
const dmPattern = /^D[A-Z0-9]{5,32}$/;
const timestampPattern = /^\d{10}\.\d{6}$/;
const hostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.slack\.com$/;
const tokenPattern = /^xoxp-[A-Za-z0-9-]{10,300}$/;
const bindingPattern = /^[a-f0-9]{48}$/;
const credentialPattern = /^\.slack-writer-credentials-(T[A-Z0-9]{5,32})\.json$/;
const maxResponse = 64_000;

const errors = {
  slack_write_scope: "Approve the exact Slack workspace, sender, destination, and final message text.",
  slack_write_link: "The Slack writer could not confirm the chosen workspace, sender, or exact permissions.",
  slack_write_connected: "There is already a Slack write grant for this workspace. Disconnect it to replace it.",
  slack_write_channel_grant: "Connect the separate Slack channel-post capability with chat:write and channels:read first.",
  slack_write_channel: "Slack could not verify a writable public channel in the approved workspace that the sender belongs to.",
  slack_write_dm_grant: "Connect the Slack direct-message capability with chat:write and im:read first.",
  slack_write_dm: "Slack could not verify an existing one-to-one conversation with that recipient in the approved workspace.",
  slack_write_destination: "Slack could not verify that this is the parent message in the approved channel and workspace.",
  slack_write_unavailable: "Slack did not return usable verification. Check the connection before approving another message.",
  slack_write_cancelled: "The Slack message stopped before dispatch.",
  slack_write_unknown: "Slack may have received the message. Check the approved destination for the exact text before authorizing another send.",
};

export class SlackWriteError extends Error {
  constructor(code) {
    super(errors[code]);
    this.name = "SlackWriteError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const credentialName = teamId => `.slack-writer-credentials-${teamId}.json`;
const publicBinding = ({ bindingId, teamId, userId, workspaceLabel, channelPost, dm }) => ({
  bindingId, teamId, userId, workspaceLabel, ...(channelPost === true ? { channelPost } : {}), ...(dm === true ? { dm } : {}),
});

function readBinding(path, teamId) {
  let file;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.size > 4096) {
      throw new SlackWriteError("slack_write_link");
    }
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved?.version !== 1 || (saved.channelPost !== undefined && saved.channelPost !== true) || (saved.dm !== undefined && saved.dm !== true) ||
        saved.teamId !== teamId || !matches(bindingPattern, saved.bindingId) || !matches(userPattern, saved.userId) ||
        !matches(hostPattern, saved.workspaceLabel) || !matches(tokenPattern, saved.token)) throw new SlackWriteError("slack_write_link");
    return saved;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new SlackWriteError("slack_write_link");
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

function saveBinding(path, binding) {
  const staged = `${path}.${randomBytes(16).toString("hex")}`;
  try {
    writeFileSync(staged, JSON.stringify(binding), { mode: 0o600, flag: "wx", flush: true });
    linkSync(staged, path);
  } catch (error) {
    throw new SlackWriteError(error.code === "EEXIST" ? "slack_write_connected" : "slack_write_link");
  } finally {
    try { unlinkSync(staged); } catch (error) { if (error.code !== "ENOENT") throw new SlackWriteError("slack_write_link"); }
  }
}

function stopIfCancelled(signal) {
  if (signal?.aborted) throw new SlackWriteError("slack_write_cancelled");
}

function exactScopes(response, { channelPost, dm }) {
  const scopes = (response.headers.get("x-oauth-scopes") ?? "").split(",").map(value => value.trim()).sort().join(",");
  const expected = [...(channelPost ? ["channels:read"] : []), "chat:write", ...(dm ? ["im:read"] : [])];
  return scopes === expected.join(",") || scopes === [...expected, "identify"].sort().join(",");
}

async function boundedJson(response) {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json" || Number(response.headers.get("content-length")) > maxResponse || !response.body) {
    await response.body?.cancel();
    throw new SlackWriteError("slack_write_unavailable");
  }
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponse) {
        await reader.cancel();
        throw new SlackWriteError("slack_write_unavailable");
      }
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
  } finally {
    reader.releaseLock();
  }
}

async function call(fetcher, method, token, params, signal, { beforePost, channelPost, dm } = {}) {
  stopIfCancelled(signal);
  const url = new URL(`https://slack.com/api/${method}`);
  const read = ["chat.getPermalink", "conversations.info", "conversations.members"].includes(method);
  const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
  const request = { method: read ? "GET" : "POST", headers, redirect: "error",
    signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]) };
  if (read) {
    url.search = new URLSearchParams(params);
  } else if (params) {
    headers["Content-Type"] = "application/json";
    request.body = JSON.stringify(params);
  }
  beforePost?.();
  try {
    const response = await fetcher(url, request);
    if (!response.ok || response.redirected || (response.url && response.url !== url.href)) {
      await response.body?.cancel();
      throw new SlackWriteError("slack_write_unavailable");
    }
    if (!exactScopes(response, { channelPost, dm })) {
      await response.body?.cancel();
      throw new SlackWriteError("slack_write_link");
    }
    const data = await boundedJson(response);
    stopIfCancelled(signal);
    if (data?.ok !== true) {
      if (method.startsWith("conversations.") && ["channel_not_found", "not_in_channel", "no_permission"].includes(data?.error)) {
        throw new SlackWriteError(dmPattern.test(params?.channel) ? "slack_write_dm" : "slack_write_channel");
      }
      if (method === "chat.getPermalink" && ["channel_not_found", "message_not_found", "no_permission"].includes(data?.error)) {
        throw new SlackWriteError("slack_write_destination");
      }
      throw new SlackWriteError(method === "auth.test" ? "slack_write_link" : "slack_write_unavailable");
    }
    return data;
  } catch (error) {
    stopIfCancelled(signal);
    throw error instanceof SlackWriteError ? error : new SlackWriteError("slack_write_unavailable");
  }
}

function checkedIdentity(data, workspaceLabel) {
  if (!matches(teamPattern, data.team_id) || !matches(userPattern, data.user_id) || data.bot_id != null ||
      data.is_enterprise_install === true || data.url !== `https://${workspaceLabel}/`) throw new SlackWriteError("slack_write_link");
  return { teamId: data.team_id, userId: data.user_id };
}

function checkedPermalink(data, { workspaceLabel, channelId, timestamp, threadTs }) {
  const expectedPath = `/archives/${channelId}/p${timestamp.replace(".", "")}`;
  const url = typeof data.permalink === "string" && data.permalink.length <= 320 ? URL.parse(data.permalink) : null;
  if (data.channel !== channelId || !url || url.origin !== `https://${workspaceLabel}` || url.username || url.password || url.hash ||
      url.pathname !== expectedPath || data.permalink !== url.href) throw new SlackWriteError("slack_write_destination");
  if (threadTs ? ([...url.searchParams].length !== 2 || url.searchParams.get("thread_ts") !== threadTs || url.searchParams.get("cid") !== channelId) : url.search) {
    throw new SlackWriteError("slack_write_destination");
  }
  return url.href;
}

function literalSlackText(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function checkedChannel(channel, { teamId, channelId }) {
  if (channel?.id !== channelId || channel.context_team_id !== teamId || channel.is_channel !== true || channel.is_private !== false ||
      channel.is_archived !== false || channel.is_shared !== false || channel.is_ext_shared !== false ||
      ["is_group", "is_im", "is_mpim", "is_frozen", "is_org_shared", "is_org_default", "is_org_mandatory", "is_pending_ext_shared",
        "is_ext_ws_shared", "is_read_only", "is_thread_only"].some(key => channel[key] !== undefined && channel[key] !== false) ||
      ["shared_team_ids", "connected_team_ids", "internal_team_ids", "pending_connected_team_ids"].some(key =>
        channel[key] !== undefined && (!Array.isArray(channel[key]) || channel[key].some(id => id !== teamId)))) {
    throw new SlackWriteError("slack_write_channel");
  }
  if (channel.is_member !== undefined && channel.is_member !== true) throw new SlackWriteError("slack_write_channel");
  return channel.is_member === true;
}

async function verifyChannel(scopedCall, action, checkBinding) {
  const { channelId, userId } = action;
  const data = await scopedCall("conversations.info", { channel: channelId });
  if (checkedChannel(data.channel, action)) return;
  let cursor = "";
  // Some channel metadata responses omit is_member. Bound the lookup to the single approved channel.
  for (let page = 0; page < 3; page++) {
    checkBinding();
    const result = await scopedCall("conversations.members", { channel: channelId, limit: "200", ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(result.members) || result.members.length > 200 || !result.members.every(member => matches(userPattern, member))) break;
    if (result.members.includes(userId)) {
      checkBinding();
      const latest = await scopedCall("conversations.info", { channel: channelId });
      checkedChannel(latest.channel, action);
      return;
    }
    const next = result.response_metadata?.next_cursor;
    if (!matches(/^[A-Za-z0-9_+/=-]{1,512}$/, next) || next === cursor) break;
    cursor = next;
  }
  throw new SlackWriteError("slack_write_channel");
}

function checkedDirectConversation(channel, { teamId, channelId, userId, recipientId }) {
  // Slack defines `user` as the other participant from the caller's perspective.
  if (channel?.id !== channelId || channel.context_team_id !== teamId || channel.user !== recipientId || channel.is_im !== true ||
      channel.is_open !== true || channel.is_archived !== false || channel.is_org_shared !== false || channel.is_ext_shared !== false ||
      (channel.target_user_id !== undefined && channel.target_user_id !== recipientId) ||
      (channel.is_member !== undefined && channel.is_member !== true) || (channel.is_private !== undefined && channel.is_private !== true) ||
      ["is_channel", "is_group", "is_mpim", "is_shared", "is_pending_ext_shared", "is_ext_ws_shared", "is_migrating", "is_frozen",
        "is_read_only", "is_thread_only", "is_user_deleted", "has_barrier"].some(key => channel[key] !== undefined && channel[key] !== false) ||
      ["shared_team_ids", "connected_team_ids", "internal_team_ids", "pending_connected_team_ids"].some(key =>
        channel[key] !== undefined && (!Array.isArray(channel[key]) || channel[key].some(id => id !== teamId)))) {
    throw new SlackWriteError("slack_write_dm");
  }
  if (channel.members !== undefined && (!Array.isArray(channel.members) || channel.members.length !== 2 ||
      !channel.members.includes(userId) || !channel.members.includes(recipientId))) throw new SlackWriteError("slack_write_dm");
}

export function createSlackWriter({ dataDir, fetcher = fetch } = {}) {
  const directory = () => privateDataDir(dataDir);

  function list() {
    try {
      const place = directory();
      const found = [];
      for (const file of readdirSync(place).sort()) {
        const teamId = credentialPattern.exec(file)?.[1];
        if (!teamId) continue;
        try {
          const saved = readBinding(join(place, file), teamId);
          if (saved) found.push(publicBinding(saved));
        } catch { /* Keep invalid credentials separate from usable workspace bindings. */ }
      }
      return found.filter(binding => found.filter(other => other.bindingId === binding.bindingId).length === 1);
    } catch {
      return [];
    }
  }

  async function connect({ token, workspaceLabel, signal, channelPost = false, dm = false } = {}) {
    if (!matches(tokenPattern, token) || !matches(hostPattern, workspaceLabel) || typeof channelPost !== "boolean" || typeof dm !== "boolean") {
      throw new SlackWriteError("slack_write_link");
    }
    const identity = checkedIdentity(await call(fetcher, "auth.test", token, null, signal, { channelPost, dm }), workspaceLabel);
    const saved = { version: 1, bindingId: randomBytes(24).toString("hex"), ...identity, workspaceLabel, token,
      ...(channelPost ? { channelPost } : {}), ...(dm ? { dm } : {}) };
    const path = join(directory(), credentialName(saved.teamId));
    stopIfCancelled(signal);
    saveBinding(path, saved);
    return publicBinding(saved);
  }

  function disconnect(bindingId) {
    const selected = list().find(binding => binding.bindingId === bindingId);
    if (!selected) return false;
    const path = join(directory(), credentialName(selected.teamId));
    if (readBinding(path, selected.teamId)?.bindingId !== bindingId) return false;
    try {
      unlinkSync(path);
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw new SlackWriteError("slack_write_link");
    }
  }

  async function writeMessage({ bindingId, teamId, userId, workspaceLabel, channelId, recipientId, threadTs, text, signal, authorize, begin, recordPosted } = {}, operation) {
    const direct = operation === "dm";
    const thread = operation === "reply";
    if (!matches(bindingPattern, bindingId) || !matches(teamPattern, teamId) || !matches(userPattern, userId) ||
        !matches(hostPattern, workspaceLabel) || !matches(direct ? dmPattern : channelPattern, channelId) ||
        (thread ? !matches(timestampPattern, threadTs) : threadTs !== undefined) ||
        (direct ? !matches(userPattern, recipientId) || recipientId === userId : recipientId !== undefined) ||
        typeof text !== "string" || !text.trim() || text.length > 3000 || !text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ||
        typeof begin !== "function" || (authorize !== undefined && typeof authorize !== "function") ||
        (recordPosted !== undefined && typeof recordPosted !== "function")) throw new SlackWriteError("slack_write_scope");
    stopIfCancelled(signal);
    const path = join(directory(), credentialName(teamId));
    const original = readBinding(path, teamId);
    function checkBinding() {
      stopIfCancelled(signal);
      if (authorize) {
        const current = authorize();
        if (current instanceof Promise) void current.catch(() => {});
        if (current !== true) throw new SlackWriteError("slack_write_scope");
      }
      const current = readBinding(path, teamId);
      if (!current || current.bindingId !== bindingId || current.userId !== userId || current.workspaceLabel !== workspaceLabel ||
          !original || current.token !== original.token || current.channelPost !== original.channelPost || current.dm !== original.dm) {
        throw new SlackWriteError("slack_write_scope");
      }
      if (operation === "post" && current.channelPost !== true) throw new SlackWriteError("slack_write_channel_grant");
      if (direct && current.dm !== true) throw new SlackWriteError("slack_write_dm_grant");
    }
    checkBinding();
    const scopedCall = (method, params, beforePost) => call(fetcher, method, original.token, params, signal,
      { channelPost: original.channelPost === true, dm: original.dm === true, beforePost });
    const identity = checkedIdentity(await scopedCall("auth.test", null), workspaceLabel);
    if (identity.teamId !== teamId || identity.userId !== userId) throw new SlackWriteError("slack_write_link");
    checkBinding();
    if (thread) {
      const parent = await scopedCall("chat.getPermalink", { channel: channelId, message_ts: threadTs });
      checkedPermalink(parent, { workspaceLabel, channelId, timestamp: threadTs });
    } else if (direct) {
      const data = await scopedCall("conversations.info", { channel: channelId });
      checkedDirectConversation(data.channel, { teamId, channelId, userId, recipientId });
    } else await verifyChannel(scopedCall, { teamId, channelId, userId }, checkBinding);
    const literal = literalSlackText(text);
    let started = false;
    try {
      const posted = await scopedCall("chat.postMessage", {
        channel: channelId, ...(thread ? { thread_ts: threadTs, reply_broadcast: false } : {}), text: literal,
        mrkdwn: false, parse: "none", unfurl_links: false, unfurl_media: false, unfurl_app_links: false,
      }, () => {
        checkBinding();
        const result = begin();
        if (result instanceof Promise) void result.catch(() => {});
        if (result !== true) throw new SlackWriteError("slack_write_scope");
        started = true;
      });
      const { ts: timestamp, message } = posted;
      if (posted.channel !== channelId || !matches(timestampPattern, timestamp) || message?.ts !== timestamp ||
          message.type !== "message" || message.subtype || message.bot_id != null || message.user !== userId ||
          (message.team != null && message.team !== teamId) || (thread ? timestamp <= threadTs || message.thread_ts !== threadTs : message.thread_ts != null) ||
          message.text !== literal || posted.warning || posted.response_metadata?.warnings?.length) {
        throw new SlackWriteError("slack_write_unknown");
      }
      const receipt = { channelId, ...(direct ? { recipientId } : {}), timestamp };
      recordPosted?.(receipt);
      checkBinding();
      const link = await scopedCall("chat.getPermalink", { channel: channelId, message_ts: timestamp });
      const permalink = checkedPermalink(link, { workspaceLabel, channelId, timestamp, threadTs });
      return { ...receipt, permalink };
    } catch (error) {
      if (started) throw new SlackWriteError("slack_write_unknown");
      throw error;
    }
  }

  return { list, connect, disconnect, reply: input => writeMessage(input, "reply"), post: input => writeMessage(input, "post"),
    dm: input => writeMessage(input, "dm") };
}
