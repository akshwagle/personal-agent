// One plain message and one next step per failure code. Screens, the broker and the tests all read this table.
const table = {
  "refused-by-service": ({ app }) => ({ message: `${app} only lets apps it has approved connect. This agent is not approved.`, next: "Use website sign-in" }),
  "needs-registration": ({ app }) => ({ message: `${app} needs this agent to be registered with it first.`, next: "Use website sign-in" }),
  "permission-missing": ({ app, permission = "the permission" }) => ({ message: `Allow ${permission} for ${app} in System Settings.`, next: "Open the setting" }),
  "not-installed": ({ app, device = "device" }) => ({ message: `${app} is not installed on your ${device}.`, next: "Pick another device" }),
  "sign-in-expired": ({ app }) => ({ message: `Your sign-in to ${app} ended.`, next: "Sign in again" }),
  "unreachable": ({ device = "device" }) => ({ message: `I cannot reach your ${device} right now.`, next: "Try again" }),
  "category-off": ({ category = "These" }) => ({ message: `${category} apps are off. Allow them first and accept the terms.`, next: "Open Allowed apps" }),
  "approval-needed": ({ line = "this action" }) => ({ message: `This needs your OK: ${line}.`, next: "Approve or cancel" }),
  "not-connected": ({ app }) => ({ message: `${app} is not connected.`, next: "Connect" }),
  "no-route": ({ app }) => ({ message: `I do not know a way into ${app} yet.`, next: "Use website sign-in" }),
  "no-command": ({ app }) => ({ message: `I only open ${app} for a command you give me.`, next: "Give a command" }),
  "bad-answer": ({ detail = "An answer is not allowed." }) => ({ message: detail, next: "Fix the answer" }),
};
export const failureCodes = Object.freeze(Object.keys(table));
export function failure(code, vars = {}) {
  const make = table[code] ?? (() => ({ message: "Something went wrong. Try again.", next: "Try again" }));
  return { ok: false, code, ...make(vars) };
}
