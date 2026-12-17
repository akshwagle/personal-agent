import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { researchSources } from "./research.js";

const voiceFields = ["emailVoice", "slackVoice", "projectUpdateVoice"];
const preferenceFields = ["relevantPeople", "namingConventions", "sharingPreferences"];
const optionalFields = [...voiceFields, ...preferenceFields];
const optionalDefaults = Object.fromEntries(optionalFields.map(field => [field, ""]));
const fields = ["name", "priorities", "workStyle", "notes", "trustedSources", "destinations", ...optionalFields];
const contextFields = ["priorities", "workStyle", "notes", ...optionalFields];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const credentials = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{15,}|AKIA[A-Z0-9]{16})\b|\b(?:password|secret|api[_ -]?key|access[_ -]?token)\s*[:=]\s*\S+/i;

function object(value, allowed) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => allowed.includes(key));
}

function text(value, max, optional = false) {
  if (typeof value !== "string" || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value) ||
      credentials.test(value)) return null;
  const trimmed = value.trim();
  return trimmed || (optional ? "" : null);
}

function label(value) {
  const clean = text(value, 100);
  return clean && !/[\r\n\t]/.test(clean) ? clean : null;
}

function sourceURL(value) {
  const allowed = researchSources([value])?.[0];
  if (!allowed) return null;
  try { return credentials.test(decodeURIComponent(allowed)) ? null : allowed; }
  catch { return null; }
}

function destinationValue(kind, value) {
  if (kind === "https") return sourceURL(value);
  if (kind !== "folder" || !text(value, 800) || !isAbsolute(value) || /[\r\n\t]/.test(value)) return null;
  const names = value.split("/");
  if ((names[0] !== "" || names.length < 3) || names.slice(1).some(name =>
    !name || name.startsWith(".") || /^(?:keychains?|credentials?|secrets?|passwords?)$/i.test(name))) return null;
  return value;
}

function inputProfile(value, previous = {}) {
  if (!object(value, fields)) return null;
  const merged = { priorities: "", workStyle: "", notes: "", trustedSources: [], destinations: [], ...optionalDefaults, ...previous, ...value };
  const name = label(merged.name);
  const priorities = text(merged.priorities, 1200, true);
  const workStyle = text(merged.workStyle, 1200, true);
  const notes = text(merged.notes, 1500, true);
  if (!name || priorities === null || workStyle === null || notes === null ||
      !Array.isArray(merged.trustedSources) || merged.trustedSources.length > 12 ||
      !Array.isArray(merged.destinations) || merged.destinations.length > 12) return null;

  const optional = {};
  for (const field of optionalFields) {
    const value = text(merged[field], 1200, true);
    if (value === null) return null;
    if (value) optional[field] = value;
  }

  const trustedSources = [];
  const sourceURLs = new Set();
  for (const source of merged.trustedSources) {
    if (!object(source, ["label", "url"])) return null;
    const url = sourceURL(source.url);
    const title = label(source.label);
    if (!url || !title || sourceURLs.has(url)) return null;
    sourceURLs.add(url);
    trustedSources.push({ label: title, url });
  }

  const destinations = [];
  const ids = new Set();
  const targets = new Set();
  for (const destination of merged.destinations) {
    if (!object(destination, ["id", "label", "kind", "value"])) return null;
    const title = label(destination.label);
    const { kind } = destination;
    const target = destinationValue(kind, destination.value);
    const id = destination.id ?? previous.destinations?.find(item => item.kind === kind && item.value === target)?.id ?? randomUUID();
    const key = kind + ":" + target;
    if (!title || !target || typeof id !== "string" || !uuid.test(id) || ids.has(id) || targets.has(key)) return null;
    ids.add(id);
    targets.add(key);
    destinations.push({ id, label: title, kind, value: target });
  }
  return { name, priorities, workStyle, notes, trustedSources, destinations, ...optional };
}

const nameKey = value => value.normalize("NFKC").toLocaleLowerCase("en-US");
const validId = value => typeof value === "string" && uuid.test(value);
const validRevision = value => Number.isSafeInteger(value) && value >= 1;

function withExamples(profile, examples) {
  const entries = voiceFields.filter(field => profile[field] && examples?.[field]).map(field => [field, examples[field]]);
  return entries.length ? { ...profile, writingExamples: Object.fromEntries(entries) } : profile;
}

export function createProjects(db, { now = Date.now, atomic }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_profiles (
      id TEXT PRIMARY KEY, name_key TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS project_profile_revisions (
      project_id TEXT NOT NULL REFERENCES project_profiles(id), revision INTEGER NOT NULL,
      profile TEXT NOT NULL, archived INTEGER NOT NULL CHECK (archived IN (0,1)), at INTEGER NOT NULL,
      PRIMARY KEY(project_id,revision)
    ) STRICT;
  `);
  const revisions = `SELECT p.id,p.created_at,r.revision,r.profile,r.archived,r.at FROM project_profiles p
    JOIN project_profile_revisions r ON r.project_id=p.id`;
  const head = db.prepare(revisions + " WHERE p.id=? AND r.revision=p.revision");
  const prior = db.prepare(revisions + " WHERE p.id=? AND r.revision=?");
  const write = db.prepare("INSERT INTO project_profile_revisions(project_id,revision,profile,archived,at) VALUES (?,?,?,?,?)");
  const writingDraft = db.prepare(`SELECT updated_at AS at,json_extract(result,'$.text') AS text FROM tasks
    WHERE id=? AND source='direct' AND state='completed' AND json_extract(input,'$.mode')='chat'
      AND json_extract(input,'$.projectProfileId')=? AND json_extract(input,'$.mobileDeviceId') IS NULL AND json_type(result,'$.text')='text'`);

  function view(row) {
    return row ? { id: row.id, revision: row.revision, archived: !!row.archived,
      createdAt: row.created_at, updatedAt: row.at, ...optionalDefaults, ...JSON.parse(row.profile) } : null;
  }

  function get(id, revision) {
    if (!validId(id) || (revision !== undefined && !validRevision(revision))) return null;
    return view(revision === undefined ? head.get(id) : prior.get(id, revision));
  }

  function list({ includeArchived = false } = {}) {
    return db.prepare(revisions + " WHERE r.revision=p.revision AND (?=1 OR r.archived=0) ORDER BY p.name_key, p.id")
      .all(Number(includeArchived === true)).map(view);
  }

  const duplicate = db.prepare("SELECT 1 FROM project_profiles WHERE name_key=? AND (? IS NULL OR id!=?)");

  function create(value) {
    const profile = inputProfile(value);
    if (!profile) return null;
    return atomic(() => {
      const key = nameKey(profile.name);
      if (duplicate.get(key, null, null)) return null;
      const id = randomUUID();
      const time = now();
      db.prepare("INSERT INTO project_profiles(id,name_key,revision,created_at) VALUES (?,?,1,?)").run(id, key, time);
      write.run(id, 1, JSON.stringify(profile), 0, time);
      return get(id);
    });
  }

  function revise(current, profile, archived) {
    const revision = current.revision + 1;
    write.run(current.id, revision, JSON.stringify(profile), Number(archived), now());
    db.prepare("UPDATE project_profiles SET revision=?,name_key=? WHERE id=?").run(revision, nameKey(profile.name), current.id);
    return get(current.id);
  }

  function selectedExample(projectId, value, changes) {
    if (!object(value, ["field", "label", "excerpt", "taskId"]) || !voiceFields.includes(value.field) ||
        !Object.hasOwn(changes, value.field)) return null;
    const guidance = text(changes[value.field], 1200);
    const title = label(value.label);
    const excerpt = text(value.excerpt, 1200);
    if (!guidance || !guidance.isWellFormed() || Buffer.byteLength(guidance) > 1200 || !title || !excerpt ||
        !title.isWellFormed() || !excerpt.isWellFormed() || /[\u202a-\u202e\u2066-\u2069]/u.test(title + excerpt)) return null;
    const example = { label: title, excerpt };
    if (value.taskId === undefined) return example;
    if (!validId(value.taskId)) return null;
    const draft = writingDraft.get(value.taskId, projectId);
    if (typeof draft?.text !== "string" || !draft.text.includes(excerpt) || !Number.isSafeInteger(draft.at)) return null;
    return { ...example, taskId: value.taskId, sourceAt: draft.at };
  }

  function update(id, value) {
    if (!validId(id) || !object(value, ["revision", ...fields, "writingExample"]) || !validRevision(value.revision)) return null;
    return atomic(() => {
      const current = head.get(id);
      if (!current || current.archived || current.revision !== value.revision) return null;
      const { revision, writingExample, ...changes } = value;
      const previous = JSON.parse(current.profile);
      const profile = inputProfile(changes, previous);
      if (!profile || duplicate.get(nameKey(profile.name), id, id)) return null;
      const examples = { ...previous.writingExamples };
      for (const field of voiceFields) if (profile[field] !== previous[field]) delete examples[field];
      if (writingExample !== undefined) {
        const example = selectedExample(id, writingExample, changes);
        if (!example) return null;
        examples[writingExample.field] = example;
      }
      const next = withExamples(profile, examples);
      if (JSON.stringify(next) === current.profile) return view(current);
      return revise(current, next, false);
    });
  }

  function archive(id, value) {
    if (!validId(id) || !object(value, ["revision", "archived"]) || !validRevision(value.revision) || typeof value.archived !== "boolean") return null;
    return atomic(() => {
      const current = head.get(id);
      if (!current || current.revision !== value.revision) return null;
      if (!!current.archived === value.archived) return view(current);
      return revise(current, JSON.parse(current.profile), value.archived);
    });
  }

  function restore(id, value) {
    if (!validId(id) || !object(value, ["revision", "fromRevision"]) || !validRevision(value.revision) ||
        !validRevision(value.fromRevision) || value.fromRevision >= value.revision) return null;
    return atomic(() => {
      const current = head.get(id);
      if (!current || current.revision !== value.revision) return null;
      const saved = prior.get(id, value.fromRevision);
      if (!saved) return null;
      const { writingExamples, ...historical } = JSON.parse(saved.profile);
      const profile = inputProfile(historical);
      if (!profile || duplicate.get(nameKey(profile.name), id, id)) return null;
      return revise(current, withExamples(profile, writingExamples), current.archived);
    });
  }

  function context(id, value) {
    if (!object(value, ["revision", "fields", "sourceUrls", "destinationIds"]) || !validRevision(value.revision)) return null;
    const project = get(id);
    if (!project || project.archived || project.revision !== value.revision) return null;
    const selected = value.fields ?? [];
    const destinations = value.destinationIds ?? [];
    const sources = value.sourceUrls ?? [];
    if (!Array.isArray(selected) || !Array.isArray(sources) || !Array.isArray(destinations) ||
        selected.length > contextFields.length || sources.length > 3 || destinations.length > 3 ||
        selected.some(field => !contextFields.includes(field)) || sources.some(url => !project.trustedSources.some(item => item.url === url)) ||
        destinations.some(itemId => !project.destinations.some(item => item.id === itemId))) return null;
    return {
      name: project.name,
      ...Object.fromEntries(selected.map(field => [field, project[field]])),
      trustedSources: project.trustedSources.filter(item => sources.includes(item.url)),
      destinations: project.destinations.filter(item => destinations.includes(item.id)),
    };
  }

  function exportData(id) {
    if (!validId(id)) return null;
    const versions = db.prepare(revisions + " WHERE p.id=? ORDER BY r.revision").all(id).map(view);
    return versions.length ? { version: 1, projectId: id, revisions: versions } : null;
  }

  return { list, get, create, update, archive, restore, context, exportData };
}
