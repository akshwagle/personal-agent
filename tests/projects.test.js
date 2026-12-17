import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import { createProjects } from "../src/projects.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "agent-project-profiles-"));
  const path = join(directory, "fixture.sqlite");
  createStore(path).close();
  const connections = new Set();
  let time = Date.UTC(2026, 11, 5, 3);
  function open() {
    const db = new DatabaseSync(path, { timeout: 5000 });
    connections.add(db);
    const projects = createProjects(db, { now: () => ++time, atomic(work) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } });
    return { projects, db, close() { if (connections.delete(db)) db.close(); } };
  }
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { open, path };
}

const source = { label: "Public guide", url: "https://example.test/guide" };
const folder = { label: "Fixture notes", kind: "folder", value: "/temporary/project/notes" };

test("project profile revisions survive restart and reject stale edits and duplicate names", t => {
  const f = fixture(t);
  const first = f.open();
  const second = f.open();
  const original = first.projects.create({ name: " Fixture project ", priorities: "Verify work", trustedSources: [source], destinations: [folder] });
  assert.equal(original.name, "Fixture project");
  assert.equal(original.revision, 1);
  assert.equal(original.archived, false);
  assert.equal(first.projects.create({ name: "fixture project" }), null);
  const id = original.id;
  assert.deepEqual(second.projects.get(id), original);
  assert.deepEqual(second.projects.update(id, { revision: 1 }), original);

  const updated = first.projects.update(id, { revision: 1, workStyle: "Use focused local checks", destinations: [{ ...folder, label: "Ready notes" }] });
  assert.equal(updated.revision, 2);
  assert.equal(updated.destinations[0].id, original.destinations[0].id);
  assert.equal(second.projects.update(id, { revision: 1, priorities: "Stale overwrite" }), null);
  assert.equal(second.projects.archive(id, { revision: 1, archived: true }), null);
  first.close();
  second.close();

  const { projects, db } = f.open();
  assert.deepEqual(projects.get(id, 1), original);
  assert.deepEqual(projects.get(id), updated);
  const archived = projects.archive(id, { revision: 2, archived: true });
  assert.equal(archived.revision, 3);
  assert.deepEqual(projects.list(), []);
  assert.deepEqual(projects.list({ includeArchived: true }), [archived]);
  assert.equal(projects.update(id, { revision: 3, name: "Archived edit" }), null);
  assert.equal(projects.context(id, { revision: 2, fields: ["priorities"] }), null);
  assert.equal(projects.context(id, { revision: 3, fields: ["priorities"] }), null);
  const restored = projects.archive(id, { revision: 3, archived: false });
  assert.equal(restored.revision, 4);
  assert.deepEqual(projects.exportData(id).revisions, [original, updated, archived, restored]);
  assert.equal(db.prepare("SELECT count(*) AS count FROM grants").get().count, 0);
});

test("context uses only explicit exact selections from one active project revision", t => {
  const { projects, db } = fixture(t).open();
  const a = projects.create({ name: "Hardware", priorities: "Test the fixture", workStyle: "Check the result",
    notes: "Draft fixture notes stay private", trustedSources: [source], destinations: [folder] });
  const otherSource = { label: "Second guide", url: "https://example.test/other" };
  const b = projects.create({ name: "Software", trustedSources: [otherSource], destinations: [{ ...folder, value: "/temporary/other/notes" }] });

  const selected = projects.context(a.id, { revision: 1, fields: ["workStyle"], sourceUrls: [source.url] });
  assert.deepEqual(selected, { name: "Hardware", workStyle: "Check the result", trustedSources: [source], destinations: [] });
  assert.equal(JSON.stringify(selected).includes(a.notes), false);
  assert.equal(JSON.stringify(selected).includes(folder.value), false);
  assert.equal(projects.context(a.id, { sourceUrls: [source.url] }), null);
  assert.equal(projects.context(a.id, { revision: 1, sourceUrls: [otherSource.url] }), null);
  assert.equal(projects.context(a.id, { revision: 1, sourceUrls: [source.url + "/sub" ] }), null);
  assert.equal(projects.context(a.id, { revision: 1, destinationIds: [b.destinations[0].id] }), null);
  assert.deepEqual(projects.context(a.id, { revision: 1, destinationIds: [a.destinations[0].id] }).destinations, a.destinations);
  projects.update(a.id, { revision: 1, trustedSources: [] });
  assert.equal(projects.context(a.id, { revision: 1, sourceUrls: [source.url] }), null);
  assert.equal(db.prepare("SELECT count(*) AS count FROM tasks").get().count, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM grants").get().count, 0);
});

test("project voices preserve legacy revisions and only enter explicitly selected context", t => {
  const f = fixture(t);
  const first = f.open();
  const project = first.projects.create({ name: "Legacy fixture", trustedSources: [source], destinations: [folder] });
  const { id } = project;
  const stored = first.db.prepare("SELECT profile FROM project_profile_revisions WHERE project_id=? AND revision=1").get(id);
  assert.equal(Object.hasOwn(JSON.parse(stored.profile), "emailVoice"), false);
  assert.deepEqual([project.emailVoice, project.slackVoice, project.projectUpdateVoice], ["", "", ""]);
  assert.equal(first.projects.update(id, { revision: 1, emailVoice: "" }).revision, 1);

  const revised = first.projects.update(id, {
    revision: 1, emailVoice: " Clear and brief. ", slackVoice: "Friendly and specific.", projectUpdateVoice: "Lead with test results.",
  });
  assert.equal(revised.revision, 2);
  assert.equal(revised.emailVoice, "Clear and brief.");
  first.close();

  const { projects, db } = f.open();
  const omitted = projects.context(id, { revision: 2 });
  assert.deepEqual(omitted, { name: "Legacy fixture", trustedSources: [], destinations: [] });
  assert.equal(projects.context(id, { revision: 1, fields: ["emailVoice"] }), null);
  assert.equal(projects.context(id, { revision: 2, fields: ["emailVoice"], sourceUrls: ["https://example.test/another"] }), null);
  assert.equal(projects.context(id, { revision: 2, fields: ["slackVoice"], destinationIds: ["foreign-destination"] }), null);
  const selected = projects.context(id, { revision: 2, fields: ["slackVoice"], sourceUrls: [source.url] });
  assert.deepEqual(selected, { name: "Legacy fixture", slackVoice: "Friendly and specific.", trustedSources: [source], destinations: [] });
  const cleared = projects.update(id, { revision: 2, emailVoice: "" });
  assert.equal(cleared.revision, 3);
  assert.equal(cleared.emailVoice, "");
  assert.equal(cleared.projectUpdateVoice, "Lead with test results.");
  assert.deepEqual(projects.exportData(id).revisions, [project, revised, cleared]);
  assert.equal(db.prepare("SELECT count(*) AS count FROM grants").get().count, 0);
});

test("writing examples and corrected guidance keep their project revision history and stay outside draft context", t => {
  const f = fixture(t);
  const first = f.open();
  const project = first.projects.create({ name: "Writing examples" });
  const example = { field: "slackVoice", label: "Owner-selected Slack note", excerpt: "Work is ready for one final review." };
  const corrected = first.projects.update(project.id, { revision: 1, slackVoice: "Lead with the outcome, then name the next step.", writingExample: example });
  const expected = { slackVoice: { label: example.label, excerpt: example.excerpt } };
  assert.deepEqual(corrected.writingExamples, expected);
  const separate = { field: "projectUpdateVoice", label: "Owner-selected update", excerpt: "Verification passed before the preview opened." };
  const added = first.projects.update(project.id, { revision: 2, projectUpdateVoice: "Start with verification.", writingExample: separate });
  assert.deepEqual(added.writingExamples, { ...expected, projectUpdateVoice: { label: separate.label, excerpt: separate.excerpt } });
  const changed = first.projects.update(project.id, { revision: 3, slackVoice: "Use one sentence." });
  assert.equal(changed.writingExamples.slackVoice, undefined);
  assert.equal(first.projects.update(project.id, { revision: 3, slackVoice: "Stale edit", writingExample: example }), null);
  first.close();

  const { projects, db } = f.open();
  const restored = projects.restore(project.id, { revision: 4, fromRevision: 2 });
  assert.deepEqual(restored.writingExamples, expected);
  assert.equal(restored.slackVoice, corrected.slackVoice);
  const context = projects.context(project.id, { revision: 5, fields: ["slackVoice"] });
  assert.deepEqual(context, { name: project.name, slackVoice: corrected.slackVoice, trustedSources: [], destinations: [] });
  assert.equal(projects.context(project.id, { revision: 5, fields: ["writingExamples"] }), null);
  const archived = projects.archive(project.id, { revision: 5, archived: true });
  assert.deepEqual(archived.writingExamples, expected);
  assert.equal(projects.context(project.id, { revision: 6, fields: ["slackVoice"] }), null);
  assert.equal(projects.update(project.id, { revision: 6, slackVoice: "Unavailable archived change", writingExample: example }), null);
  assert.deepEqual(projects.exportData(project.id).revisions, [project, corrected, added, changed, restored, archived]);
  assert.equal(db.prepare("SELECT count(*) AS count FROM tasks").get().count, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM grants").get().count, 0);
});

test("a linked writing example must be selected from the same project's completed Mac draft", t => {
  const { projects, db } = fixture(t).open();
  const project = projects.create({ name: "Scoped examples" });
  const other = projects.create({ name: "Other examples" });
  const sourceAt = Date.parse("2026-12-04T07:30:00Z");
  const excerpt = "A bounded selected excerpt.";
  function draft({ projectId = project.id, mode = "chat", state = "completed", deviceId, body = "Fixture. " + excerpt } = {}) {
    const id = randomUUID();
    db.prepare(`INSERT INTO tasks(id,source,title,input,state,created_at,updated_at,result) VALUES (?,'direct','Synthetic draft',?,?,?,?,?)`)
      .run(id, JSON.stringify({ mode, projectProfileId: projectId, mobileDeviceId: deviceId }), state, sourceAt - 1, sourceAt, JSON.stringify({ text: body }));
    return id;
  }
  const correct = draft();
  const writingExample = { field: "emailVoice", label: "Reviewed Mac draft", excerpt, taskId: correct };
  const update = change => projects.update(project.id, { revision: 1, emailVoice: "Name the decision before the details.", writingExample, ...change });
  for (const fields of [
    { taskId: draft({ projectId: other.id }) }, { taskId: draft({ deviceId: "test-phone" }) }, { taskId: draft({ state: "blocked" }) },
    { taskId: draft({ mode: "connection" }) }, { taskId: draft({ body: "Different text" }) }, { excerpt: "Unseen excerpt" },
    { label: "Password: fixture" }, { excerpt: "Token: sample \u202e content" }, { excerpt: "x".repeat(1201) },
    { field: "slackVoice" }, { taskId: null }, { autoSend: true },
  ]) assert.equal(update({ writingExample: { ...writingExample, ...fields } }), null);
  assert.equal(update({ emailVoice: "" }), null);
  assert.equal(update({ emailVoice: "क".repeat(401) }), null);
  assert.equal(projects.create({ name: "Forbidden injection", writingExamples: { emailVoice: writingExample } }), null);
  assert.equal(projects.update(project.id, { revision: 1, writingExamples: { emailVoice: writingExample } }), null);
  assert.equal(projects.get(project.id).revision, 1);
  const saved = update();
  assert.deepEqual(saved.writingExamples.emailVoice, { label: writingExample.label, excerpt, taskId: correct, sourceAt });
  assert.equal(projects.context(other.id, { revision: 1, fields: ["emailVoice"] }).emailVoice, "");
  assert.equal(db.prepare("SELECT count(*) AS count FROM grants").get().count, 0);
});

test("local project preferences use private revisions, preserve example history, and require exact context selection", t => {
  const f = fixture(t);
  const first = f.open();
  const initial = first.projects.create({ name: "Local preferences fixture" });
  const other = first.projects.create({ name: "Separate fixture", relevantPeople: "Different fixture contact" });
  const sample = { field: "emailVoice", label: "Reviewed example", excerpt: "An owner-selected excerpt." };
  const named = first.projects.update(initial.id, { revision: 1, emailVoice: "Lead with the decision.", writingExample: sample });
  const preferences = { relevantPeople: "Fixture reviewer · reviews the handoff", namingConventions: "Use YYYY-MM-DD for dated updates.",
    sharingPreferences: "Review with a project owner before sending." };
  for (const [field, value] of Object.entries(preferences)) {
    assert.equal(initial[field], "");
    assert.equal(first.projects.update(initial.id, { revision: 2, [field]: "Password: <fixture>" }), null);
    assert.equal(first.projects.update(initial.id, { revision: 2, [field]: { approved: true } }), null);
    assert.equal(first.projects.update(initial.id, { revision: 2, [field]: " " }).revision, 2);
    assert.equal(JSON.stringify(first.projects.exportData(other.id)).includes(value), false);
  }
  const saved = first.projects.update(initial.id, { revision: 2, ...preferences });
  assert.deepEqual(saved.writingExamples, named.writingExamples);
  assert.equal(saved.revision, 3);
  first.close();

  const { db, projects } = f.open();
  assert.deepEqual(projects.get(initial.id), saved);
  assert.deepEqual(projects.context(initial.id, { revision: 3, fields: ["namingConventions"] }), {
    name: initial.name, namingConventions: preferences.namingConventions, trustedSources: [], destinations: [],
  });
  assert.deepEqual(projects.context(initial.id, { revision: 3, fields: ["emailVoice"] }), {
    name: initial.name, emailVoice: named.emailVoice, trustedSources: [], destinations: [],
  });
  assert.equal(projects.context(initial.id, { revision: 2, fields: ["relevantPeople"] }), null);
  const undone = projects.restore(initial.id, { revision: 3, fromRevision: 2 });
  assert.deepEqual(undone.writingExamples, named.writingExamples);
  assert.deepEqual(Object.keys(preferences).map(field => undone[field]), ["", "", ""]);
  assert.deepEqual(projects.exportData(initial.id).revisions, [initial, named, saved, undone]);
  assert.equal(db.prepare("SELECT count(*) AS count FROM tasks").get().count, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM grants").get().count, 0);
});

test("restoring a saved profile creates an immutable revision and keeps the current archive state", t => {
  const f = fixture(t);
  const first = f.open();
  const original = first.projects.create({ name: "Legacy writing profile", priorities: "Check the result", trustedSources: [source], destinations: [folder] });
  const { id } = original;
  const updated = first.projects.update(id, { revision: 1, name: "Revised writing profile", priorities: "Use sample data",
    emailVoice: "Lead with the request.", slackVoice: "Keep the note brief.", projectUpdateVoice: "Start with evidence.",
    trustedSources: [], destinations: [{ ...folder, value: "/temporary/project/reviewed" }] });
  const archived = first.projects.archive(id, { revision: 2, archived: true });
  const second = f.open();
  for (const invalid of [{ revision: 2, fromRevision: 1 }, { revision: 3, fromRevision: 3 },
    { revision: 3, fromRevision: 0 }, { revision: 3, fromRevision: "1" }, { revision: 3 },
    { revision: 3, fromRevision: 1, archived: false }, { revision: 3, fromRevision: 1, emailVoice: "Unreviewed text" }]) {
    assert.equal(second.projects.restore(id, invalid), null);
  }
  assert.deepEqual(second.projects.exportData(id).revisions, [original, updated, archived]);

  const restored = second.projects.restore(id, { revision: 3, fromRevision: 1 });
  assert.ok(restored.updatedAt > archived.updatedAt);
  assert.deepEqual(restored, { ...original, revision: 4, archived: true, updatedAt: restored.updatedAt });
  assert.equal(first.projects.restore(id, { revision: 3, fromRevision: 1 }), null);
  assert.deepEqual(second.projects.list(), []);
  assert.equal(second.projects.context(id, { revision: 4, fields: ["emailVoice"] }), null);
  first.close();
  second.close();

  const { projects, db } = f.open();
  const active = projects.archive(id, { revision: 4, archived: false });
  const withVoices = projects.restore(id, { revision: 5, fromRevision: 3 });
  assert.deepEqual(withVoices, { ...updated, revision: 6, updatedAt: withVoices.updatedAt });
  assert.equal(projects.context(id, { revision: 5, fields: ["emailVoice"] }), null);
  assert.deepEqual(projects.context(id, { revision: 6, fields: ["emailVoice"] }),
    { name: updated.name, emailVoice: updated.emailVoice, trustedSources: [], destinations: [] });
  assert.deepEqual(projects.exportData(id).revisions, [original, updated, archived, restored, active, withVoices]);
  assert.equal(db.prepare("SELECT count(*) AS count FROM grants").get().count, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM tasks").get().count, 0);
});

test("restoring a past project name respects the current project name index", t => {
  const { projects } = fixture(t).open();
  const original = projects.create({ name: "Earlier project name" });
  const { id } = original;
  const renamed = projects.update(id, { revision: 1, name: "Current project name" });
  const other = projects.create({ name: "earlier project name" });
  assert.equal(projects.restore(id, { revision: 2, fromRevision: 1 }), null);
  assert.deepEqual(projects.exportData(id).revisions, [original, renamed]);
  projects.update(other.id, { revision: 1, name: "Another project name" });
  assert.equal(projects.restore(id, { revision: 2, fromRevision: 1 }).name, original.name);
  assert.equal(projects.create({ name: "Earlier project name" }), null);
});

test("profiles reject credential material, unsafe source addresses and authority fields", t => {
  const { projects } = fixture(t).open();
  for (const url of ["http://example.test/guide", "https://name:password@example.test/", "https://example.test/g?token=fixture",
    "https://127.0.0.1/path", "https://printer.local/", "https://example.test/guide#section"]) {
    assert.equal(projects.create({ name: "Invalid fixture", trustedSources: [{ label: "Fixture", url }] }), null, url);
  }
  assert.equal(projects.create({ name: "Duplicate fixture", trustedSources: [source, { ...source, url: "https://EXAMPLE.test/guide" }] }), null);
  assert.equal(projects.create({ name: "Credential fixture", notes: "API key: <fixture>" }), null);
  for (const field of ["emailVoice", "slackVoice", "projectUpdateVoice"]) {
    assert.equal(projects.create({ name: "Credential fixture", [field]: "Password: <fixture>" }), null);
    assert.equal(projects.create({ name: "Oversized fixture", [field]: "x".repeat(1201) }), null);
  }
  assert.equal(projects.create({ name: "Scope fixture", grant: { scope: "everything" } }), null);
  assert.equal(projects.create({ name: "Secret folder fixture", destinations: [{ ...folder, value: "/temporary/.ssh/keys" }] }), null);
  assert.equal(projects.create({ name: "Parent folder fixture", destinations: [{ ...folder, value: "/temporary/../shared/folder" }] }), null);
  assert.equal(projects.create({ name: "Nested authority fixture", destinations: [{ ...folder, autoSend: true }] }), null);
  assert.deepEqual(projects.list(), []);
});

test("the Mac request handler keeps project task context scoped across a profile restore", async t => {
  const f = fixture(t);
  const store = createStore(f.path);
  t.after(() => store.close());
  const server = createAgentServer({ store, token: "project-fixture" });
  server.address = () => ({ port: 4100 });
  const [handle] = server.listeners("request");
  const host = "127.0.0.1:4100";
  const origin = "http://" + host;
  let cookie;
  async function request(method, url, body, headers = {}) {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method, url, headers: { host, origin, ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    });
    const res = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end(raw) { this.raw = String(raw); } };
    await handle(req, res);
    return { ...res, get data() { return JSON.parse(res.raw); } };
  }

  assert.equal((await request("GET", "/api/projects")).status, 401);
  cookie = (await request("GET", "/")).headers["Set-Cookie"].split(";")[0];
  const profile = { name: "Project fixture", notes: "Private profile notes", emailVoice: "Private writing guidance", destinations: [folder] };
  assert.equal((await request("POST", "/api/projects", profile, { origin: "https://example.test" })).status, 403);
  const response = await request("POST", "/api/projects", profile);
  assert.equal(response.status, 201);
  const { id, revision } = response.data;
  const payload = { prompt: "Create a harmless file", runner: "local", mode: "workspace", projectProfileId: id,
    operation: { path: "note.txt", content: "Fixture", check: "text" } };
  const submitted = await request("POST", "/api/tasks", payload);
  assert.equal(submitted.status, 201);
  const claimed = store.claim(30_000);
  assert.equal(claimed.id, submitted.data.taskId);
  assert.equal(claimed.input.projectProfileId, id);
  assert.equal(claimed.input.projectProfileRevision, revision);
  assert.equal(claimed.input.profile, undefined);
  assert.equal(JSON.stringify(claimed.input).includes(profile.emailVoice), false);
  assert.equal(claimed.input.project, undefined);
  assert.equal(store.grant(claimed.id), null);
  store.finish(claimed, "blocked", { text: "Fixture needs one grant." }, "scope_required");
  const digest = (await request("GET", "/api/engagement/digest?projectId=" + id)).data;
  assert.deepEqual(digest.evidence.map(item => item.id), [claimed.id]);
  assert.deepEqual((await request("GET", "/api/engagement/digest?projectId=shared")).data.evidence, []);

  const projectPath = `/api/projects/${id}`;
  const edit = await request("POST", projectPath, { revision, emailVoice: "Changed guidance" });
  assert.equal(edit.status, 200);
  assert.deepEqual((await request("GET", `${projectPath}?revision=${revision}`)).data, response.data);
  const restorePath = projectPath + "/restore";
  const restoreRequest = { revision: edit.data.revision, fromRevision: revision };
  assert.equal((await request("POST", restorePath, restoreRequest, { cookie: "" })).status, 401);
  assert.equal((await request("POST", restorePath, restoreRequest, { origin: "https://example.test" })).status, 403);
  const restored = await request("POST", restorePath, restoreRequest);
  assert.equal(restored.status, 200);
  assert.equal(restored.data.revision, edit.data.revision + 1);
  assert.equal(restored.data.emailVoice, profile.emailVoice);
  assert.equal((await request("POST", restorePath, restoreRequest)).status, 409);

  const draft = { mode: "chat", runner: "ollama", prompt: "Draft an email", projectProfileId: id };
  assert.equal((await request("POST", "/api/tasks", { ...draft,
    projectVoice: { field: "emailVoice", revision: edit.data.revision } })).status, 409);
  assert.equal((await request("POST", "/api/tasks", { ...draft,
    projectVoice: { field: "emailVoice", revision: restored.data.revision } })).status, 201);
  const scoped = store.claim(30_000);
  assert.equal(scoped.input.projectWriting, profile.emailVoice);
  assert.equal(scoped.input.projectProfileRevision, restored.data.revision);
  assert.equal(JSON.stringify(scoped.input).includes(profile.notes), false);
  assert.equal(store.grant(scoped.id), null);
  store.finish(scoped, "completed", { text: "Fixture draft" });

  const correction = "Use a brief opening sentence.";
  const example = { field: "emailVoice", label: "Owner-reviewed local email", excerpt: "Fixture draft", taskId: scoped.id };
  const preferences = { relevantPeople: "Fixture project reviewer", namingConventions: "Use dated fixture file names",
    sharingPreferences: "Owner reviews before any fixture is shared" };
  const learned = await request("POST", projectPath, { revision: restored.data.revision, emailVoice: correction, writingExample: example, ...preferences });
  assert.equal(learned.status, 200);
  assert.equal(learned.data.writingExamples.emailVoice.taskId, scoped.id);
  assert.equal((await request("POST", "/api/tasks", { ...draft, prompt: "Draft a different email",
    projectVoice: { field: "emailVoice", revision: learned.data.revision } })).status, 201);
  const next = store.claim(30_000);
  assert.equal(next.input.projectWriting, correction);
  assert.equal(JSON.stringify(next.input).includes(example.excerpt), false);
  assert.equal(JSON.stringify(next.input).includes(example.taskId), false);
  for (const value of Object.values(preferences)) assert.equal(JSON.stringify(next.input).includes(value), false);
  assert.equal(store.grant(next.id), null);

  assert.equal((await request("POST", projectPath + "/archive", { revision: learned.data.revision, archived: true })).status, 200);
  assert.equal((await request("POST", "/api/tasks", payload)).status, 400);
  const exported = await request("GET", projectPath + "/export");
  assert.match(exported.headers["Content-Disposition"], /attachment/);
  assert.deepEqual(exported.data.revisions.map(item => item.archived), [false, false, false, false, true]);
  assert.deepEqual(exported.data.revisions.slice(0, 4), [response.data, edit.data, restored.data, learned.data]);
});
