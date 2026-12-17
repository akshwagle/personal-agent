// The terms the owner ticks before the agent may use an app in a sensitive category (banking, payments, passwords, settings, health).
// Change the text and the version together: an older tick no longer counts.
export const appTerms = Object.freeze({
  version: "2026-12-13",
  text: "Allowing a sensitive category lets your agent open and read those apps for the commands you give. " +
    "You are responsible for what you ask it to do in them. Moving money, paying, and changing account or security settings " +
    "still ask for your confirmation every time. You can block a category again at any time, and the agent stops using those apps. " +
    "Tick the box only if you accept this.",
});

/** Throws a message for the owner unless the request carries a tick for the current terms. */
export function requireTerms(input) {
  if (input?.acceptTerms !== true || input?.termsVersion !== appTerms.version) {
    return "Read and tick the terms to allow this category.";
  }
  return null;
}
