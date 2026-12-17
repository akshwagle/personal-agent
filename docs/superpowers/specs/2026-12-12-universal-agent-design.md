# Universal agent: any app, any device, one command

## Intent
The owner gives one command from the Mac app or the Android app. The agent understands it, rewrites it into a precise task,
chooses the device that has the right apps, works in the background, and speaks a completion notice on the device that gave
the command. Both devices list their installed apps as plugins; the owner attaches the ones the agent may use.

## Goals
- Every installed app on the Mac and the phone is listed and can be attached as a plugin.
- A vague command becomes a precise prompt (goal, filters, constraints, output format) before any work starts.
- If the prompt is still unclear in a way that would change the result, the agent asks up to 3 short questions first, then shows the final prompt in one line and starts only after the owner confirms (tap or say "yes"). Scheduled or unattended runs never ask: they take the most reasonable reading and say which.
- The agent picks the device and the route: app on the phone, web in the background on the Mac, or files on the Mac.
- The agent picks default skills and plugins per task type without being asked.
- A spoken "task completed" on the origin device, with the answer waiting in the app.
- Daily-use voice conversation with the agent.

## Non-goals
- No third entry point. Mac app and Android app only.
- No paid services. No payments: banking, payments and crypto stay off-limits; moving money always asks.
- No fully screenless control of Android apps.

## Decisions (owner)
- Phone-only apps (for example Swiggy) may use the phone screen while the owner works on the Mac.
- Biryani example runs read-only: the owner has no card, so the agent compares and never orders.

## Constraints
- Android app control needs the Accessibility service and an awake phone; the phone shows a persistent "agent is working" notice.
- Mac app control needs the owner's Accessibility and Screen Recording grants (owner-only prompts).
- Anything that changes the outside world keeps its exact-action approval card.

## Approaches considered
1. Router in front of the existing intent pipeline (chosen): small, testable modules; reuses relay, permissions, appStates.
2. Rewrite the pipeline around one planner model: bigger change, risks the verified safety gates.
3. Phone-only or Mac-only agent: fails the "any device" goal.

## Clarify and confirm (owner decision, 12 Dec)
The agent asks only what it cannot infer (missing app, location, budget, ambiguous word), never what the command or the owner's settings already answer. Questions and the confirmation appear on the device that gave the command, by voice or text.

## Left to the builder
Exact wording of the rewritten prompt template; speech voice settings; which apps ship with default skills.
