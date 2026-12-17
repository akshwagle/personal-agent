import { createHash, randomBytes } from "node:crypto";
import { driveBlobFileName } from "./drive-blob-revision.js";
import { createDriveTextUploadWriter, driveTextUploadAction, driveTextUploadContent, driveTextUploadOperation, DriveTextUploadError } from "./drive-text-upload.js";

const reviewLifetime = 15 * 60_000;
const maxReviews = 16;
const targetFields = ["bindingId", "actor", "subject", "parentId", "parentName"];
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const devicePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function driveTextUploadApprovalPin(value) {
  return value?.operation === driveTextUploadOperation && Object.keys(value).length === 3 &&
    matches(/^[a-f0-9]{48}$/, value.approvalId) && matches(/^[a-f0-9]{64}$/, value.contentSha256) ? value : null;
}

export function driveTextUploadView({ operation, actor, parentId, parentName, name, contentSha256, approvedAudience, acceptConcurrentSharingRisk }) {
  return { operation, actor, parentId, parentName, name, contentSha256, approvedAudience, acceptConcurrentSharingRisk };
}

export function createDriveTextUploadApproval({ account, fetcher = fetch, now = Date.now } = {}) {
  const reviews = new Map();

  function current(expected) {
    const live = account?.status();
    return live?.status === "connected" && targetFields.every(key => live[key] === expected[key]);
  }

  async function writer(bindingId, signal, authorize) {
    if (!account?.prepareGrant) throw new DriveTextUploadError("drive_upload_setup");
    const { readGrant } = await account.prepareGrant(bindingId, { signal, authorize });
    return createDriveTextUploadWriter({ fetcher, readGrant, now });
  }

  async function review(input, signal, { deviceId, hasActionAccess } = {}) {
    const link = account?.status();
    if (link?.status !== "connected") throw new DriveTextUploadError("drive_upload_setup");
    if (input?.review !== true || input.acceptConcurrentSharingRisk !== true || Object.keys(input).length !== 6 ||
        input.bindingId !== link.bindingId || input.parentId !== link.parentId || !driveBlobFileName(input.name) ||
        !driveTextUploadContent(input.content) ||
        (deviceId !== undefined && (!matches(devicePattern, deviceId) || typeof hasActionAccess !== "function"))) {
      throw new DriveTextUploadError("drive_upload_scope");
    }
    const { bindingId, actor, subject, parentId, parentName } = link;
    const target = { bindingId, actor, subject, parentId };
    const ready = () => !signal?.aborted && current(link) && (deviceId === undefined || hasActionAccess(bindingId) === true);
    if (!ready()) throw new DriveTextUploadError("drive_upload_stale");
    const inspection = await writer(bindingId, signal, ready);
    const snapshot = await inspection.inspect(target, { signal,
      authorize: value => ready() && Object.keys(target).every(key => target[key] === value[key]),
    });
    if (!ready() || snapshot.parentName !== parentName) throw new DriveTextUploadError("drive_upload_stale");
    const contentSha256 = createHash("sha256").update(input.content).digest("hex");
    const approved = driveTextUploadAction({ ...snapshot, operation: driveTextUploadOperation,
      name: input.name, content: input.content, contentSha256, acceptConcurrentSharingRisk: true });
    if (!approved) throw new DriveTextUploadError("drive_upload_scope");
    const approvalId = randomBytes(24).toString("hex");
    const time = now();
    for (const [id, saved] of reviews) if (saved.expiresAt <= time) reviews.delete(id);
    if (reviews.size >= maxReviews) reviews.delete(reviews.keys().next().value);
    reviews.set(approvalId, { action: Object.freeze({ ...approved, approvalId }), deviceId, expiresAt: time + reviewLifetime });
    return { approval: { ...driveTextUploadView(approved), approvalId, content: approved.content } };
  }

  function prepare(pin, deviceId) {
    if (!driveTextUploadApprovalPin(pin)) throw new DriveTextUploadError("drive_upload_scope");
    const saved = reviews.get(pin.approvalId);
    if (!saved || saved.deviceId !== deviceId || saved.expiresAt <= now() || saved.action.contentSha256 !== pin.contentSha256 || !current(saved.action)) {
      throw new DriveTextUploadError("drive_upload_stale");
    }
    return saved.action;
  }

  async function start(action, { signal, authorize, authorizeBinding, begin }) {
    const { approvalId, ...approved } = action;
    const uploader = await writer(action.bindingId, signal, authorizeBinding);
    const reply = await uploader.start(approved, { signal, begin, authorize: value => authorize({ ...value, approvalId }) });
    return reply.prompt ? { prompt: reply.prompt, confirm: next => reply.confirm({
      ...next, authorize: value => next.authorize({ ...value, approvalId }),
    }) } : reply;
  }

  return { review, prepare, start };
}
