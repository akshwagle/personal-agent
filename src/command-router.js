// Decides what happens to a command from either device: ask, confirm, then run on the device that has the right apps.
// Nothing runs before the owner confirms, unless the run is unattended; then it takes the most reasonable reading and says so.
import { rewritePrompt } from "./prompt-rewriter.js";
import { pickSkills } from "./default-skills.js";
import { chooseMethods } from "./execution-ladder.js";

const foodApps = /swiggy|zomato|eatsure|magicpin|uber ?eats|domino|box8|faasos|fassos/i;
const foodTask = /food delivery|biryani|restaurant|pizza|burger|swiggy|zomato/i;
const webTask = /\b(search the web|google|look up|on the web|website|online)\b/i;
const fileTask = /\b(my files|folder|desktop|downloads)\b|\bon my (?:mac|macbook|laptop)\b/i;

// Apps the agent may use on a device: the ones the owner attached, or every installed app until something is attached.
const appsOn = (devices, device) => devices?.[device]?.attached ?? devices?.[device]?.apps ?? [];
const installedOn = (devices, device) => devices?.[device]?.apps ?? [];
const mentions = (text, name) => text.toLowerCase().includes(String(name).toLowerCase());

// Connected apps from the records of both devices. A phone app is driven from the Mac, so the run is always on the Mac.
const wordsOf = appKey => appKey.replace(/-/g, " ");
function connected({ text, records }) {
  const lower = text.toLowerCase();
  const live = (records ?? []).filter(item => item.status === "connected" && !item.revoked && new RegExp(`(^|[^\\p{L}\\p{N}])${wordsOf(item.appKey).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(lower));
  return [...new Map(live.map(item => [item.appKey, item])).values()];
}

function target({ text, origin, devices, records }) {
  const brokered = connected({ text, records });
  if (brokered.length) return { device: "mac", via: "broker", apps: brokered.map(item => wordsOf(item.appKey)), appKeys: brokered.map(item => item.appKey), background: true };
  if (foodTask.test(text) || Object.keys(devices ?? {}).some(device => appsOn(devices, device).some(name => mentions(text, name)))) {
    const named = ["mac", "phone"].flatMap(device => appsOn(devices, device).filter(name => mentions(text, name)));
    const wanted = named.length ? name => named.includes(name) : name => foodApps.test(name);
    const found = ["mac", "phone"].filter(device => appsOn(devices, device).some(wanted));
    if (!found.length) {
      const waiting = ["mac", "phone"].some(device => installedOn(devices, device).some(wanted));
      return { ask: waiting ? "That app is installed but not attached. Attach it as a plugin first, then ask again."
        : "I cannot find that app on your Mac or your phone. Which app should I use, or should I use their websites on the Mac?" };
    }
    // The owner prefers background work: when every app has a website and there is a Mac, use the websites there and keep the phone as the fallback.
    const apps = [...new Set(found.flatMap(device => appsOn(devices, device).filter(wanted)))];
    const first = chooseMethods({ apps, macAvailable: !!devices?.mac, phoneAvailable: found.includes("phone") })[0];
    if (first?.method === "mcp") return { device: "mac", via: "mcp", apps, background: true, endpoints: first.endpoints, fallback: { device: "mac", via: "web" } };
    if (first?.method === "web") return { device: "mac", via: "web", apps, background: true, sites: first.sites, fallback: found.includes("phone") ? { device: "phone", via: "app" } : undefined };
    const device = found.includes(origin) ? origin : found[0];
    return { device, via: "app", apps: appsOn(devices, device).filter(wanted), background: false };
  }
  if (fileTask.test(text)) return { device: "mac", via: "files", apps: [] };
  return { device: "mac", via: "web", apps: [] };
}

export function routeCommand({ text, origin, devices, records = [], answers = {}, confirmed = false, unattended = false }) {
  const rewritten = rewritePrompt({ text, answers });
  if (!unattended && rewritten.questions.length) return { status: "clarify", questions: rewritten.questions, rewritten };
  const where = target({ text: String(text), origin, devices, records });
  if (where.ask) return { status: "ask", question: where.ask };
  const summary = `I'll work ${where.background ? `in the background on your Mac, using ${where.via === "broker" ? "your connected apps" : where.via === "mcp" ? "their official agent service" : "their websites"}` : `on your ${where.device === "mac" ? "Mac" : "phone"}`}${where.apps.length ? ` (${where.apps.join(", ")})` : ""}: ${rewritten.goal}. `
    + (rewritten.readOnly ? "Read only, nothing will be ordered or changed. Start?" : "I'll ask you before it changes anything. Start?");
  if (!unattended && !confirmed) return { status: "confirm", summary, rewritten, device: where.device, via: where.via };
  const run = { status: "run", device: where.device, via: where.via, apps: where.apps, background: where.background ?? false, sites: where.sites, endpoints: where.endpoints, appKeys: where.appKeys, text: String(text), answers, fallback: where.fallback, rewritten, needsApproval: !rewritten.readOnly, ...pickSkills(rewritten) };
  if (unattended) run.reading = rewritten.needs.length ? `Assumed ${rewritten.needs.join(" and ")} from your usual settings.` : "Took the command as written.";
  return run;
}
