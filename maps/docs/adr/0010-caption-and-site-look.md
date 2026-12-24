# 10. A Caption Instead of a Panel, in the Main Site's Look

Date: 2026-12-23

## Status

Accepted. Supersedes the panel described in earlier versions of `docs/DESIGN.md`. Changes the antipodal threshold of the geodesic engine.

## Context

The control panel was a card of fields: two search boxes, coordinates, nominal and adjusted times, a wind card with a badge, a pulsing status dot. It covered a third of a phone screen and looked like a different site from the one it is linked from. Several of its statements were also wrong or at odds with the drawing: small headwinds were labelled "Optimal Tailwind", and Madrid to Wellington (178.6° apart) was described as having many shortest paths while a polar detour was drawn.

## Decision

- The panel is a caption: "Los Angeles to London" as a heading whose two city names are buttons that open the search for that city; then distance and time in the air; then one line on the wind. Coordinates, the nominal time, the status dot and the wind card are gone. There is no collapse control because there is nothing left to collapse; a phone opens with the globe and the caption beneath it.
- Wind wording comes from one function, `describeWind`: "33 min slower into the typical jet stream", "29 min faster with the typical jet stream", or "The typical jet stream makes no difference here" under one minute. The word "typical" is always present.
- The route is shaded by along-track wind and faint streaks drift east near it (`src/wind.js`); the caption carries a two-entry key when there is wind to show.
- Look: the main site's tokens (ground `#0d1922`, lifted `#152532`, rule `#294052`, line `#47637a`, ink `#eef3f6`, mist `#90a8ba`, cyan `#58b9d6` for interaction only), hairlines, square controls, Instrument Serif for city names and Plus Jakarta Sans for the rest. The map keeps its vivid relief, violet route and amber and rose endpoints.
- Fonts are loaded from Google Fonts. The page already loaded its previous face from there, so this adds no new third party; self-hosting was the plan only if it had not.
- Antipodal handling: the polar fallback now starts at 179.999° (was 178.5°). From 178.5° up to that the true great circle is drawn and `describeAntipodal` says the cities are almost opposite and how many kilometres longer the other way round is.
- The view switch reads "Globe / Map".

## Consequences

- **Positive**: The first screen is the globe and one sentence. Every statement in the caption is checked by a test against the geometry it describes.
- **Negative**: Coordinates and the still-air time are no longer shown anywhere.
- **Trade-off**: Search takes one more tap, since the boxes appear only when a city name is pressed.
