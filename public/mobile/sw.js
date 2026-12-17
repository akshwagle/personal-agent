const cacheName = "personal-agent-mobile-shell-v27";
const shell = ["/", "/app.js", "/relay.js", "/relay-ui.js", "/local-store.js", "/link-frames.js", "/direct-link.js", "/drawer.js", "/reach.js", "/completion-notice.js", "/app.css", "/drawer.css", "/manifest.webmanifest", "/icon.svg",
  "/plugins-view.js", "/connect-view.js", "/plugins.css", "/conversation.js", "/conversation.css", ...["gmail", "calendar", "drive", "slack", "github"].map(id => `/assets/plugins/${id}.svg`)];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const eventId = /^[0-9a-z_-]{1,120}$/i;

self.addEventListener("install", event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(shell)));
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith("personal-agent-mobile-shell-") && name !== cacheName).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || !shell.includes(url.pathname)) return;
  // Open instantly from the saved copy, then refresh the copy in the background for next time.
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    const saved = await cache.match(url.pathname);
    const refresh = fetch(request).then(async response => {
      if (response.ok) await cache.put(url.pathname, response.clone());
      return response;
    });
    if (saved) {
      event.waitUntil(refresh.catch(() => {}));
      return saved;
    }
    try { return await refresh; } catch { return Response.error(); }
  })());
});

function notificationPath(value) {
  if (typeof value === "string" && value.startsWith("/?task=")) {
    const id = value.slice("/?task=".length);
    if (uuid.test(id)) return "/?task=" + id;
  }
  if (typeof value === "string" && value.startsWith("/?event=")) {
    const id = value.slice("/?event=".length);
    if (eventId.test(id)) return "/?event=" + id;
  }
  return "/?view=inbox";
}

self.addEventListener("push", event => {
  let payload;
  try { payload = event.data?.json(); } catch { return; }
  const stableId = typeof payload?.id === "string" && eventId.test(payload.id) ? payload.id : null;
  const tag = stableId ? "personal-agent-" + stableId : payload?.tag;
  if (typeof tag !== "string" || !/^[0-9a-z._:-]{1,140}$/i.test(tag)) return;
  // Every accepted push remains visible. Repeated deliveries share a tag so the browser replaces the current alert.
  event.waitUntil(self.registration.showNotification("Personal Agent", {
    body: "An update is ready. Open Personal Agent to view it.",
    tag,
    renotify: false,
    icon: "/icon.svg",
    data: { url: notificationPath(payload.url) },
    actions: [{ action: "view", title: "View update" }],
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const path = notificationPath(event.notification.data?.url);
    const target = new URL(path, self.location.origin).href;
    for (const client of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      const window = client.url === target ? client : await client.navigate(target).catch(() => null);
      if (window) return window.focus();
    }
    return self.clients.openWindow(target);
  })());
});
