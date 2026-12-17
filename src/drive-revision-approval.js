import { createHash, randomBytes } from "node:crypto";
import { createDriveBlobRevisionTransport, createDriveBlobRevisionWriter, DriveBlobRevisionError,
  driveBlobRevisionAction, driveBlobRevisionOperation } from "./drive-blob-revision.js";
import { safeText } from "./workspace.js";

const lifetime = 15 * 60_000;
const maxReviews = 16;
const selected = ["bindingId", "actor", "subject", "fileId", "parentId", "fileName"];
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const textLimit = 16_384;

export function driveRevisionApprovalPin(value) {
  return value?.operation === driveBlobRevisionOperation && Object.keys(value).length === 3 &&
    matches(/^[a-f0-9]{48}$/, value.approvalId) && matches(/^[a-f0-9]{64}$/, value.contentSha256) ? value : null;
}

export function driveRevisionView({ operation, actor, fileId, parentId, name, previousSha256, content, contentSha256,
  approvedAudience, acceptConcurrentSharingRisk }) {
  return { operation, actor, fileId, parentId, name, previousSha256, content, contentSha256, approvedAudience, acceptConcurrentSharingRisk };
}

export function createDriveRevisionApproval({ account, fetcher = fetch, now = Date.now } = {}) {
  const previews = new Map();

  function status() {
    const link = account?.status();
    if (link?.status !== "connected") return { status: link?.status ?? "drive_mcp_setup" };
    const { status, bindingId, actor, fileId, parentId, fileName } = link;
    return { status, bindingId, actor, fileId, parentId, fileName };
  }

  function current(link) {
    const active = account?.status();
    return active?.status === "connected" && selected.every(key => active[key] === link[key]);
  }

  async function writer(bindingId, signal, authorize) {
    if (!account) throw new DriveBlobRevisionError("drive_revision_setup");
    const { readGrant } = await account.prepareGrant(bindingId, { signal, authorize });
    return createDriveBlobRevisionWriter({ transport: createDriveBlobRevisionTransport({ fetcher, readGrant }), now });
  }

  async function review(input, signal, { deviceId, authorize = () => true } = {}) {
    const link = account?.status();
    if (link?.status !== "connected") throw new DriveBlobRevisionError("drive_revision_setup");
    if (input?.review !== true || input.acceptConcurrentSharingRisk !== true || Object.keys(input).length !== 5 ||
        input.bindingId !== link.bindingId || input.fileId !== link.fileId || !input.content || !safeText(input.content, textLimit) ||
        !input.content.isWellFormed()) throw new DriveBlobRevisionError("drive_revision_scope");
    const { bindingId, actor, subject, fileId } = link;
    const target = { bindingId, actor, subject, fileId };
    const ready = () => !signal?.aborted && current(link) && authorize();
    if (!ready()) throw new DriveBlobRevisionError("drive_revision_stale");
    const inspection = await writer(bindingId, signal, ready);
    const { previousText, ...snapshot } = await inspection.inspect(target, { signal,
      authorize: value => ready() && Object.keys(target).every(key => target[key] === value[key]),
    });
    if (!ready() || snapshot.parentId !== link.parentId || snapshot.name !== link.fileName ||
        typeof previousText !== "string") throw new DriveBlobRevisionError("drive_revision_stale");
    const normalized = driveBlobRevisionAction({ ...snapshot, operation: driveBlobRevisionOperation, content: input.content,
      acceptConcurrentSharingRisk: true });
    if (!normalized) throw new DriveBlobRevisionError("drive_revision_scope");
    const approvalId = randomBytes(24).toString("hex");
    const contentSha256 = hash(normalized.content);
    const action = { operation: driveBlobRevisionOperation, ...normalized, approvalId, contentSha256 };
    const time = now();
    for (const [id, preview] of previews) if (preview.expiresAt <= time) previews.delete(id);
    if (previews.size >= maxReviews) previews.delete(previews.keys().next().value);
    previews.set(approvalId, { action, deviceId, expiresAt: time + lifetime });
    return { action: { operation: driveBlobRevisionOperation, approvalId, contentSha256 },
      review: { ...driveRevisionView(action), previousText } };
  }

  function prepare(pin, deviceId) {
    if (!driveRevisionApprovalPin(pin)) throw new DriveBlobRevisionError("drive_revision_scope");
    const preview = previews.get(pin.approvalId);
    if (!preview || preview.deviceId !== deviceId || preview.expiresAt <= now() || preview.action.contentSha256 !== pin.contentSha256 ||
        !current({ ...preview.action, fileName: preview.action.name })) throw new DriveBlobRevisionError("drive_revision_stale");
    return preview.action;
  }

  function start(action, { signal, authorize, authorizeBinding, begin }) {
    const { approvalId, contentSha256, ...approved } = action;
    const fullApproval = value => authorize({ operation: driveBlobRevisionOperation, ...value, approvalId, contentSha256 });
    return writer(action.bindingId, signal, authorizeBinding)
      .then(revision => revision.start(approved, { signal, begin, authorize: fullApproval }))
      .then(reply => reply.prompt ? { prompt: reply.prompt, confirm: next => reply.confirm({
        ...next, authorize: value => next.authorize({ operation: driveBlobRevisionOperation, ...value, approvalId, contentSha256 }),
      }) } : reply);
  }

  return { status, review, prepare, start };
}
