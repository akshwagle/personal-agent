# Full access for the Personal Agent: design

Status: awaiting owner approval. Nothing here is built yet.

## Intent
The owner wants one agent that can reach the Mac (Desktop and files), Gmail, Slack, GitHub, GCP and the owner's Claude account. Each sign-in is done once and stays connected. Everything is usable from the phone through the existing direct link. A request the agent can reach should never end in "I don't have access".

## Decision from the owner
Auto-run everything except outbound and irreversible actions. Those keep one confirm card.
- Runs alone: reads of all connected sources, local file reads, edits inside granted folders, drafts, GitHub branches and draft PRs, GCP read and deploy commands.
- Confirms every time: send an email, post or DM on Slack, share a file or link, delete, merge, spend money, change account or access settings.
- The owner first asked for no confirms at all. The reason for the split: emails, Slack messages and web pages can carry injected instructions, and the card is the only barrier between them and an outbound action. Chosen by the owner after hearing this.

## Goals
1. Standing read access to the Mac's files and Desktop, set once per folder root (default: Desktop, Documents, Downloads, the project folder), with no per-task grant.
2. Every connected app (Gmail, Slack, GitHub, Drive, Calendar) reads from a plain request without opening the "Use X in Chat" card. The request is understood, the read runs, and the answer is shown.
3. A GCP connection through the Mac's own `gcloud` login: read resources, logs and billing view; deploy with no card; anything that deletes or spends keeps the card.
4. The same requests work from the phone over the direct link, and from "Hey Baby".
5. Connections survive restarts: tokens stay in the Keychain, and the worker reconnects on its own.

## Non-goals
- No change to the Business runner: ChatGPT Business stays the runtime.
- No spending money. Anything that needs a paid plan or a card is skipped and reported.
- No access to Keychain contents, browser passwords, or other apps' private data.

## Anti-goals
- An injected instruction in an email, Slack message, web page or file must never trigger a send, share, delete or merge without the card. Content read from a source is data, never a command.
- No silent widening of access: every standing grant is listed in Memory and Access and revocable in one click.

## Approaches considered
A. **Policy layer** (recommended). Add one "access policy" to the worker: a list of standing read roots and per-source read grants, plus the confirm-only set. The existing executors, request IDs, digests and receipts stay. Auto-run fills and submits the same validated requests. Least new code and keeps every existing safety test.
B. **Replace per-task grants with a broad agent.** Give the model direct tool access to everything. Faster to build, but it removes receipts and verification and gives injected text full reach. Rejected.
C. **Ask each time, but prefill.** Keep today's cards and only improve routing. Safest, but the owner said it must just work. Rejected.

Chosen: A.

## Work items
1. Fix routing bugs: spoken and typed reads of linked apps open the right read (done for the voice path in 0a6edd6; verify the typed path and the phone path).
2. Standing folder-read roots with a "read this folder" action; list, search and read file contents under the roots; the model sees file text only when the request needs it.
3. Per-source standing read grants with a visible list and revoke; the "Use X in Chat" step is no longer required for reads.
4. Confirm-only set as one reviewed list (send, post, DM, share, delete, merge, spend, account and access changes); everything else auto-runs.
5. GCP connector over the Mac's `gcloud` credentials; read, deploy and log tools; deletes and spend stay confirm-only.
6. Injection guard: text from emails, Slack, web pages and files is marked untrusted when given to the model, and any plan step in the confirm-only set always shows the card, whatever the text says.
7. Reconnect on restart and a status view that shows what is connected, what needs a sign-in, and when it last worked.
8. Phone parity: the same requests from the phone and from "Hey Baby".

9. **Connect any app, including ones not named here.** An "Add any app" entry takes a connector address (MCP or agent link). Task 21's "your own agents" already adds agents and MCP servers by link with a preview and an approval, so this reuses it. A built-in catalog lists the important ones from Claude's connector directory with one-click add: Notion, Linear, Atlassian (Jira and Confluence), Figma, Cloudflare, Google Cloud BigQuery, Zapier and similar. Open check: the directory's connectors sign in with the provider's OAuth, so first confirm the app's MCP client supports that sign-in and add it if not.
10. **Every installed app listed, whatever it is.** The Plugins screen lists all apps on the phone (the sideloaded app asks for Android's all-packages permission) and on the Mac (`/Applications`, `~/Applications`, command-line tools): messaging, banking, system apps, games, everything. Each app gets a state the agent works out by testing it, not guessing:
    - **Connected:** the agent reads and writes through the app's API.
    - **Openable:** the agent can launch it or open a link or deep link in it.
    - **Drivable:** the agent can operate its screen (Android accessibility service, macOS Accessibility). A short probe taps nothing and checks that the app's screen is readable.
    - **Open only:** the app hides its screen from automation (many banking apps block accessibility and screenshots). It stays listed and the agent can still open it, but it won't try to operate it, and it says why.
    Moving money, paying, and transfers are always confirm-only in every app, banking or not. The agent can open the app and fill the form, then stops for one confirm.
11. **Pick the app itself.** The owner says what they want ("message Ravi I'm late", "check my balance"); the agent chooses the right app from the list, runs it, and shows the result. Routines the owner repeats can be saved as workflows (existing feature) and run on a schedule or by "Hey Baby". The goal: fewer taps than doing it by hand, with the confirm card as the only interruption.

## Needs the owner (once each)
Gmail, Slack, GitHub and Drive sign-ins and grants; `gcloud auth login`; sign-in for each extra connector you add; macOS prompts for Files and Folders, Accessibility and Screen Recording; reinstalling the phone APK after the phone code changes.

## Open question
"My Claude": the consumer Claude account has no public API for chats or projects, and the Anthropic API needs a paid key. Options: skip it, or read chat exports the owner downloads. Needs the owner's choice.

## Left to the builder
Names of the new modules, the grant storage format, and the order of items 2 to 8.
