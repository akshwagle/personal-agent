// Permission tiers, standing rules and the kill switch. One decision function, so every caller gets the same answer.
// Tiers: observe (read only), draft (writes inside the agent only), act-approval (changes the outside world, asked each time),
// act-standing (the owner approved a narrow repeating rule). Hard actions can never run on a standing rule.

export const tiers = Object.freeze({ observe: 1, draft: 2, "act-approval": 3, "act-standing": 4 });

// Always asked for, whatever grants or rules exist.
export const hardActions = new Set([
  "gmail-send", "slack-post", "slack-reply", "slack-dm", "calendar-create", "drive-folder", "drive-text-upload", "drive-share",
  "github-merge", "github-release", "delete-files", "payment", "install-software", "change-security-setting", "grant-permission",
  "gcp-delete", "gcp-spend",
]);
const observeActions = new Set(["chat", "research", "calendar-read", "app-read", "file-read", "reminder-list"]);
const draftActions = new Set(["file", "reminder", "draft-message"]);

// Apps that are off-limits until the owner allows each one.
export const defaultOffLimits = Object.freeze(["banking", "payments", "password-manager", "system-settings", "security-settings", "health", "crypto-wallet"]);

export function tierFor(action) {
  if (observeActions.has(action)) return "observe";
  if (draftActions.has(action)) return "draft";
  return "act-approval";
}

export function createKillSwitch({ initial = null, onChange = () => {} } = {}) {
  let engaged = initial;
  const change = next => {
    onChange(next);
    engaged = next;
    return engaged;
  };
  return {
    engage(reason = "Stopped by the owner") { return change({ reason, at: Date.now() }); },
    release() { change(null); },
    state: () => engaged,
    assertRunning() { if (engaged) { const error = new Error(`Stopped: ${engaged.reason}`); error.code = "kill_switch"; throw error; } },
  };
}

export function createStoredKillSwitch(store) {
  return createKillSwitch({ initial: store.setting("safety:stopped"),
    onChange: state => store.saveSetting("safety:stopped", state) });
}

// grants: Set of action names the owner allowed once. standingRules: [{ action, app?, expiresAt? }].
export function decide({ action, app, grants = new Set(), standingRules = [], offLimits = defaultOffLimits, appAllowed = new Set(), killed = null, now = Date.now() }) {
  if (killed) return { result: "deny", reason: "kill_switch" };
  if (app && offLimits.includes(app) && !appAllowed.has(app)) return { result: "deny", reason: "off_limits_app" };
  if (hardActions.has(action)) return { result: "approve", reason: "hard_action" };
  const tier = tierFor(action);
  if (tier === "act-approval") {
    const rule = standingRules.find(item => item.action === action && (!item.app || item.app === app) && (!item.expiresAt || item.expiresAt > now));
    return rule ? { result: "auto", reason: "standing_rule", tier: "act-standing" } : { result: "approve", reason: "needs_approval", tier };
  }
  return grants.has(action) || tier === "draft" ? { result: "auto", reason: "granted", tier } : { result: "approve", reason: "no_grant", tier };
}

// A standing rule is only valid for a non-hard action, and always expires.
export function makeStandingRule({ action, app, days = 30, now = Date.now() }) {
  if (hardActions.has(action)) throw new RangeError("A hard action always needs its own approval.");
  if (tierFor(action) !== "act-approval") throw new RangeError("Only actions that change the outside world need a standing rule.");
  if (!Number.isFinite(days) || days < 1 || days > 90) throw new RangeError("A standing rule lasts 1 to 90 days.");
  return { action, ...(app ? { app } : {}), expiresAt: now + days * 86_400_000 };
}
