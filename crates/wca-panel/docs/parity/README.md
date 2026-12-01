# Panel parity evidence

Screenshots for the shell parity ticket (step 1) and the inbox list/card
ticket (step 2).

- Before: `44d1cf3^` (the last DSH-hosted panel implementation), extracted with
  `git show 44d1cf3^:webui/docs/<name>.png`.
- After: this branch, served by `wheelchair-agent-panel` with the same demo
  data (`/tmp/wca-demo`), a fake orchestrator on port 18080, and Chromium
  viewport 1440x900 (inbox, settings) or 1440x1000 (hooks, projects).
- Pairs use the same theme: inbox/settings light, hooks light (Chinese),
  projects dark.
- `*-en-zh.png` compares the default English page with `?lang=zh`.

Inbox evidence for step 2:

- `inbox-before-after.png` — left is `44d1cf3^` in its desktop shell, right is
  this branch standalone at 1440x900 with `?status=all`. Both show the same
  demo letters and light theme.
- `inbox-filters.png` — status pills and counts, the three server-side
  selects, and the post-filter stats line.
- `inbox-markdown.png` — the first PR card expanded, showing the rendered
  Markdown heading, paragraph and inline code.
- `inbox-en-zh.png` — English versus `?lang=zh` on the inbox page.

The two-column date rail is a deliberate divergence from `44d1cf3^`: commit
`08fce83` had removed the rail, while `1fcde56` (`#26`) still had the 104px
rail. The step 2 ticket explicitly asks for the rail, so it is restored from
the `1fcde56` markup/CSS.

The settings/hooks group cards and project cards are from the shell ticket;
the inbox card internals and filters are the step 2 changes under review.
