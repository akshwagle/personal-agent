import assert from "node:assert/strict";
import test from "node:test";
import { createLocalStore, createOutbox, createVoiceReviews } from "../public/mobile/local-store.js";

test("a voice review is acknowledged only after saving its full draft to this phone", () => {
  const storage = memoryStorage();
  const reviews = createVoiceReviews({ storage, deviceId: "device-fixture" });
  const entry = { id: crypto.randomUUID(), text: "a long draft ".repeat(500), saidAt: 10_000, heardAt: 8_000, timeZone: "Asia/Kolkata" };
  const set = storage.setItem;
  storage.setItem = () => { throw new Error("quota"); };
  assert.equal(reviews.add(entry), false);
  assert.equal(reviews.pending().length, 0);
  storage.setItem = set;
  assert.equal(reviews.add(entry), true);
  const reopened = createVoiceReviews({ storage, deviceId: "device-fixture" });
  assert.equal(reopened.add(entry), true, "A missing acknowledgment can replay the exact draft.");
  assert.equal(reopened.add({ ...entry, text: "edited" }), false);
  assert.deepEqual(reopened.pending(), [entry]);
  assert.deepEqual(createVoiceReviews({ storage, deviceId: "different-device" }).pending(), []);
  assert.equal(reopened.retire(entry.id), true);
  assert.equal(reviews.add(entry), true, "A late native retry cannot reopen a dismissed draft.");
  assert.equal(reviews.pending().length, 0);
  assert.ok(!JSON.stringify([...storage.map.values()]).includes(entry.text), "Dismiss removes the private transcript.");
  assert.equal(reviews.add({ ...entry, id: crypto.randomUUID() }), true);
  reviews.clear();
  assert.equal(storage.map.size, 0);
});

// A localStorage twin backed by a Map, so the phone's saved copy can be tested without a browser.
function memoryStorage() {
  const map = new Map();
  return {
    map,
    get length() { return map.size; },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

const understand = (requestId, text = "Summarise my week") => ({ path: "/api/commands/understand", body: { requestId, text, source: "typed" } });

test("sections round-trip and corrupt entries read as undefined", () => {
  const storage = memoryStorage();
  const store = createLocalStore({ storage, deviceId: "phone-1" });
  assert.equal(store.get("today"), undefined);
  assert.deepEqual(store.hashes(), {});
  const today = [{ id: "a", title: "Saved task", state: "completed" }];
  store.put("today", today, "0123456789abcdef");
  store.put("inbox", { items: [] }, "fedcba9876543210");
  assert.deepEqual(store.get("today"), today);
  assert.deepEqual(createLocalStore({ storage, deviceId: "phone-1" }).get("today"), today, "a reload reads the same copy");
  assert.deepEqual(store.hashes(), { today: "0123456789abcdef", inbox: "fedcba9876543210" });
  assert.ok([...storage.map.keys()].every(key => key.startsWith("pa.phone-1.")), "every key is kept under this device");
  assert.equal(createLocalStore({ storage, deviceId: "phone-2" }).get("today"), undefined, "another pairing never reads this copy");

  const [inboxKey] = [...storage.map.keys()].filter(key => storage.map.get(key).includes("fedcba9876543210"));
  storage.setItem(inboxKey, "{not json");
  assert.equal(store.get("inbox"), undefined);
  assert.deepEqual(store.hashes(), { today: "0123456789abcdef" }, "a section that cannot be read is asked for again");

  store.put("plugins", { plugins: [] }, "");
  assert.deepEqual(store.get("plugins"), { plugins: [] });
  assert.equal(store.hashes().plugins, undefined, "a value saved without the Mac's hash is fetched again on the next sync");
  assert.throws(() => store.put("Today!", [], "0123456789abcdef"), TypeError);

  store.clear();
  assert.equal(store.get("today"), undefined);
  assert.deepEqual(store.hashes(), {});
  assert.equal(storage.map.size, 0);
});

test("outbox survives reload", () => {
  const storage = memoryStorage();
  let clock = 1_000;
  const outbox = createOutbox({ storage, deviceId: "phone-1", now: () => clock });
  const first = outbox.add(understand("11111111-1111-4111-8111-111111111111"));
  clock = 2_000;
  const second = outbox.add({ path: "/api/habits/respond", body: { requestId: "22222222-2222-4222-8222-222222222222", id: "daily:x@1", answer: "dismiss" } });
  assert.equal(first.createdAt, 1_000);
  assert.notEqual(first.key, second.key);
  outbox.attempt(first.key);

  const reloaded = createOutbox({ storage, deviceId: "phone-1", now: () => clock });
  const items = reloaded.pending();
  assert.deepEqual(items.map(item => item.key), [first.key, second.key], "items keep the order they were added in");
  assert.deepEqual(items[0], { key: first.key, ...understand("11111111-1111-4111-8111-111111111111"), createdAt: 1_000, attempts: 1 });
  assert.equal(items[1].attempts, 0);
  assert.deepEqual(createOutbox({ storage, deviceId: "phone-2" }).pending(), [], "another pairing never sees these commands");

  assert.deepEqual(reloaded.add(understand("11111111-1111-4111-8111-111111111111")), first, "the same request is queued once");
  assert.equal(reloaded.pending().length, 2);

  const [secondKey] = [...storage.map.keys()].filter(key => storage.map.get(key).includes("daily:x@1"));
  storage.setItem(secondKey, "{broken");
  assert.deepEqual(reloaded.pending().map(item => item.key), [first.key], "an unreadable item is skipped, not sent");

  reloaded.clear();
  assert.deepEqual(outbox.pending(), []);
  assert.equal(storage.map.size, 0);
});

test("outbox refuses paths that are not commands", () => {
  const outbox = createOutbox({ storage: memoryStorage(), deviceId: "phone-1" });
  assert.throws(() => outbox.add({ path: "/api/pair", body: { requestId: "33333333-3333-4333-8333-333333333333", code: "123456" } }), TypeError);
  assert.throws(() => outbox.add({ path: "/api/commands/preview", body: { requestId: "33333333-3333-4333-8333-333333333333" } }), TypeError);
  assert.throws(() => outbox.add({ path: "/api/commands/understand", body: { text: "No request ID" } }), TypeError,
    "every queued body carries the requestId the Mac de-duplicates on");
  assert.throws(() => outbox.add({ path: "/api/commands/approve" }), TypeError);
  for (const path of ["/api/commands/understand", "/api/commands/approve", "/api/commands/receipt", "/api/habits/respond"]) {
    assert.doesNotThrow(() => outbox.add({ path, body: { requestId: crypto.randomUUID() } }));
  }
  assert.equal(outbox.pending().length, 4);
});

test("done removes exactly one item", () => {
  const storage = memoryStorage();
  const outbox = createOutbox({ storage, deviceId: "phone-1" });
  const keys = ["a", "b", "c"].map((letter, index) => outbox.add(understand(`${index}0000000-0000-4000-8000-000000000000`, letter)).key);
  outbox.done(keys[1]);
  assert.deepEqual(outbox.pending().map(item => item.key), [keys[0], keys[2]]);
  outbox.done(keys[1]);
  outbox.done("not-a-key");
  assert.deepEqual(outbox.pending().map(item => item.body.text), ["a", "c"]);
  const next = outbox.add(understand("90000000-0000-4000-8000-000000000000", "d")).key;
  assert.ok(!keys.includes(next), "a removed key is never reused for a newer item while older ones wait");
  assert.deepEqual(outbox.pending().map(item => item.body.text), ["a", "c", "d"]);
});

test("outbox keys are never reused, even after the queue empties", () => {
  const storage = memoryStorage();
  const outbox = createOutbox({ storage, deviceId: "phone-1", now: () => 5_000 });
  const first = outbox.add(understand("a0000000-0000-4000-8000-000000000000", "first")).key;
  outbox.done(first);
  assert.deepEqual(outbox.pending(), []);
  const second = outbox.add(understand("b0000000-0000-4000-8000-000000000000", "second")).key;
  assert.notEqual(second, first, "a stale tab holding the old key can never remove the new command");
  const third = outbox.add(understand("c0000000-0000-4000-8000-000000000000", "third")).key;
  const otherTab = createOutbox({ storage, deviceId: "phone-1", now: () => 5_000 });
  const fourth = otherTab.add(understand("d0000000-0000-4000-8000-000000000000", "fourth")).key;
  assert.equal(new Set([first, second, third, fourth]).size, 4);
  assert.deepEqual(outbox.pending().map(item => item.body.text), ["second", "third", "fourth"], "still sent in the order added, on the same clock tick");
});

test("a command offered as a card stays marked after reload", () => {
  const storage = memoryStorage();
  const outbox = createOutbox({ storage, deviceId: "phone-1" });
  const { key } = outbox.add(understand("d0000000-0000-4000-8000-000000000000", "held"));
  outbox.hold(key);
  outbox.hold("not-a-key");
  const [item] = createOutbox({ storage, deviceId: "phone-1" }).pending();
  assert.equal(item.held, true);
  assert.equal(item.body.text, "held");
  assert.equal(outbox.pending().length, 1);
});

test("a review-only command is held in its first durable outbox record", () => {
  const storage = memoryStorage();
  const outbox = createOutbox({ storage, deviceId: "phone-1" });
  const payload = understand(crypto.randomUUID(), "Review this shared text");
  const write = storage.setItem;
  let writes = 0;
  storage.setItem = (key, value) => {
    if (++writes > 1) throw new Error("The next write fails");
    write(key, value);
  };
  outbox.add({ ...payload, held: true });
  assert.equal(writes, 1);
  const reloaded = createOutbox({ storage, deviceId: "phone-1" });
  assert.equal(reloaded.pending()[0].held, true);
  reloaded.add(payload);
  assert.equal(reloaded.pending()[0].held, true);
});
