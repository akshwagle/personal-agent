import { createReadStream, fstatSync } from "node:fs";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";

const helperPath = fileURLToPath(import.meta.url);
export const githubCredentialFd = 3;
const account = "x-access-token";
const maxRequest = 8192;
const maxToken = 4100;
const ownerPattern = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const repositoryPattern = /^[a-z0-9._-]{1,100}$/;
const tokenPattern = /^ghs_[A-Za-z0-9_.-]{16,4096}$/;
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function expectedPath(owner, repository) {
  if (typeof owner !== "string" || !ownerPattern.test(owner) || typeof repository !== "string" || !repositoryPattern.test(repository) ||
      [".", ".."].includes(repository) || repository.endsWith(".git")) return null;
  return owner + "/" + repository + ".git";
}

// Use only from a private bare repository without user Git config or proxy settings.
// The caller passes one token over the anonymous child descriptor and closes it.
export function gitCredentialArguments(owner, repository) {
  if (!expectedPath(owner, repository)) throw new Error("Choose the approved GitHub owner and repository.");
  const command = [process.execPath, helperPath, owner, repository].map(shellQuote).join(" ");
  // Check the descriptor before starting Node, whose runtime can open an internal
  // pipe on a descriptor absent from the original child invocation.
  const helper = "credential.helper=!f() { [ \"$1\" = get ] || return 0; if ( : 3<&3 ) 2>/dev/null; then exec " +
    command + " \"$1\"; else printf 'quit=true\\n\\n'; fi; }; f";
  return ["-c", "credential.helper=", "-c", helper, "-c", "credential.useHttpPath=true", "-c", "credential.interactive=false",
    "-c", "core.askPass=/usr/bin/false", "-c", "http.followRedirects=false", "-c", "http.sslVerify=true", "-c", "http.proxy="];
}

async function readBounded(stream, size) {
  const content = Buffer.alloc(size);
  let length = 0;
  try {
    for await (const chunk of stream) {
      if (length + chunk.length > size) throw new Error("Credential input exceeds its limit.");
      chunk.copy(content, length);
      length += chunk.length;
    }
    return content.subarray(0, length);
  } catch {
    content.fill(0);
    throw new Error("Credential input unavailable.");
  }
}

function approvedRequest(text, path) {
  if (!path || /[^\x20-\x7e\n]/.test(text) || !text.endsWith("\n")) return false;
  const fields = new Map();
  for (const line of text.replace(/\n\n?$/, "").split("\n")) {
    const marker = line.indexOf("=");
    if (marker <= 0) return false;
    const key = line.slice(0, marker);
    if (["capability[]", "wwwauth[]"].includes(key)) continue;
    if (fields.has(key) || !["protocol", "host", "path", "username"].includes(key)) return false;
    fields.set(key, line.slice(marker + 1));
  }
  return fields.get("protocol") === "https" && fields.get("host") === "github.com" && fields.get("path") === path &&
    (!fields.has("username") || fields.get("username") === account);
}

function anonymousChannel() {
  const status = fstatSync(githubCredentialFd);
  if (status.isSocket()) return new Socket({ fd: githubCredentialFd, readable: true, writable: false });
  if (status.isFIFO() && status.nlink === 0) return createReadStream(null, { fd: githubCredentialFd });
  throw new Error("The GitHub credential channel is unavailable.");
}

async function runHelper([owner, repository, operation, ...extra]) {
  if (operation !== "get") return;
  let secret;
  try {
    const input = await readBounded(process.stdin, maxRequest);
    const matches = !extra.length && approvedRequest(input.toString("latin1"), expectedPath(owner, repository));
    input.fill(0);
    if (!matches) throw new Error("Credential request outside the approved context.");
    secret = await readBounded(anonymousChannel(), maxToken);
    if (!tokenPattern.test(secret.toString("latin1"))) throw new Error("Credential format is unavailable.");
    const frame = Buffer.concat([Buffer.from("username=" + account + "\npassword="), secret, Buffer.from("\n\n")]);
    process.stdout.on("error", () => { frame.fill(0); process.exitCode = 1; });
    process.stdout.write(frame, () => frame.fill(0));
  } catch {
    process.stdout.write("quit=true\n\n");
  } finally {
    secret?.fill(0);
  }
}

if (process.argv[1] === helperPath) await runHelper(process.argv.slice(2));
