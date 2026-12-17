# Prompt for the Sonnet run

Paste everything below the line into Claude Code (Sonnet), started in this folder.

---

Use superpowers:using-superpowers, then superpowers:subagent-driven-development.

Execute `docs/superpowers/plans/2026-12-07-reliability-direct-link.md` from the first open step to the end (Tasks 0–22, in the order its "Order" section gives). Before starting, read `CLAUDE.md`, `docs/CLAUDE_CODE_HANDOFF.md`, `docs/PROGRESS.md`, `docs/RELIABILITY_PLAN.md` and the whole plan.

Rules:
1. Do not stop, summarise or ask me anything until every step is `- [x]` or `- [~]`. A Stop hook in `.claude/settings.json` enforces this.
2. For each step: do it, run its check, record the evidence in `docs/PROGRESS.md`, then change its box to `- [x]`. Commit at the end of each task with a plain message (no co-author or tool lines).
3. Use the skills in the plan's "Skills to use while executing" section for each task. If a named skill is not installed, follow the same practice without it and continue; do not stop to ask.
4. If a step needs me (sign-in, MFA, provider console, phone on USB, macOS permission prompt, a live email or message, or any payment), change it to `- [~] (owner: what you need)`, add it to the Task 22 owner list, and continue with the next independent step. Never ask for passwords, keys or codes in chat. I will not pay for anything: use free tiers only.
5. Use the Mac runner in `.goal-evidence/claude-handoff/runner` for quick, verify and android checks as the plan says.
6. If a check fails, use superpowers:systematic-debugging. After 3 failed fixes on one step, change it to `- [~] (blocked: reason)` and move on.
7. When every step is ticked, send me one message: what was done, the test numbers, and the owner checklist from Task 22.
