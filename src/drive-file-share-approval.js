import { createHash, createHmac, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createActionReview, actionReviewPin } from "./action-review.js";
import { createDriveFileShareWriter, driveFileShareAction, driveFileShareOperation, driveFileShareRecipient, DriveFileShareError } from "./drive-file-share.js";
import { driveFileId } from "./drive-limited-folder.js";

const identityFields = ["bindingId", "actor", "subject", "fileId", "parentId", "fileName"];
const proposalFields = ["bindingId", "fileId", "recipientEmail", "recipientAudience", "role", "acceptSharingRisks"];
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const bindingPattern = /^[a-f0-9]{48}$/;
const devicePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const requestPattern = /^[A-Za-z0-9_-]{12,90}$/;
const scopeError = () => { throw new DriveFileShareError("drive_share_scope"); };

export const driveFileShareApprovalPin = value => actionReviewPin(driveFileShareOperation, value);

export function driveFileShareProposal(value) {
  if (!value || Object.keys(value).length !== proposalFields.length || !proposalFields.every(key => Object.hasOwn(value, key)) ||
      !matches(bindingPattern, value.bindingId) || !driveFileId(value.fileId) || !driveFileShareRecipient(value.recipientEmail) ||
      value.recipientAudience !== "address-user-or-group" || value.role !== "reader" || value.acceptSharingRisks !== true) return null;
  return Object.freeze(Object.fromEntries(proposalFields.map(key => [key, value[key]])));
}

export function driveFileShareView({ operation, actor, fileId, parentId, name, contentSha256, bytes, recipientEmail, recipientAudience, role, acceptSharingRisks }) {
  return { operation, actor, fileId, parentId, name, contentSha256, bytes, recipientEmail, recipientAudience, role, acceptSharingRisks };
}

export function createDriveFileShareApproval({ account, fetcher = fetch, now = Date.now } = {}) {
  const mobileReviewKey = randomBytes(32);

  function status() {
    const link = account?.status();
    if (link?.status !== "connected") return { status: link?.status ?? "drive_mcp_setup" };
    const { status, bindingId, actor, fileId, parentId, fileName } = link;
    return { status, bindingId, actor, fileId, parentId, fileName };
  }

  function isCurrent(target) {
    const link = account?.status();
    return link?.status === "connected" && identityFields.every(key => link[key] === (key === "fileName" ? target.name : target[key]));
  }

  async function writer(bindingId, signal, authorize) {
    if (!account) throw new DriveFileShareError("drive_share_setup");
    const { readGrant } = await account.prepareGrant(bindingId, { signal, authorize });
    return createDriveFileShareWriter({ fetcher, readGrant, now });
  }

  async function inspect(input, signal, authorize = () => true) {
    const link = account?.status();
    if (link?.status !== "connected") throw new DriveFileShareError("drive_share_setup");
    const { review, operation, ...fields } = input;
    const proposal = driveFileShareProposal(fields);
    if (review !== true || operation !== driveFileShareOperation || !proposal || proposal.bindingId !== link.bindingId ||
        proposal.fileId !== link.fileId || proposal.recipientEmail === link.actor) scopeError();
    const { bindingId, fileId, subject, actor } = link;
    const target = { bindingId, actor, subject, fileId };
    const ready = () => !signal?.aborted && isCurrent({ ...target, parentId: link.parentId, name: link.fileName }) && authorize();
    if (ready() !== true) scopeError();
    const adapter = await writer(bindingId, signal, ready);
    const snapshot = await adapter.inspect(target, { signal, authorize: ready });
    if (ready() !== true || !isCurrent(snapshot)) throw new DriveFileShareError("drive_share_stale");
    const { recipientEmail, recipientAudience, role, acceptSharingRisks } = proposal;
    const action = driveFileShareAction({ ...snapshot, operation, recipientEmail, recipientAudience, role, acceptSharingRisks });
    if (!action) scopeError();
    return action;
  }

  const { review, prepare, approvedAction } = createActionReview({ operation: driveFileShareOperation, view: driveFileShareView,
    inspect, isCurrent, reject: scopeError, now });

  async function reviewMobile(input, { signal, bindingId, deviceId, requestId, authorize } = {}) {
    const proposal = driveFileShareProposal(input);
    if (!proposal || proposal.bindingId !== bindingId || !matches(devicePattern, deviceId) || !matches(requestPattern, requestId) ||
        typeof authorize !== "function") scopeError();
    const current = () => {
      const allowed = authorize();
      if (allowed instanceof Promise) void allowed.catch(() => {});
      return allowed === true;
    };
    const approved = await inspect({ ...proposal, operation: driveFileShareOperation, review: true }, signal, current);
    if (!current() || signal?.aborted || !isCurrent(approved)) scopeError();
    const view = driveFileShareView(approved);
    const reviewSha256 = createHash("sha256").update(JSON.stringify(view)).digest("hex");
    const approvalId = createHmac("sha256", mobileReviewKey).update(JSON.stringify([deviceId, requestId, approved, reviewSha256])).digest("hex").slice(0, 48);
    return { action: Object.freeze({ ...approved, approvalId, reviewSha256 }), review: view };
  }

  async function start(action, { signal, authorize, authorizeBinding, begin }) {
    const approved = approvedAction(action);
    const guard = check => value => isDeepStrictEqual(value, approved) && isCurrent(value) && check(action);
    const adapter = await writer(action.bindingId, signal, authorizeBinding);
    const reply = await adapter.start(approved, { signal, begin, authorize: guard(authorize) });
    return reply.prompt ? { prompt: reply.prompt, confirm: next => reply.confirm({ ...next, authorize: guard(next.authorize) }) } : reply;
  }

  async function reconcile(action, { signal, authorize } = {}) {
    try {
      const approved = approvedAction(action);
      const current = () => {
        if (typeof authorize !== "function" || signal?.aborted || !isCurrent(approved)) return false;
        const accepted = authorize(action);
        if (accepted instanceof Promise) void accepted.catch(() => {});
        return accepted === true;
      };
      if (!current()) return { status: "unconfirmed" };
      const adapter = await writer(approved.bindingId, signal, current);
      return await adapter.reconcile(approved, { signal, authorize: observed => isDeepStrictEqual(observed, approved) && current() });
    } catch {
      return { status: "unconfirmed" };
    }
  }

  return { status, review, reviewMobile, prepare, start, reconcile };
}
