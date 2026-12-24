# 7. Quiet Labels, Eight Cities, and a Thin Atmosphere

Date: 2026-12-23

## Status

Accepted. Amends ADR 0004 (label count and label style).

## Context

The globe competed with its own route. Fifteen city names in black boxes, borders packed into a tangle at the limb, and a cyan ring and glow around the disc all asked for attention before the one line the page is about.

## Decision

- The label count is one named constant per size class in `src/globe.js`: `PLACE_LABELS_DESKTOP = 8` (ADR 0004 had 15) and `PLACE_LABELS_PHONE = 6` (was 10). `placeDotLimit` still overrides both.
- Labels are plain text with a soft dark outline instead of a filled box. Dots are smaller. The two route cities are set larger, in the display face.
- Labels stop `LABEL_CUTOFF_DEG = 65` degrees from the centre of the globe (was 78), and a label that would run off the canvas is moved to the other side of its dot or dropped.
- Borders, coastline and graticule fade to nothing over the outer `LIMB_FADE_DEG = 15` degrees of the disc.
- The ring and glow are replaced by a thin blue atmosphere drawn in the terrain shader, brighter on the lit side.
- The selection rules of ADR 0004 (soft neighbourhood thinning, label fit) are unchanged.

## Consequences

- **Positive**: The route and its two cities are the strongest marks on the globe. Fewer labels also means less work per frame.
- **Negative**: A view of a dense region names fewer places. Zooming in brings more of them in, as before.
- **Trade-off**: Outlined text is slightly less legible than boxed text over ice and pale desert; the outline is drawn twice as wide as the stroke to compensate.
