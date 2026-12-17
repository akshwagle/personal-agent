import { pluginCatalog } from "./plugins.js";

// Mac notifications for new inbox items, one switch per plugin (settings "macPluginNotifications").
const titleLimit = 120;
const burstLimit = 3;

const muted = (settings, source) => settings.setting("macPluginNotifications", {})?.[source] === false;

// The title sits inside a quoted AppleScript string: nothing that can end the string or the line survives.
function cleanTitle(value) {
  const text = String(value ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/["\\\p{Cf}\p{Cs}]/gu, "")
    .replace(/\s+/g, " ").trim();
  return [...text].slice(0, titleLimit).join("");
}

export function createMacNotifier({ run, settings }) {
  return {
    // A notification from osascript cannot hold buttons, so an item that waits for the owner says where to review it.
    async notify({ source, title, review = false }) {
      const text = cleanTitle(title);
      if (!text || muted(settings, source)) return false;
      try {
        const where = review ? ' subtitle "Review it in Personal Agent"' : "";
        const result = await run("osascript", ["-e", `display notification "${text}" with title "Personal Agent"${where}`]);
        return (result?.code ?? 0) === 0;
      } catch { return false; }
    },
  };
}

// A phone asked this Mac to connect an app. The same per-app switch turns it off; the question stays on the dashboard.
export function createOfferNotice({ run, settings }) {
  const notifier = createMacNotifier({ run, settings });
  return async offer => {
    const label = offer.to === "mac" && pluginCatalog.find(item => item.id === offer.pluginId)?.label;
    return label ? notifier.notify({ source: offer.pluginId, title: `Your phone asked to connect ${label} on this Mac` }) : false;
  };
}

// Announces inbox items added since the saved position. The position is saved before anything is shown, so an item is
// announced at most once; the first run only saves it, and a backlog shows its newest few.
export function createMacInboxAlerts({ engagement, settings, notifier, speaker = null, speakSources = [] }) {
  return {
    async tick() {
      const after = settings.setting("macNotifyCursor", null);
      const { cursor, items } = engagement.alerts(after);
      if (cursor !== after) settings.saveSetting("macNotifyCursor", cursor);
      await Promise.all(items.filter(item => !muted(settings, item.source)).slice(-burstLimit).map(async item => {
        await notifier.notify(item);
        // Only a finished chat task is spoken; mail, Slack and the like stay silent so the Mac never reads private text aloud.
        if (speaker && speakSources.includes(item.source)) await speaker.speak(item.title);
      }));
    },
  };
}
