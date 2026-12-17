# Development capabilities

| Tool or app | Role | State and when needed |
| --- | --- | --- |
| Node.js 26.13, npm 11.20, SQLite | HTTP server and persistent tasks | Installed on arm64 macOS. Baseline suite uses temporary loopback listeners. |
| Git and GitHub CLI | Local history and repository context | Git available. Personal Agent has no remote. GitHub CLI is installed. Remote actions are outside this build. |
| Codex CLI and developer docs MCP | Official runner interface and account flow | CLI 0.169.0-alpha.11.1 is bundled in ChatGPT.app. Queried `plugin list` and `mcp list`. Local app-server handshake available. Business sign-in pending. |
| Ollama | Local drafts and planning | Installed. Query only the loopback service and filter to local GGUF models. |
| Swift 6.4 and Apple Command Line Tools | Native bridge and demo | Installed. macOS access toggles are independent of task grants. |
| Built-in browser and computer use | Development UI and native inspection | Tool exposed. The browser host reported unavailable. |
| Playwright and Chromium | Browser tests for both dashboards | Installed through the separate ReelMind test stack. The Personal Agent browser command can use an existing Playwright installation. |
| VS Code | Optional editor checks | Codex, ESLint and Prettier extensions are present. Project checks run in the terminal. |
| ReelMind | Server-to-server handoff | Separate checkout and task data. Uses its existing tests and a separate local token. |
| Atticus | Read-only native design reference | Source reviewed. Installation, system grants and user data are untouched. |
| Connected productivity apps | Future user-requested task integrations | The runtime starts with zero app or service connections. Development-chat tool access confers no runtime grants. |

`codex plugin list` could read installed catalogs. Remote catalog access encountered a network restriction. The requested code simplification and security diff scan skills were absent from the session skill inventory. Their scoped reviews can run as independent source reviews.
