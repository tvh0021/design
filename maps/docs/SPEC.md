# Geodesic Flight Visualizer Specification

## Problem Statement

When planning or analyzing long-distance global travel, users often rely on flat 2D maps (such as Mercator projections) that severely distort paths, making shortest routes appear counter-intuitive. Previous attempts to calculate and plot great-circle routes and project the Earth orthographically centered on the route's midpoint suffered from numerical instability: linear interpolation of coordinates led to inverted or wraparound arcs, and antipode calculations broke down. Additionally, previous scripts were static Python scripts generating offline images, inaccessible to visitors of a personal web portfolio.

## Solution

A responsive, high-performance, browser-native web application hosted on GitHub Pages that interactively renders an orthographic 3D Earth globe. Users can select an origin and destination from 10,000 global cities and 109 curated geographic and heritage locations through instant-search autocomplete dropdowns. The application immediately calculates the true spherical geodesic arc using 3D unit vectors, computes the spherical midpoint, turns the globe so the midpoint faces the viewer, and states the result in a short caption: the two cities, the distance in km and miles, the time in the air, and one line on what the typical jet stream does to that time. The globe can be dragged and zoomed with touch or mouse, and unrolls into a flat Robinson map and back (ADR 0009).

## User Stories

1. As a visitor, I want to open the web page with zero installation, so that I can immediately explore global flight paths on any desktop or mobile browser.
2. As a user, I want to type into the origin search box and see autocomplete suggestions from the 10,000-city dataset and curated locations, so that I can quickly select my departure point. Search forgives how a name is typed: capitals, accents, apostrophes, hyphens, full stops and extra spaces do not matter ("xian", "Winston Salem", "Washington, D.C."), "Saint" and "St" are the same word, a country may follow the name ("Paris France", "London UK"), and a few common other names lead to their city ("NYC", "Köln"). Enter picks the highlighted suggestion, or the first one if none is highlighted.
3. As a user, I want to type into the destination search box and see city and curated location matches, so that I can pick my arrival point without scrolling through thousands of entries.
4. As a user, I want each city suggestion in the dropdown to display its country name, so that I can disambiguate cities with identical names (e.g., Paris, France vs. Paris, Texas). Where several suggestions share both name and country (five Springfields in the United States), each also shows its position to a tenth of a degree, because the dataset has no state or region (ADR 0002).
5. As a user, I want the globe to turn to the midpoint between the two chosen cities, taking longer for a longer turn, so that the whole route is visible. A route too short to read at whole-globe size (Paris to London, New York to Philadelphia) opens zoomed in until the two cities sit about a fifth of the view apart.
6. As a user, I want to see the shortest-distance geodesic path drawn as an illuminated arc on the globe, so that I can visualize the true curvature and route over continents and oceans.
7. As a user, I want to see prominent pin markers and city labels at the origin and destination, so that I can clearly identify where the route starts and finishes.
8. As a user, I want to view the total geodesic distance in both kilometers and statute miles, so that I have the exact spatial measurement in my preferred unit system.
9. As a user, I want to view an estimated commercial flight duration, so that I have a realistic understanding of travel time.
10. As a user, I want to see how the typical jet stream affects flight duration, so that I understand why westbound flights take longer than eastbound flights along the same corridor. The caption says it in one line ("33 min slower into the typical jet stream"), the route is shaded warm where it flies into the wind and cool where it flies with it, and light streaks drift east near the route in the two mid-latitude bands. The key under the caption names only the shades the route is drawn in. It is a climatological model, never called live wind.
11. As a user, I want a 1-click "Swap Cities" button, so that I can quickly reverse the route and observe the flight time change caused by wind direction.
12. As a user, I want to drag the globe with my mouse or finger and have the point I grabbed stay under the pointer, glide briefly when I let go, and keep the tilt I left it at, so that it feels like an object I am holding. A compass button appears while the globe is tilted and turns north back to the top.
13. As a user, I want to scroll or pinch to zoom toward the pointer, so that I can inspect a region of the route.
14. As a user, I want a "Recenter" button, so that I can restore the framing of the route after turning or zooming away. Recenter and choosing a new route both drop any zoom left over.
15. As a user, I want a note when I pick cities that are opposite or almost opposite each other, and I want the note to agree with the drawing. Almost opposite (from 178.5°, such as Madrid and Wellington, 178.6°) draws the one true shortest path and says how little longer the other way round is. Exactly opposite (to within a thousandth of a degree) has no single shortest path, so the route over the North Pole is drawn and the note says so.
16. As an aviation enthusiast, I want exactly antipodal routes to default to a trans-polar route over the North Pole, so that the path aligns with polar navigation conventions.
17. As a mobile user, I want the page to open with the globe and a short caption beneath it, so that the globe is not covered. Tapping a city name in the caption opens the search as a full-screen sheet with a Cancel button; tapping the other city name inside the sheet moves to that city's search without closing it. A tablet held upright (up to 1023 px wide) uses the same stacked layout. Turning the device or resizing the window keeps the zoom the globe had relative to its route framing.
17a. As a user who has asked the system for reduced motion, I want camera turns to happen at once, the wind streaks to stand still and the view switch to cross-fade, so that nothing sweeps across the screen.
17b. As a user, I want the flat map to show the straight line between the two cities as a faint dashed line with how much longer it is ("straight on this map: +1,010 km"), so that I can see why the bent line is the short one.
18. As a site owner, I want the page to show the globe quickly and stay usable while the rest arrives. The page loads about 9 MB: 3 MB before the globe appears (code, city and border data, and the 1.9 MB base terrain), then the 6 MB 8k terrain in the background. The 24 MB 16k terrain is fetched only when a capable desktop zooms in far enough to show it. No download or decode may hold up dragging.
19. As a user, I want small dots on the most populous cities in the current view (8 on a desktop, 6 on a phone, see ADR 0007; re-ranked as I pan and zoom), each with its name shown beside it, so that I can orient myself at any zoom level. Selection is weighted toward the view center, so a sparse region (central Australia, Nevada) still shows dots near its middle rather than only large cities on the rim. Dots are spread out: a satellite of a larger city in view (Bridgeport next to New York, Providence next to Boston) yields its slot to a free-standing city, and a dot only appears where its label fits without covering another dot, label or route pin. Hovering or tapping a dot adds the country.

## Implementation Decisions

The default route is Los Angeles, United States → London, United Kingdom.

### Architectural Decisions
- **100% Client-Side Static App**: Vanilla ES modules + D3.js v7 (`d3-geo`, `topojson-client`). No Node runtime or backend server required. Hosted directly via GitHub Pages or embeddable in an `<iframe>`.
- **Compact Search Dataset**: Keep the top 10,000 cities from `worldcities.csv` (the [SimpleMaps World Cities Database](https://simplemaps.com/data/world-cities), basic edition, CC BY 4.0) in population order, then append 109 curated geographic and heritage locations. The North and South Poles are excluded because routes ending at a pole render poorly in the Robinson projection. Each entry uses `[name, country, lat, lng]`.

### Mathematical & Algorithmic Contracts
- **Spherical Coordinates**: Standard WGS84 spherical conversion:
  $$\mathbf{v} = (\cos \phi \cos \lambda, \cos \phi \sin \lambda, \sin \phi)$$
  where $\phi$ is latitude and $\lambda$ is longitude in radians.
- **Great Circle Distance**: Great-circle angular distance $\sigma$ computed via the Haversine formula or spherical arccos with clamping to $[-1, 1]$:
  $$\sigma = \arccos\left(\sin \phi_1 \sin \phi_2 + \cos \phi_1 \cos \phi_2 \cos(\lambda_2 - \lambda_1)\right)$$
  $$D = R_{\text{earth}} \cdot \sigma \quad (R_{\text{earth}} = 6371.0088\text{ km})$$
- **Spherical Midpoint**:
  $$\mathbf{v}_{\text{mid}} = \frac{\mathbf{v}_1 + \mathbf{v}_2}{\|\mathbf{v}_1 + \mathbf{v}_2\|}$$
  $$\phi_{\text{mid}} = \arcsin(z_{\text{mid}}), \quad \lambda_{\text{mid}} = \text{atan2}(y_{\text{mid}}, x_{\text{mid}})$$
  For an antipodal pair (see the thresholds below) the sum vanishes, and the fallback midpoint is set to North Pole $(\phi = 90^\circ, \lambda = 0^\circ)$.
- **Antipodal thresholds**: `isAntipodal` (polar fallback) from 179.999° of arc; `isNearAntipodal` from 178.5°, where the true great circle is still drawn.
- **Route framing**: `orthographicFitScale` gives the globe radius: 0.46 of the shorter free side, or larger so that the chord between the cities spans 22% of that side, capped at the zoom limit.
- **Straight line on the map**: sampled at 240 steps in projected space, each sample inverted to the sphere, great-circle steps summed (`straightLineOnMap`).
- **Typical jet stream** (the per-segment along-track wind, `alongTrackWindKmh`, is also returned for shading the route): the route is walked in short segments. Each takes the typical westerly wind at its latitude (`getJetStreamSpeed`: none within 10° of the equator, a peak of 100 km/h near 40°, falling off to either side), splits it into the part along the track and the part across it, and flies at 910 km/h through the air. A tailwind shortens the segment's time and a headwind lengthens it. Half an hour is added for climb and descent.

### Visual Identity
- **Palette**: the main site's tokens. Ground `#0d1922`, lifted `#152532`, rule `#294052`, line `#47637a`, ink `#eef3f6`, mist `#90a8ba`. Cyan `#58b9d6` marks interaction only (focus, the pressed view). The map keeps its own colours: vivid relief, violet route (shaded by wind), amber origin and rose destination.
- **Typography**: Instrument Serif for city names, Plus Jakarta Sans for everything else, both from Google Fonts (the page already loaded its fonts from there).
- **Controls**: square, hairline borders, no shadows or pills. The panel is a caption, not a card.
- **Globe**: a thin blue atmosphere, brighter on the lit side, instead of a ring and glow. Borders fade out over the outer 15° of the disc; city labels are plain text with a soft dark outline and stop 65° from the centre.
- **Motion**: honours `prefers-reduced-motion` in CSS and in the globe (see story 17a).

## Testing Decisions

- **Test Surface**: The public interface of `GeodesicEngine` (`computeGeodesic`) and `CityDirectory` (`search`).
- **Test Cases**:
  - Exact antipodal pairs (e.g. [0, 0] and [0, 180]): verify `isAntipodal: true` and trans-polar path generation without NaN.
  - Same origin and destination: verify distance `0` and empty or degenerate path.
  - Antimeridian crossing (e.g. Tokyo to San Francisco, Fiji to Hawaii): verify path does not wrap the long way around $360^\circ$.
  - Equator-straddling routes: verify midpoint latitude and longitude.
  - Jet stream penalty: verify Westbound flight time > Eastbound flight time for London $\leftrightarrow$ New York.
  - City search: case-insensitivity and ranking by city prefixes in population order, curated place prefixes, then substring matches; punctuation, spacing, "Saint"/"St", a country after the name, and common other names.
  - Search dropdown: 2-character minimum, 100 ms debounce, at most 10 results, and hints for one character or no matches. Editing or clearing search text retains the selected route until a new selection; blur restores its display label.
  - Responsive framing: both projections use the viewport area left free by the caption and controls.
  - Wind wording (`describeWind`), antipodal wording (`describeAntipodal`), zoom reset on Recenter and on a new route, short-route framing (`orthographicFitScale`), drag maths (`rotation.js`), the unroll blend (`unrollPoint`) and the straight-line length (`straightLineOnMap`).

## Out of Scope

- Real-time live air traffic (ADS-B) feeds.
- A plane that flies or can be dragged along the route, and day/night under the real Sun (parked in `docs/IDEAS.md`).
- Live wind. The jet stream shown is a fixed climatological profile.
- Dynamic commercial airline scheduling or ticket pricing.

## Further Notes

- The resulting application directory in `maps/` should include `index.html`, `favicon.svg`, `src/` (`app.js`, `geodesic.js`, `directory.js`, `globe.js`, `rotation.js`, `lines.js`, `wind.js`, `image-worker.js`, `hud.js`, `eclipse.js`, `style.css`), and the bundled dataset `cities10k.json` plus `world-110m.json` (base borders, always used while dragging) and `world-50m.json` (simplified 50m borders, drawn on idle frames only), the 4096x2048 `etopo.jpg` base terrain texture, the 8192x4096 `etopo-8k.jpg` texture that replaces it after first paint on GPUs whose MAX_TEXTURE_SIZE is at least 8192, and the 16384x8192 `etopo-16k.jpg` texture loaded, once the view is close enough to show it, on capable desktop systems with MAX_TEXTURE_SIZE >= 16384, at least 8 GB of device memory, and non-touch pointer support.
- Third-party requests made by the page: d3, d3-geo-projection and topojson-client from jsDelivr, and the two font families from Google Fonts. Nothing else, and no analytics.
