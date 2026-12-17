// Frames for the phone-Mac data channel. The same file runs in the Android
// WebView and in Node, so it uses nothing but web standard APIs.
//
// One message is: a JSON text header, binary chunks (16-byte id + up to CHUNK
// body bytes), then a JSON text "end". Messages with different ids may be
// interleaved. Everything the assembler reads comes from the network peer.

export const CHUNK = 16384;
const ID_BYTES = 16;
const MAX_PENDING = 64;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const textBody = text => new TextEncoder().encode(text);
export const bodyText = bytes => new TextDecoder().decode(bytes);

const isUuid = id => typeof id === "string" && UUID.test(id);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isHeaderValue = value => typeof value === "string" || (Array.isArray(value) && value.every(item => typeof item === "string"));

function headFields(kind, { method, path, status, headers }) {
  if (!isObject(headers) || !Object.values(headers).every(isHeaderValue)) throw new TypeError("Bad frame headers.");
  if (kind === "req") {
    if (typeof method !== "string" || !/^[A-Z]+$/.test(method)) throw new TypeError("Bad frame method.");
    if (typeof path !== "string" || !path.startsWith("/")) throw new TypeError("Bad frame path.");
    return { method, path, headers };
  }
  if (!Number.isInteger(status) || status < 100 || status > 599) throw new TypeError("Bad frame status.");
  return { status, headers };
}

function* encode(kind, { id, headers = {}, body = new Uint8Array(0), ...rest }) {
  if (!isUuid(id)) throw new TypeError("A frame id must be a lowercase UUID.");
  if (!(body instanceof Uint8Array)) throw new TypeError("A frame body must be a Uint8Array.");
  yield JSON.stringify({ t: kind, id, ...headFields(kind, { ...rest, headers }), size: body.length });
  const prefix = Uint8Array.from(id.replaceAll("-", "").match(/../g), pair => parseInt(pair, 16));
  for (let offset = 0; offset < body.length; offset += CHUNK) {
    const part = body.subarray(offset, offset + CHUNK);
    const frame = new Uint8Array(ID_BYTES + part.length);
    frame.set(prefix);
    frame.set(part, ID_BYTES);
    yield frame;
  }
  yield JSON.stringify({ t: "end", id });
}

export const encodeRequest = request => encode("req", request);
export const encodeResponse = response => encode("res", response);

function idOf(bytes) {
  const hex = Array.from(bytes.subarray(0, ID_BYTES), byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// push() returns a whole message or null. It throws TypeError for a malformed
// frame and RangeError for a size limit; error.id names the message that was
// thrown away, when the frame carried one. maxBytes limits each body on its own.
// A quiet transfer may only be paused (frozen WebView, sleeping Mac), so one
// idle longer than idleMs is evicted only when a new message needs its place.
// onProgress(id) is called for each accepted header and chunk of an unfinished message.
export function createAssembler({ maxBytes = 512 * 1024 * 1024, idleMs = 120_000, now = Date.now, onProgress = () => {} } = {}) {
  const pending = new Map();

  const drop = id => { pending.delete(id); };

  function evictStalest() {
    const [id, entry] = [...pending].reduce((oldest, next) => next[1].touched < oldest[1].touched ? next : oldest);
    if (now() - entry.touched <= idleMs) throw new RangeError("Too many unfinished messages.");
    drop(id);
  }

  function open(id, head) {
    if (pending.has(id)) throw new TypeError("This frame id is already in use.");
    const { t: kind, size } = head;
    const fields = headFields(kind, head);
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw new RangeError("Bad or oversize frame size.");
    if (pending.size >= MAX_PENDING) evictStalest();
    // The buffer grows with the data that arrives, not with the declared size.
    pending.set(id, { message: { kind, id, ...fields }, size, received: 0, body: new Uint8Array(0), touched: now() });
    onProgress(id);
    return null;
  }

  function append(id, part) {
    const entry = pending.get(id);
    if (!entry) throw new TypeError("Chunk for an unknown id.");
    if (!part.length) throw new TypeError("Empty chunk.");
    const received = entry.received + part.length;
    if (part.length > CHUNK || received > entry.size) throw new RangeError("Chunk overruns its limit.");
    if (received > entry.body.length) {
      const grown = new Uint8Array(Math.min(entry.size, Math.max(received, entry.body.length * 2)));
      grown.set(entry.body.subarray(0, entry.received));
      entry.body = grown;
    }
    entry.body.set(part, entry.received);
    entry.received = received;
    entry.touched = now();
    onProgress(id);
    return null;
  }

  function finish(id) {
    const entry = pending.get(id);
    if (!entry) throw new TypeError("End for an unknown id.");
    if (entry.received !== entry.size) throw new TypeError("Message ended early.");
    drop(id);
    return { ...entry.message, body: entry.body };
  }

  function accept(id, action) {
    try {
      return action();
    } catch (error) {
      drop(id);
      error.id = id;
      throw error;
    }
  }

  function push(frame) {
    if (typeof frame === "string") {
      let head;
      try { head = JSON.parse(frame); } catch { throw new TypeError("Frame is not JSON."); }
      if (!isObject(head) || !isUuid(head.id)) throw new TypeError("Frame has no valid id.");
      return accept(head.id, () => {
        if (head.t === "req" || head.t === "res") return open(head.id, head);
        if (head.t === "end") return finish(head.id);
        throw new TypeError("Unknown frame type.");
      });
    }
    if (!(frame instanceof ArrayBuffer) && !(frame instanceof Uint8Array)) throw new TypeError("Unsupported frame.");
    const bytes = new Uint8Array(frame instanceof ArrayBuffer ? frame : frame.buffer, frame.byteOffset ?? 0, frame.byteLength);
    if (bytes.length < ID_BYTES) throw new TypeError("Binary frame is too short.");
    const id = idOf(bytes);
    return accept(id, () => append(id, bytes.subarray(ID_BYTES)));
  }

  return { push, drop, clear: () => pending.clear() };
}
