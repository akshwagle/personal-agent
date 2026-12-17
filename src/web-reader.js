// A background browser on the Mac for read-only website lookups: headless, its own profile (never the owner's Chrome), no window.
// Page text is returned as data, capped at 20 000 characters. Only http and https pages are opened.
export function createWebReader({ chromium, profileDir, timeoutMs = 20_000 }) {
  let context = null;
  let signInOpen = false;
  return {
    // Opens the site in a visible window that uses the agent's own profile, so the owner can sign in there themselves.
    // The agent never sees the password. The window stays until the owner closes it; lookups wait until then.
    async signIn(url) {
      if (!/^https?:\/\//i.test(String(url))) throw new Error("Only http and https pages can be opened.");
      if (signInOpen) return { opened: false, alreadyOpen: true };
      await context?.close().catch(() => {});
      context = null;
      const window = await chromium.launchPersistentContext(profileDir, { headless: false });
      signInOpen = true;
      window.on?.("close", () => { signInOpen = false; });
      const page = window.pages?.()[0] ?? await window.newPage();
      await page.goto(url, { timeout: timeoutMs, waitUntil: "domcontentloaded" }).catch(() => {});
      return { opened: true };
    },
    async read(url) {
      if (!/^https?:\/\//i.test(String(url))) throw new Error("Only http and https pages can be read.");
      if (signInOpen) throw new Error("Finish signing in and close the sign-in window first.");
      context ??= await chromium.launchPersistentContext(profileDir, { headless: true });
      const page = await context.newPage();
      try {
        await page.goto(url, { timeout: timeoutMs, waitUntil: "domcontentloaded" });
        return String(await page.innerText("body")).slice(0, 20_000);
      } finally { await page.close().catch(() => {}); }
    },
    async close() { await context?.close(); context = null; },
  };
}
