// What to say out loud when a task finishes. It is spoken on the device that gave the command, and queued if that device is away.
const failedStates = new Set(["failed", "blocked", "cancelled", "revoked"]);
const label = device => (device === "mac" ? "Mac" : "phone");

export function noticeFor({ origin, task, originOnline = true }) {
  const ranOn = task?.ranOn ?? origin;
  let text;
  if (task?.state === "completed") {
    const first = String(task.result?.text ?? "").split(/(?<=[.!?])\s/)[0].trim();
    text = first ? `Done on your ${label(ranOn)}: ${first}` : `Done on your ${label(ranOn)}.`;
  } else if (failedStates.has(task?.state)) {
    text = `That task did not finish on your ${label(ranOn)}. Open the app to see why.`;
  } else return null;
  return { device: origin, text, queued: !originOnline };
}

// Says a notice out loud with the browser's speech, on the page that gave the command. Returns false when speech is unavailable.
export function speakNotice(notice, synth = globalThis.speechSynthesis, Utterance = globalThis.SpeechSynthesisUtterance) {
  try {
    if (!notice?.text || !synth || !Utterance) return false;
    synth.speak(new Utterance(notice.text));
    return true;
  } catch { return false; }
}

// A thread's finished turn becomes a spoken notice for this device ("mac" on the dashboard, "phone" on the phone page).
export const speakFinished = origin => turn => speakNotice(noticeFor({ origin, task: { state: turn.state, ranOn: "mac", result: { text: turn.text } } }));
