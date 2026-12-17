# Your own agents (plugins)

Date: 2026-12-08. Status: accepted.

## Formats
- A2A 1.0 (a2a-protocol.org), JSON-RPC binding only: `SendMessage`, `GetTask`, header `A2A-Version: 1.0`, card at
  `/.well-known/agent-card.json`. Cards without a 1.x `JSONRPC` interface (including 0.3 cards) are refused with a reason.
- MCP 2026-07-28 (per-request `_meta`), falling back to the `initialize` handshake of 2025-11-25 for older servers, over
  Streamable HTTP or, on the Mac only, stdio. Only `tools/list` and `tools/call`. The deprecated HTTP+SSE transport and
  `input_required` round trips are not implemented.
- Local packaging: `personal-agent-agent.json` (schema 1, unknown keys refused).
- Both clients are written here against the specs. No new dependency.

## The runner stays locked
The ChatGPT Business runner remains prompt-only and still rejects any `mcp_servers` configuration. Giving the runner an
agent's server would let third-party code and text act inside the model turn, with no step the owner can see or approve.
Instead the model is told about enabled agents as data and may only reply with a proposed step. The worker validates it,
asks the owner, and runs it.

## Safety decisions
- Everything from an agent is untrusted data: bounded, cleaned of control characters, drawn with `textContent`.
- Tool hints such as `readOnlyHint` are ignored. Nothing can be proven read-only or local, so every step the model
  proposes waits for an exact-action approval showing the agent, tool and arguments. A command typed as
  `@name message` is itself that exact action: it is reviewed (phone) or sent (Mac) as written.
- Approvals are bound to a digest of the agent, its added description, the tool and the arguments.
- Adding is bound to a digest of the preview. The Mac reads the agent again and refuses if anything changed.
- URL agents: https, or http on loopback. No redirects, no cookies, no Personal Agent tokens. The A2A endpoint must be
  on the same origin as the card. A token the owner enters is kept in the Keychain entry `agent-<id>`.
- Local agents are programs running as the owner. The folder is copied to the data directory and run from there, with an
  argv array (no shell), a minimal environment, and its own process group, which is killed after each step, on timeout,
  on the stop switch and on removal. **Folders and network hosts in the manifest are declared, not enforced.** A program
  that detaches into a new session can outlive the group.
- A local program is not run for the preview. Its tools are listed after the owner taps Add agent.
- A step that was started and not confirmed is never run again.

## Differences from the brief
- Results are bounded (8 MiB per response, 100,000 characters kept per step, text files only, 8 files, 1 MiB of file
  text) instead of unlimited, to bound memory and the database.
- Icons come only from a local agent's folder (PNG, 64 KiB, 512 px). URL agents show a letter.
- MCP tools that use `x-mcp-header` are not listed.
- The Mac takes the folder path as text; there is no folder picker.
- Only the Mac can add, turn on or off, or remove a local agent. The phone can use one.
- Only the ChatGPT Business runner is offered agents for planning.
