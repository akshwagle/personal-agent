// The connect section of the plugin sheet, shared by the phone page and the Mac dashboard.
// It draws one connection record and reports choices; `link` does the work:
//   link.list() -> { connections }          link.connect(name, answers) -> { result?, connections }
//   link.settle() -> { connections }        link.revoke(name) -> { connections }
//   link.signIn?(name)  link.openSetting?(step)     link.pollMs (default 2000)
// Nothing here ever holds a password or a token: a record carries only plain steps and short answers.

export const appKeyOf = name => String(name).trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");

const askKinds = ["question", "terms"];

/** What the screen needs to draw one record. `record` may be missing (never connected). */
export function connectModel(record, name) {
  const live = record && !record.revoked && record.status !== "none" ? record : null;
  const answers = live?.answers ?? {};
  const steps = (live?.requirements ?? []).filter(item => !item.key.startsWith("refused:")).map(item => ({
    key: item.key, kind: item.kind, label: item.label, url: item.url ?? null,
    done: item.done || (askKinds.includes(item.kind) && Boolean(answers[item.key])),
  }));
  const questions = steps.filter(item => askKinds.includes(item.kind) && !item.done);
  const waiting = steps.filter(item => !askKinds.includes(item.kind) && !item.done);
  const failure = live && ["refused", "failed"].includes(live.status) && live.failure
    ? { code: live.failure.code, next: live.failure.next, message: String(live.failure.message).replaceAll("{app}", name) } : null;
  let state = "none";
  if (live?.status === "connected") state = "connected";
  else if (failure) state = "failed";
  else if (live && questions.length && live.status !== "connecting") state = "asking";
  else if (live && (live.status === "connecting" || live.status === "needs-you")) state = "working";
  return { state, line: live?.label ?? "Not connected", steps, questions, waiting, failure };
}

/** The one-line status a catalog row shows under the description. */
export const rowLine = record => (record && !record.revoked && record.status !== "none" ? record.label : "Not connected");

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const button = (text, className, onClick) => {
  const node = make("button", className, text);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
};

// The failure table names a next step in words. Only the steps a page can really do become a button; the rest stay as a plain line.
const retry = new Set(["Try again", "Sign in again", "Connect", "Fix the answer"]);

export function renderConnect(root, { name }, link, { onChange } = {}) {
  const key = appKeyOf(name);
  let record = null;
  let direct = null; // The Mac's own failure from this press of Connect, until a list says otherwise.
  let signature = "";
  let busy = false;
  let polls = 0;
  let timer = null;
  // The status line is one node that stays in the page, so a screen reader announces each change to it. Only the part below it is redrawn.
  const statusNode = make("p", "connect-status");
  statusNode.setAttribute("role", "status");
  const body = make("div", "connect-body");
  root.replaceChildren(statusNode, body);

  const find = list => (list?.connections ?? []).find(item => item.appKey === key) ?? null;
  const take = body => { record = find(body); onChange?.(record); };

  async function act(work) {
    if (busy) return;
    busy = true;
    polls = 0;
    draw(true);
    try { await work(); }
    catch { direct = { message: "That did not work. Check that your Mac is reachable, then try again.", next: "Try again", code: "unreachable" }; }
    busy = false;
    draw(true);
    schedule();
  }
  const connect = answers => act(async () => {
    direct = null;
    const reply = await link.connect(name, answers);
    take(reply);
    // The Mac's own answer wins only when it carries words; otherwise the record's plain failure is shown.
    if (reply.result && reply.result.ok === false && reply.result.message && reply.result.next) direct = reply.result;
  });

  const focusable = (id, node) => { node.dataset.focus = id; return node; };

  function draw(force = false) {
    const model = connectModel(record, name);
    if (direct && model.state !== "connected") { model.failure = { code: direct.code, next: direct.next, message: direct.message }; model.state = "failed"; }
    const next = JSON.stringify([model, direct, busy]);
    if (!force && next === signature) return;
    signature = next;
    const focused = root.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    statusNode.textContent = busy && model.state === "none" ? `Connecting ${name}…` : model.line;
    statusNode.dataset.state = model.state;
    const parts = [];

    if (model.questions.length) parts.push(questionForm(model));
    if (model.steps.some(item => !askKinds.includes(item.kind))) parts.push(stepList(model));
    if (model.failure) parts.push(failureBlock(model.failure));

    const actions = make("div", "plugin-actions connect-actions");
    if (model.state === "connected") {
      actions.append(focusable("disconnect", button(`Disconnect ${name}`, "secondary plugin-danger", () => act(async () => { direct = null; take(await link.revoke(name)); }))),
        focusable("reconnect", button(`Reconnect ${name}`, "secondary", () => connect({}))));
    } else if (model.state === "working") {
      actions.append(focusable("cancel", button(`Cancel connecting ${name}`, "secondary", () => act(async () => { direct = null; take(await link.revoke(name)); }))));
    } else if (model.state === "none") {
      actions.append(focusable("connect", button(`Connect ${name}`, "primary", () => connect({}))));
    }
    if (actions.children.length) parts.push(actions);
    body.replaceChildren(...parts);
    if (focused) root.querySelector(`[data-focus="${CSS.escape(focused)}"]`)?.focus();
  }

  function questionForm(model) {
    const form = make("form", "agent-form connect-form");
    form.noValidate = true;
    form.setAttribute("aria-label", `Questions for ${name}`);
    const fields = model.questions.map(item => {
      const label = make("label", `agent-field${item.kind === "terms" ? " catalog-confirm" : ""}`);
      label.append(make("span", "", item.label));
      const input = make("input");
      input.name = item.key;
      input.dataset.focus = `q-${item.key}`;
      if (item.kind === "terms") input.type = "checkbox";
      else { input.type = "text"; input.maxLength = 200; input.autocomplete = "off"; }
      const problem = make("span", "plugin-failure");
      problem.setAttribute("role", "alert");
      // A mistake clears the moment the field is touched again.
      const clear = () => { problem.textContent = ""; input.removeAttribute("aria-invalid"); };
      input.addEventListener("focus", clear);
      input.addEventListener("input", clear);
      label.append(input, problem);
      return { item, input, problem, label };
    });
    form.append(make("p", "plugin-note", "Answer once. Your other device will not ask again."), ...fields.map(field => field.label));
    const submit = button(`Connect ${name}`, "primary", () => form.requestSubmit());
    submit.type = "submit";
    submit.dataset.focus = "connect-submit";
    const row = make("div", "plugin-actions");
    row.append(submit);
    form.append(row);
    form.addEventListener("submit", event => {
      event.preventDefault();
      const answers = {};
      let first = null;
      for (const { item, input, problem } of fields) {
        const value = item.kind === "terms" ? (input.checked ? "yes" : "") : input.value.trim();
        if (!value) {
          problem.textContent = item.kind === "terms" ? "Tick the box to continue." : "This answer is needed.";
          input.setAttribute("aria-invalid", "true");
          first ??= input;
        } else answers[item.key] = value;
      }
      if (first) { first.focus(); return; }
      void connect(answers);
    });
    return form;
  }

  function stepList(model) {
    const list = make("ul", "connect-steps");
    list.setAttribute("aria-label", `Steps to connect ${name}`);
    for (const step of model.steps.filter(item => !askKinds.includes(item.kind))) {
      const row = make("li", `connect-step${step.done ? " is-done" : ""}`);
      row.append(make("span", "connect-step-label", step.label), make("span", "connect-step-state", step.done ? "Done" : "Waiting"));
      if (!step.done && step.kind === "sign-in" && step.url) {
        const open = button(`Open sign-in for ${name}`, "secondary", () => window.open(step.url, "_blank", "noopener"));
        open.dataset.focus = `step-${step.key}`;
        row.append(open);
      } else if (!step.done && step.kind === "os-permission" && link.openSetting) {
        const open = button("Open the setting", "secondary", () => link.openSetting(step));
        open.dataset.focus = `step-${step.key}`;
        row.append(open);
      }
      list.append(row);
    }
    return list;
  }

  function failureBlock(problem) {
    const block = make("div", "connect-failure");
    const message = make("p", "plugin-failure", problem.message);
    message.setAttribute("role", "alert");
    block.append(message);
    const run = retry.has(problem.next) ? () => connect({})
      : problem.next === "Use website sign-in" && link.signIn ? () => act(async () => { await link.signIn(name); })
      : problem.next === "Open the setting" && link.openSetting ? () => link.openSetting({ key: "failure" })
      : null;
    if (run) { const next = button(problem.next, "primary", run); next.dataset.focus = "failure-next"; block.append(next); }
    else block.append(make("p", "plugin-note", `Next: ${problem.next}.`));
    return block;
  }

  // Polling stops once the sheet is closed or gone, and only one timer is ever pending.
  const showing = () => root.isConnected && (root.closest("dialog")?.open ?? true);
  function schedule() {
    clearTimeout(timer);
    const model = connectModel(record, name);
    if (model.state !== "working" || !showing() || polls > 150) return;
    polls += 1;
    timer = setTimeout(async () => {
      if (busy || !showing()) return;
      try { take(await link.settle()); direct = null; } catch { /* the next pass tries again */ }
      draw();
      schedule();
    }, link.pollMs ?? 2000);
  }

  draw(true);
  link.list().then(body => { take(body); draw(); schedule(); }).catch(() => draw());
  return { refresh: async () => { take(await link.list()); draw(); } };
}
