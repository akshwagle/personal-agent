# Connect from either device (2026-12)

## What the code does today
- Every provider grant lives on the Mac. The phone holds none and has no OAuth code; agent tasks run on the Mac.
- Linking is done by interactive Terminal scripts. All refuse to link without a TTY, and ask questions:
  - Google (`google:account`, `calendar:account`): path of the private Desktop OAuth client file and a Standard Tier
    confirmation, then the browser consent page (loopback redirect `http://127.0.0.1:<random port>`, PKCE S256,
    `login_hint` = the designated email).
  - Slack (`slack:account connect-workspace`) and GitHub (`github:account connect-all`): a pasted access key at a
    hidden prompt. No OAuth redirect at all.

## Provider documentation (read 2026-12-08)
- Google, [OAuth for installed apps](https://developers.google.com/identity/protocols/oauth2/native-app): Desktop
  clients use a loopback redirect. Android clients support neither custom URI schemes nor (deprecated) loopback. A
  phone cannot receive the redirect of the Mac's Desktop client.
- Slack, [PKCE](https://docs.slack.dev/authentication/using-pkce): custom-scheme or localhost redirects need PKCE
  turned on for the app (one-way), user scopes only, and refresh credentials that expire after 30 days.
- GitHub, [authorizing OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps):
  needs a registered app; the web flow needs its client secret, device flow must be enabled in app settings.

## Decision
The Mac finishes every sign-in itself. The phone never opens a provider page and never sees a code or credential.

1. On the phone, `Ask your Mac to connect` sends `POST /api/plugins/:id/connect` (paired device only). The Mac records
   one offer for itself, filling in the account name it already knows (designated Google email; Slack workspace or
   GitHub owner if saved). Nothing from the phone's request is used as the account.
2. The Mac shows `Use this <App> account on your Mac too?` with `Yes` / `Not now`, plus a Mac notification.
3. `Yes` does not run anything. The scripts cannot run safely without a Terminal, so the page shows the exact existing
   commands and the account to choose. Google's script already passes the designated email as `login_hint`.
4. When the Mac's connection check shows the app linked, the offer is done. Until then the phone shows
   `Waiting for your Mac`. Offers expire after 7 days; `Not now` closes one.

Redirect URI: unchanged (`http://127.0.0.1:<random port>` for Google; none for Slack and GitHub).
Provider console changes: none for what is built.

## Not built: Mac to phone
The phone has no sign-in of its own, so `Use this <App> account on your phone too?` would have a `Yes` that does
nothing. No offer for the phone is created. The offer record and the phone's answer route already accept
`to: "phone"`. The phone already uses the Mac's connected apps for its tasks.

## Owner steps, only if a phone-side sign-in or a one-tap Mac sign-in is wanted later
- Google: create an Android OAuth client for `local.personalagent.android` in the Cloud console (package name and
  signing certificate), and decide what a phone grant would be used for.
- Slack: register a redirect URL and turn on PKCE for the app (cannot be turned off by the owner).
- GitHub: register an OAuth or GitHub App and enable device flow, replacing the pasted access key.
