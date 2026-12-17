// The phone's saved copy of what its Mac last sent, and the commands waiting for the Mac to come back.
// Pure: the storage (localStorage or a test twin) is passed in. Every key starts with pa.<deviceId>., so each pairing
// has its own copy and unpairing can remove all of it.

export const queueablePaths = Object.freeze(["/api/commands/understand", "/api/commands/approve", "/api/commands/receipt", "/api/habits/respond"]);
const sectionName = /^[a-z]{1,16}$/;
// Outbox keys: a 15-digit time that only rises, then 8 random hex digits. Sorted, they keep the order items were added,
// and a key is never used twice, so a stale tab can never remove a newer command.
const sequence = /^(\d{15})-[0-9a-f]{8}$/;
const randomHex = () => [...crypto.getRandomValues(new Uint8Array(4))].map(byte => byte.toString(16).padStart(2, "0")).join("");

function read(storage, key) {
  try {
    const raw = storage.getItem(key);
    return raw === null || raw === undefined ? undefined : JSON.parse(raw);
  } catch { return undefined; }
}

function keysStartingWith(storage, prefix) {
  const keys = [];
  try {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (typeof key === "string" && key.startsWith(prefix)) keys.push(key);
    }
  } catch { /* Storage can be unavailable; nothing is saved then. */ }
  return keys;
}

function removeAll(storage, prefix) {
  for (const key of keysStartingWith(storage, prefix)) {
    try { storage.removeItem(key); } catch { /* Nothing more can be done. */ }
  }
}

function prefixFor(deviceId, part) {
  if (typeof deviceId !== "string" || !deviceId) throw new TypeError("deviceId is required");
  return `pa.${deviceId}.${part}.`;
}

export function createLocalStore({ storage, deviceId }) {
  const prefix = prefixFor(deviceId, "section");
  const entry = name => {
    const saved = read(storage, prefix + name);
    return saved && typeof saved === "object" && Object.hasOwn(saved, "value") && typeof saved.hash === "string" ? saved : undefined;
  };
  return {
    get: name => entry(name)?.value,
    // A hash of "" keeps the value for display but asks the Mac for the section again on the next sync.
    put(name, value, hash) {
      if (!sectionName.test(name)) throw new TypeError("section name must be 1 to 16 lower-case letters");
      if (typeof hash !== "string" || (hash && !/^[0-9a-f]{16}$/.test(hash))) throw new TypeError("hash must be the Mac's 16-character section hash");
      try {
        storage.setItem(prefix + name, JSON.stringify({ value, hash }));
        return true;
      } catch { return false; }
    },
    hashes() {
      const result = {};
      for (const key of keysStartingWith(storage, prefix)) {
        const name = key.slice(prefix.length);
        const hash = sectionName.test(name) ? entry(name)?.hash : "";
        if (hash) result[name] = hash;
      }
      return result;
    },
    clear: () => removeAll(storage, prefix),
  };
}

// Which inbox items this phone has already met. The first call after pairing only records them, so nothing old is
// announced; an item is handed out only after it is saved as seen, so it is announced at most once.
export function createNotifyLedger({ storage, deviceId }) {
  const prefix = prefixFor(deviceId, "notified");
  return {
    fresh(items) {
      const seen = read(storage, prefix + "ids");
      const known = new Set(Array.isArray(seen) ? seen : []);
      const unseen = items.filter(item => typeof item?.id === "string" && !known.has(item.id));
      if (Array.isArray(seen) && !unseen.length) return [];
      try { storage.setItem(prefix + "ids", JSON.stringify([...known, ...unseen.map(item => item.id)].slice(-500))); }
      catch { return []; }
      return Array.isArray(seen) ? unseen : [];
    },
    clear: () => removeAll(storage, prefix),
  };
}

// The Android notice for a new Inbox item, or null without a title. An item that waits for the owner also names the
// task to review. A notice never carries an approval: the exact details are only on the task.
const reviewKinds = ["blocked", "decision"];
const reviewTask = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function noticeMessage(item) {
  const title = String((item.title === "Personal Agent" ? item.body : item.title) ?? "").slice(0, 120).replace(/[\ud800-\udbff]$/, "").trim();
  if (!title) return null;
  const review = reviewKinds.includes(item.kind) && reviewTask.test(item.taskId) ? { review: item.taskId } : {};
  return { id: item.id, action: "notify", source: item.source, title, ...review };
}

export function createOutbox({ storage, deviceId, now = Date.now }) {
  const prefix = prefixFor(deviceId, "outbox");
  const items = () => keysStartingWith(storage, prefix).filter(key => sequence.test(key.slice(prefix.length))).sort().flatMap(key => {
    const item = read(storage, key);
    return item && typeof item === "object" && queueablePaths.includes(item.path) && typeof item.body?.requestId === "string" &&
      Number.isFinite(item.createdAt) && Number.isInteger(item.attempts) ? [{ key: key.slice(prefix.length), ...item }] : [];
  });
  const save = ({ key, ...item }) => storage.setItem(prefix + key, JSON.stringify(item));
  return {
    add({ path, body, held = false } = {}) {
      if (!queueablePaths.includes(path)) throw new TypeError("Only commands can wait for the Mac.");
      if (!body || typeof body !== "object" || typeof body.requestId !== "string" || !body.requestId) {
        throw new TypeError("A queued command needs the requestId the Mac de-duplicates on.");
      }
      const existing = items().find(item => item.path === path && item.body.requestId === body.requestId);
      if (existing) {
        if (held && !existing.held) save({ ...existing, held: true });
        return { key: existing.key, createdAt: existing.createdAt };
      }
      const last = keysStartingWith(storage, prefix).map(key => sequence.exec(key.slice(prefix.length))?.[1]).filter(Boolean).sort().at(-1);
      const createdAt = now();
      const key = String(Math.max(Math.trunc(createdAt), last ? Number(last) + 1 : 0)).padStart(15, "0") + "-" + randomHex();
      // Throws when storage is full or unavailable, so the page never says a command will send when it was not kept.
      save({ key, path, body, createdAt, attempts: 0, ...(held ? { held: true } : {}) });
      return { key, createdAt };
    },
    pending: items,
    attempt(key) {
      const item = items().find(entry => entry.key === key);
      if (!item) return 0;
      item.attempts++;
      try { save(item); } catch { /* The count is advisory. */ }
      return item.attempts;
    },
    // Marks a command that was offered as a card: from then on it is only ever offered again, never run by itself.
    hold(key) {
      const item = items().find(entry => entry.key === key);
      if (!item) return;
      item.held = true;
      try { save(item); } catch { /* It is still on its card now. */ }
    },
    done(key) {
      if (typeof key !== "string" || !sequence.test(key)) return;
      try { storage.removeItem(prefix + key); } catch { /* Nothing more can be done. */ }
    },
    clear: () => removeAll(storage, prefix),
  };
}

// A native notification hands a review to the page only after this device has saved it.
// Retired IDs are kept without the transcript so a lost native acknowledgment cannot reopen one.
export function createVoiceReviews({ storage, deviceId }) {
  const key = prefixFor(deviceId, "voice") + "reviews";
  const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
  const valid = entry => entry && typeof entry.id === "string" && reviewTask.test(entry.id) &&
    typeof entry.text === "string" && entry.text.trim() && entry.text.length <= 32_000 &&
    validTime(entry.saidAt) && validTime(entry.heardAt) &&
    (entry.timeZone === undefined || (typeof entry.timeZone === "string" && entry.timeZone.length <= 100));
  const current = () => {
    const data = read(storage, key);
    return Array.isArray(data?.reviews) && Array.isArray(data?.retired)
      ? { reviews: data.reviews.filter(valid), retired: data.retired.filter(id => typeof id === "string" && reviewTask.test(id)) }
      : { reviews: [], retired: [] };
  };
  function save(value) {
    try { storage.setItem(key, JSON.stringify(value)); return true; }
    catch { return false; }
  }
  return {
    add({ id, text, saidAt, heardAt, timeZone }) {
      const entry = { id, text, saidAt, heardAt, ...(timeZone === undefined ? {} : { timeZone }) };
      if (!valid(entry)) return false;
      const state = current();
      const saved = state.reviews.find(item => item.id === id);
      if (saved) return JSON.stringify(entry) === JSON.stringify(saved);
      if (state.retired.includes(id)) return true;
      if (state.reviews.length >= 20) return false;
      return save({ reviews: [...state.reviews, entry], retired: state.retired });
    },
    pending: () => current().reviews,
    retire(id) {
      const state = current();
      if (state.retired.includes(id)) return true;
      if (!state.reviews.some(review => review.id === id)) return false;
      return save({ reviews: state.reviews.filter(review => review.id !== id), retired: [...state.retired, id].slice(-200) });
    },
    clear: () => removeAll(storage, key),
  };
}
