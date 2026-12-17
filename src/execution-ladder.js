// How a task reaches an app, quietest first. The owner prefers work to happen in the background, so the phone screen is the last resort.
//   1 connector  an approved link such as Gmail or Calendar            (no screen)
//   1b mcp      the service's own official agent endpoint (sign in once, then no screen)
//   2 web        the app's website, in a separate background browser on the Mac (no screen of yours)
//   3 intent     the phone opens the app at the right page              (phone screen)
//   4 screen     the Accessibility service taps through the app        (phone screen)
const sites = new Map([
  ["swiggy", "https://www.swiggy.com"], ["zomato", "https://www.zomato.com"], ["eatsure", "https://www.eatsure.com"],
  ["magicpin", "https://magicpin.in"], ["domino's", "https://www.dominos.co.in"], ["blinkit", "https://blinkit.com"],
  ["zepto", "https://www.zeptonow.com"], ["bigbasket", "https://www.bigbasket.com"], ["amazon", "https://www.amazon.in"],
  ["flipkart", "https://www.flipkart.com"], ["myntra", "https://www.myntra.com"], ["instamart", "https://www.swiggy.com/instamart"],
]);

// Official agent (MCP) endpoints come from src/mcp-directory.json, each with the vendor documentation that names it.
// Services the agent signs in to another way (Google) are left out here: the generic sign-in does not apply to them.
import directory from "./mcp-directory.json" with { type: "json" };
const mcps = new Map(directory.entries.filter(entry => !entry.via).flatMap(entry => entry.names.map(name => [name, entry.endpoint])));
export const mcpFor = name => mcps.get(String(name).toLowerCase());
export const siteFor = name => sites.get(String(name).toLowerCase());

/** The methods that can work for these apps, in the order to try them. `background` is true when none of the owner's screens is used. */
export function chooseMethods({ apps = [], connectors = [], macAvailable = true, phoneAvailable = true } = {}) {
  const ladder = [];
  const linked = apps.filter(app => connectors.some(name => name.toLowerCase() === String(app).toLowerCase()));
  if (linked.length === apps.length && apps.length) ladder.push({ method: "connector", background: true, device: "mac" });
  const endpoints = apps.map(mcpFor);
  if (macAvailable && apps.length && endpoints.every(Boolean)) ladder.push({ method: "mcp", background: true, device: "mac", endpoints });
  const webSites = apps.map(siteFor);
  if (macAvailable && apps.length && webSites.every(Boolean)) ladder.push({ method: "web", background: true, device: "mac", sites: webSites });
  if (phoneAvailable && apps.length) {
    ladder.push({ method: "intent", background: false, device: "phone" });
    ladder.push({ method: "screen", background: false, device: "phone" });
  }
  return ladder;
}
