// The Plugins list and its sheet, shared by the phone page and the Mac dashboard. It only draws and reports choices:
// the page decides how to connect, and nothing here can disconnect an account.
import { appKeyOf, renderConnect, rowLine } from "./connect-view.js";
const views = new WeakMap();
const logoPath = /^\/assets\/plugins\/[a-z0-9-]+\.svg$/;
const readLabels = { gmail: "Read inbox summaries", calendar: "Read calendar events", drive: "Find owned files",
  slack: "Read a selected channel and date range", github: "Read a selected repository or issue" };

export function pluginCapabilities(plugin, writes, { phone = false, slackRead = false } = {}) {
  const label = readLabels[plugin.id];
  if (!label) return [];
  const readsHere = !phone || plugin.id === "slack";
  const readStatus = readsHere ? (phone ? slackRead ? "Scoped access" : "Enable on Mac" : plugin.connected ? "Scoped access" : "Link read account") : "Use the Mac app";
  const ready = key => writes?.[key]?.status === "connected";
  const destinations = Array.isArray(writes?.destinations) ? writes.destinations : [];
  const table = {
    gmail: [["Send reviewed mail", ready("gmail")]],
    calendar: [["Create an event on the linked calendar", ready("calendar")]],
    drive: [["Create a limited-access folder", ready("drive")], ["Upload a text file", ready(phone ? "driveUpload" : "drive")],
      ["Replace approved file text", ready("driveText")], ["Share approved file with a Viewer", ready("driveShare")]],
    slack: [["Reply in a thread", destinations.some(item => !phone || item.reply === true)],
      ["Post to a public channel", destinations.some(item => item.channelPost === true)],
      ["Send in an existing direct conversation", destinations.some(item => item.dm === true)]],
    github: [...(phone ? [] : [["Publish a reviewed branch", ready("github")], ["Open a draft pull request", ready("githubPullRequest")],
      ["Comment or label an approved issue", ready("githubIssue")], ["Update a repository description", ready("githubDescription")]]),
      ["Create an unpublished draft release", ready("githubRelease")]],
  };
  return [{ label, type: "Read", status: readStatus }, ...table[plugin.id].map(([label, available]) => ({ label, type: "Write",
    status: available ? "Ready for exact review" : phone ? "Enable on Mac" : "Link write access" }))];
}

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, className, onClick) {
  const node = make("button", className, text);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function logo(plugin, alt) {
  const image = make("img", "plugin-logo");
  if (logoPath.test(plugin.logo)) image.src = plugin.logo;
  image.alt = alt;
  image.width = image.height = 40;
  return image;
}

function viewFor(root) {
  let view = views.get(root);
  if (view) return view;
  const list = make("ul", "plugin-list");
  list.setAttribute("aria-label", "Apps");
  const sheet = make("dialog", "plugin-sheet");
  sheet.setAttribute("aria-labelledby", `${root.id || "plugin"}-sheet-title`);
  root.replaceChildren(list, sheet);
  view = { root, list, sheet, plugins: [], handlers: {}, signature: "", openId: null };
  // A press on the dimmed page closes the sheet.
  sheet.addEventListener("click", event => { if (event.target === sheet) sheet.close(); });
  sheet.addEventListener("close", () => {
    // The list may have been redrawn while the sheet was open, so focus goes back by plugin, not by node.
    const id = view.openId;
    view.openId = null;
    sheet.replaceChildren();
    if (id) view.list.querySelector(`[data-plugin="${id}"] button`)?.focus();
  });
  views.set(root, view);
  return view;
}

export function renderPlugins(root, plugins, { onConnect, onManage, onToggleNotify, onAsk, onCapabilities } = {}) {
  const view = viewFor(root);
  view.handlers = { onConnect, onManage, onToggleNotify, onAsk, onCapabilities };
  view.plugins = (Array.isArray(plugins) ? plugins : []).filter(plugin => /^[a-z0-9-]{1,40}$/.test(plugin?.id));
  if (!view.plugins.length) closePluginSheet(root);
  drawList(view);
}

function drawList(view) {
  const { root } = view;
  const signature = JSON.stringify(view.plugins.map(({ id, label, about, logo: path, connected, connecting, waiting }) => [id, label, about, path, connected, connecting, waiting]));
  if (signature === view.signature) return;
  view.signature = signature;
  const heading = root.dataset.heading || "h2";
  const focused = view.list.contains(document.activeElement) ? document.activeElement.closest("[data-plugin]")?.dataset.plugin : null;
  view.list.replaceChildren(...view.plugins.map(plugin => {
    const item = make("li", "plugin-card");
    item.dataset.plugin = plugin.id;
    const text = make("div", "plugin-text");
    text.append(make(heading, "plugin-name", plugin.label), make("p", "plugin-about", plugin.about));
    const waiting = plugin.waiting && !plugin.connected;
    const label = plugin.connecting ? "Connecting…" : plugin.connected ? "Manage" : waiting ? "Waiting for your Mac" : "Connect";
    const action = button(label, "secondary", () => {
      if (plugin.connected) openPluginSheet(root, plugin.id, view.handlers.onManage?.(plugin.id));
      else view.handlers.onConnect?.(plugin.id);
    });
    if (plugin.connecting) action.disabled = true;
    else action.setAttribute("aria-label", waiting ? `${label}: ${plugin.label}` : `${label} ${plugin.label}`);
    item.append(logo(plugin, plugin.label), text, action);
    return item;
  }));
  if (focused) view.list.querySelector(`[data-plugin="${focused}"] button`)?.focus();
}

function title(view, plugin, text) {
  const header = make("div", "plugin-sheet-header");
  const heading = make("h2", "plugin-sheet-title", text);
  heading.id = view.sheet.getAttribute("aria-labelledby");
  header.append(logo(plugin, ""), heading);
  return header;
}

function toggle(view, plugin) {
  const label = make("label", "plugin-toggle");
  const box = make("input");
  box.type = "checkbox";
  box.setAttribute("role", "switch");
  box.checked = plugin.notify !== false;
  label.append(make("span", "", `Notifications from ${plugin.label}`), box);
  const failure = make("p", "plugin-failure");
  failure.setAttribute("role", "alert");
  box.addEventListener("change", async () => {
    const wanted = box.checked;
    const focused = document.activeElement === box;
    box.disabled = true;
    failure.textContent = "";
    try {
      await view.handlers.onToggleNotify?.(plugin.id, wanted);
      const current = view.plugins.find(item => item.id === plugin.id);
      if (current) current.notify = wanted;
    } catch {
      box.checked = !wanted;
      failure.textContent = "The switch was not saved. Check that your Mac is reachable, then try again.";
    }
    box.disabled = false;
    // Disabling the switch while it saved dropped focus to the page.
    if (focused && box.isConnected && (document.activeElement === document.body || document.activeElement === view.sheet)) box.focus();
  });
  return [label, failure];
}

function confirmDisconnect(view, plugin) {
  // One command and several links: Terminal removes the one you pick, and the rest stay.
  const several = plugin.links > 1 && plugin.disconnect?.length === 1;
  const question = several ? `Disconnect one ${plugin.label} connection?`
    : plugin.account ? `Disconnect ${plugin.label} from ${plugin.account}?` : `Disconnect ${plugin.label}?`;
  const commands = make("pre", "plugin-command");
  commands.append(make("code", "", (plugin.disconnect ?? []).join("\n")));
  const keep = button(`Keep ${plugin.label} connected`, "secondary", () => view.sheet.close());
  view.sheet.replaceChildren(title(view, plugin, question),
    ...(several ? [make("p", "", `This removes one connection at a time. Terminal asks which one.${plugin.account ? ` Linked now: ${plugin.account}.` : ""}`)] : []),
    make("p", "", "To disconnect, run this in Terminal on your Mac, from the Personal Agent folder. It asks you to confirm there."),
    commands,
    make("p", "plugin-note", `${plugin.label} stays connected until you do.`),
    keep);
  keep.focus();
}

// On the phone, a link is asked for here and made on the Mac.
function askMac(view, plugin) {
  const status = make("p", "plugin-waiting", plugin.waiting ? "Waiting for your Mac" : "");
  status.setAttribute("role", "status");
  if (plugin.waiting) return [status];
  const failure = make("p", "plugin-failure");
  failure.setAttribute("role", "alert");
  const ask = button("Ask your Mac to connect", "primary plugin-ask", async () => {
    ask.disabled = true;
    failure.textContent = "";
    try {
      await view.handlers.onAsk(plugin.id);
      const current = view.plugins.find(item => item.id === plugin.id);
      if (current) current.waiting = true;
      drawList(view);
      status.textContent = "Waiting for your Mac";
      ask.remove();
    } catch {
      ask.disabled = false;
      failure.textContent = "Your Mac was not asked. Check that it is reachable, then try again.";
    }
  });
  return [ask, status, failure];
}

// "Your phone asked to connect an app on this Mac." Yes shows how this device links the app; nothing is run or copied.
export function renderOffers(root, offers, { onAnswer, onDetails } = {}) {
  const shown = Array.isArray(offers) ? offers : [];
  const signature = JSON.stringify(shown.map(({ id, state }) => [id, state]));
  root.hidden = !shown.length;
  if (root.dataset.signature === signature) return;
  root.dataset.signature = signature;
  root.replaceChildren(...shown.map(offer => {
    const card = make("section", "connect-offer");
    const asked = offer.to === "mac" ? `Your phone asked to connect ${offer.label} on this Mac`
      : `Your Mac asked to connect ${offer.label} on this phone`;
    const question = make("h2", "connect-offer-question", asked);
    question.id = `offer-${offer.id}`;
    card.setAttribute("aria-labelledby", question.id);
    card.tabIndex = -1;
    card.append(question);
    if (offer.account) card.append(make("p", "plugin-account", `Account: ${offer.account}`));
    const failure = make("p", "plugin-failure");
    failure.setAttribute("role", "alert");
    const actions = make("div", "connect-offer-actions");
    const answer = (text, value, className) => button(text, className, async () => {
      for (const node of actions.children) node.disabled = true;
      failure.textContent = "";
      try { await onAnswer?.(offer.id, value); }
      catch { failure.textContent = "The answer was not saved. Reload this page, then try again."; }
      for (const node of actions.children) node.disabled = false;
    });
    if (offer.state === "accepted" && offer.signIn) {
      const commands = make("pre", "plugin-command");
      commands.append(make("code", "", offer.signIn.commands.join("\n")));
      card.append(make("p", "", `To connect ${offer.label}, run this in Terminal on your Mac, from the Personal Agent folder.`), commands,
        make("p", "plugin-note", offer.signIn.note));
      if (offer.signIn.accountHint) card.append(make("p", "plugin-note", `Sign in as ${offer.signIn.accountHint}.`));
      if (onDetails) actions.append(button("Show connection details", "secondary", () => onDetails(offer.pluginId)));
    } else {
      actions.append(answer("Yes", "yes", "primary"));
    }
    actions.append(answer("Not now", "no", "secondary"));
    card.append(actions, failure);
    return card;
  }));
}

// Shows what is known about one plugin: Manage when it is linked, otherwise how to connect it.
export function openPluginSheet(root, id, extra) {
  const view = viewFor(root);
  const plugin = view.plugins.find(item => item.id === id);
  if (!plugin) return;
  const body = [title(view, plugin, plugin.label)];
  if (plugin.connected) {
    body.push(make("p", "plugin-account", plugin.account ? `Account: ${plugin.account}` : "Linked to the account saved on your Mac."));
  } else {
    body.push(make("p", "", `Connect ${plugin.label} on your Mac. Open Plugins there and choose Connect next to ${plugin.label}.`));
    if (view.handlers.onAsk) body.push(...askMac(view, plugin));
  }
  body.push(...toggle(view, plugin));
  if (extra) body.push(extra);
  if (view.handlers.onCapabilities) {
    const access = make("details", "plugin-access");
    const status = make("p", "plugin-note");
    status.setAttribute("role", "status");
    const list = make("ul", "info-list");
    access.append(make("summary", "", "Read and write access"), list, status);
    let revision = 0;
    access.addEventListener("toggle", async () => {
      const request = ++revision;
      if (!access.open) return;
      list.replaceChildren();
      status.textContent = "Checking access…";
      try {
        const rows = await view.handlers.onCapabilities(plugin);
        if (!access.isConnected || request !== revision) return;
        list.replaceChildren(...rows.map(({ type, label, status }) => make("li", "", `${type} · ${label} · ${status}`)));
        status.textContent = "Review the specific action before it runs.";
      } catch {
        if (access.isConnected && request === revision) status.textContent = "Access could not be checked. Close and reopen to retry.";
      }
    });
    body.push(access);
  }
  const actions = make("div", "plugin-actions");
  if (plugin.connected) actions.append(button(`Disconnect ${plugin.label}`, "secondary plugin-danger", () => confirmDisconnect(view, plugin)));
  actions.append(button("Close", "secondary", () => view.sheet.close()));
  body.push(actions);
  view.sheet.replaceChildren(...body);
  view.openId = id;
  if (!view.sheet.open) view.sheet.showModal();
}

// True when a sheet was open, so Android's back key can stop there.
export function closePluginSheet(root) {
  const sheet = views.get(root)?.sheet;
  if (!sheet?.open) return false;
  sheet.close();
  return true;
}

// "Your agents": agents the owner added. Everything about one comes from outside, so it is drawn as text only,
// and an icon is painted from bounded PNG bytes onto a canvas, never loaded as a document or from a site.
const agentViews = new WeakMap();

function agentIcon(agent) {
  const letter = make("span", "agent-icon", String(agent.name ?? "?").slice(0, 1).toUpperCase());
  letter.setAttribute("aria-hidden", "true");
  if (typeof agent.icon !== "string" || !/^iVBORw0KGgo[A-Za-z0-9+/]+=*$/.test(agent.icon) || agent.icon.length > 90_000) return letter;
  const canvas = make("canvas", "agent-icon");
  canvas.width = canvas.height = 40;
  canvas.setAttribute("aria-hidden", "true");
  const bytes = Uint8Array.from(atob(agent.icon), character => character.charCodeAt(0));
  createImageBitmap(new Blob([bytes], { type: "image/png" }))
    .then(image => canvas.getContext("2d").drawImage(image, 0, 0, 40, 40))
    .catch(() => canvas.replaceWith(letter));
  return canvas;
}

function sheetHeading(view, text, agent) {
  const header = make("div", "plugin-sheet-header");
  const heading = make("h2", "plugin-sheet-title", text);
  heading.id = view.sheet.getAttribute("aria-labelledby");
  heading.tabIndex = -1;
  if (agent) header.append(agentIcon(agent));
  header.append(heading);
  return header;
}

function showSheet(view, ...body) {
  view.sheet.replaceChildren(...body);
  if (!view.sheet.open) view.sheet.showModal();
}

function failureLine() {
  const line = make("p", "plugin-failure");
  line.setAttribute("role", "alert");
  return line;
}

function agentViewFor(root) {
  let view = agentViews.get(root);
  if (view) return view;
  const heading = make(root.dataset.heading || "h2", "agent-heading", "Your agents");
  const empty = make("p", "plugin-note", "Agents you add appear here. Your agent can send them work, and asks you before it does.");
  const list = make("ul", "plugin-list");
  list.setAttribute("aria-label", "Your agents");
  const add = button("Add your own agent", "secondary agent-add", () => chooseSource(view));
  const failure = failureLine();
  const sheet = make("dialog", "plugin-sheet agent-sheet");
  sheet.setAttribute("aria-labelledby", `${root.id || "agent"}-sheet-title`);
  sheet.addEventListener("click", event => { if (event.target === sheet) sheet.close(); });
  sheet.addEventListener("close", () => { sheet.replaceChildren(); view.step++; });
  root.replaceChildren(heading, empty, list, add, failure, sheet);
  view = { list, empty, failure, sheet, add, handlers: {}, signature: "", step: 0 };
  agentViews.set(root, view);
  return view;
}

function chooseSource(view) {
  const choices = make("div", "agent-choices");
  choices.append(button("Paste a link", "secondary", () => linkForm(view)));
  if (view.handlers.folders) choices.append(button("Choose a folder on this Mac", "secondary", () => folderForm(view)));
  showSheet(view, sheetHeading(view, "Add your own agent"),
    make("p", "", "An agent that speaks A2A or MCP. Nothing runs until you add it."), choices,
    button("Cancel", "text-button", () => view.sheet.close()));
}

function field(text, type, attributes) {
  const label = make("label", "agent-field", text);
  const input = make("input");
  input.type = type;
  Object.assign(input, { autocomplete: "off", spellcheck: false, autocapitalize: "off", ...attributes });
  label.append(input);
  return [label, input];
}

function sourceForm(view, title, fields, read) {
  const form = make("form", "agent-form");
  form.noValidate = true;
  const failure = failureLine();
  const submit = make("button", "primary", "Show the agent");
  submit.type = "submit";
  form.append(...fields.map(([label]) => label), failure, submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const source = read();
    if (!source) {
      failure.textContent = "Fill in the field above first.";
      fields[0][1].focus();
      return;
    }
    const step = ++view.step;
    submit.disabled = true;
    submit.textContent = "Reading the agent…";
    failure.textContent = "";
    try {
      const preview = await view.handlers.onPreview(source);
      if (step === view.step) previewCard(view, source, preview);
    } catch (error) {
      failure.textContent = error?.message || "The agent could not be read. Check the link and try again.";
    }
    submit.disabled = false;
    submit.textContent = "Show the agent";
  });
  showSheet(view, sheetHeading(view, title), form, button("Cancel", "text-button", () => view.sheet.close()));
  fields[0][1].focus();
}

function linkForm(view) {
  const link = field("Agent link", "url", { placeholder: "https://…", maxLength: 2000 });
  const token = field("Access token, if the agent needs one", "password", { maxLength: 4096 });
  sourceForm(view, "Paste a link", [link, token], () => {
    const url = link[1].value.trim();
    return url ? { url, ...(token[1].value ? { token: token[1].value } : {}) } : null;
  });
}

function folderForm(view) {
  const path = field("Folder path on this Mac", "text", { placeholder: "~/agents/invoice-helper", maxLength: 1000 });
  sourceForm(view, "Choose a folder on this Mac", [path], () => path[1].value.trim() ? { folder: path[1].value.trim() } : null);
}

function listed(title, items) {
  const section = make("div", "agent-section");
  const list = make("ul");
  list.append(...items.map(([name, about]) => {
    const item = make("li");
    item.append(make("strong", "", name));
    if (about) item.append(document.createTextNode(` — ${about}`));
    return item;
  }));
  section.append(make("h3", "", title), list);
  return section;
}

function permissionRows(preview) {
  const { network = [], folders = [], sendsOutside } = preview.permissions ?? {};
  const declared = preview.local ? "Says it uses" : "Sends to";
  return [[declared, network.join(", ") || "no websites"], ["Folders", folders.join(", ") || "none listed"],
    ["Sends information outside", sendsOutside ? "yes" : "says no"]];
}

function previewCard(view, source, preview) {
  const body = [sheetHeading(view, preview.name, preview), make("p", "", preview.description || "No description."),
    make("p", "plugin-account", preview.local ? `Folder: ${preview.where}` : `Address: ${preview.where}`)];
  const what = preview.kind === "mcp" ? "Tools" : "Skills";
  body.push(preview.skills?.length ? listed(what, preview.skills.map(skill => [skill.name, skill.description]))
    : make("p", "plugin-note", preview.local ? "Its tools are listed after you add it. The program is not run before that." : "It lists no skills."));
  if (preview.command) {
    const command = make("pre", "plugin-command");
    command.append(make("code", "", preview.command.join(" ")));
    body.push(make("h3", "", "Command it runs"), command);
  }
  body.push(listed("Permissions", permissionRows(preview)), make("p", "agent-notice", preview.notice));
  const failure = failureLine();
  const add = button("Add agent", "primary", async () => {
    add.disabled = true;
    add.textContent = "Adding…";
    failure.textContent = "";
    try {
      await view.handlers.onAdd({ ...source, digest: preview.digest });
      view.sheet.close();
      view.add.focus();
    } catch (error) {
      add.disabled = false;
      add.textContent = "Add agent";
      failure.textContent = error?.message || "The agent was not added. Try again.";
    }
  });
  const actions = make("div", "plugin-actions");
  actions.append(add, button("Cancel", "secondary", () => view.sheet.close()));
  body.push(failure, actions);
  showSheet(view, ...body);
  view.sheet.querySelector(".plugin-sheet-title").focus();
}

function confirmRemove(view, agent) {
  const failure = failureLine();
  const remove = button(`Remove ${agent.name}`, "secondary plugin-danger", async () => {
    remove.disabled = true;
    failure.textContent = "";
    try {
      await view.handlers.onRemove(agent.id);
      view.sheet.close();
      view.add.focus();
    } catch (error) {
      remove.disabled = false;
      failure.textContent = error?.message || "The agent was not removed. Try again.";
    }
  });
  const keep = button(`Keep ${agent.name}`, "secondary", () => view.sheet.close());
  const actions = make("div", "plugin-actions");
  actions.append(remove, keep);
  showSheet(view, sheetHeading(view, `Remove ${agent.name}?`, agent),
    make("p", "", "It stops now, and its saved access token is deleted."), failure, actions);
  keep.focus();
}

function agentCard(view, agent) {
  const item = make("li", "agent-card");
  item.dataset.agent = agent.id;
  const text = make("div", "plugin-text");
  text.append(make("p", "plugin-name", agent.name), make("p", "plugin-about", agent.description));
  const controls = make("div", "agent-controls");
  // The phone shows a program on the Mac but cannot change it.
  if (agent.local && !view.handlers.folders) controls.append(make("span", "plugin-note", agent.enabled ? "On · change it on your Mac" : "Off · change it on your Mac"));
  else {
    const label = make("label", "agent-switch");
    const box = make("input");
    box.type = "checkbox";
    box.setAttribute("role", "switch");
    box.checked = agent.enabled;
    label.append(box, make("span", "", `Use ${agent.name}`));
    box.addEventListener("change", async () => {
      box.disabled = true;
      view.failure.textContent = "";
      try { await view.handlers.onEnable(agent.id, box.checked); }
      catch (error) {
        box.checked = !box.checked;
        view.failure.textContent = error?.message || "The switch was not saved. Try again.";
      }
      box.disabled = false;
    });
    const remove = button("Remove", "text-button", () => confirmRemove(view, agent));
    remove.setAttribute("aria-label", `Remove ${agent.name}`);
    controls.append(label, remove);
  }
  item.append(agentIcon(agent), text, controls);
  return item;
}

export function renderAgents(root, agents, handlers = {}) {
  const view = agentViewFor(root);
  view.handlers = handlers;
  const rows = (Array.isArray(agents) ? agents : []).filter(agent => /^[a-f0-9-]{36}$/.test(agent?.id));
  const signature = JSON.stringify(rows.map(({ id, name, description, enabled, local }) => [id, name, description, enabled, local]));
  view.empty.hidden = rows.length > 0;
  view.list.hidden = rows.length === 0;
  if (signature === view.signature) return;
  view.signature = signature;
  view.list.replaceChildren(...rows.map(agent => agentCard(view, agent)));
}

export function closeAgentSheet(root) {
  const sheet = agentViews.get(root)?.sheet;
  if (!sheet?.open) return false;
  sheet.close();
  return true;
}

// The agent steps of one task, and the one waiting for the owner, shown with exactly what it would send.
export function renderAgentTask(root, task, { onDecide } = {}) {
  const steps = Array.isArray(task?.result?.agentSteps) ? task.result.agentSteps : [];
  const approval = task?.state === "blocked" ? task.result?.agentApproval : null;
  const signature = JSON.stringify([task?.id ?? null, steps, approval ?? null, task?.result?.text ?? null]);
  root.hidden = !steps.length && !approval;
  if (root.dataset.signature === signature) return;
  root.dataset.signature = signature;
  const body = [];
  if (steps.length) {
    const list = make("ol", "agent-steps");
    list.append(...steps.map(step => {
      const item = make("li");
      item.append(make("strong", "", `${step.agent}${step.tool ? ` · ${step.tool}` : ""}`),
        make("span", "agent-step-state", step.status === "done" ? "Answered" : "Did not finish"),
        make("p", "agent-sent", `Sent: ${step.sent ?? ""}`));
      if (step.text !== task.result.text) item.append(make("p", "agent-answer", step.text));
      return item;
    }));
    body.push(make("h3", "", "Agent steps"), list);
  }
  if (approval) {
    const content = make("pre", "plugin-command");
    content.append(make("code", "", approval.content));
    const failure = failureLine();
    const actions = make("div", "connect-offer-actions");
    const decide = (text, decision, className) => button(text, className, async () => {
      for (const node of actions.children) node.disabled = true;
      failure.textContent = "";
      try { await onDecide?.(task.id, approval.digest, decision); }
      catch (error) {
        for (const node of actions.children) node.disabled = false;
        failure.textContent = error?.message || "Your answer was not saved. Reload, then try again.";
      }
    });
    actions.append(decide("Approve step", "approve", "primary"), decide("Decline", "decline", "secondary"));
    const card = make("div", "connect-offer agent-approval");
    card.append(make("h3", "connect-offer-question", `Let ${approval.agent} ${approval.tool ? `run ${approval.tool}` : "receive this message"}?`),
      make("p", "plugin-note", approval.where), content, failure, actions);
    body.push(card);
  }
  root.replaceChildren(...body);
}

// Typing "@" at the start of a command offers the agents by name.
export function attachMentions(input, load) {
  const box = make("div", "agent-mentions");
  box.hidden = true;
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", "Your agents");
  input.after(box);
  let agents = null;
  let loadedAt = 0;
  async function update() {
    const typed = /^@([^\n]{0,60})$/.exec(input.value)?.[1].toLowerCase();
    if (typed === undefined) {
      box.hidden = true;
      return;
    }
    if (!agents || Date.now() - loadedAt > 10_000) {
      try {
        agents = await load();
        loadedAt = Date.now();
      } catch { agents ??= []; } // No suggestions while the Mac is away; the command can still be typed.
    }
    const now = /^@([^\n]{0,60})$/.exec(input.value)?.[1].toLowerCase();
    const matches = now === undefined ? [] : agents.filter(agent => agent.enabled && agent.name.toLowerCase().startsWith(now));
    box.replaceChildren(...matches.slice(0, 5).map(agent => button(`@${agent.name}`, "secondary", () => {
      input.value = `@${agent.name} `;
      box.hidden = true;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    })));
    box.hidden = !matches.length;
  }
  input.addEventListener("input", () => { void update(); });
}

// ---- Plugin catalog: rows to browse, a + to add, and the questions the agent needs once you add one. ----
// It only draws and reports choices. `api` does the work: api("start", id), api("add", id, answers), api("remove", id).
const checkIcon = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5.2 8.2l1.9 1.9 3.7-3.9" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const plusIcon = '<svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true"><path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

function iconNode(markup, label) {
  const span = make("span", "catalog-icon");
  span.innerHTML = markup;
  if (label) { span.setAttribute("role", "img"); span.setAttribute("aria-label", label); }
  return span;
}

export function renderCatalog(root, plugins, api) {
  // `api.link` (optional) carries the connection records. Without it the list is exactly as before.
  const lines = new Map();
  const list = make("ul", "plugin-list catalog-list");
  list.setAttribute("aria-label", "Apps you can add as plugins");
  const sheet = make("dialog", "catalog-sheet");
  sheet.addEventListener("click", event => { if (event.target === sheet) sheet.close(); });
  let opener = null;
  sheet.addEventListener("close", () => { sheet.replaceChildren(); opener?.focus(); });
  // Hundreds of apps are listed, so a filter sits above them. A redraw after an add keeps what was typed.
  const filterLabel = make("label", "catalog-filter");
  filterLabel.append(make("span", "", "Filter apps"));
  const filter = make("input");
  filter.type = "search";
  filter.autocomplete = "off";
  filter.value = api.filter ?? "";
  filterLabel.append(filter);
  const none = make("p", "plugin-note", "No app matches that filter.");
  none.hidden = true;
  const applyFilter = () => {
    api.filter = filter.value;
    const words = filter.value.trim().toLowerCase();
    let shown = 0;
    for (const row of list.children) { const match = !words || row.textContent.toLowerCase().includes(words); row.hidden = !match; if (match) shown += 1; }
    none.hidden = shown > 0;
  };
  filter.addEventListener("input", applyFilter);
  root.replaceChildren(filterLabel, list, none, sheet);

  const refresh = next => renderCatalog(root, next.plugins, api);

  async function openAdd(plugin, trigger) {
    opener = trigger;
    const title = make("h2", "plugin-sheet-title", plugin.added ? `${plugin.name} is added` : `Add ${plugin.name}`);
    title.id = `catalog-${plugin.id}-title`;
    sheet.setAttribute("aria-labelledby", title.id);
    const header = make("div", "plugin-sheet-header");
    header.append(tile(plugin), title);
    sheet.replaceChildren(header, make("p", "plugin-note", "Loading the questions…"));
    if (!sheet.open) sheet.showModal();
    let start;
    try { start = await api.start(plugin.id); }
    catch { sheet.replaceChildren(header, make("p", "plugin-failure", "The questions did not load. Check that your Mac is reachable, then try again."), button("Close", "secondary", () => sheet.close())); return; }
    drawForm(plugin, header, start);
  }

  // One short line under the description: where the app is connected, or that it is not. It follows the record in the sheet.
  const setLine = (plugin, record) => {
    const line = list.querySelector(`[data-plugin="${CSS.escape(plugin.id)}"] .catalog-status`);
    if (line) { line.textContent = rowLine(record); line.dataset.state = record?.status ?? "none"; }
  };

  function drawForm(plugin, header, start) {
    const form = make("form", "agent-form catalog-form");
    form.noValidate = true;
    const fields = start.questions.map(question => {
      const label = make("label", "agent-field");
      label.append(make("span", "", question.label + (question.required ? "" : " (optional)")));
      let input;
      if (question.kind === "confirm") {
        input = make("input");
        input.type = "checkbox";
        label.classList.add("catalog-confirm");
      } else if (question.kind === "choice") {
        input = make("select");
        input.append(new Option(question.required ? "Choose one" : "No preference", ""));
        for (const option of question.options) input.append(new Option(option, option));
      } else {
        input = make("input");
        input.type = question.kind === "url" ? "url" : "text";
        input.autocomplete = "off";
        input.maxLength = 200;
      }
      input.name = question.key;
      const problem = make("span", "plugin-failure");
      problem.setAttribute("role", "alert");
      if (question.help) { const help = make("span", "plugin-note", question.help); label.append(help); }
      label.append(input, problem);
      return { question, input, problem, label };
    });
    const failure = make("p", "plugin-failure");
    failure.setAttribute("role", "alert");
    const submit = button(`Add ${plugin.name}`, "primary", () => {});
    submit.type = "submit";
    form.append(make("p", "plugin-note", fields.length ? "Your agent needs a few answers before it can use this app. Everything stays on your devices." : "Nothing more is needed."),
      ...fields.map(field => field.label));
    if (start.signIn) form.append(make("p", "agent-notice", start.signIn));
    const actions = make("div", "plugin-actions");
    actions.append(button("Cancel", "secondary", () => sheet.close()), submit);
    if (plugin.added) actions.prepend(button(`Remove ${plugin.name}`, "secondary plugin-danger", async () => {
      try { refresh(await api.remove(plugin.id)); sheet.close(); } catch { failure.textContent = "That did not work. Try again."; }
    }));
    if (plugin.canConnect && api.connect) {
      // The service's own sign-in happens in the owner's browser. Whatever the service needs is asked there, at this moment.
      const status = make("p", "plugin-note", "");
      status.setAttribute("role", "status");
      const connect = button(`Connect ${plugin.name}`, "primary", async () => {
        connect.disabled = true;
        status.textContent = "";
        try {
          let result = await api.connect(plugin.id);
          status.textContent = result.message ?? "";
          for (let waited = 0; result.state === "waiting" && waited < 150 && connect.isConnected; waited += 1) {
            await new Promise(resolve => setTimeout(resolve, 2000));
            result = await api.connection(plugin.id);
            status.textContent = result.message ?? "";
          }
          if (result.state === "connected") connect.textContent = `Reconnect ${plugin.name}`;
        } catch (error) { status.textContent = error?.message || "The connection did not start. Try again."; }
        connect.disabled = false;
      });
      form.append(connect, status);
      api.connection?.(plugin.id).then(result => { if (result.state === "connected") { connect.textContent = `Reconnect ${plugin.name}`; status.textContent = "Connected."; } }).catch(() => {});
    }
    if (plugin.canSignIn && api.signIn) {
      const note = make("p", "plugin-note", "");
      note.setAttribute("role", "status");
      const signIn = button(`Sign in to ${plugin.name}`, "secondary", async () => {
        signIn.disabled = true;
        note.textContent = "";
        try {
          const result = await api.signIn(plugin.id);
          note.textContent = result.alreadyOpen ? "The sign-in window is already open on your Mac." : "A window opened on your Mac. Sign in there yourself, then close it. The agent never sees your password.";
        } catch (error) { note.textContent = error?.message || "The sign-in window did not open. Try again."; }
        signIn.disabled = false;
      });
      form.append(signIn, note);
    }
    form.append(failure, actions);
    // The connect section: its own steps, a live status line, plain failures with one next button, Disconnect and Reconnect.
    const section = api.link && !plugin.canConnect ? make("section", "connect-block") : null;
    if (section) {
      section.setAttribute("aria-label", `Connect ${plugin.name}`);
      // "Use website sign-in" is a real button only where this app has a sign-in window to open.
      const link = { ...api.link, signIn: plugin.canSignIn && api.signIn ? () => api.signIn(plugin.id) : undefined };
      renderConnect(section, { name: plugin.name }, link, { onChange: record => setLine(plugin, record) });
    }
    form.addEventListener("submit", async event => {
      event.preventDefault();
      failure.textContent = "";
      for (const field of fields) field.problem.textContent = "";
      const answers = Object.fromEntries(fields.map(field => [field.question.key, field.question.kind === "confirm" ? (field.input.checked ? "yes" : "") : field.input.value]));
      submit.disabled = true;
      try {
        const next = await api.add(plugin.id, answers);
        refresh(next);
        sheet.close();
      } catch (error) {
        submit.disabled = false;
        const errors = error?.errors ?? {};
        for (const field of fields) if (errors[field.question.key]) field.problem.textContent = errors[field.question.key];
        failure.textContent = Object.keys(errors).length ? "Fix the answers marked above." : "That did not work. Check that your Mac is reachable, then try again.";
        fields.find(field => errors[field.question.key])?.input.focus();
      }
    });
    sheet.replaceChildren(header, ...(section ? [section] : []), form);
    (fields[0]?.input ?? submit).focus();
  }

  function tile(plugin) {
    const node = make("span", "catalog-tile", plugin.name.trim().charAt(0).toUpperCase());
    node.setAttribute("aria-hidden", "true");
    return node;
  }

  list.append(...(Array.isArray(plugins) ? plugins : []).map(plugin => {
    const item = make("li", "catalog-row");
    item.dataset.plugin = plugin.id;
    const name = make("h3", "plugin-name");
    name.append(plugin.name);
    if (plugin.verified) name.append(" ", iconNode(checkIcon, "Verified publisher"));
    const status = make("p", "catalog-status", rowLine(lines.get(appKeyOf(plugin.name))));
    status.dataset.state = lines.get(appKeyOf(plugin.name))?.status ?? "none";
    const text = make("div", "plugin-text");
    text.append(name, make("p", "plugin-about catalog-about", plugin.about), status);
    const add = make("button", `catalog-add${plugin.added ? " is-added" : ""}`);
    add.type = "button";
    add.setAttribute("aria-label", plugin.added ? `Manage ${plugin.name}` : `Add ${plugin.name}`);
    add.dataset.tip = add.getAttribute("aria-label");
    // The + is a symbol, so it takes the shared icon button tooltip, aligned to the row end.
    if (!plugin.added) { add.classList.add("icon-button"); add.dataset.tipSide = "end"; }
    if (plugin.added) add.textContent = "Added"; else add.append(iconNode(plusIcon));
    add.addEventListener("click", () => openAdd(plugin, add));
    item.append(tile(plugin), text, add);
    // The whole row opens the same sheet, so a tap anywhere on it works.
    item.addEventListener("click", event => { if (!add.contains(event.target)) add.click(); });
    return item;
  }));
  applyFilter();
  // The records arrive after the list is drawn, so a slow Mac never holds the list back.
  api.link?.list().then(body => {
    for (const item of body.connections ?? []) lines.set(item.appKey, item);
    for (const plugin of Array.isArray(plugins) ? plugins : []) setLine(plugin, lines.get(appKeyOf(plugin.name)));
  }).catch(() => {});
}
