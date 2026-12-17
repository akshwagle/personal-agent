// The services the agent can connect to, shown as plugins on the Mac and the phone. Each has one notification switch.
export const pluginCatalog = [
  { id: "gmail", label: "Gmail", about: "Read mail and draft replies" },
  { id: "calendar", label: "Google Calendar", about: "See and add events" },
  { id: "drive", label: "Google Drive", about: "Find and save files" },
  { id: "slack", label: "Slack", about: "Read channels and send messages you approve" },
  { id: "github", label: "GitHub", about: "Read issues and publish what you approve" },
].map(item => ({ ...item, logo: `/assets/plugins/${item.id}.svg` }));

// Accounts are disconnected in an interactive Terminal on the Mac. The pages show these commands and never run them.
function disconnectCommand({ id, readSource }) {
  if (readSource === "mcp") return `npm run ${id}:mcp-read-account -- disconnect`;
  if (id === "gmail" || id === "drive") return `npm run google:account -- ${id} disconnect`;
  return `npm run ${id}:account -- disconnect`;
}

// A phone is told the Slack workspace or GitHub owner, never a channel or repository name.
export const phoneRows = rows => rows.map(row => row.target ? { ...row, target: row.target.split("/")[0].trim() } : row);

export function pluginView(connectionRows, notify = {}, waiting = new Set()) {
  return pluginCatalog.map(item => {
    const linked = connectionRows.filter(row => row.id === item.id && row.state === "connected");
    return {
      ...item,
      connected: linked.length > 0,
      // Asked for on the phone; tasks can use it only once the Mac has linked it.
      ...(!linked.length && waiting.has(item.id) ? { waiting: true } : {}),
      notify: notify[item.id] !== false,
      // A Slack workspace or GitHub owner. Google rows name no account, and no email address is added here.
      account: [...new Set(linked.map(row => row.target).filter(Boolean))].join(", ") || null,
      links: linked.length,
      disconnect: [...new Set(linked.map(disconnectCommand))],
    };
  });
}

export function withNotify(current, id, value) {
  if (!pluginCatalog.some(item => item.id === id) || typeof value !== "boolean") return null;
  return { ...current, [id]: value };
}
