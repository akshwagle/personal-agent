# Claude Code handoff

The Codex implementation goal is paused. Continue in a new **local Claude Code session** on the same Mac, with the project folder set to `~/Desktop/personal-agent`. Work in that existing folder so Claude can see the current changes, untracked source, local build prompt and ignored evidence. The root [CLAUDE.md](../CLAUDE.md) gives each new session its entry point. Keep the private runtime state in place. The Personal Agent itself continues to use the selected ChatGPT Business workspace for model tasks.

## Current state (8 Dec 2026)

All code in `docs/superpowers/plans/2026-12-07-reliability-direct-link.md` (Tasks 0 to 21) is committed on `reliability-2026-12` with fixture evidence in [PROGRESS.md](PROGRESS.md); Task 22's stress test and the owner checklist are written there too. What remains is owner-only: the Cloudflare steps, the power helper, the APK, permissions and the live checks listed in the Task 22 entry, plus the runner-based browser and phone checks. Unticked `- [~]` lines in the plan name each one. Do not mark a `[~]` line done without the evidence the line asks for.

## Current loop (6 Dec 2026, evening)

Read this section first. It supersedes the cold-launch task below, which is verified and recorded in [PROGRESS.md](PROGRESS.md).

1. Work through the convenience release in [CONVENIENCE_PLAN.md](CONVENIENCE_PLAN.md) and section 6 of [the checklist](PERSONAL_AGENT_EXECUTION_PLAN.md). All of its code is written. What remains is building, running checks and fixing failures.
2. Loop: run `bash .goal-evidence/claude-handoff/cold-launch.sh quick`, read its summary and `.goal-evidence/claude-handoff/cold-launch-run.log`, fix the first failure at its root, and repeat. `quick` rebuilds the Mac app or APK only when their sources change. It installs the APK on the USB-connected phone (always attached) and reruns only failed or affected checks. Use `QUICK_ONLY=id1,id2` to target checks.
3. Do not weaken a test to make it pass. Update a test only when the product change is intentional, such as a renamed menu item. Keep fixture IDs and existing security behavior.
4. When `quick` shows no failures, run `bash .goal-evidence/claude-handoff/cold-launch.sh verify` once for a full, non-partial aggregate.
5. Update PROGRESS.md after each verified checkpoint. Then give the owner one list of the remaining manual checks: Hey Baby on the Mac and the phone, the Android Wi-Fi switch, offline and revoke steps, and the earlier owner-only list.

The phone may show prompts the first time the new APK runs (microphone, notifications, display over other apps). Ask the owner to tap them, and keep working on other failures meanwhile.

## Start the session

In Claude Desktop, open **Code** using the `</>` tab, start a new session on **Local** or **This computer**, and select the existing Personal Agent folder. If the app offers a separate Git worktree, use the existing folder for this handoff. Your linked folder in Claude Projects can stay as reference. [Claude Code Desktop setup](https://code.claude.com/docs/en/desktop)

The installed Claude Code CLI is another way to start in the exact checkout.

```sh
cd ~/Desktop/personal-agent
claude
```

Use `/add-dir ~/Code/reelmind_new` only when a ReelMind check needs its separate checkout. Read that project's `AGENTS.md`, `CLAUDE.md`, `docs/AUTOPILOT.md`, `docs/AUTOPILOT_STATUS.md` and `docs/PERSONAL_AGENT_PLAN.md` before editing it. Preserve its unrelated work. [Claude Code permissions and additional directories](https://code.claude.com/docs/en/permissions)

## Verified checkpoint

The latest aggregate on December 6, 2026 at 12:23 PM IST reported **48 checks passed, 18 pending, and zero failures**. The full Personal Agent suite passed **553 Node tests**. The native Mac app fixture, browser owner sign-in fixture, Android emulator and browser checks, ReelMind handoff fixture, and live ChatGPT Business runner check have evidence. Use the aggregate and individual evidence records to decide which checklist items are genuinely closed. [Aggregate status](../.goal-evidence/goal-status.json) · [Progress log](PROGRESS.md) · [Checklist](PERSONAL_AGENT_EXECUTION_PLAN.md)

### First runnable task

The installed Mac app can show a blank window on cold launch even though the toolbar says the worker is connected. Clicking **Reconnect** restored the dashboard and the prior 46-byte checked task receipt. A candidate fix now requires the authenticated dashboard to finish rendering before the window reports connected and retries automatically if the first page fails to render. Its isolated signed fixture passed. It still needs a reviewed application to this checkout, a fresh fixture rerun, and a cold launch of the installed build with no Reconnect click.

The owner-only handoff patch was checked for applicability on the current checkout. Inspect the patch and current diff before applying it. If the file has changed, reconcile the differences before proceeding. The evidence copy records the previous successful isolated run. [Cold-launch candidate patch](../.goal-evidence/claude-handoff/native-cold-launch.patch) · [Isolated signed-app proof](../.goal-evidence/claude-handoff/native-cold-launch-fixture.json)

```sh
git apply --stat .goal-evidence/claude-handoff/native-cold-launch.patch
git apply --check .goal-evidence/claude-handoff/native-cold-launch.patch
git apply .goal-evidence/claude-handoff/native-cold-launch.patch
node native/verify-desktop.mjs
```

Build a signed candidate in an empty destination. Preserve a rollback before replacing the installed app. Verify the exact installed bundle opens the dashboard on cold launch and opens the earlier checked receipt. Verify automatic recovery after restarting an idle worker. Record fresh live evidence and require the new `dashboard-hydration` observation in [the gate manifest](DOD.json) once verified. [Mac build and verification guide](../native/README.md)

### Owner-dependent work

- **Physical Android and Mac availability.** Install the signed APK on the owner’s Android phone, attach the phone to the private Tailscale network, then verify pairing and a checked task on cellular and separate Wi-Fi. The owner intends to leave the MacBook running with the lid closed. Verify the powered, docked configuration, overnight execution and recovery after reboot and unlock. The latest preflight confirmed private HTTPS and APK signing. It detected no physical Android peer or external display. [Mobile and closed-lid guide](../native/README.md)
- **Live phone notifications.** Configure the intended Firebase project and test notifications, opt-out and the offline phone calendar alarm on the physical Android. Firebase's client configuration and server service account were absent at the last check. [Android setup](../mobile/android/README.md)
- **Live providers and real work.** Complete approved reads and revocation for linked accounts, durable Google OAuth, the exact approved provider write pilots, Mac permission checks, one real ReelMind revision, and the personalized morning brief and weekly routine. The checklist specifies each pilot and its evidence. [Current execution checklist](PERSONAL_AGENT_EXECUTION_PLAN.md)

### Verification commands

Use Node 26.13.0 for parity with the last successful run. The existing local worker uses port 4100, so use isolated fixture directories and ports for development checks. The signed bridge path below was available at handoff. If it no longer exists, build a bridge into a fresh temporary directory using the native guide.

```sh
npm test
node native/verify-desktop.mjs
AGENT_PLAYWRIGHT=~/Code/reelmind_new/node_modules/playwright npm run test:browser:owner
npm run service -- status
npm run mobile:preflight
```

For the aggregate from the Personal Agent checkout, supply `AGENT_PLAYWRIGHT`, `REELMIND_DIR=~/Code/reelmind_new` and `AGENT_NATIVE_EXECUTABLE`, then run `npm run verify:goal`. The native bridge available at handoff was `/private/tmp/personal-agent-gate-native/Personal Agent Bridge.app/Contents/MacOS/PersonalAgentBridge`. The verifier reports a nonzero status while required gates remain pending. Inspect the distinction between pending and failed in [the evidence report](../.goal-evidence/goal-status.json).

## Paste this as the first task

```text
Take over the remaining Personal Agent implementation in the existing local checkout at ~/Desktop/personal-agent. Start with CLAUDE.md and docs/CLAUDE_CODE_HANDOFF.md. Read docs/PERSONAL_AGENT_EXECUTION_PLAN.md, docs/PROGRESS.md, docs/DOD.json, PERSONAL_AGENT_BUILD_PROMPT.md, and the latest .goal-evidence/goal-status.json. Inspect the worktree and preserve all prior work. Keep ChatGPT Business as the Personal Agent runtime.

First finish the Mac cold-launch task from the candidate patch and fixture evidence in the handoff. Verify the signed app opens the dashboard and can show the earlier checked receipt on the real installed Mac. Then keep working through every remaining checklist item. For each task, implement through its normal entry point, run the actual checks, fix recoverable failures, and record evidence in docs/PROGRESS.md and .goal-evidence before moving on. Use local tools and independent subagents where useful. Keep fixture results separate from live evidence.

Proceed without asking me for routine reversible edits, builds, or tests. Batch steps that genuinely require my sign-in, MFA, provider grants, macOS prompts, physical Android or docked Mac access, spending, or a specific live external action. Continue everything independent. Keep private data and credentials out of prompts, uploads, logs, and Git. Preserve the exact-action approval rules. Do not change billing, push, publish, or deploy remotely without authorization.

If usage stops you, preserve the exact checkpoint and next runnable task. If every remaining task needs my involvement, give me one list of the exact owner steps and resume from the recorded checkpoint afterward. Call the project complete only after every required gate is verified.
```
