// Connection status uses observations from the current pairing, timed on this device.
const delays = [2000, 5000, 15_000, 60_000];
export const retryDelay = attempt => delays[Math.min(Math.max(attempt, 0), delays.length - 1)];

const recentMs = 5 * 60_000;
const recent = (at, now) => Number.isFinite(at) && at <= now && now - at < recentMs;

// relayObservedAt requires a fresh, authenticated response from the paired Mac through signaling.
// A successful WebSocket connection to the relay is not evidence about the Mac.
export function diagnose({ relayPresent, relayObservedAt, linkState, workerOk, lastHeartbeatAt, now = Date.now(), attempt = 0 }) {
  if (linkState === "none") return { code: "no_pairing", line: "This phone is not paired with a Mac. Scan the code on your Mac.", retryInMs: 0 };
  const retryInMs = retryDelay(attempt);
  const heardRecently = recent(lastHeartbeatAt, now);
  if (linkState === "connected" && heardRecently && typeof workerOk === "boolean") {
    return workerOk ? { code: "ok", line: "Connected.", retryInMs: 0 }
      : { code: "worker_down", line: "Your Mac answered, but the Personal Agent worker is unavailable. Check the app on the Mac if this continues.", retryInMs };
  }
  if (linkState === "connected") return { code: "connecting", line: "Checking Personal Agent on your Mac…", retryInMs };
  if (relayPresent === true && recent(relayObservedAt, now)) {
    return { code: "link_pending", line: "Your Mac answered the connection request. Commands wait for the private link.", retryInMs };
  }
  if (linkState === "connecting" && !heardRecently) return { code: "connecting", line: "Connecting to your Mac…", retryInMs };
  if (heardRecently) return { code: "recent_contact", line: "Your Mac answered recently. Commands wait while the app reconnects.", retryInMs };
  return { code: "unreachable", line: "Your Mac is not answering. It may be asleep or Personal Agent may be closed. It reconnects by itself, and commands wait until then.", retryInMs };
}
