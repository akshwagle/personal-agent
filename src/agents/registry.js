// The agents the owner added. Records live in settings; an access token lives only in the Keychain entry agent-<id>.
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createA2aClient } from "./a2a-client.js";
import { agentUrl, validToken } from "./http.js";
import { AgentError, cleanText, digestOf, limits } from "./limits.js";
import { loadFolder } from "./manifest.js";
import { createMcpClient } from "./mcp-client.js";
import { OAuthError } from "../mcp-oauth.js";

const idPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const urlNotice = "Messages you approve are sent to this site. What it does with them is up to that service.";
const folderNotice = "This is a program that runs on your Mac as you. The folders and sites below are what it says it needs; " +
  "Personal Agent does not enforce them. Add it only if you trust it.";

const cleanSkills = skills => skills.slice(0, limits.skills).map(skill => {
  const name = cleanText(skill.name, 128, { lines: false }) || cleanText(skill.id, 128, { lines: false });
  return { id: cleanText(skill.id, 128, { lines: false }) || name, name, description: cleanText(skill.description, limits.skillDescription, { lines: false }),
    ...(skill.inputSchema ? { inputSchema: skill.inputSchema } : {}) };
}).filter(skill => skill.name);

const cleanName = (name, fallback) => cleanText(name, limits.name, { lines: false }).replace(/^@+/, "").trim() || fallback;

// Reads what would be added. Nothing is saved, and a local program is not started.
export async function previewAgent(source, { a2a = createA2aClient(), mcp = createMcpClient(), home = homedir(), timeoutMs = 10_000 } = {}) {
  if (typeof source?.folder === "string") {
    const { root, manifest, icon, files } = loadFolder(source.folder, { home });
    const view = { kind: "mcp", local: true, name: manifest.name, description: manifest.description, icon, skills: [],
      permissions: manifest.permissions, command: manifest.command, where: root, notice: folderNotice };
    return { ...view, digest: digestOf({ ...view, files: files.map(({ path, sha256, mode }) => [path, sha256, mode]) }),
      source: { folder: root }, files };
  }
  const url = agentUrl(source?.url);
  const { token } = source;
  if (token !== undefined && !validToken(token)) throw new AgentError("That access token has characters that cannot be sent.", "agent_auth");
  const signal = AbortSignal.timeout(timeoutMs);
  let found;
  try {
    const card = await a2a.card(url.href, { token, signal });
    if (card) {
      found = { kind: "a2a", name: cleanName(card.name, url.hostname), description: cleanText(card.description, limits.description, { lines: false }),
        skills: cleanSkills(card.skills), endpoint: card.endpoint, ...(card.tenant ? { tenant: card.tenant } : {}) };
    } else {
      const tools = await mcp.listTools({ url: url.href, token }, { signal });
      if (!tools.length) throw new AgentError("That server offers no tools.", "agent_protocol");
      const name = cleanName(url.hostname, "Agent");
      found = { kind: "mcp", name: url.port ? `${name} ${url.port}` : name, description: `Tools from ${url.host}`, skills: cleanSkills(tools), endpoint: url.href };
    }
  } catch (error) {
    if (signal.aborted) throw new AgentError("The agent did not answer within 10 seconds.", "agent_timeout");
    if (error.code === "agent_protocol") throw new AgentError(`No agent was found at that link. ${error.message}`, "agent_protocol");
    throw error;
  }
  const view = { ...found, local: false, icon: null, where: new URL(found.endpoint).origin, notice: urlNotice,
    permissions: { network: [new URL(found.endpoint).host], folders: [], sendsOutside: true } };
  return { ...view, digest: digestOf({ ...view, link: url.href }), source: { url: url.href, ...(token ? { token } : {}) } };
}

export function publicPreview({ source, files, endpoint, tenant, skills, ...view }) {
  return { ...view, skills: skills.map(({ id, name, description }) => ({ id, name, description })) };
}

// The environment of a local agent is made from nothing: no variable of this process reaches it.
function localTarget(command, directory) {
  return { command, cwd: directory, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: directory, LANG: "en_US.UTF-8" } };
}

export function createAgentRegistry({ store, secrets, dataDir, a2a = createA2aClient(), mcp = createMcpClient(), hosted, kill, audit, home = homedir(), killPollMs = 50 }) {
  const running = new Map();
  const records = () => store.setting("agents", []);
  const save = next => store.saveSetting("agents", next);
  const find = id => records().find(record => record.id === id) ?? null;
  const directory = id => {
    if (!dataDir || !idPattern.test(id)) throw new AgentError("Local agents are unavailable.", "agent_missing");
    return join(dataDir, "agents", id);
  };
  const view = ({ id, name, description, icon, kind, local, enabled, where, skills, hostedOAuth }, { phone = false } = {}) => ({ id, name, description, icon, kind, local, enabled,
    ...(hostedOAuth ? { auth: "hosted-oauth" } : {}),
    ...(phone && local ? { where: "On your Mac" } : { where }), skills: skills.map(({ id, name, description }) => ({ id, name, description })) });

  const hostedOptions = record => ({ connectorId: record.hostedOAuth.connectorId, ownerBinding: record.id, subject: record.hostedOAuth.subject });
  const hostedCurrent = record => {
    const current = find(record.id);
    return current?.enabled === true && current.digest === record.digest && current.hostedOAuth?.id === record.hostedOAuth.id &&
      hosted?.get(record.hostedOAuth.connectorId)?.digest === record.hostedOAuth.digest && !kill?.state();
  };
  const hostedError = error => error instanceof OAuthError ? new AgentError(error.message, "agent_auth") : error;

  async function hostedStatus() {
    return Promise.all((hosted?.connectors() ?? []).map(async connector => {
      const saved = records().find(record => record.hostedOAuth?.connectorId === connector.connectorId);
      if (!saved) return connector;
      if (saved.hostedOAuth.digest !== connector.digest) return { ...connector, agentId: saved.id, status: "configuration-changed" };
      const health = await hosted.status(saved.hostedOAuth.id, hostedOptions(saved));
      return { ...connector, ...health, agentId: saved.id, ...(saved.enabled ? {} : { status: "disabled" }) };
    }));
  }

  async function startHosted({ connectorId, digest, ownerCurrent }) {
    const entry = hosted?.get(connectorId);
    if (!entry || entry.digest !== digest) throw new AgentError("Review the current connector setup before signing in.", "agent_changed");
    const available = () => {
      if (records().some(record => record.hostedOAuth?.connectorId === connectorId || record.name.toLowerCase() === entry.name.toLowerCase())) {
        throw new AgentError("Remove the existing connector or agent with this name before linking again.", "agent_duplicate");
      }
      if (records().length >= limits.agents) throw new AgentError("Remove an agent before adding another.", "agent_limit");
    };
    available();
    const id = randomUUID();
    return hosted.begin({ connectorId, digest, ownerBinding: id, ownerCurrent: () => ownerCurrent?.() === true && !kill?.state(),
      async onComplete(connection, options) {
        if (connection.resource !== entry.resource || connection.subject !== entry.subject || connection.connectorId !== connectorId) {
          throw new AgentError("The connector did not verify the reviewed account.", "agent_auth");
        }
        const token = await hosted.token(connection.id, options);
        const tools = cleanSkills(await mcp.listTools({ url: entry.resource, token, authorizationResource: entry.resource,
          authorize: options.authorize }, { signal: AbortSignal.timeout(10_000) }));
        const skills = entry.tools.map(tool => tools.find(item => item.id === tool));
        if (skills.some(skill => !skill)) throw new AgentError("The connector did not list all of the reviewed tools.", "agent_protocol");
        if (!options.authorize()) throw new AgentError("The connector sign-in was cancelled.", "agent_auth");
        available();
        const hostedOAuth = { id: connection.id, connectorId, subject: entry.subject, digest: entry.digest };
        const url = new URL(entry.resource);
        const record = { id, name: entry.name, description: `Tools from ${url.host}`, icon: null, kind: "mcp", local: false,
          where: url.origin, endpoint: entry.resource, skills, permissions: { network: [url.host], folders: [], sendsOutside: true },
          digest: digestOf({ id, hostedOAuth, skills }), hostedOAuth, enabled: true, addedAt: Date.now() };
        audit?.append({ actor: "owner", action: "agent_added", detail: { agentId: id, kind: record.kind, local: false } });
        save([...records(), record]);
      },
    });
  }

  // Aborted when the agent is removed or turned off, so work already under way stops with it.
  function signal(id) {
    let control = running.get(id);
    if (!control) running.set(id, control = new AbortController());
    return control.signal;
  }
  function stop(id, message) {
    running.get(id)?.abort(new AgentError(message, "agent_stopped"));
    running.delete(id);
  }

  async function listLocal(target) {
    const control = new AbortController();
    const check = () => { if (kill?.state()) control.abort(new AgentError("Work is stopped. Press Resume work on the Mac, then add the agent.", "kill_switch")); };
    check();
    const watch = setInterval(check, killPollMs);
    const limit = setTimeout(() => control.abort(new AgentError("The agent's program did not list its tools within 10 seconds.", "agent_timeout")), 10_000);
    try {
      control.signal.throwIfAborted();
      return await mcp.listTools(target, { signal: control.signal });
    } finally {
      clearInterval(watch);
      clearTimeout(limit);
    }
  }

  // `commit` lets a phone request recheck its pairing in the same transaction that saves the agent.
  async function add(preview, { approvedBy, commit = work => work() } = {}) {
    if (approvedBy !== "owner") throw new AgentError("Only you can add an agent.", "agent_not_approved");
    const taken = () => records().some(item => item.name.toLowerCase() === preview.name.toLowerCase());
    const duplicate = () => new AgentError(`You already have an agent called ${preview.name}. Remove it first.`, "agent_duplicate");
    if (taken()) throw duplicate();
    if (records().length >= limits.agents) throw new AgentError("Remove an agent before adding another.", "agent_limit");
    const id = randomUUID();
    const record = { id, name: preview.name, description: preview.description, icon: preview.icon, kind: preview.kind, local: preview.local,
      where: preview.where, skills: preview.skills, permissions: preview.permissions, digest: preview.digest, enabled: true, addedAt: Date.now() };
    try {
      if (preview.local) {
        const target = directory(id);
        mkdirSync(target, { recursive: true, mode: 0o700 });
        for (const file of preview.files) {
          mkdirSync(dirname(join(target, file.path)), { recursive: true, mode: 0o700 });
          writeFileSync(join(target, file.path), file.bytes, { mode: file.mode, flag: "wx" });
        }
        record.command = preview.command;
        record.skills = cleanSkills(await listLocal(localTarget(preview.command, target)));
        if (!record.skills.length) throw new AgentError("The agent's program offers no tools.", "agent_protocol");
      } else {
        record.endpoint = preview.endpoint;
        if (preview.tenant) record.tenant = preview.tenant;
        if (preview.source.token) {
          await secrets.set(`agent-${id}`, preview.source.token);
          record.hasToken = true;
        }
      }
      commit(() => {
        // Another add may have finished while this one waited.
        if (taken()) throw duplicate();
        save([...records(), record]);
      });
    } catch (error) {
      if (preview.local) rmSync(directory(id), { recursive: true, force: true });
      if (record.hasToken) await secrets.remove(`agent-${id}`);
      throw error;
    }
    audit?.append({ actor: "owner", action: "agent_added", detail: { agentId: id, kind: record.kind, local: record.local } });
    return view(record);
  }

  return {
    list: options => records().map(record => view(record, options)),
    hostedStatus,
    startHosted,
    enabled: () => records().filter(record => record.enabled),
    get: find,
    signal,
    add,
    preview: source => previewAgent(source, { a2a, mcp, home }),
    // Adding is bound to what was shown: the agent is read again and anything different is refused.
    async confirm(source, digest, options) {
      const preview = await previewAgent(source, { a2a, mcp, home });
      if (preview.digest !== digest) throw new AgentError("The agent changed since this preview. Preview it again.", "agent_changed");
      return add(preview, { ...options, approvedBy: "owner" });
    },
    async remove(id) {
      const record = find(id);
      if (!record) return false;
      // Stopped and unusable first, so a Keychain refusal leaves a harmless entry that can be removed again.
      save(records().map(item => item.id === id ? { ...item, enabled: false } : item));
      stop(id, "The agent was removed.");
      if (record.hasToken) await secrets.remove(`agent-${id}`);
      if (record.hostedOAuth && idPattern.test(record.hostedOAuth.id)) {
        if (!hosted) await secrets.remove(`mcp-oauth-${record.hostedOAuth.id}`);
        else {
          try { await hosted.forget(record.hostedOAuth.id, hostedOptions(record)); }
          catch (error) { if (error.code !== "oauth_reconnect") throw hostedError(error); }
        }
      }
      if (record.local) rmSync(directory(id), { recursive: true, force: true });
      save(records().filter(item => item.id !== id));
      audit?.append({ actor: "owner", action: "agent_removed", detail: { agentId: id } });
      return true;
    },
    setEnabled(id, on) {
      if (!find(id)) return false;
      save(records().map(item => item.id === id ? { ...item, enabled: on === true } : item));
      if (on !== true) stop(id, "The agent was turned off.");
      audit?.append({ actor: "owner", action: on === true ? "agent_enabled" : "agent_disabled", detail: { agentId: id } });
      return true;
    },
    // Where a step is sent. The token is read at the moment of use.
    async target(record, { authorize } = {}) {
      if (record.local) return localTarget(record.command, directory(record.id));
      if (record.hostedOAuth) {
        const allowed = () => hostedCurrent(record) && authorize?.() === true;
        if (!allowed()) throw new AgentError("Review this connector on your Mac before running its tools.", "agent_auth");
        try {
          const { resource } = hosted.get(record.hostedOAuth.connectorId);
          if (record.endpoint !== resource) throw new AgentError("The connector address changed. Link it again on your Mac.", "agent_auth");
          const token = await hosted.token(record.hostedOAuth.id, { ...hostedOptions(record), authorize: allowed });
          if (!allowed()) throw new AgentError("The connector authorization changed or was cancelled.", "agent_auth");
          return { url: resource, token, authorizationResource: resource, authorize: allowed };
        } catch (error) { throw hostedError(error); }
      }
      let token;
      if (record.hasToken) {
        token = await secrets.get(`agent-${record.id}`);
        if (!token) throw new AgentError("The agent's access token is missing from the Keychain. Remove the agent and add it again.", "agent_auth");
      }
      return record.kind === "a2a" ? { endpoint: record.endpoint, tenant: record.tenant, token } : { url: record.endpoint, token };
    },
  };
}
