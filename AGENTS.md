# Assessment-Toolbar — Agent Guide

Vanilla Manifest V3 Chrome extension (no build step, no `node_modules`, no backend, no web deploy target, no GitHub Actions CI).

## Runtime files (only files loaded by Chrome)
- `manifest.json` — MV3 manifest (content_scripts on `<all_urls>`; no `background.js`, no popup, no options)
- `content.js` — Toolbar injection, fixed-element shift/restore, missing-alt highlight, search prompts, `Ctrl+Alt+M`
- `content.css` — Toolbar styles (no `transition: all`; compositor-only `translate` slide)
- `images/icon-{16,48,128}.png` — Extension icons (`icon-16.png` used in toggle button)

## Fast commands (invoke `node`/`bun` directly — avoids ~360ms `npm run` overhead)
- **Inner edit-verify loop (~50–75ms, 14 checks)**:
  `node scripts/verify.mjs` (or `bun scripts/verify.mjs`)
  Validates `manifest.json`, referenced files, V8 syntax, CSS invariants, and 10 behavioral tests executing real `content.js`.
- **Real Chromium CDP verification (~2.5s, 8 Blink scenarios in 1 browser)**:
  `node scripts/verify-browser.mjs`
  Runs same-origin 2k-node layout, cross-origin stylesheet fallback, toggle visibility, `Ctrl+Alt+M`, missing-alt outline, `<title>` XSS escaping, and SVG null-body checks against one reused Chromium instance.
- **Release zip (~50ms, outputs gitignored `dist/`)**:
  `node scripts/pack.mjs`

## Repo notes
- Always create **repo-local** worktrees (`git worktree add`), never parent-folder multi-repo worktrees.
- GitHub is the canonical product page (no live `hustlelaunch.com/assessment-toolbar` site).
- Run `gitleaks protect --staged` before committing.
