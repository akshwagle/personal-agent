// "Hey Baby" on the Mac with the app closed. The background listener (native/Listener) holds its own token,
// kept in the Keychain entry "voice-listener", which opens only the routes below: send what was heard, review it,
// approve a safe local task, and read the tasks it made. It never reaches an owner route or a provider action.
import { resolveProject } from "./project-resolver.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { validateOperation, verifyContent } from "./workspace.js";
import { buildReadBody } from "./read-request.js";

export const listenerSecretName = "voice-listener";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const direction = /[‪-‮⁦-⁩]/;
const approvalWindow = 15 * 60_000;
const kept = 50;
const wakePhrase = /^\s*(?:hey|hay|hi|ok|okay)[\s,]+(?:baby|babe|bebi)\b[\s,.:!-]*/i;

// Keeps letters, marks and digits in every script, so two different Hindi commands never share a key.
const normalize = text => String(text ?? "").normalize("NFKC").replace(wakePhrase, "").toLowerCase()
  .replace(/[^\p{L}\p{M}\p{N}@#.:\s]/gu, "").replace(/\s+/g, " ").replace(/[\s.:]+$/, "").trim();

/**
 * One spoken command heard by both the phone and the Mac runs once: the other device's copy within the window is
 * refused. A device repeating itself is always a new command, and each accepted command absorbs only one copy.
 */
export function createVoiceDeduper({ windowMs = 5000, now = Date.now, memory } = {}) {
  // The phone keeps a command until the Mac answers, and after a week it only asks the owner (staleMs in
  // VoiceEngine.kt). What was heard is kept that long, across restarts, as a hash rather than the words.
  const keepMs = 7 * 86_400_000;
  const heard = memory?.load() ?? [];
  return {
    accept({ text, heardAt, device }) {
      const time = now();
      const at = Number.isFinite(heardAt) ? heardAt : time;
      const words = normalize(text);
      while (heard.length && (time - heard[0].seen > keepMs || heard.length > 2000)) heard.shift();
      if (!words) return true;
      const key = digestOf(words).toString("hex");
      // The same hearing asked again, after a lost answer, gets the same answer.
      const same = heard.find(item => item.device === device && item.key === key && item.at === at);
      if (same) return same.accepted;
      const other = heard.find(item => item.accepted && !item.matched && item.device !== device && item.key === key && Math.abs(item.at - at) <= windowMs);
      if (other) other.matched = true;
      heard.push({ key, device, at, seen: time, accepted: !other, matched: false });
      memory?.save(heard);
      return !other;
    },
  };
}

export const loopbackAddress = address => address === "::1" || /^(?:::ffff:)?127\.\d+\.\d+\.\d+$/.test(address ?? "");

// A browser always adds one of these to a cross-origin or scripted request; the listener sends none of them.
const fromElsewhere = headers => Object.keys(headers).some(name =>
  name === "origin" || name === "referer" || name === "forwarded" || name.startsWith("sec-") || name.startsWith("x-forwarded"));

const digestOf = value => createHash("sha256").update(value).digest();
const cut = text => text.length <= 120 ? text : text.slice(0, 120) + "…";
const external = new Set(["slack-post", "slack-reply", "slack-dm", "gmail-send", "calendar-create", "drive-folder", "drive-text-upload"]);

// The same choices as the phone's VoicePlan.kt, for what can run on this Mac with no choice left to make.
async function plan(text, intent, businessAllowed, reads = {}) {
  const fields = intent.fields ?? {};
  const review = (title, why) => ({ kind: "review-only", title, text: why });
  if (external.has(intent.kind)) return { kind: "external", title: cut(intent.summary ?? "Review before sending"), text: "Review it in Personal Agent." };
  if (intent.missing?.length) return review("Finish this in Personal Agent", "Add the missing details in Personal Agent.");
  const auto = intent.safe === true;
  // A spoken project name selects that project's saved context. Two matches select nothing; the words go through unchanged.
  const projectFor = words => {
    const found = resolveProject({ words, projects: reads.projects?.() ?? [] });
    return found.status === "one" ? { projectProfileId: found.project.id } : {};
  };
  const chat = (prompt, runsAlone) => ({ kind: "local-safe", auto: runsAlone && businessAllowed(), title: "Ask your agent", text: cut(prompt),
    body: { prompt: prompt.trim().slice(0, 3000), mode: "chat", runner: "business", allowExternal: true, ...projectFor(text) } });
  if (intent.kind === "chat" || intent.kind === "unknown") return chat(typeof fields.prompt === "string" && fields.prompt.trim() ? fields.prompt : text, auto);
  if (intent.kind === "research") return chat(text, false);
  // A chat cannot read Calendar, Gmail or any linked app. These need the owner's read approval, so the app opens the same card the typed box shows.
  if (intent.kind === "calendar-read") return review("Approve reading your calendar", "Approve this calendar read in Personal Agent.");
  if (intent.kind === "app-read" && fields.service === "slack") return review("Finish this in Personal Agent", "Choose the Slack channel in Personal Agent.");
  // Only the current linked account for this source may use its standing read.
  if (intent.kind === "app-read") {
    const body = buildReadBody({ service: fields.service, query: fields.query, prompt: text, rows: reads.rows?.() ?? [] });
    const standingRead = body && reads.grant?.(fields.service, { bindingId: body.connection.bindingId });
    if (standingRead) return { kind: "local-safe", auto: true, title: "Read " + fields.service, text: cut(text), body, standingRead };
    return review("Approve reading " + (fields.service ?? "your app"), "Approve this read in Personal Agent.");
  }
  // Preview only the selection. The worker reads the actual source once it checks the standing grant.
  if (intent.kind === "folder-read") {
    const standingRead = reads.grant?.("files");
    const body = standingRead ? reads.folderBody?.(fields, text) : null;
    if (body) return { kind: "local-safe", auto: true, title: "Look in your files", text: cut(text), body, standingRead };
    return review("Allow reading your files", "Allow this folder under Reads without asking in Personal Agent.");
  }
  if (intent.kind === "gcp-read") {
    const body = reads.configured?.("gcp") ? reads.gcpBody?.(fields, text) : null;
    if (body) return { kind: "local-safe", auto: true, title: "Look in Google Cloud", text: cut(text), body };
    return review("Allow reading Google Cloud", "Allow Google Cloud under Reads without asking, and sign in with gcloud, in Personal Agent.");
  }
  if (intent.kind === "reminder") return review("Check this reminder", "On this Mac, reminders are saved as a calendar event.");
  if (intent.kind === "file") {
    const path = String(fields.name ?? "").trim();
    const check = ["text", "json", "javascript"].includes(fields.check) ? fields.check
      : /\.json$/i.test(path) ? "json" : /\.[cm]?js$/i.test(path) ? "javascript" : "text";
    const operation = validateOperation({ path, content: String(fields.content ?? ""), check });
    try {
      if (!operation) throw new Error("invalid");
      await verifyContent(operation);
    } catch { return review("Finish this in Personal Agent", "Check the file name and contents."); }
    return { kind: "local-safe", auto, title: `Create the file ${operation.path}`, text: operation.path,
      body: { prompt: text, mode: "workspace", runner: "local", operation, grant: true } };
  }
  return review("Finish this in Personal Agent", "Finish this one in Personal Agent.");
}

export function createVoiceRoute({ store, understand, secrets, prepare, paused = () => false, businessAllowed = () => true, reads = {}, now = Date.now }) {
  const commands = new Map(); // utteranceId -> what was heard and its review. Nothing here outlives the worker.
  const tasks = new Set();
  let secret = null;
  let readAt = -Infinity;
  let polledAt = -Infinity;
  let reading;
  let review = null;

  // The Keychain is read at most every 5 s: again when a request does not match (a new install), and each minute
  // otherwise, so a removed listener's token stops working.
  async function authorized(header) {
    const sent = /^Bearer ([a-f0-9]{64})$/.exec(header ?? "")?.[1];
    if (!sent) return false;
    const matches = () => !!secret && timingSafeEqual(digestOf(sent), digestOf(secret));
    const age = now() - readAt;
    if (matches() && age < 60_000) return true;
    if (age >= 5000) {
      readAt = now();
      reading = secrets.get(listenerSecretName).then(value => { secret = value; });
    }
    await reading;
    return matches();
  }

  const enabled = () => store.setting("macListener", {})?.enabled !== false;
  const listening = () => enabled() && !paused();
  const unavailable = [409, { error: "The Mac listener is paused or turned off." }];
  const listener = {
    view: () => ({ enabled: enabled(), active: now() - polledAt < 60_000 }),
    save(value) {
      store.saveSetting("macListener", { enabled: value === true });
      return listener.view();
    },
  };

  function remember(id, value) {
    commands.delete(id);
    commands.set(id, value);
    if (commands.size > kept) commands.delete(commands.keys().next().value);
  }

  async function answer(method, path, body) {
    if (method === "GET" && path === "/api/voice/status") {
      polledAt = now();
      return [200, { listen: listening() }];
    }
    const task = /^\/api\/voice\/tasks\/([a-f0-9-]{36})$/.exec(path);
    if (method === "GET" && task) {
      const found = tasks.has(task[1]) && store.detail(task[1]);
      if (!found) return [404, { error: "That task was not made by voice." }];
      const line = String(found.result?.text ?? "").split("\n").map(value => value.trim()).find(Boolean);
      return [200, { state: found.state, text: line?.slice(0, 200) ?? null, needsOk: !!found.providerApproval }];
    }
    if (!listening()) return unavailable;
    if (path === "/api/voice/command") {
      const { utteranceId, text, heardAt, device } = body;
      if (Object.keys(body).length !== 4 || !uuid.test(utteranceId ?? "") || !Number.isFinite(heardAt) || !["mac", "phone"].includes(device)) {
        return [400, { error: "Send the utterance, its text, when it was heard and the device." }];
      }
      const result = await understand({ text, source: "voice", utteranceId, heardAt, saidAt: heardAt }, device);
      if (!listening()) return unavailable;
      if (result.error) return [400, { error: result.error }];
      if (!result.duplicateOf && !commands.get(utteranceId)?.taskId) remember(utteranceId, { text, intent: result.intent });
      return [200, result];
    }
    const command = commands.get(body.utteranceId);
    const gone = [409, { error: "Say the command again." }];
    if (!command) return gone;
    if (path === "/api/voice/review") {
      // A command that already has a task opens it. It is never offered to run a second time.
      review = { value: command.taskId ? { taskId: command.taskId } : { text: command.text, intent: command.intent }, at: now() };
      return [200, { waiting: true }];
    }
    if (path === "/api/voice/preview") {
      if (command.taskId) return [200, { taskId: command.taskId }];
      delete command.review;
      const planned = await plan(command.text, command.intent, businessAllowed, reads);
      if (!listening()) return unavailable;
      if (commands.get(body.utteranceId) !== command) return gone;
      const { kind, title, text, auto = false } = planned;
      // Text that does not fit, or that could reorder what is read, is only approved on the card in the app.
      const readable = title.length <= 160 && !direction.test(title + text);
      if (kind !== "local-safe" || !readable) {
        return [200, { kind: kind === "local-safe" ? "review-only" : kind, auto: false, title: title.slice(0, 160), text }];
      }
      const sourceRead = planned.body.mode === "source-read" || planned.body.mode === "connection";
      const cannotRead = [200, { kind: "review-only", auto: false, title, text: "Review the currently allowed source in Personal Agent." }];
      let entry;
      try {
        entry = await prepare(planned.body, planned.standingRead);
      } catch (error) {
        if (!listening()) return unavailable;
        if (sourceRead && [400, 403, 409].includes(error.status)) return cannotRead;
        throw error;
      }
      if (!listening()) return unavailable;
      if (commands.get(body.utteranceId) !== command) return gone;
      const standingRead = entry.input?.standingRead;
      if (sourceRead && (!standingRead || reads.current?.(standingRead) !== true ||
          (planned.standingRead && standingRead.generation !== planned.standingRead.generation))) return cannotRead;
      const digest = digestOf(JSON.stringify([body.utteranceId, entry])).toString("hex");
      command.review = { entry, digest, expires: now() + approvalWindow };
      // A plain chat turn is a conversation: the answer is spoken on the device that asked, and the thread stays open for the next turn.
      const talk = planned.body.mode === "chat" ? { speak: true, keepOpen: true } : {};
      return [200, { kind, auto, title, text, digest, ...talk }];
    }
    // Approve: only the exact review made above, which is only ever a safe local task.
    if (!command.review || body.digest !== command.review.digest) return gone;
    if (command.taskId) return [200, { taskId: command.taskId }];
    if (command.review.expires <= now()) return gone;
    const standingRead = command.review.entry.input?.standingRead;
    if (standingRead && reads.current?.(standingRead) !== true) return gone;
    const queued = store.enqueue({ ...command.review.entry, key: `voice:${body.utteranceId}` });
    if (!queued) return gone;
    command.taskId = queued.taskId;
    tasks.add(queued.taskId);
    return [200, { taskId: queued.taskId }];
  }

  const posts = new Set(["/api/voice/command", "/api/voice/preview", "/api/voice/approve", "/api/voice/review"]);
  return {
    listener,
    /** True for the listener's own routes. Every other path keeps the dashboard's own rules. */
    owns: path => posts.has(path) || path === "/api/voice/status" || path.startsWith("/api/voice/tasks/"),
    async handle(request, path, readBody) {
      if (!loopbackAddress(request.socket.remoteAddress) || fromElsewhere(request.headers)) return [403, { error: "Use the listener on this Mac." }];
      if (!await authorized(request.headers.authorization)) return [401, { error: "Invalid listener token." }];
      if (request.method !== (posts.has(path) ? "POST" : "GET")) return [405, { error: "Not supported." }];
      if (posts.has(path) && !listening()) return unavailable;
      return answer(request.method, path, posts.has(path) ? await readBody(request, 16_384) : {});
    },
    /** What the listener asked the owner to review, once: an existing task, or a command for the card, never run by itself. */
    takeReview() {
      const item = review;
      review = null;
      return item && now() - item.at < approvalWindow ? item.value : null;
    },
  };
}
