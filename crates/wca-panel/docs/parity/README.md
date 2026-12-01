# Panel parity evidence

Screenshots captured for the shell-layer parity ticket.

- Before: `44d1cf3^` (the last DSH-hosted panel implementation), extracted with
  `git show 44d1cf3^:webui/docs/<name>.png`.
- After: this branch, served by `wheelchair-agent-panel` with the same demo
  data (`/tmp/wca-demo`), a fake orchestrator on port 18080, and Chromium
  viewport 1440x900 (inbox, settings) or 1440x1000 (hooks, projects).
- Pairs use the same theme: inbox/settings light, hooks light (Chinese),
  projects dark.
- `*-en-zh.png` compares the default English page with `?lang=zh`.

The settings/hooks group cards and inbox card internals are outside this
ticket (card layout is a later ticket); the shell order, tab row, scrolling,
language and hard-coded style attribute are the changes under review.
