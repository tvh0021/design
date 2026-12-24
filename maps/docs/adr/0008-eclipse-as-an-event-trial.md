# 8. The 2027 Eclipse as an Event (Trial)

Date: 2026-12-23

## Status

Trial. Extends ADR 0006; the removal path there still holds.

## Context

The overlay of ADR 0006 drew the path of totality as a static band over whatever route was on screen, with a three-line card. Switched on over a Los Angeles to London view, the band was off at the edge of the globe and the card explained what the picture did not show. An eclipse is something that happens over three hours, so the trial shows it happening.

## Decision

- One switch: `ECLIPSE_EVENT_TRIAL` in `src/eclipse.js`. The query flag `?eclipse-event=0` or `?eclipse-event=1` overrides it for one page load, and `initApp({ eclipseEvent: false })` for an embedding page. With the switch off, the overlay behaves exactly as ADR 0006 describes.
- With it on, switching the overlay on turns the camera to 25°E 28°N at whole-world scale (`globe.lookAt`), dims the flight route to 22% (`setRouteEmphasis`), draws the band fainter, and draws the Moon's umbra as a dark outline that sweeps along the track. Switching it off restores the route and its framing.
- A scrubber on the card runs from first to last contact of the umbra with the ground (08:25 to 11:48 UT). The card is one line: the name, then the time in UT, the local time under the shadow and the length of totality there. The sweep plays once on opening (16 s) unless reduced motion is requested, and a button replays it.
- The outline is the true one. `scripts/build_eclipse.py` already solves the Besselian elements for the limits, so it now also exports the umbra's outline on the ellipsoid every two minutes as a `shadow` feature (`geometry: null`, 100 frames in `properties.frames`). `shadowAt` interpolates between frames. In the first and last three minutes, when the shadow lies along the Earth's limb and has no closed outline, the nearest frame is shown and flagged `clamped`.
- All glue outside `src/eclipse.js` keeps the `[eclipse-overlay]` tag. The renderer gained two general hooks that do not mention eclipses: `lookAt` and `setRouteEmphasis`. The overlay's `draw` now returns the rects of its labels so city labels avoid them.

## Consequences

- **Positive**: The picture carries the explanation; the card shrank from a paragraph to a line.
- **Negative**: The dataset grew from about 24 KB to about 73 KB. While the eclipse has the stage, the flight route is deliberately in the background.
- **Trade-off**: At the two ends of the scrubber the readout describes the nearest outline, a few minutes away from the time shown.
- **To end the trial**: set `ECLIPSE_EVENT_TRIAL = false`. To remove it as well, delete the `shadow` export from `build_eclipse.py`, the scrubber branch in `hud.js`, and the event functions in `eclipse.js` and `app.js`; ADR 0006's static overlay needs none of them.
