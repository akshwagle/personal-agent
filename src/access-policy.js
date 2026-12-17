import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

const rootsSetting = "access:roots";
const readsSetting = "access:reads";
export const readSources = Object.freeze(["gmail", "slack", "github", "drive", "calendar", "contacts", "gcp", "files"]);
export const gcpProjectId = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const gcpAccountId = /^[^\s@\x00-\x1f\x7f]{1,160}@[^\s@\x00-\x1f\x7f]{1,90}$/;
const exactReadSources = new Set(["slack", "github"]);
const bindingPattern = /^[a-f0-9]{48}$/;

export function normalizeStandingReadTarget(source, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (source === "slack") {
    const { teamId, channelId } = value;
    if (Object.keys(value).length === 2 && typeof teamId === "string" && /^T[A-Z0-9]{5,32}$/.test(teamId) &&
        typeof channelId === "string" && /^[CG][A-Z0-9]{5,32}$/.test(channelId)) return { teamId, channelId };
  } else if (source === "github") {
    const { owner, repo, repositoryId } = value;
    if (Object.keys(value).length === 3 && typeof owner === "string" && /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(owner) &&
        typeof repo === "string" && /^[a-z0-9._-]{1,100}$/.test(repo) && ![".", ".."].includes(repo) &&
        Number.isSafeInteger(repositoryId) && repositoryId > 0) return { owner, repo, repositoryId };
  }
  return null;
}

function hasSameTarget(source, first, second) {
  const left = normalizeStandingReadTarget(source, first);
  const right = normalizeStandingReadTarget(source, second);
  return !!left && !!right && Object.keys(left).every(key => left[key] === right[key]);
}

function rootIdentity(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw new RangeError("Enter the full path of a specific folder.");
  const real = realpathSync(path);
  const info = lstatSync(real, { bigint: true });
  if (!info.isDirectory() || real === sep) throw new RangeError("Choose a specific folder.");
  return { path: real, device: String(info.dev), inode: String(info.ino) };
}

function within(path, root) {
  const rest = relative(root, path);
  return !isAbsolute(rest) && rest !== ".." && !rest.startsWith(".." + sep);
}

export function createAccessPolicy({ store }) {
  const rootGrants = () => store.setting(rootsSetting, []);
  const records = () => store.setting(readsSetting, []);
  if (rootGrants().some(item => typeof item === "string")) {
    store.saveSetting(rootsSetting, rootGrants().flatMap(item => {
      if (typeof item !== "string") return [item];
      try {
        const identity = rootIdentity(item);
        return identity.path === item ? [{ ...identity, generation: randomUUID() }] : [];
      } catch { return []; }
    }));
  }
  if (records().includes("files")) {
    store.saveSetting(readsSetting, records().map(item => item === "files" ? { source: "files", generation: randomUUID() } : item));
  }
  const rootGeneration = () => createHash("sha256").update(JSON.stringify(rootGrants())).digest("hex");

  function readGrant(source, { bindingId, project, target } = {}) {
    const saved = records().find(item => item?.source === source && item.bindingId === bindingId && item.project === project &&
      (exactReadSources.has(source) ? hasSameTarget(source, item.target, target) : target === undefined));
    if (!saved) return null;
    return { ...saved, ...(source === "files" ? { roots: rootGeneration() } : {}) };
  }

  return {
    roots: () => rootGrants().map(item => item.path),
    rootGrants,
    reads: () => [...new Set(records().flatMap(item => item?.source &&
      (!exactReadSources.has(item.source) || normalizeStandingReadTarget(item.source, item.target)) ? [item.source] : []))],
    readTargets(source, bindingId) {
      if (typeof bindingId !== "string" || !bindingPattern.test(bindingId) || !exactReadSources.has(source)) return [];
      return records().filter(item => item?.source === source && item.bindingId === bindingId && item.project === undefined)
        .map(item => normalizeStandingReadTarget(source, item.target)).filter(Boolean);
    },
    gcpProject: () => records().findLast(item => item?.source === "gcp")?.project,
    grantRoot(path) {
      let identity;
      try { identity = rootIdentity(path); } catch (error) {
        if (error instanceof RangeError) throw error;
        throw new RangeError("That folder does not exist.");
      }
      const saved = rootGrants();
      const previous = saved.find(root => root.path === identity.path);
      if (previous?.device !== identity.device || previous?.inode !== identity.inode) {
        store.saveSetting(rootsSetting, [...saved.filter(root => root.path !== identity.path), { ...identity, generation: randomUUID() }]);
      }
      return identity.path;
    },
    revokeRoot(path) {
      let real = path;
      try { real = realpathSync(path); } catch { /* A missing folder can be removed by its saved name. */ }
      store.saveSetting(rootsSetting, rootGrants().filter(root => root.path !== real && root.path !== path));
    },
    grantRead(source, { bindingId, project, target } = {}) {
      if (!readSources.includes(source)) throw new RangeError("Unknown source.");
      const bound = typeof bindingId === "string";
      const exactTarget = exactReadSources.has(source) ? normalizeStandingReadTarget(source, target) : null;
      if (source === "files" ? bindingId !== undefined || project !== undefined :
        source === "gcp" ? !bound || !gcpAccountId.test(bindingId) ||
          (project !== undefined && (typeof project !== "string" || !gcpProjectId.test(project))) :
          !bound || !bindingPattern.test(bindingId) || project !== undefined) {
        throw new RangeError("Select the exact linked read account and scope.");
      }
      if (exactReadSources.has(source) ? !exactTarget : target !== undefined) {
        throw new RangeError("Select the exact linked read account and scope.");
      }
      const saved = records();
      if (!readGrant(source, { bindingId, project, target: exactTarget ?? undefined })) {
        const row = { source, generation: randomUUID(), ...(bindingId === undefined ? {} : { bindingId }),
          ...(project === undefined ? {} : { project }), ...(exactTarget ? { target: exactTarget } : {}) };
        const previous = saved.filter(item => item !== source && (source !== "github" || item?.source !== source ||
          item.bindingId !== bindingId || item.target?.owner !== exactTarget.owner || item.target?.repo !== exactTarget.repo));
        store.saveSetting(readsSetting, [...previous, row]);
      }
    },
    revokeRead(source, { bindingId, project, target } = {}) {
      if (target !== undefined && (!normalizeStandingReadTarget(source, target) || typeof bindingId !== "string" ||
          !bindingPattern.test(bindingId) || project !== undefined)) throw new RangeError("Select the exact linked read account and scope.");
      store.saveSetting(readsSetting, records().filter(item => {
        if (item === source) return false;
        if (item?.source !== source) return true;
        if (bindingId === undefined) return false;
        if (item.bindingId !== bindingId || (project !== undefined && item.project !== project)) return true;
        return target !== undefined && !hasSameTarget(source, item.target, target);
      }));
    },
    readGrant,
    isCurrentRead(grant) {
      if (!grant) return false;
      const current = readGrant(grant.source, grant);
      return !!current && grant.generation === current.generation && grant.roots === current.roots;
    },
    allowsPath(absolutePath) {
      if (typeof absolutePath !== "string" || !isAbsolute(absolutePath)) return false;
      try {
        const real = realpathSync(absolutePath);
        if (real !== resolve(absolutePath)) return false;
        return rootGrants().some(root => {
          if (!within(real, root.path)) return false;
          const checked = rootIdentity(root.path);
          return checked.path === root.path && checked.device === root.device && checked.inode === root.inode;
        });
      } catch { return false; }
    },
  };
}
