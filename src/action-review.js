import { createHash, randomBytes } from "node:crypto";

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

export function actionReviewPin(operation, value) {
  if (value?.operation !== operation || Object.keys(value).length !== 3 ||
      !matches(/^[a-f0-9]{48}$/, value.approvalId) || !matches(/^[a-f0-9]{64}$/, value.reviewSha256)) return null;
  return { operation, approvalId: value.approvalId, reviewSha256: value.reviewSha256 };
}

export function createActionReview({ operation, view, inspect, isCurrent, reject, now = Date.now }) {
  const previews = new Map();
  const digest = value => createHash("sha256").update(JSON.stringify(view(value))).digest("hex");

  async function review(input, signal) {
    if (!input || Object.hasOwn(input, "operation")) reject();
    const approved = await inspect({ ...input, operation }, signal);
    if (!isCurrent(approved) || signal?.aborted) reject();
    const approvalId = randomBytes(24).toString("hex");
    const reviewSha256 = digest(approved);
    const time = now();
    for (const [id, saved] of previews) if (saved.expiresAt <= time) previews.delete(id);
    if (previews.size >= 16) previews.delete(previews.keys().next().value);
    previews.set(approvalId, { action: { ...approved, approvalId, reviewSha256 }, expiresAt: time + 15 * 60_000 });
    return { action: { operation, approvalId, reviewSha256 }, review: view(approved) };
  }

  function prepare(input) {
    const pin = actionReviewPin(operation, input);
    const saved = pin && previews.get(pin.approvalId);
    if (!saved || saved.expiresAt <= now() || saved.action.reviewSha256 !== pin.reviewSha256 || !isCurrent(saved.action)) reject();
    return saved.action;
  }

  function approvedAction(action) {
    const { approvalId, reviewSha256, ...approved } = action;
    if (!actionReviewPin(operation, { operation: action.operation, approvalId, reviewSha256 }) || digest(action) !== reviewSha256) reject();
    return approved;
  }

  return { review, prepare, approvedAction };
}
