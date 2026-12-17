// Repairs what a microphone mangles and turns a missing detail into one short question. Pure: no network, no model.
// A repair is reported in `changes` with the original words so the confirm card can show it; nothing is repaired silently
// when it touches text that will be sent (the caller decides, using `changes`).

const commandWords = ["gmail", "email", "mail", "slack", "github", "drive", "calendar", "invoice", "reminder", "schedule", "folder", "desktop",
  "document", "message", "contacts", "unread", "inbox", "meeting", "balance"];
const commonWords = new Set(["the", "that", "this", "hello", "with", "from", "what", "when", "show", "check", "send", "open", "late", "tomorrow", "today",
  "message", "email", "read", "find", "give", "tell", "call", "issues", "summary", "about", "want", "need", "please", "again", "later", "after",
  "before", "week", "next", "last", "home", "work", "time", "text", "note", "file", "files", "list", "name", "make", "take", "have", "will"]);

const kindLabels = { "gmail-send": "email it with Gmail", "slack-dm": "message it on Slack", "slack-post": "post it on Slack", "app-read": "look it up",
  chat: "ask a question", "calendar-create": "add it to your calendar", "calendar-read": "check your calendar", "folder-read": "look in a folder" };

function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const saved = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = saved;
    }
  }
  return row[b.length];
}

const split = word => { const [, core = "", tail = ""] = /^(.*?)([.,!?;:]*)$/.exec(word); return [core, tail]; };

export function repairTranscript(text, { apps = [], contacts = [] } = {}) {
  const names = [...apps, ...contacts];
  const canonical = new Map(names.map(name => [name.toLowerCase(), name]));
  const known = new Set([...canonical.keys(), ...commandWords]);
  const changes = [];
  const words = String(text ?? "").trim().split(/\s+/).filter(Boolean);
  const out = [];
  for (let index = 0; index < words.length; index += 1) {
    const [core, tail] = split(words[index]);
    const next = words[index + 1];
    if (next !== undefined) {
      const [nextCore, nextTail] = split(next);
      const joined = (core + nextCore).toLowerCase();
      if (known.has(joined) && !known.has(core.toLowerCase())) {
        const to = canonical.get(joined) ?? joined;
        changes.push({ from: `${core} ${nextCore}`, to });
        out.push(to + nextTail);
        index += 1;
        continue;
      }
    }
    const lower = core.toLowerCase();
    if (core.length >= 4 && !known.has(lower) && !commonWords.has(lower)) {
      const limit = core.length >= 8 ? 2 : 1;
      let best = null;
      for (const name of names) {
        if (name[0].toLowerCase() !== lower[0]) continue;
        const gap = distance(lower, name.toLowerCase());
        if (gap <= limit && (!best || gap < best.gap)) best = { name, gap };
      }
      if (best) {
        changes.push({ from: core, to: best.name });
        out.push(best.name + tail);
        continue;
      }
    }
    out.push(words[index]);
  }
  return { text: out.join(" "), changes };
}

// candidates: [{ kind, score }]. A clear winner is returned; a near tie asks one question naming the top two.
export function resolveAmbiguity(candidates) {
  const ranked = [...candidates].sort((a, b) => b.score - a.score);
  if (!ranked.length) return { ask: "What would you like me to do?" };
  if (ranked.length === 1 || ranked[0].score - ranked[1].score >= 0.1) return { kind: ranked[0].kind };
  const label = kind => kindLabels[kind] ?? kind;
  return { ask: `Did you mean ${label(ranked[0].kind)} (${ranked[0].kind.split("-")[0]}), or ${label(ranked[1].kind)} (${ranked[1].kind.split("-")[0]})?` };
}

const questions = [["channel", "Which channel?"], ["to", "Who should it go to?"], ["threadLink", "Which thread?"],
  ["text", "What should it say?"], ["body", "What should it say?"], ["prompt", "What should it say?"],
  ["start", "When should it be?"], ["at", "When should it be?"], ["title", "What should it be called?"], ["name", "What should it be called?"],
  ["query", "What should I look for?"], ["service", "Which app?"]];

export function missingQuestion(kind, missing = []) {
  for (const [field, question] of questions) if (missing.includes(field)) return question;
  return null;
}
