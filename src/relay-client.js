// The laptop's side of "command it from anywhere". It polls the relay mailbox for sealed commands from the paired phone,
// opens them, hands each one to `handleCommand`, and posts a sealed reply. The relay only ever sees ciphertext.
// While the stop switch is on, messages are left in the mailbox and nothing runs, so queued commands survive sleep and stops.
import { createHash } from "node:crypto";
import { open, seal } from "./e2e.js";

export class RelayLinkError extends Error {
  constructor(code, message) { super(message); this.name = "RelayLinkError"; this.code = code; }
}

const digest = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const counterIsValid = value => Number.isSafeInteger(value) && value >= 0;
const sequenceIsValid = value => Number.isSafeInteger(value) && value > 0;
const relayMessageLimit = 65_536;
const unknownResult = { state: "unconfirmed", text: "Check the Mac for this request. It may have started before the connection was lost." };
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 256;
const validCommand = command => command?.type === "command" && validId(command.id) && typeof command.text === "string" && command.text.length <= 3000;
// A `connections` message carries only connection records (no secrets: the broker rejects any record with an extra field).
const validConnections = message => message?.type === "connections" && validId(message.id) && Array.isArray(message.records) && message.records.length <= 100;
const validMessage = message => validCommand(message) || validConnections(message);

// The state adapter durably replaces one record per exact pair. A handler may opt into retrying an interrupted invocation
// only if it recovers or enqueues the same durable task by the supplied requestKey.
export function createRelayLink({ relayUrl, pairId, token, key, fetchFn = fetch, handleCommand, handleConnections = null, state, kill, audit,
  isCurrent = () => true, retryHandling = false, now = Date.now, maxAgeMs = 24 * 3_600_000, requestTimeoutMs = 10_000 }) {
  const base = `${relayUrl}/v1/m/${pairId}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const binding = digest([base, token, key.toString("base64url")]);
  const stateKey = `mailbox:v2:${binding}`;
  const lifetime = new AbortController();
  const pairCurrent = () => !lifetime.signal.aborted && isCurrent() === true;
  const authorize = () => pairCurrent() && !kill?.state();
  let inFlight;

  function load() {
    const saved = state.get(stateKey);
    if (saved) return saved;
    const legacyCounter = state.get("sendCounter");
    // An installed phone still rejects a reply below its former outbound counter. The unscoped receive
    // cursor and command IDs cannot safely identify this inbox, so only the harmless outbound floor carries over.
    return { recvCounter: -1, sendCounter: counterIsValid(legacyCounter) ? legacyCounter : 0, seen: [], pending: null };
  }

  function save(record) {
    if (!pairCurrent()) return false;
    state.set(stateKey, record);
    return true;
  }

  async function call(method, path, body) {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(requestTimeoutMs)]);
    const response = await fetchFn(base + path, { method, headers, signal, redirect: "error", body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) throw new RelayLinkError(response.status === 401 ? "unauthorized" : "relay_error", `The relay answered ${response.status}.`);
    return response.json();
  }

  async function mailbox(direction) {
    const { messages } = await call("GET", `/${direction}?after=0`);
    if (!Array.isArray(messages) || messages.some((item, index) => !sequenceIsValid(item?.seq) || (index && item.seq <= messages[index - 1].seq))) {
      throw new RelayLinkError("relay_response", "The relay returned an invalid mailbox.");
    }
    return messages;
  }

  function note(action, detail) { try { audit?.append({ actor: "phone", action, detail }); } catch { /* best effort */ } }
  function unpack(message) {
    if (typeof message.sealed !== "string" || message.sealed.length > relayMessageLimit) return null;
    try { return { value: open(key, message.sealed, { pairId, direction: "to-laptop", counter: message.counter }) }; }
    catch { return null; }
  }

  async function resume(record, command) {
    let pending = record.pending;
    const commandKey = `relay-v2:${digest([binding, command.id])}`;
    if (!pending.response) {
      let outcome;
      let handled = false;
      if (pending.running && !retryHandling) outcome = unknownResult;
      else if (!pending.running && typeof command.sentAt === "number" && now() - command.sentAt > maxAgeMs) {
        outcome = { state: "expired", text: "This command waited too long, so it was not run. Send it again." };
      } else {
        const recovering = pending.running;
        const recoverOnly = recovering && typeof command.sentAt === "number" && now() - command.sentAt > maxAgeMs;
        if (!authorize()) return null;
        pending = { ...pending, running: true };
        record = { ...record, pending };
        if (!save(record)) return null;
        if (!recovering) note("relay_command", {});
        try { outcome = command.type === "connections"
          ? { state: "synced", text: "", records: (await handleConnections?.(command.records)) ?? [] }
          : await handleCommand({ id: command.id, text: command.text, ...(command.confirmed === true ? { confirmed: true } : {}), ...(command.answers && typeof command.answers === "object" ? { answers: command.answers } : {}), source: "phone-relay" }, { requestKey: commandKey, authorize, recoverOnly }); }
        catch (error) {
          if (retryHandling) throw new RelayLinkError("relay_handler_retry", "The laptop will retry this saved command.");
          outcome = { state: "failed", text: error?.code ? error.message : "The laptop could not run this command." };
        }
        if (outcome === null || !pairCurrent()) return null;
        handled = true;
      }
      const counter = record.sendCounter + 1;
      if (!counterIsValid(counter)) throw new RelayLinkError("relay_counter", "The relay reply counter is exhausted.");
      const payload = { type: "result", id: command.id, state: String(outcome?.state ?? "failed"), text: String(outcome?.text ?? "").slice(0, 4000), ...(Array.isArray(outcome?.records) ? { records: outcome.records.slice(0, 100) } : {}) };
      const response = { sealed: seal(key, payload, { pairId, direction: "to-phone", counter }), counter };
      pending = { ...pending, response, handled };
      record = { ...record, sendCounter: counter, pending };
      if (!save(record)) return null;
    }

    if (!authorize()) return null;
    // If a reply POST may already have been accepted, look for its exact ciphertext before retrying it.
    const received = pending.attempted && (await mailbox("to-phone")).some(item =>
      item.counter === pending.response.counter && item.sealed === pending.response.sealed);
    if (!authorize()) return null;
    if (!received) {
      record = { ...record, pending: { ...pending, attempted: true } };
      if (!save(record)) return null;
      const receipt = await call("POST", "/to-phone", pending.response);
      if (!sequenceIsValid(receipt?.seq)) throw new RelayLinkError("relay_response", "The relay returned an invalid reply receipt.");
    }
    const next = { ...record, recvCounter: pending.counter, seen: [...record.seen, commandKey].slice(-500), pending: null };
    return save(next) ? { record: next, handled: Number(pending.handled) } : null;
  }

  // Returns how many commands were handled. Safe to call on a timer and after waking.
  async function pollMailbox() {
    if (!authorize()) return 0;
    let record = load();
    let handled = 0;
    if (record.pending) {
      const command = unpack(record.pending)?.value;
      if (!validMessage(command)) throw new RelayLinkError("relay_state", "The saved relay command could not be opened.");
      const completed = await resume(record, command);
      if (!completed) return 0;
      record = completed.record;
      handled += completed.handled;
    }
    if (!authorize()) return handled;
    // Re-read the retained mailbox prefix on a retry. Sequence numbers belong to the relay process; only the
    // authenticated receive counter and a confirmed response survive locally as authority to discard a message.
    const messages = await mailbox("to-laptop");
    let safeThrough = 0;
    for (const message of messages) {
      if (!authorize()) break;
      const currentCounter = counterIsValid(message.counter) && message.counter > record.recvCounter;
      const decoded = currentCounter ? unpack(message) : null;
      const command = decoded?.value;
      const valid = validMessage(command);
      if (!decoded) note("relay_rejected", { reason: currentCounter ? "bad_seal" : "replay" });
      else if (!valid || record.seen.includes(`relay-v2:${digest([binding, command.id])}`)) {
        note("relay_rejected", { reason: valid ? "duplicate" : "bad_command" });
        record = { ...record, recvCounter: message.counter };
        if (!save(record)) break;
      } else {
        record = { ...record, pending: { counter: message.counter, sealed: message.sealed, running: false } };
        if (!save(record)) break;
        const completed = await resume(record, command);
        if (!completed) break;
        record = completed.record;
        handled += completed.handled;
      }
      safeThrough = message.seq;
    }
    if (safeThrough && authorize()) await call("DELETE", `/to-laptop?upto=${safeThrough}`);
    return handled;
  }

  return {
    poll() { return inFlight ??= pollMailbox().finally(() => { inFlight = null; }); },
    close() { lifetime.abort(); },
  };
}

// The phone-side counterpart used by tests and the web page: seal a command and read replies.
export function createPhoneEnd({ relayUrl, pairId, token, key, fetchFn = fetch, state }) {
  const base = `${relayUrl}/v1/m/${pairId}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const read = (name, fallback) => state.get(name) ?? fallback;
  return {
    async send(id, text) {
      const counter = read("sendCounter", 0) + 1;
      state.set("sendCounter", counter);
      const response = await fetchFn(`${base}/to-laptop`, { method: "POST", headers, body: JSON.stringify({ sealed: seal(key, { type: "command", id, text, sentAt: Date.now() }, { pairId, direction: "to-laptop", counter }), counter }) });
      if (!response.ok) throw new RelayLinkError("relay_error", `The relay answered ${response.status}.`);
    },
    async sendConnections(id, records) {
      const counter = read("sendCounter", 0) + 1;
      state.set("sendCounter", counter);
      const response = await fetchFn(`${base}/to-laptop`, { method: "POST", headers, body: JSON.stringify({ sealed: seal(key, { type: "connections", id, records, sentAt: Date.now() }, { pairId, direction: "to-laptop", counter }), counter }) });
      if (!response.ok) throw new RelayLinkError("relay_error", `The relay answered ${response.status}.`);
    },
    async replies() {
      const response = await fetchFn(`${base}/to-phone?after=0&afterCounter=${read("recvCounter", -1)}`, { headers });
      if (!response.ok) throw new RelayLinkError("relay_error", `The relay answered ${response.status}.`);
      const { messages } = await response.json();
      const out = [];
      for (const message of messages) {
        if (!counterIsValid(message.counter) || message.counter <= read("recvCounter", -1)) continue;
        try {
          out.push(open(key, message.sealed, { pairId, direction: "to-phone", counter: message.counter }));
          state.set("recvCounter", message.counter);
        } catch { /* Ignore anything that is not ours. */ }
      }
      return out;
    },
  };
}
