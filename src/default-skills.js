// Skills and plugins the agent picks for a task whether or not the owner asks. Unknown work gets none.
export function pickSkills(rewritten) {
  const goal = String(rewritten?.goal ?? "");
  const skills = [];
  const plugins = [];
  if (/compar|research|best options|find the best|search/i.test(goal)) {
    skills.push("anthropic-skills:deep-research");
    plugins.push("browser");
  }
  if (/\b(fix|bug|test|repo|code|implement|build)\b/i.test(goal)) {
    skills.push("superpowers:test-driven-development", "superpowers:verification-before-completion");
  }
  return { skills, plugins };
}
