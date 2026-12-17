// Any installed app, on the Mac or the phone, can be attached as a plugin. Its state comes from the same category rules
// as the app list, so banking and payments still wait for the owner and moving money always asks.
import { appStates } from "./app-states.js";

const slug = name => String(name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");

export function attachApp({ device, name, allowed = [] }) {
  const [row] = appStates({ names: [name], allowed });
  return { id: `${device}:${slug(name)}`, label: row.name, device, category: row.category, state: row.state, moneyAlwaysAsks: row.moneyAlwaysAsks };
}

export function attachInto(list, entry) {
  return [...list.filter(item => item.id !== entry.id), entry];
}
