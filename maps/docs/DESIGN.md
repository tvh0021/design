# Codebase Design: Geodesic Map

## Overview

A modular, zero-backend interactive web application for calculating and visualizing geodesic great-circle flight paths on an orthographic globe that unrolls into a Robinson map. No build step; ES modules loaded directly by the browser.

## Module Seams & Interfaces

```
┌─────────────────────────────────────────────────────────────────┐
│                           UI Layer                              │
│  ┌───────────────────────────┐    ┌──────────────────────────┐  │
│  │  Caption (cities, search) │    │  View switch, eclipse    │  │
│  └─────────────┬─────────────┘    └────────────┬─────────────┘  │
└────────────────┼───────────────────────────────┼────────────────┘
                 ▼                               ▼
┌─────────────────────────────────────────────────────────────────┐
│                      App Controller / State                     │
│  - originCity: City | null                                      │
│  - destCity: City | null                                        │
│  - geodesicResult: GeodesicResult | null                        │
└───────────────┬───────────────────────────────┬─────────────────┘
                ▼                               ▼
┌───────────────────────────────┐ ┌───────────────────────────────┐
│        GeodesicEngine         │ │         GlobeRenderer         │
│ (Pure spherical math module)  │ │   (D3 Canvas / SVG viewport)  │
│ - computeGeodesic()           │ │ - mount()                     │
│ - 3D vector midpoint          │ │ - setRoute()                  │
│ - antipodal detection         │ │ - rotateTo() / slerp          │
│ - jet stream wind penalty     │ │ - drag & zoom controls        │
└───────────────────────────────┘ └───────────────────────────────┘
                ▲
┌───────────────┴───────────────┐
│         CityDirectory         │
│ - search(query, limit)        │
│ - loadData(citiesArray)       │
└───────────────────────────────┘
```

### 1. `GeodesicEngine` (Deep Math Module)

**Depth**: High. Conceals all 3D spherical geometry, quaternion/vector rotations, singularity handling, bearing calculations, and jet stream atmospheric heuristics behind a clean signature.

```typescript
interface LatLng {
  lat: number;
  lng: number;
}

interface GeodesicResult {
  distanceKm: number;
  distanceMiles: number;
  sphericalMidpoint: LatLng;
  angularDistanceDeg: number;
  isAntipodal: boolean;       // >= 179.999 degrees: no single shortest path, polar fallback drawn
  isNearAntipodal: boolean;   // >= 178.5 degrees: note shown; true great circle still drawn below 179.999
  alongTrackWindKmh: number[]; // per path segment, + is tailwind
  initialBearingDeg: number;
  finalBearingDeg: number;
  nominalFlightTimeHours: number;
  prevailingWindAdjustmentHours: number;
  effectiveFlightTimeHours: number;
  pathCoordinates: [number, number][]; // [lng, lat] samples along minor arc
}

function computeGeodesic(origin: LatLng, destination: LatLng): GeodesicResult;
```

**Invariants**:
- If `origin` and `destination` are identical, distance is `0` and midpoint is `origin`.
- If angular distance $\ge 179.999^\circ$ (`isAntipodal: true`), the geodesic path is explicitly routed across the North Pole ($lat = 90^\circ$), and `sphericalMidpoint` defaults to the North Pole. Between $178.5^\circ$ and $179.999^\circ$ (`isNearAntipodal`) the true great circle is drawn, so the drawing and the caption's note agree.
- Longitudinal coordinates are always wrapped into $[-180, 180]$.
- Flight time assumes a cruise airspeed of $910\text{ km/h}$ plus half an hour for climb and descent.
- The typical jet stream is applied segment by segment (`getJetStreamSpeed`, peak $100\text{ km/h}$ near $40^\circ$ latitude): a tailwind shortens the flight and a headwind lengthens it.

### 2. `CityDirectory` (Data Indexing Module)

**Depth**: High. Ingests packed array representations and provides instant prefix search with population-rank tie-breaking. Names and queries are compared in one normal form (`normalizeText`: no accents, apostrophes or full stops; any other punctuation and runs of spaces count as one space). `queryForms` adds the spellings worth trying for a query ("Saint" swapped with "St", a short country name written out), each record takes its best rank over those forms, and `CITY_ALIASES` puts the city a common other name stands for ("NYC", "Köln") first.

```typescript
interface City {
  id: number;
  name: string;
  country: string;
  lat: number;
  lng: number;
}

interface CityDirectory {
  load(data: [string, string, number, number][]): void;
  search(query: string, limit?: number): City[];
  getById(id: number): City | null;
}
```

### 3. `GlobeRenderer` (Visual Viewport Module)

**Depth**: High. Owns both projections, the WebGL terrain (per-pixel sphere and map shaders, plus the mesh used while unrolling), coastlines and borders, the route with its wind shading, pins, city labels, gestures and every camera animation.

```typescript
interface GlobeController {
  setRoute(geodesic: GeodesicResult | null, origin?: City | null, dest?: City | null, animate?: boolean): void;
  recenter(animate?: boolean): void;              // also resets zoom to the route's framing scale
  lookAt(lng: number, lat: number, animate?: boolean): void;  // whole-world view of a place; the route is kept
  setProjectionType(type: 'orthographic' | 'robinson', animate?: boolean): void; // unrolls; reversible mid-way
  getProjectionType(): 'orthographic' | 'robinson';           // the target while unrolling
  isUnrolling(): boolean;
  getStraightLine(): { lengthKm: number, extraKm: number } | null;  // straight line on the current map
  setRouteEmphasis(alpha: number): void;          // an overlay may dim the route
  setViewportInsets(insets): void;                // space taken by the caption and controls
  requestRender(): void;                          // redraw in the next frame, once however often asked
  resize(width: number, height: number): void;
  destroy(): void;
}

function createGlobeRenderer(container: HTMLElement, worldTopoJson: any, options?): GlobeController;
```

Named constants at the top of `globe.js` hold the tunable choices: `PLACE_LABELS_DESKTOP` (8), `PLACE_LABELS_PHONE` (6), `LABEL_CUTOFF_DEG` (65), `LIMB_FADE_DEG` (15), `SHORT_ROUTE_SPAN` (0.22), `RESELECT_EVERY` (6), `MOVING_CANDIDATES` (1500), `UNROLL_MS` (1400), `UNROLL_TURN_SHARE` (0.36).

**Frame budget while moving**: the set of labelled cities is chosen every `RESELECT_EVERY` frames from at most `MOVING_CANDIDATES` candidates and only re-projected in between; borders are one light stroke from the 110m file; the dark halo under borders, the 50m borders and the wind streaks return when the view rests.

**No work twice**:
- `requestRender()` asks for a redraw in the next frame, and any redraw before then serves it. Pointer events, the wheel and the eclipse overlay use it, so a frame is drawn once however many events or animations fall in it. `render()` draws at once and is for code already running in an animation frame.
- Over terrain, coastlines, borders and graticule are stroked by `lines.js` from points prepared once. d3 still draws filled land (no terrain), the coast of a resting flat map, the route and the eclipse track.
- The second time a resting view is drawn unchanged, its lines are kept as a picture (`keepBase`) and copied back from then on. The terrain canvas is left alone while its view is the same, and the chosen cities are kept (`settledDots`). A frame of the eclipse sweep is therefore a copy plus the overlay, route and labels.
- Close-up terrain comes in tiles (`tiles.js`, ADR 0005). The 4096 px whole-earth texture is always drawn; 512 px tiles from the 8k and 16k maps are laid over it where the view shows more detail than it holds. Only tiles in view are fetched, `image-worker.js` decodes them, one is uploaded per frame, and all share one atlas texture of fixed size. `lines.js` skips runs of a line that lie off screen.

**Unrolling** (ADR 0009): `setProjectionType` runs one timeline `t` from 0 (globe) to 1 (map). For the first `UNROLL_TURN_SHARE` the globe turns north-up to the map's central meridian with the ordinary renderer while labels, borders and atmosphere fade. For the rest, terrain is drawn on a 2° latitude/longitude mesh whose vertices blend linearly from their orthographic to their Robinson position; the depth buffer hides the part still folded behind. Coastline, route, plane and pins are placed by `unrollPoint`, the same blend on the CPU, with a per-parallel visibility test. Asking for the other view mid-way reverses `t`. With reduced motion, or without the mesh, a snapshot of the old view fades out over the new one.

### 3a. `rotation.js`, `lines.js`, `wind.js`, `tiles.js` and `image-worker.js` (helpers of the renderer)

`lines.js` prepares GeoJSON lines as unit vectors and Robinson rows (`prepareLines`) and adds their visible part to a canvas path (`traceGlobe`, `traceFlat`); it is for strokes only. `tiles.js` works out which terrain tiles a view needs (`tilesInView`), keeps them on the GPU (`createTileLayer`) and holds the shader code that draws them (`TILE_GLSL`). `image-worker.js` fetches and decodes tiles off the main thread. `scripts/build_tiles.sh` cuts the tiles from a whole-earth JPEG without re-compressing it. `rotation.js` is pure maths for the camera: d3's Euler angles to and from matrices and quaternions, shortest-turn interpolation, and `dragEuler`, which returns the orientation that keeps a grabbed point under the pointer. `wind.js` draws the typical-jet-stream streaks on their own canvas under the labels (`createWindLayer`) and maps along-track wind to a route shade (`windTint`). Streaks are spawned only within `WIND_REACH_DEG` of the route, where `getJetStreamSpeed(lat)` is non-zero, and fade out while the view moves; once faded the layer asks for no more frames until the map is drawn again. Each streak is a short polyline along its parallel, bright at the head and fading along the tail. On the flat map a streak that straddles the map's edge has its ends on opposite sides of the screen, so `streakIsWhole` drops any streak with one stretch far longer than the others. A streak's length and drift are set in degrees, so on a zoomed-in short route they would grow with the map; `streakScale` shrinks them past `STREAK_FULL_SIZE_PX_PER_DEG` so they stay the same size on screen.

### 3b. `EclipseOverlay` (Removable Layer) — `[eclipse-overlay]`

**Depth**: Shallow by design. Draws the 2 August 2027 total solar eclipse ground track (path of totality, central line, greatest-eclipse marker, and duration/local-time markers every 1000 km, shown only when zoomed in) from `data/eclipse-2027-08-02.json`, which `scripts/build_eclipse.py` derives from NASA's Besselian elements. The renderer only knows a `draw(ctx, path, projection, opts)` hook (`setEclipseOverlay`); the HUD only knows an optional `eclipseToggle` option (`visible`, `onToggle`, `getDescription`, and `scrubber` for the event trial). `draw` returns the rects of the labels it drew so city labels keep clear of them.

**Event trial (ADR 0008)**: with `ECLIPSE_EVENT_TRIAL` on, switching the overlay on turns the camera to the track, dims the route, and sweeps the Moon's umbra along the track under a time scrubber (08:25 to 11:48 UT). The dataset's `shadow` feature carries an umbra outline every two minutes; `shadowAt` interpolates between them. Set the constant to `false`, or open the page with `?eclipse-event=0`, for the static track. Every touch point outside `src/eclipse.js` carries the `[eclipse-overlay]` tag so the feature can be deleted in one sweep (see ADR 0006).

```typescript
interface EclipseOverlay {
  draw(ctx: CanvasRenderingContext2D, path: GeoPath, projection: GeoProjection, opts?: { labels?: boolean }): Array<{ x, y, w, h }>;
  setVisible(visible: boolean): void;
  isVisible(): boolean;
  isLoaded(): boolean;
  getSummary(): { greatest: { duration, localTime, utc, pathWidthKm }, markerCount } | null;
  // event trial
  hasShadow(): boolean;
  setEventMode(on: boolean): void;
  getTimeRange(): { start: number, end: number } | null;   // seconds after 00:00 UT
  setTime(ut: number): void;
  getInstant(): { utc, localTime, durationSeconds, centre, ring, clamped } | null;
}
```

### 4. `HUD` (Caption and Controls)

A caption, not a panel (ADR 0010). One heading, "Los Angeles to London", in which each city name is a button that opens that city's search box; a line with distance and time in the air; one line on the typical jet stream (`describeWind`); a key for the route shading that names only the shades in use; a note for opposite or almost opposite cities (`describeAntipodal`); Swap and Recenter, with a small link back to the Projects page beside them. The view switch (Globe / Map) and the eclipse switch sit at the top right. On a phone, and on a tablet held upright, the controls are a row at the top, the caption sits under the globe, and search opens as a full-screen sheet with a Cancel button. In the search list Enter picks the highlighted row or the first one, a keyboard pick returns focus to the city's button, and rows that share a name and a country carry their position (`positionLabel`). The same place at both ends gets a prompt in place of "0 km". Choosing a route while the eclipse is showing switches the eclipse off. There are no coordinates, no "nominal" time, no status dot and no collapse control. A one-line legend at the bottom left (under the caption on a phone, left out on a phone held sideways, where it would cover the globe) says what the drifting streaks are (`LEGEND_TEXT`); its mark drifts east as they do.

The globe turns freely: a drag keeps the grabbed point under the pointer by the shortest rotation, and whatever roll that leaves is kept when the drag ends. While the globe is rolled a compass button appears under the view switch (`setCompass`, fed by `getRoll()` through `onRotate`); pressing it calls `alignNorth()`, which turns the globe about the centre of the view until north is at the top. Zooming a north-up globe keeps it north-up; zooming a rolled one keeps its roll. Recenter, a new route and the unrolling to the flat map all end north-up.

`app.js` measures the caption and controls and passes the free area to the renderer (`setViewportInsets`), so the globe is framed beside the caption on a desktop and above it on a phone. A window resize arrives as two calls, the new size and then the new free area; the renderer remembers the zoom relative to the route's fit (`orthoZoomRatio`) across both, so the first call's clamped scale is not mistaken for a zoom the user chose. On the flat map the straight-line label goes on the side away from the route, then the route's side, and is left out if it would leave the canvas or cover a city pin or name.
