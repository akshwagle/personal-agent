// Wires the "Ask your Mac from anywhere" panel to relay.js. Everything the phone keeps for this is the pairing link and two counters.
import { connectLink, joinFromCode } from "/relay.js";
import { noticeFor, speakNotice } from "/completion-notice.js";

const $ = id => document.getElementById(id);
const linkKey = "personal-agent-relay-link";
const stateKey = "personal-agent-relay-state";
const labels = { completed: "Done", needs_mac: "Waiting for you on the Mac", expired: "Not run: it waited too long", failed: "Could not run",
  blocked: "Stopped", pending: "Still working on the Mac", unconfirmed: "Check whether it ran", cancelled: "Cancelled", revoked: "Access revoked" };

const read = (key, fallback) => { try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; } };
const write = (key, value) => { try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } };

let phone = null;
let timer = null;
const pending = new Map();

const counters = (() => {
  let values = read(stateKey, {});
  return { get: name => values[name], set(name, value) { values = { ...values, [name]: value }; write(stateKey, values); }, reset() { values = {}; write(stateKey, null); } };
})();

function fail(message) { const el = $("relay-error"); el.textContent = message; el.hidden = !message; }

function add(id, text, status) {
  const item = document.createElement("li");
  item.id = "relay-" + id;
  item.className = "hint";
  const ask = document.createElement("strong"); ask.textContent = text.length > 80 ? text.slice(0, 77) + "…" : text;
  const state = document.createElement("span"); state.className = "relay-state"; state.textContent = " · " + status;
  const answer = document.createElement("p"); answer.className = "body-text"; answer.hidden = true;
  item.append(ask, state, answer);
  $("relay-results").prepend(item);
}

function settle(reply) {
  const item = $("relay-" + reply.id);
  if (!item || !pending.has(reply.id)) return;
  pending.delete(reply.id);
  item.querySelector(".relay-state").textContent = " · " + (labels[reply.state] ?? "Check on your Mac");
  const answer = item.querySelector("p");
  answer.textContent = reply.text ?? "";
  answer.hidden = !reply.text;
  speakNotice(noticeFor({ origin: "phone", task: { state: reply.state, ranOn: "mac", result: { text: reply.text } } }));
}

async function poll() {
  if (!phone || !pending.size) { timer = null; return; }
  try { (await phone.replies()).forEach(settle); fail(""); }
  catch { fail("Could not reach the relay. Your commands are kept and will be checked again."); }
  timer = pending.size ? setTimeout(poll, 5000) : null;
}

async function show() {
  const link = read(linkKey, null);
  phone = link ? await connectLink(link, { store: counters }).catch(() => null) : null;
  $("relay-pair").hidden = !!phone;
  $("relay-send").hidden = !phone;
  if (link && !phone) fail("This pairing is damaged. Remove it and pair again.");
}

$("relay-pair").addEventListener("submit", async event => {
  event.preventDefault();
  fail("");
  try {
    const link = await joinFromCode($("relay-code").value);
    if (!write(linkKey, link)) throw new Error("This browser cannot keep the pairing. Allow site storage and try again.");
    counters.reset();
    $("relay-code").value = "";
    await show();
  } catch (error) { fail(error?.message ?? "Pairing did not work. Show a new code on the Mac."); }
});

$("relay-send").addEventListener("submit", async event => {
  event.preventDefault();
  fail("");
  const text = $("relay-text").value.trim();
  if (!phone || !text) return;
  const id = crypto.randomUUID();
  try {
    await phone.send(id, text);
    pending.set(id, text);
    add(id, text, "Sent. Waiting for the Mac");
    $("relay-text").value = "";
    timer ??= setTimeout(poll, 2000);
  } catch (error) { fail(error?.message ?? "The command was not sent."); }
});

const confirming = on => {
  $("relay-remove").hidden = on; $("relay-remove-confirm").hidden = !on; $("relay-remove-cancel").hidden = !on;
};
$("relay-remove").addEventListener("click", () => confirming(true));
$("relay-remove-cancel").addEventListener("click", () => confirming(false));
$("relay-remove-confirm").addEventListener("click", async () => {
  write(linkKey, null); counters.reset(); pending.clear(); $("relay-results").replaceChildren(); confirming(false); await show();
});
document.addEventListener("visibilitychange", () => { if (!document.hidden && pending.size && !timer) poll(); });

show();
