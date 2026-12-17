// The command screen's thread, shared by the phone page and the Mac dashboard. It only shows what the page tells it:
// commands go out through the page's own composer and outbox, and approvals stay on the cards and task pages.
// Nothing here is saved on the device.
const stateLines = { queued: "Waiting to start", running: "Working", blocked: "Needs you", completed: "Done", failed: "Did not finish", cancelled: "Stopped" };
const finished = new Set(["completed", "failed", "cancelled"]);
// A turn in one of these has nothing more coming, so New command may put it away.
const closed = new Set(["Already handled", "Not run", "Cancelled. Nothing was run."]);

export function createThread({ limit = 20, onChange = () => {}, onFinished = () => {} } = {}) {
  let turns = [];
  const byKey = key => turns.find(turn => turn.key === key);
  function push(turn, line) {
    if (!turn || !line || turn.steps.at(-1) === line) return false;
    // Before the Mac has the command, a retry goes back to the earlier line instead of repeating the pair.
    const earlier = turn.taskId ? -1 : turn.steps.indexOf(line);
    if (earlier >= 0) turn.steps.length = earlier + 1;
    else turn.steps.push(line);
    return true;
  }
  const changed = () => onChange();
  return {
    get turns() { return turns; },
    add(key, text, line) {
      let turn = byKey(key);
      if (!turn) {
        turn = { key, text, steps: [], taskId: null, state: null, canStop: false, reply: "" };
        turns = [...turns, turn].slice(-limit);
      }
      push(turn, line);
      changed();
    },
    step(key, line) { if (push(byKey(key), line)) changed(); },
    link(key, taskId) {
      const turn = byKey(key);
      if (!turn || turn.taskId) return;
      turn.taskId = taskId;
      push(turn, "Saved on your Mac");
      changed();
    },
    // Takes the Mac's task list and returns the tasks whose result or question is now worth reading.
    update(tasks) {
      const ready = [];
      let any = false;
      for (const turn of turns) {
        const task = turn.taskId && tasks?.find(item => item?.id === turn.taskId);
        if (!task) continue;
        const canStop = ["queued", "running"].includes(task.state) && !task.actionDispatched;
        if (turn.unread) {
          turn.unread = false;
          ready.push(task.id);
        }
        if (task.state === turn.state && canStop === turn.canStop) continue;
        if (task.state !== turn.state && (finished.has(task.state) || task.state === "blocked")) ready.push(task.id);
        Object.assign(turn, { state: task.state, canStop });
        push(turn, stateLines[task.state]);
        any = true;
      }
      if (any) changed();
      return ready;
    },
    // The result could not be read: ask for it again on the next check.
    missed(taskId) {
      const turn = turns.find(item => item.taskId === taskId);
      if (turn) turn.unread = true;
    },
    result(task) {
      const turn = turns.find(item => item.taskId === task?.id);
      if (!turn) return;
      // Slack, shared-file and Google MCP content is shown only on the task page, which clears it when hidden.
      const hidden = task.slackRead || task.approvedSlackReply || task.sharedFromMac || task.googleMcpReceipt;
      const files = Array.isArray(task.result?.files) ? task.result.files.filter(name => typeof name === "string") : [];
      turn.reply = hidden ? "Open the task to see the result."
        : [task.result?.text, files.length ? "Files: " + files.join(", ") : ""].filter(Boolean).join("\n");
      // The page that gave the command says the outcome once. Private content is never read aloud, only that it finished.
      if (!turn.spoken && finished.has(task.state)) {
        turn.spoken = true;
        onFinished({ state: task.state, text: hidden ? "" : String(task.result?.text ?? "") });
      }
      changed();
    },
    drop(key) {
      turns = turns.filter(turn => turn.key !== key);
      changed();
    },
    clearFinished() {
      turns = turns.filter(turn => !finished.has(turn.state) && !closed.has(turn.steps.at(-1)));
      changed();
    },
    clear() {
      turns = [];
      changed();
    },
    // True while a saved task may still move, so the page looks more often.
    active: () => turns.some(turn => turn.taskId && (turn.unread || !finished.has(turn.state) && turn.state !== "blocked")),
  };
}

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function turnNode(turn, { linkFor, onStop }) {
  const item = make("li", "turn");
  item.dataset.key = turn.key;
  const steps = make("ul", "turn-steps");
  steps.setAttribute("aria-label", "Progress");
  steps.append(...turn.steps.map(line => make("li", "", line)));
  const moving = turn.taskId ? ["queued", "running", null].includes(turn.state) : turn.steps.at(-1) === "Sending to your Mac";
  if (moving) steps.lastElementChild?.classList.add("current");
  item.append(make("p", "turn-command", turn.text), steps);
  if (turn.reply) item.append(make("p", "turn-reply", turn.reply));
  if (!turn.taskId) return item;
  const actions = make("div", "turn-actions");
  if (turn.canStop) {
    const stop = make("button", "secondary turn-stop", "Stop");
    stop.type = "button";
    stop.addEventListener("click", async () => {
      stop.disabled = true;
      await onStop(turn);
      stop.disabled = false;
    });
    actions.append(stop);
  }
  const link = make("a", "turn-open", turn.state === "blocked" ? "Review on the task" : "Open task");
  link.href = linkFor(turn.taskId);
  actions.append(link);
  item.append(actions);
  return item;
}

// Only turns that changed are redrawn, so focus and the reader's place stay put.
export function renderThread(list, thread, options) {
  const existing = new Map([...list.children].map(node => [node.dataset.key, node]));
  const last = list.lastElementChild;
  // The newest turn is kept in view when it arrives, and as it grows if the owner is still looking at it.
  const watching = !!last && last.getBoundingClientRect().top < innerHeight && last.getBoundingClientRect().bottom > 0;
  const nodes = thread.turns.map(turn => {
    const signature = JSON.stringify(turn);
    const current = existing.get(turn.key);
    if (current?.dataset.signature === signature) return current;
    const node = turnNode(turn, options);
    node.dataset.signature = signature;
    if (!current) node.classList.add("entering");
    else {
      if (current.contains(document.activeElement)) queueMicrotask(() => node.querySelector("button, a")?.focus());
      current.replaceWith(node);
    }
    return node;
  });
  for (const node of [...list.children]) if (!nodes.includes(node)) node.remove();
  nodes.forEach((node, index) => { if (list.children[index] !== node) list.insertBefore(node, list.children[index] ?? null); });
  list.hidden = !nodes.length;
  const newest = nodes.at(-1);
  if (newest && newest !== last && (!existing.has(newest.dataset.key) || watching)) newest.scrollIntoView({ block: "nearest" });
}

// Up to three suggestions above an empty composer. Choosing one only opens it where it can be reviewed.
export function renderChips(root, items, { onChoose, empty }) {
  const shown = (Array.isArray(items) ? items : []).filter(item => typeof item?.title === "string" && item.title).slice(0, 3);
  const signature = JSON.stringify(shown.map(item => [item.id, item.title]));
  if (root.dataset.signature !== signature) {
    root.dataset.signature = signature;
    root.replaceChildren(...shown.map(item => {
      const chip = make("button", "chip", item.title);
      chip.type = "button";
      chip.addEventListener("click", () => onChoose(item));
      return chip;
    }));
  }
  root.hidden = !shown.length || !empty;
}
