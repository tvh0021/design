# Dashboard design note

`usage-habit-report serve` and `usage-habit-report snapshot` share one
self-contained, visualization-first design system built for both local review
and public GitHub Pages publishing (`/design/usage/`). This note is the source
of truth for the tokens in `assets/dashboard.css`; update the note first, then
the CSS.

## Principles

- **Visualization first, ledgers second.** Every section opens with a visual
  summary or SVG chart; dense numeric tables sit underneath or inside native
  `<details>` disclosures so casual visitors grasp the pattern at a glance
  while full precision stays one click away.
- **One paper, one ink, three tool hues.** Text, rules, surfaces, and neutral
  activity bars share a cool-neutral slate palette. Only the three tools
  (`claude-code`, `codex`, `antigravity`) and their matching model providers
  (`anthropic`, `openai`, `google`) carry semantic hues.
- **Offline and self-contained.** Zero network requests, webfonts, external
  images, `url(...)` references, or inline fragment anchors (`href="#..."`).
  `value.html` ships with zero JavaScript; all chart switches use pure-CSS
  radio tabs and native `<details>`.
- **Light and dark parity.** Both themes switch via `prefers-color-scheme` and
  exceed WCAG AA contrast (at least 5.3:1 for text on paper).
- **Historical value page.** Public subscription-value pages show historical
  capacity, drift, and monthly returns only—never live limit meters or stale
  exhaustion alerts.
- **No decorative slop.** No drop-shadow cards, no warm-cream/terracotta or
  acid-green palettes, no tracked all-caps eyebrows, no link arrows, and no
  load-in animations.

## Colour tokens

| Token | Light | Dark | Use |
|---|---|---|---|
| `--paper` | `#fbfcff` | `#101725` | Page background |
| `--ink` | `#13213a` | `#f0f4ff` | Primary text, active controls, numeric callouts |
| `--muted` | `#52617a` | `#b0bed6` | Secondary copy, captions, axis labels |
| `--line` | `#d7dfeb` | `#344359` | Hairlines, gridlines, table dividers |
| `--wash` | `#edf1f8` | `#1d293d` | Control tracks, empty cells, bar tracks, readout panel |
| `--claude-code` | `#b63c23` | `#ff957a` | Claude Code / Anthropic |
| `--codex` | `#2857d4` | `#8fb3ff` | Codex / OpenAI |
| `--antigravity` | `#007766` | `#59d8be` | Antigravity / Google |
| `--accent` | `#3545af` | `#abbaff` | Aggregate metrics, default heatmap bars, focus ring |
| `--h1` | `#dbe5fb` | `#2f4469` | Activity quintile 1 / limit band under 25% |
| `--h2` | `#aabff4` | `#4163a3` | Activity quintile 2 / limit band 25–75% |
| `--h3` | `#708fe9` | `#5c86e8` | Activity quintile 3 / limit band 75–99% |
| `--h4` | `#435ec9` | `#90abff` | Activity quintile 4 |
| `--h5` | `#212c82` | `#d6dfff` | Activity quintile 5 / limit exhausted |

When filtered to one tool, `.activity` sets `--ramp` to that tool's hue and
derives `--h1`..`--h5` via `color-mix(in srgb, var(--ramp) N%, var(--paper))`.

## Typography and space

- **Sans (`--sans`)**: `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`
  for headings, navigation, captions, and prose.
- **Mono (`--mono`)**: `ui-monospace, "SF Mono", Menlo, monospace` with
  `font-variant-numeric: tabular-nums` for figures, axes, tables, and model IDs.
- **Scale**: page title `clamp(38px, 5vw, 64px)`, section heading
  `clamp(24px, 2.8vw, 34px)`, subsection heading `20px`, body `16px / 1.5`,
  captions and notes `14px / 1.5`.
- **Measure**: `min(1184px, 92%)` centered, with `44px` above section rules and
  `32px` below (`28px` / `22px` below `740px`).
- **Breakpoints**: `1000px` (2-column radar grid, single-column value chart
  stage, compact spend SVG) and `740px` (1-column radar grid, 2-column hero
  metrics, compact heatmap ticks, stacked bar rows, mobile summary tables).

## Page layout

### Usage habits (`index.html` / `/`)

1. **Masthead and title**: brand bar-mark, page segmented switch (`Usage habits`
   / `Subscription value`), title, period/provenance metadata, segmented
   `Window` and `Tool` controls, 4-column hero metric strip (`Est. API cost`,
   `Requests`, `Subagent token share`, `Cache hit rate`), and proportional
   multi-tool spend bar.
2. **`#activity`**: 7×24 weekday-by-hour heatmap table with integrated top
   hourly cadence bars, right weekday intensity bars, hover/focus readout bar
   (`aria-live="polite"`), and 5-step legend.
3. **`#spend`** (second on public pages; ordered after `#cache` on private
   pages): full-width responsive stacked column SVG (`wide` + `narrow` views)
   for both weekly and monthly windows (with dashed pace projection on partial
   current months), plus collapsible exact figures ledger and public cache note.
4. **`#models`**: 3-column featured gallery of the 6 most-requested models with
   provider-tinted top accents and crisp radial SVG webs, remaining models in
   `<details class="more-radars">`, and the exact-count matrix in
   `<details class="model-counts">`.
5. **`#agents`**: full-width proportional horizontal bar rows with pure-CSS
   `By tool` / `By month` toggle (plus fan-out ledger and coverage notes on
   private pages).
6. **`#projects`**: ranked horizontal stacked bars (length = estimated cost,
   segments = tool request share, compact formatted token totals, public GitHub
   links when allowlisted; active time included on private pages).
7. **`#limits`**: full-width segmented saturation bars with pure-CSS `5 hr` /
   `Weekly` toggle and exact `ran out` counts.
8. Private pages additionally include `#totals`, `#sessions`, and `#cache`.

### Subscription value (`value.html` / `/value`)

1. **`#value`**: executive hero (`API value relative to list price`,
   `Estimated monthly API cost`, `Monthly list price`), full-width horizontal
   unit-block comparison strips sorted by list multiple (each block = one month
   at list price, bounded at 60 blocks with dynamic slot sizing), clean
   `Last 28 days` summary ledger, and native `<details>` disclosures for
   `Model pools` and `Weekly and session limits`. Live limit and unplanned
   account alerts render on private pages only.
2. **`#value-<tool>`**: tool-accented chapter header with 5-hour and weekly
   capacity chips, plan/seat notes, a 2-column chart stage (historical monthly
   drift curve with reference-model dashed baseline + horizontal model range
   and median plot, each with independent pure-CSS radio tabs up to 8 panels),
   integrated `Monthly history` table with proportional multiple bars, and
   `Runs averaged` inside `<details>`.
3. **`#value-coverage`**: 3-column editorial summary of window estimates,
   reading coverage, and price adjustments. Always rendered so fixed copy stays
   in the privacy guard's template vocabulary.

## Keyboard, privacy, and print

- Every control is a real link, label, `<summary>`, or focusable cell with a
  3px `--accent` focus outline (`outline-offset: 3px`).
- Arrow keys, `Home`, and `End` move across the 168 heatmap cells.
- Public exports omit private paths, session titles, account fingerprints,
  plan labels, active time, and live limit alerts; dollar figures round
  independently to whole dollars.
- `@media print` hides navigation and tabs, preserves colors, and prevents
  page breaks inside charts and rows.
