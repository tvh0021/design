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
- **One paper, one ink, three tool hues.** Text, rules, surfaces, and
  everything that stands for all tools together share a cool-neutral slate
  palette taken from the parent site's night theme. Only the three tools
  (`claude-code`, `codex`, `antigravity`) and their matching model providers
  (`anthropic`, `openai`, `google`) carry hues. The hues step in lightness as
  well as hue, so they hold apart in greyscale and under colour-vision
  deficiency. Tool names are set in ink beside a colour swatch, never in the
  hue itself.
- **Offline and self-contained.** Zero network requests, webfonts, external
  images, `url(...)` references, or inline fragment anchors (`href="#..."`).
- **Scripts only enhance.** Every figure, table, link and chart switch works
  with scripts off (pure-CSS radio tabs, checkbox folds, native `<details>`).
  `assets/dashboard.js` adds the theme button, keeps the section in view when
  the window or tool changes, and sorts the task-mix table.
  `assets/activity.js` and `assets/activity.css` hold the activity map and
  are embedded in the local dashboard only.
- **Nothing finer than a week in public.** The public snapshot carries no
  hour-of-day, weekday or per-day figure. The activity map is removed from
  the page model, cost charts stop at weekly columns, and the generation
  stamp is a bare date. The start of the history and plan dates are given to
  the month, and partial months carry no day count. `privacy::habit_findings` fails the export otherwise.
- **The public export is whole calendar weeks.** It is made as of the close
  of the last whole week (`value::week_close`), and `snapshot::Cut` hides
  everything after that moment from every query, so the pages are the same
  on every day of the week they are made in and hold no part of the week
  still running.
  - A week runs from its first weekday to its seventh, on local midnights;
    windows step back by calendar days (`value::days_back`), so a clock
    change does not move a boundary.
  - A month is the whole weeks that have most of their days in it, four or
    five (`value::Detail::month_of`), and the current month is the sum of
    its full weeks so far. A month's total is then the sum of weekly
    columns, with nothing left over at its edges.
  - Public notes name no weekday: the privacy guard treats a weekday name as
    habit data.
  - The header's "since" month is the month of the first column, counted
    the same way. A calendar month there, beside a first column of whole
    weeks, would place the first use in the few days where the two differ.
  - A five-hour limit window belongs to the week it opened in and is read
    only to the end of that week (`value::settled`). A window opened on the
    last evening of a week is then counted once, in that week, with one
    peak, on every page and in every later export. A seven-day window is
    left out until it has closed and is placed by its close.
  - Plans are read as they stood when the week closed
    (`snapshot::plans_as_of`): the config has no history, so a plan that
    starts after the cut is left out and an end dated after it is not yet
    an end. A plan change written into the config mid-week then changes
    nothing until the next week's export.
  - What the cut cannot cover is an edit to something older than the cut:
    a session relabelled this week, or a plan line corrected, changes the
    pages on the day of the edit.
- **No figure in public gives a time away by arithmetic.** The public pages
  are built from a coarse report (`value::Detail::Coarse`), so nothing printed
  moves with the day or hour of the export, the day a tool was first used, or
  the day a plan began or ended:
  - the pace is the last four whole weeks, and a tool with a shorter history
    is not marked;
  - the current month is projected from its full weeks so far;
  - a plan counts in whole months (`value::coarse_spans`): from the start of
    the month it began in, and through the end of the month it ended in,
    unless another plan began in that month, in which case the change counts
    from the start of that month. A plan is placed by the calendar month of
    its dates, and the month then runs as its whole weeks. This holds for
    every use of a plan: its price, the use it covers, the limit readings it
    owns, whether it is called current, the months the footnote names, and
    the dates the page prints for it (a plan that hands over on 10 Nov reads
    "until Oct 2026"). The page says plans are counted in whole months. The
    cost is accuracy in the month of a change: a limit reading taken that
    month under the old plan is counted under the new one;
  - the "busiest window" lower bounds (five hours, seven days at any offset)
    are left out, and so is a month of the per-window chart drawn from fewer
    than three full windows, which would be close to the cost of one. The
    lowest and highest window of each model are single windows too: "Full
    windows by main model" shows the median and the count only.
- **Light and dark parity.** Tokens use `light-dark()`. The local dashboard
  follows `prefers-color-scheme`; public pages set `data-theme="dark"` on
  `<html>` and the theme button stores a choice. Text exceeds WCAG AA on
  paper (muted text at least 6.0:1, 5.4:1 on `--wash`); tool fills are at least 3:1.
- **Encode once, on one scale.** Bars that are meant to be compared share an
  axis: every task-mix cell is 0 to 100 %, both limit windows sit on one
  axis, and the activity map uses one stated square-root scale for all four
  windows.
- **Historical value page.** Public subscription-value pages show historical
  capacity, drift, and monthly returns only—never live limit meters or stale
  exhaustion alerts.
- **No decorative slop.** No drop-shadow cards, no warm-cream/terracotta or
  acid-green palettes, no tracked all-caps eyebrows, no link arrows, and no
  load-in animations.

## Colour tokens

| Token | Light | Dark | Use |
|---|---|---|---|
| `--paper` | `#f7f9fb` | `#0d1922` | Page background |
| `--ink` | `#14222e` | `#eef3f6` | Primary text, active controls, numeric callouts |
| `--muted` | `#4f6172` | `#90a8ba` | Secondary copy, captions, axis labels |
| `--line` | `#d5dde5` | `#294052` | Hairlines, gridlines, table dividers |
| `--wash` | `#e9eef3` | `#152532` | Control tracks, empty cells, bar tracks, readout panel |
| `--claude-code` | `#9a3114` | `#dd5c3a` | Claude Code / Anthropic |
| `--codex` | `#3169dc` | `#7aa2f7` | Codex / OpenAI |
| `--antigravity` | `#18a087` | `#74dcc2` | Antigravity / Google |
| `--all` | `#2c3945` | `#e9eef3` | All tools together: aggregate bars, sparkline, activity map |
| `--accent` | `var(--all)` | `var(--all)` | Focus ring, active control |
| `--h1`..`--h4` | 14 / 34 / 58 / 80 % of `--all` over `--paper`, mixed in oklab | same | Limit bands from under 25 % upward |
| `--h5` | `var(--all)` | `var(--all)` | Limit window that ran out |

The dark ground, lifted surface and rule (`#0d1922`, `#152532`, `#294052`)
are the parent site's night tokens.

Lightness (CIE L*) of the tool hues is 36 / 47 / 59 in light and 55 / 67 / 81
in dark, at least 10 apart, so the three differ in greyscale. Under simulated
protanopia and deuteranopia every pair of tools is at least ΔE2000 26 apart.
The weakest pair is Codex against Antigravity under tritanopia (ΔE2000 15
light, 13 dark), which the lightness step and the text label carry. The
neutral `--all` is at least ΔE2000 24 from Codex in normal vision; in dark it
sits close to Antigravity under deuteranopia (ΔE2000 10, ΔL* 13), so
aggregate rows are always labelled.

Activity-map cells are `color-mix(in oklab, var(--bar) N%, var(--wash))`
where N is the square root of tokens per week over the scale maximum.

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
- **Breakpoints**: `1000px` (single-column value chart stage), `500px` (phone
  drawings of the value charts) and `740px` (stacked hero metrics, compact heatmap ticks, stacked bar
  rows, mobile summary tables, 44px touch targets). Above `740px` wide and
  `560px` tall the window and tool controls are sticky.
- **Wide tables** sit in a `.table-wrap` that scrolls sideways and shows an
  edge shadow while more is off-screen; the task-mix table also keeps its
  model column in place.

## Page layout

### Usage habits (`index.html` / `/`)

1. **Masthead and title**: brand bar-mark, page segmented switch (`Usage habits`
   / `Subscription value`), `Back to Projects` link (public) and theme button,
   title, period/provenance metadata, sticky segmented `Window` and `Tool`
   controls, and a three-part headline strip: estimated cost with its gloss
   and a weekly (or monthly) sparkline, requests, and on the 4-week window the
   subscription multiple linking to the value page. Then the proportional
   multi-tool spend bar.
2. **`#activity`** (private only): 7×24 weekday-by-hour table with top hourly
   bars, right weekday bars, hover/focus readout (`aria-live="polite"`), and a
   continuous legend with numeric ticks on the stated square-root scale.
3. **`#spend`** (first on public pages; ordered after `#cache` on private
   pages): full-width stacked column SVG, drawn once per band of
   viewport widths (`narrow` to 500px, `small` to 740px, `medium` to 1000px,
   `wide` above) so its text stays near the page's other small text. Values
   sit above the columns only where they clear every other label, column and
   outline; the highest and the newest always show, and dates thin out in even
   steps back from the newest. Columns are weekly or monthly (with dashed pace projection on partial
   current months). The 1-week window shows 12 weeks with the earlier weeks
   faded (`.ctx`). Collapsible exact-figures ledger and public cache note.
4. **`#models`**: one `table.mix` share matrix. Rows are models by requests
   with a provider marker and a request-volume bar; columns are task kinds by
   overall share; each cell prints the share and draws it on a common
   0 to 100 % track. Column headers sort with scripts on. Rows past 12 fold
   behind a checkbox. The exact-count matrix is in
   `<details class="model-counts">`.
5. **`#agents`**: lead figure with the definition of subagent share, then
   proportional bar rows `By tool` for the window and `By month, all time`
   (plus fan-out ledger and coverage notes on private pages).
6. **`#projects`**: ranked horizontal stacked bars (length = estimated cost,
   segments = each tool's cost, request share in the tooltip, compact
   formatted token totals, public GitHub links when allowlisted, otherwise
   `project A` to `project Z` and then `project 27` onwards in public; active
   time included on private pages).
7. **`#limits`**: per tool, a `5-hour` and a `Weekly` saturation bar stacked on
   one 0 to 100 % axis of closed windows, with exact `ran out` counts.
8. Private pages additionally include `#totals`, `#sessions`, and `#cache`.

Regions carry `view-transition-name`s and the stylesheet opts into
cross-document view transitions under `prefers-reduced-motion:
no-preference`, so a window or tool change morphs in place where the browser
supports it and is a plain page load elsewhere.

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
   drift curve with reference-model dashed baseline, both lines labelled at
   their right ends, + horizontal model range and median plot, each with
   independent pure-CSS radio tabs up to 8 panels; a tool with no drift
   history shows a bar series of its monthly multiple against a 1× line),
   integrated `Monthly history` table with proportional multiple bars (partial
   months marked beside the month name; the `Days` column and the first
   month's projected pace are on private pages only), and,
   on private pages only, `Runs averaged` inside `<details>`.
3. **`#value-coverage`**: 3-column editorial summary of window estimates,
   reading coverage, and price adjustments. Always rendered so fixed copy stays
   in the privacy guard's template vocabulary.

## Keyboard, privacy, and print

- Every control is a real link, label, `<summary>`, or focusable cell with a
  3px `--accent` focus outline (`outline-offset: 3px`).
- Arrow keys, `Home`, and `End` move across the 168 heatmap cells (private).
- Task-mix column headers become buttons with `aria-sort`; a polite live
  region announces the sort.
- Public exports omit private paths, session titles, account fingerprints,
  plan labels, active time, live limit alerts, and anything finer than a
  week (activity map, run tables, clock times); dollar figures round
  independently to whole dollars.
- `@media print` hides navigation and tabs, switches to the light colors
  whatever theme was showing, and prevents page breaks inside charts and
  rows.
