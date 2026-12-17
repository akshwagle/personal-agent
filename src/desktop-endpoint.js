import { execFile } from "node:child_process";
import { createHash, createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, mkdtempSync, openSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { privateDataDir } from "./data-dir.js";

const run = promisify(execFile);
const host = "127.0.0.1";
const descriptorName = "desktop-endpoint.json";
const identityName = ".desktop-loopback-identity.json";
const day = 86_400_000;
const portNumber = port => Number.isInteger(port) && port >= 1024 && port <= 65535;
const invalidIdentity = () => new Error("The private desktop TLS identity is invalid.");
const invalidDescriptor = () => new Error("The private desktop endpoint descriptor is invalid.");
const config = `[req]
prompt = no
distinguished_name = identity
x509_extensions = certificate
[identity]
CN = Personal Agent Desktop
[certificate]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1
`;

function readPrivateFile(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size > limit) {
      throw new Error("The private desktop file has invalid ownership, permissions, or size.");
    }
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size > limit) throw new Error("The private desktop file is too large.");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}

function readRecord(path, limit) {
  try { return JSON.parse(readPrivateFile(path, limit)); }
  catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function writeRecord(path, value, replace) {
  const temporary = path + "." + randomBytes(12).toString("hex");
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(value) + "\n", { flush: true }); }
    finally { closeSync(fd); }
    if (replace) renameSync(temporary, path);
    else linkSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function checkIdentity(value) {
  if (!value || Object.keys(value).length !== 3 || value.version !== 1 || typeof value.key !== "string" || typeof value.cert !== "string") {
    throw invalidIdentity();
  }
  const key = createPrivateKey(value.key);
  const cert = new X509Certificate(value.cert);
  if (cert.ca || cert.subject !== cert.issuer || cert.subjectAltName !== "IP Address:" + host ||
      !cert.keyUsage?.includes("1.3.6.1.5.5.7.3.1") || !cert.verify(cert.publicKey) || !cert.checkPrivateKey(key) ||
      key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails.modulusLength < 2048 || cert.validFromDate.getTime() > Date.now() ||
      !(cert.validToDate > cert.validFromDate)) throw invalidIdentity();
  return cert;
}

async function generateIdentity(dataDir, signal) {
  const temporary = mkdtempSync(join(dataDir, ".desktop-tls-"));
  try {
    const configPath = join(temporary, "certificate.cnf");
    const certPath = join(temporary, "certificate.pem");
    const keyPath = join(temporary, "key.pem");
    writeFileSync(configPath, config, { mode: 0o600, flag: "wx" });
    writeFileSync(certPath, "", { mode: 0o600, flag: "wx" });
    writeFileSync(keyPath, "", { mode: 0o600, flag: "wx" });
    await run("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "365", "-batch",
      "-config", configPath, "-keyout", keyPath, "-out", certPath], { env: { LANG: "C" }, signal, timeout: 10_000, maxBuffer: 16_384 });
    return { version: 1, key: readPrivateFile(keyPath, 4096), cert: readPrivateFile(certPath, 4096) };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function identity(dataDir, signal) {
  const path = join(dataDir, identityName);
  const previous = readRecord(path, 10_240);
  const oldCertificate = previous === undefined ? null : checkIdentity(previous);
  if (oldCertificate && oldCertificate.validToDate.getTime() > Date.now() + day) return [previous, oldCertificate];
  const next = await generateIdentity(dataDir, signal);
  signal?.throwIfAborted();
  const nextCertificate = checkIdentity(next);
  if (previous) {
    const current = readRecord(path, 10_240);
    if (current?.key !== previous.key || current.cert !== previous.cert) throw invalidIdentity();
  }
  try { writeRecord(path, next, !!previous); }
  catch (error) {
    if (error.code !== "EEXIST" || previous) throw error;
    const stored = readRecord(path, 10_240);
    const cert = checkIdentity(stored);
    if (cert.validToDate.getTime() <= Date.now()) throw invalidIdentity();
    return [stored, cert];
  }
  return [next, nextCertificate];
}

function readDescriptor(path) {
  const value = readRecord(path, 1024);
  if (value === undefined) return null;
  if (!value || Object.keys(value).length !== 4 || value.version !== 1 || !portNumber(value.browserPort) || !portNumber(value.port) || value.port === value.browserPort ||
      typeof value.certificateSha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.certificateSha256)) throw invalidDescriptor();
  return value;
}

function sameDescriptor(left, right) {
  return left?.browserPort === right.browserPort && left.port === right.port && left.certificateSha256 === right.certificateSha256;
}

export async function startDesktopEndpoint({ dataDir, browserPort, createServer, signal }) {
  signal?.throwIfAborted();
  if (!portNumber(browserPort) || typeof createServer !== "function") throw invalidDescriptor();
  const directory = privateDataDir(dataDir);
  const path = join(directory, descriptorName);
  const previous = readDescriptor(path);
  // The browser listener already owns this browser port, so this descriptor is stale.
  if (previous?.browserPort === browserPort) unlinkSync(path);
  const [{ key, cert }, certificate] = await identity(directory, signal);
  signal?.throwIfAborted();
  const server = createServer({ key, cert, minVersion: "TLSv1.2" });
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  let descriptor;
  let closing;
  function retire() {
    if (!descriptor) return;
    try {
      if (sameDescriptor(readDescriptor(path), descriptor)) unlinkSync(path);
    } catch { /* The endpoint itself is closed even if its descriptor was changed. */ }
  }
  function close() {
    if (!closing) {
      retire();
      closing = new Promise(done => server.close(() => done()));
      for (const socket of sockets) socket.destroy();
    }
    return closing;
  }
  server.once("close", retire);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host, port: 0, exclusive: true }, () => {
        server.off("error", reject);
        resolve();
      });
    });
    signal?.throwIfAborted();
    const address = server.address();
    if (address?.address !== host || !portNumber(address.port) || address.port === browserPort) throw invalidDescriptor();
    const certificateSha256 = createHash("sha256").update(certificate.raw).digest("hex");
    descriptor = Object.freeze({ version: 1, browserPort, port: address.port, certificateSha256 });
    const replacement = readDescriptor(path);
    if (replacement && (!previous || !sameDescriptor(replacement, previous))) throw invalidDescriptor();
    writeRecord(path, descriptor, !!replacement);
    return Object.freeze({ descriptor, close });
  } catch (error) {
    await close();
    throw error;
  }
}
