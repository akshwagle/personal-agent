import { githubRepositoryRequest } from "./github-connection.js";
import { githubPrBranchName } from "./github-pr-writer.js";

const apiOrigin = "https://api.github.com";
const apiVersion = "2026-03-10";
const maxBytes = 48_000;
const headPrefix = "refs/heads/";
const fields = ["bindingId", "owner", "repo", "repositoryId", "login", "userId", "visibility"];
const appFields = ["bindingId", "appId", "appSlug", "installationId"];
const tokenPattern = /^github_pat_[A-Za-z0-9_]{30,240}$/;
const loginPattern = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const messages = {
  github_git_scope: "Choose an approved GitHub account, repository and exact branch.",
  github_git_identity: "GitHub did not confirm the approved account or repository.",
  github_git_ref: "GitHub did not confirm the exact branch and commit.",
  github_git_unavailable: "GitHub branch verification is unavailable.",
  github_git_cancelled: "GitHub branch verification stopped.",
  github_git_write_unavailable: "Branch creation requires a separately approved GitHub App installation limited to this repository.",
  github_git_base: "The remote base changed. Review the current GitHub comparison before publishing.",
};

// GitHub returns the repository ID and ref in one snapshot so a slug preflight cannot be reused for a different repository.
const query = `query PersonalAgentBranch($owner: String!, $repo: String!, $ref: String!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    fullDatabaseId nameWithOwner visibility
    ref(qualifiedName: $ref) {
      prefix name
      target { __typename oid }
    }
  }
}`;

export class GitHubBranchTransportError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "GitHubBranchTransportError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const failure = code => new GitHubBranchTransportError(code);

function scope(input) {
  const target = githubRepositoryRequest(input);
  if (!target || target.allRepositories || target.owner !== input.owner || target.repo !== input.repo || /\.git$/i.test(target.repo) ||
      !matches(/^[a-f0-9]{48}$/, input.bindingId) || !matches(loginPattern, input.login) ||
      !Number.isSafeInteger(input.userId) || input.userId < 1 || !["public", "private", "internal"].includes(input.visibility) ||
      typeof input.ref !== "string" || !input.ref.startsWith(headPrefix) || !githubPrBranchName(input.ref.slice(headPrefix.length))) {
    throw failure("github_git_scope");
  }
  return Object.fromEntries(fields.map(key => [key, input[key]]));
}

function stop(signal) {
  if (signal?.aborted) throw failure("github_git_cancelled");
}

async function responseJson(fetcher, path, token, signal, payload) {
  stop(signal);
  const url = new URL(path, apiOrigin);
  const timeout = AbortSignal.timeout(8000);
  const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
  const request = { method: payload ? "POST" : "GET", headers, redirect: "error", cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
  if (payload) {
    headers["Content-Type"] = "application/json";
    request.body = JSON.stringify(payload);
  } else {
    headers.Accept = "application/vnd.github+json";
    headers["X-GitHub-Api-Version"] = apiVersion;
  }
  try {
    const response = await fetcher(url, request);
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href) ||
        response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
        Number(response.headers.get("content-length")) > maxBytes || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw failure("github_git_unavailable");
    }
    const reader = response.body.getReader();
    const decode = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let raw = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        stop(signal);
        if (done) return JSON.parse(raw + decode.decode());
        size += value.byteLength;
        if (size > maxBytes) throw failure("github_git_unavailable");
        raw += decode.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } catch {
    stop(signal);
    throw failure("github_git_unavailable");
  }
}

// readCredential is a read-only lookup of an exact account/repository binding. Its token is used in HTTPS headers only.
export function createGitHubBranchTransport({ readCredential, fetcher = globalThis.fetch, appAccount, transfer } = {}) {
  if (typeof readCredential !== "function" || typeof fetcher !== "function") throw failure("github_git_scope");
  const writeAvailable = typeof appAccount?.status === "function" && typeof appAccount?.mint === "function" && typeof transfer === "function";
  async function lookup(input = {}) {
    const binding = Object.freeze(scope(input));
    const { ref, signal } = input;
    function boundToken() {
      stop(signal);
      let credential;
      try { credential = readCredential(binding); } catch { throw failure("github_git_scope"); }
      if (!matches(tokenPattern, credential?.token) || fields.some(key => credential[key] !== binding[key])) throw failure("github_git_scope");
      return credential.token;
    }
    const token = boundToken();
    const account = await responseJson(fetcher, "/user", token, signal);
    if (account?.id !== binding.userId || account.login?.toLowerCase?.() !== binding.login) throw failure("github_git_identity");
    if (boundToken() !== token) throw failure("github_git_scope");
    const { owner, repo } = binding;
    const snapshot = await responseJson(fetcher, "/graphql", token, signal, { query, variables: { owner, repo, ref } });
    if (boundToken() !== token) throw failure("github_git_scope");
    if (Object.hasOwn(snapshot ?? {}, "errors")) throw failure("github_git_unavailable");
    const repository = snapshot?.data?.repository;
    if (snapshot?.data?.viewer?.login?.toLowerCase?.() !== binding.login || !repository ||
        (repository.fullDatabaseId !== String(binding.repositoryId) && repository.fullDatabaseId !== binding.repositoryId) ||
        repository.nameWithOwner?.toLowerCase?.() !== `${owner}/${repo}` || repository.visibility !== binding.visibility.toUpperCase()) {
      throw failure("github_git_identity");
    }
    const branch = repository.ref;
    if (branch === null) return { ...binding, ref, sha: null };
    if (branch?.prefix !== headPrefix || branch.name !== ref.slice(headPrefix.length) || branch.target?.__typename !== "Commit" ||
        !matches(/^[a-f0-9]{40}$/, branch.target.oid)) throw failure("github_git_ref");
    return { ...binding, ref, sha: branch.target.oid };
  }
  return Object.freeze({
    writeAvailable,
    lookup,
    async create(input = {}) {
      if (!writeAvailable) throw failure("github_git_write_unavailable");
      const binding = Object.freeze(scope(input));
      const { ref, baseRef, baseSha, expectedSha, repository, sha, authorize, begin, signal } = input;
      const app = Object.fromEntries(appFields.map(key => [key, input.app?.[key]]));
      if (!matches(/^[a-f0-9]{48}$/, app.bindingId) || !matches(/^[a-z0-9][a-z0-9-]{0,79}$/, app.appSlug) ||
          ![app.appId, app.installationId].every(value => Number.isSafeInteger(value) && value > 0) ||
          typeof authorize !== "function" || typeof begin !== "function" || expectedSha !== null ||
          !matches(/^[a-f0-9]{40}$/, sha) || !matches(/^[a-f0-9]{40}$/, baseSha) || sha === baseSha || ref === baseRef) {
        throw failure("github_git_scope");
      }
      const base = Object.freeze({ ...binding, ref: baseRef, signal });
      scope(base);
      const sameApp = link => link?.kind === "github-app-branch-publish" &&
        ["owner", "repo", "repositoryId", "visibility"].every(field => link[field] === binding[field]) &&
        appFields.every(field => link[field] === app[field]);
      function approved() {
        stop(signal);
        return authorize() === true && sameApp(appAccount.status());
      }
      if (!approved()) throw failure("github_git_scope");
      const credential = await appAccount.mint(app.bindingId, { signal, authorize: linked => approved() && sameApp(linked) });
      if (!approved() || !sameApp(credential?.scope)) throw failure("github_git_scope");
      const result = await transfer({ ...binding, repository, ref, sha, credential, signal, authorize: approved, begin,
        async verifyBeforePush() {
          if (!approved()) throw failure("github_git_scope");
          if ((await lookup(base)).sha !== baseSha) throw failure("github_git_base");
          return approved();
        },
      });
      if (result?.created !== true || result.ref !== ref || result.sha !== sha) throw failure("github_git_ref");
      return { ...binding, ref, sha, created: true };
    },
  });
}
