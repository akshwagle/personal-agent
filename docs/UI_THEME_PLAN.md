# Personal Agent UI and UX plan: the Claude look

Goal: the Mac dashboard, the phone page, the Android shell and the install page look and feel like Claude: warm paper background, ink text, clay accent, serif headings, one calm composer, no decoration. This is a visual match built from system fonts and original shapes. It does not use Anthropic's logo, wordmark or proprietary fonts.

## Design tokens

| Role | Light | Dark |
|---|---|---|
| Canvas | #FAF9F5 | #262624 |
| Surface (cards, composer) | #FFFFFF | #30302E |
| Surface 2 (hover, inputs) | #F0EEE6 | #3A3A37 |
| Text | #141413 | #FAF9F5 |
| Muted text | #5E5D59 | #C2C0B6 |
| Hairline border | #E3E0D5 | #4A4944 |
| Control border (3:1) | #8A8678 | #8A887F |
| Accent fill (clay) | #B4532F, hover #9A4527 | #D97757, hover #E58E70 |
| Accent text (links, labels) | #9A4527 | #E8967A |
| Accent tint | #F5E6DF | #4A3329 |
| Focus ring | #2F6DB5 | #6FA3E0 |

The clay fill carries white text at 4.98:1 in light mode and dark text at 5.33:1 in dark mode. Clay used as text uses the separate accent-text step so every pair clears 4.5:1. 60-30-10: canvas, white surfaces, clay only on the primary button, links, active nav and focus.

## Type

- Headings, greeting, page titles: system serif stack (Iowan Old Style, Palatino, Georgia), weight 500, line-height 1.2.
- Everything else: system sans, 16 px body, 14 px secondary, 12 px meta, line-height 1.55.
- Weights limited to 400, 500, 600. No all-caps labels: the eyebrow becomes plain muted text.

## Components

- Cards: 1 px hairline, radius 14 px, shadow alpha under 0.08.
- Composer (Home ask bar, phone Command): one large rounded surface, 20 px radius, round clay send button.
- Buttons: primary clay, secondary outlined on surface, text button. Radius 10 px. Verb-first labels.
- Nav: quiet text links, active item on a surface-2 pill (no filled block).
- Pills: muted green, amber and red tints with dark text.
- Motion: only on user action and the wake pulse; reduced motion respected.

## Screens

- Mac dashboard: Home opens with a serif time-of-day greeting, the composer, then Today's work. Left rail navigation.
- Phone page: same tokens, composer-first Command view, 44 px touch targets.
- Android shell: theme colors, status and navigation bar, icon recolored clay on paper (original four-point shape).
- Install page and web manifest: same tokens, serif title, theme-color matching the canvas.

## Accessibility floor

Visible focus ring, every text and background pair checked by script, no overflow at 390 px, reduced motion, forced-colors kept.

## Verification

Contrast script, full Mac verify (browser fixtures), screenshots of Home, task detail and phone Command in light and dark.

## Navigation and screens added 2026-12-07 and 2026-12-08

- Side drawer (top-left menu button) replaces the phone's bottom bar and the Mac's separate navigation: New command, search, Inbox, Tasks, Plugins, Settings. Keyboard shortcuts on the Mac page.
- Plugins is its own screen on phone and Mac: a card per app with its logo, name and Connect or Manage. After a connection succeeds the app asks `Use this account on your other device too?`. Under the apps, a `Your agents` group with `Add your own agent`.
- Command screen is a conversation: greeting, the command, live steps, the result and the approval card inline; one rounded composer with `+`, hold-to-talk and send. `@name` addresses one of your agents.
- First run is three steps. Text follows the phone's text size. Every icon button has a name.
