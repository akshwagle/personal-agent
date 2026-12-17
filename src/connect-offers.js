// "Your phone asked to connect an app on this Mac." Provider grants are never copied: a saved offer holds only which app
// and where to ask. The account name is looked up when the offer is shown. Saying yes leads to that device's own sign-in.
import { randomUUID } from "node:crypto";
import { pluginCatalog } from "./plugins.js";

const setting = "connectOffers";
const devices = ["mac", "phone"];
const open = offer => offer.state === "asked" || offer.state === "accepted";
// An email address, a Slack workspace host or a GitHub login. Anything else is dropped, so no credential is ever kept.
const identities = [/^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/,
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.slack\.com$/, /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/];
const displayIdentity = value => typeof value === "string" && !/^xox/i.test(value) && identities.some(pattern => pattern.test(value)) ? value : null;

export function createConnectOffers({ store, now = Date.now, ttlMs = 7 * 86_400_000 }) {
  // Offers saved by an earlier version carried the account name.
  const saved = store.setting?.(setting, []) ?? [];
  if (saved.some(offer => "account" in offer)) store.saveSetting(setting, saved.map(({ account: _, ...offer }) => offer));
  // One record per app and target device, so the list never grows and a new offer replaces the old one.
  const all = () => store.setting(setting, []).map(offer =>
    open(offer) && now() - offer.createdAt > ttlMs ? { ...offer, state: "expired" } : offer);
  const move = (id, state, from) => {
    const offers = all();
    const offer = offers.find(item => item.id === id);
    if (!offer) return null;
    if (from.includes(offer.state)) {
      offer.state = state;
      store.saveSetting(setting, offers);
    }
    return { ...offer };
  };
  return {
    create({ pluginId, from }) {
      if (!pluginCatalog.some(item => item.id === pluginId) || !devices.includes(from)) return null;
      const offer = { id: randomUUID(), pluginId, from,
        to: from === "mac" ? "phone" : "mac", state: "asked", createdAt: now() };
      store.saveSetting(setting, [...all().filter(item => item.pluginId !== pluginId || item.to !== offer.to), offer]);
      return { ...offer };
    },
    get: id => all().find(offer => offer.id === id) ?? null,
    list: forDevice => all().filter(offer => offer.to === forDevice && open(offer)),
    answer: (id, answer) => answer === "yes" ? move(id, "accepted", ["asked"])
      : answer === "no" ? move(id, "declined", ["asked", "accepted"]) : null,
    complete: id => move(id, "done", ["asked", "accepted"]),
  };
}

// What the two servers share: closing offers whose app is now linked on the Mac, and what each device may see and answer.
export function createOfferDesk({ offers, connections }) {
  const label = id => pluginCatalog.find(item => item.id === id)?.label;
  function settle(rows = connections?.status?.() ?? []) {
    for (const offer of offers.list("mac")) {
      if (rows.some(row => row.id === offer.pluginId && row.state === "connected")) offers.complete(offer.id);
    }
  }
  const account = id => displayIdentity(connections?.accountHint?.(id));
  const view = (offer, signIn) => ({ ...offer, account: account(offer.pluginId), label: label(offer.pluginId), ...(signIn ? { signIn } : {}) });
  const steps = offer => offer.state === "accepted" && offer.to === "mac"
    ? connections?.connectSteps?.(offer.pluginId, { accountHint: account(offer.pluginId) }) : null;
  return {
    settle,
    waiting() {
      return new Set(offers.list("mac").filter(offer => offer.from === "phone").map(offer => offer.pluginId));
    },
    list(device) {
      settle();
      return { offers: offers.list(device).map(offer => view(offer, steps(offer))) };
    },
    // Null when this device has no such offer: one device can never answer for the other.
    answer(device, id, answer) {
      settle();
      const before = offers.get(id);
      if (before?.to !== device) return null;
      const offer = offers.answer(id, answer);
      if (!offer) return null;
      const started = before.state === "asked" && offer.state === "accepted" && device === "mac"
        ? connections?.startConnect?.(offer.pluginId, { accountHint: account(offer.pluginId) }) : null;
      return { offer: view(offer, started ?? steps(offer)) };
    },
  };
}
