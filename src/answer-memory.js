// What the agent remembers between commands: city, usual addresses, payment app, contacts' names, preferred apps.
// Plain non-secret answers only. A value that looks like a key or password is refused, and each item can be forgotten.
import { secretLike } from "./plugin-catalog.js";
import { scanForSecrets } from "./connection-record.js";

const KEY = /^[a-z][a-z0-9.]{0,39}$/;
const labels = { city: "Your city", home: "Home address", work: "Work address", pay: "Payment app" };
const labelFor = key => labels[key]
  ?? (key.startsWith("contact.") ? `Contact: ${key.slice(8)}` : key.startsWith("pref.") ? `Usual app for ${key.slice(5)}` : key);

export function createAnswerMemory(store) {
  const read = () => store.setting("answerMemory", {});
  return {
    get: key => read()[key]?.value ?? null,
    set(key, value, now = () => new Date().toISOString()) {
      if (!KEY.test(String(key))) return { ok: false, error: "That is not a name I can remember under." };
      const text = String(value ?? "").trim();
      if (!text || text.length > 200) return { ok: false, error: "An answer is a short piece of text." };
      if (secretLike.test(text) || scanForSecrets(text).length) return { ok: false, error: "I do not remember keys or passwords." };
      store.saveSetting("answerMemory", { ...read(), [key]: { value: text, at: now() } });
      return { ok: true };
    },
    list: () => Object.entries(read()).map(([key, item]) => ({ key, label: labelFor(key), value: item.value, at: item.at })).sort((a, b) => a.label.localeCompare(b.label)),
    forget(key) {
      const all = read();
      if (!Object.hasOwn(all, key)) return false;
      const { [key]: _gone, ...rest } = all;
      store.saveSetting("answerMemory", rest);
      return true;
    },
  };
}
