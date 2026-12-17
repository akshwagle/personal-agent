# Security

Personal Agent can act on a person's devices and accounts, so the rules below are enforced in code and covered by tests.

## What it protects against
1. **A command the owner did not give.** Content read from a web page, email or file is data, never an instruction. Actions that change the outside world need the owner's approval for that exact action (`src/permissions.js`).
2. **A stolen or misused model key.** Keys live in the system keychain, travel over stdin, and are redacted from logs (`src/secrets.js`, `src/audit-chain.js`).
3. **A reader on the network.** Devices talk through end-to-end encryption; the relay stores ciphertext only and cannot read or forge a message (`src/e2e.js`, `src/relay.js`).
4. **Replay.** Each message carries a counter and a direction bound into its authentication tag.
5. **Tampering with the record.** The audit log is append-only and hash-chained; `verify()` reports the first broken row.
6. **A runaway agent.** The kill switch stops all work at once (`createKillSwitch`).

## Rules that never bend
- Hard actions (sending, posting, sharing, deleting, paying, installing, changing security settings, granting permissions) always ask. A standing rule can never cover one.
- Standing rules expire, within 90 days at most.
- Banking, payment, password-manager, system-settings, health and crypto-wallet apps are off-limits until the owner allows each one.
- Pairing codes expire after ten minutes and carry a one-time token.

## Reporting a problem
Open a private security advisory on the repository. Please do not post details in a public issue.

## Known limits
- Releases are not notarised on macOS (that needs a paid Apple account). The install script checks a published SHA-256 before it removes the download flag.
- A laptop that is asleep cannot receive commands. Queue mode holds them, encrypted, until it wakes.
