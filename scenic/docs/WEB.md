# Web UI: Maps for Wanderers

`scenic serve` runs Maps for Wanderers, a map page for A-to-B route search and
drive-around loops, on your own machine. The same page also runs as a read-only
static demo with preset routes (`scenic demo build`, see `docs/PUBLISH.md`).

```
scenic serve [--port 8765] [-o | --open] [--setup] [--graph DIR] [--score DIR] [--verbose]
```

Open `http://127.0.0.1:8765/` (or pass `--open` to launch your default browser
automatically). The server listens on `127.0.0.1` only and has no login, so it
is not reachable from other machines. It needs the same runtime files as
`scenic route`: `graph/nodes.npz`, `graph/edges.parquet`, and
`score/scores.parquet` (plus `graph/edge_delays.parquet` and
`score/moments.parquet` when present). If those files are missing, `scenic
serve` exits before binding a port and prints the `scenic setup` commands to
build or unpack them; pass `--setup` to build missing data automatically first.
Once started, the route data loads in the background in about a second while
the page shows a loading banner, and builds the waypoint index just after that.

## Using it

- **Start and end.** Click the map once for A and again for B (the map cursor
  switches to a crosshair while a pin is still needed), then drag the markers
  to adjust. You can also type a place name and press Search (or Enter), then
  pick a result with the mouse or with the Up/Down arrow keys and Enter
  (Escape closes the list). Typing `43.1566, -77.6088` sets a point directly.
  Before the first search, starter chips load sample New York drives
  or 2-hour loops in one click. Clear starts over and Swap reverses the trip.
- **Same as Start.** The button beside End turns the form into the one for
  loops (below); **Different end** turns it back. Both have one start: moving
  it in one form moves it in the other.
- **Home** (`scenic serve` only, not on the public page). "Set as home" next to A, B or S saves that point in the browser
  (localStorage key `scenic.home`, `{lat, lon, label}`). "From home" puts it
  in A or in the loop start S.
- **Units.** The Miles / Kilometers switch (end of the panel) sets every distance on
  the page. Miles are the default; the choice is kept in localStorage
  (`scenic.units`). Server errors send distances as numbers (`snap_m`,
  `limit_m`), and the page words them in the chosen unit, so an error
  already on screen switches units too.
- **Find routes.** Click Find routes or press `Cmd+Enter` (`Ctrl+Enter` on
  Windows and Linux). A search takes about 3 s, with an elapsed-second
  counter on longer ones. It finds the fastest route and the most scenic
  route under +15 %, +30 % and +50 % of its time.
- **Choose a route.** Each route is one line: its time ("93 min" for the
  fastest, "+19 min" for the others), a strip of its scenery whose length is
  its drive time (a tick marks where the fastest route ends), and the named
  places it adds that the fastest route does not pass (`passes` in the
  payload; the three strongest). A route with under 2 more scenic minutes
  than the next quicker one is dimmed, and its line says that it has hardly
  more scenic road. When two picks are the same route it appears once.
  Choose with a click, or focus the list and use the Up/Down arrow keys, or
  click a route or its time label on the map. The map moves only when part of
  the chosen route is out of view.
- **On the map**, the chosen route is drawn in five steps of one ramp, from
  dusk blue through mauve, apricot and gold to pale gold, over a dark casing. Each step covers about a fifth
  of New York's road miles by edge score S (breaks from the data, currently
  0.17, 0.38, 0.58 and 0.79). The other routes are thin slate lines with
  their time at one end. Scenic stops are small glyphs by kind (water,
  viewpoint, gorge, landmark); stops too close to tell apart at the current
  zoom share one, and all of them stay on the ribbon and in the list.
- **Ribbon.** The strip under the map is the chosen route from start to end.
  Height and brightness are both the scenery step, and the horizontal axis is
  drive time (distance, and labelled so, for a payload without `minutes_at`).
  The stop glyphs sit at their minutes. Point at the ribbon, drag along it,
  or focus it and use the arrow keys: a dot moves along the road and the line
  above the ribbon gives the minute, the step, the reason and the nearest
  stop. Pointing at the road moves the ribbon's cursor the same way.
  **Hide** at its top folds it down to that line at the bottom of the screen
  and gives the map the room (on a phone the sheet gets lower); **Show**
  brings it back. The browser remembers the choice (`scenic.strip`). A phone
  on its side has no such button, as the map would gain nothing.
- **Why a stretch is scenic.** The band under the ribbon and its text name
  the signal that adds most to the raw score over each run, for example "Top
  fifth, mostly water: Keuka Lake". It says "mostly" because the score is a
  blend. Runs in the bottom two fifths get no reason.
- **Below the routes** is how scenic the chosen one is as a percentile ("On
  average, scenier than 58% of New York road miles"), the Google Maps link,
  and the stops in drive order. Choosing a stop moves the map to it; its
  popup gives the label, the kind, the minute and a satellite link to the
  spot in Google Maps, on a phone as well. Chosen from the keyboard, focus
  goes to that link, and Escape closes the popup and returns to the stop. The
  popup and the marker on the ribbon close when the drive changes. Consecutive stops at the same named lake or river
  (bays count as part of their lake) fold into one line that opens
  (`stop_groups` in the payload). Moments the route passes without credit are
  not listed.
- **Where a stop is.** A moment is a cluster of road edges up to 2 km long,
  sometimes on more than one road, and its own point can lie on a road the
  route never takes. The page shows each stop where the route meets it: the
  nearest point of the route if that is within 100 m, otherwise the nearest
  point on the member edges it drives (`scenic.search.moment_stops`). When
  that is another road than the label names, the label names the road driven.
- **Google Maps.** "Get a Google Maps link" places mid-road waypoints so
  Google's fastest router follows the route (`scenic.waypoints`,
  `split_waypoints`), then becomes the link, with the number of waypoints
  and how much of the route Google follows, and a warning when that is under
  90 %. The waypoints appear on the map only while the link has the pointer
  or the focus. Single links stop at 7 intermediate waypoints so Google Maps
  keeps the route editable; longer routes and loops split into `Part 1`,
  `Part 2`, ... links that share a handoff waypoint, plus a one-link
  overview. No tab opens before the result is known.
- **Base layers.** Terrain (USGS Topo) is the default; Satellite (USGS Imagery)
  and Streets (OpenStreetMap) are one click away. All come from public tile servers that need no API key
  (`docs/PUBLISH.md` gives their terms). The USGS layers have tiles to zoom
  16 and are enlarged beyond it. The attribution always credits OpenStreetMap
  for the routes, whatever the base layer.
- **Loops (`docs/LOOP_SPEC.md`).** Press **Same as Start** beside End to plan
  loops starting and ending at `S`, the start already set. Pick a
  budget (`1 h`, `2 h`, `3 h`, or a custom 30 to 360 minutes; press Enter in
  the custom box to run) and choose "Which way":
  - **Any way** spreads up to three loops across compass directions.
  - **A direction** opens an 8-point compass rose (`N` through `NW`) and steers
    into a 135 degree cone around that bearing.
  - **Past a place** anchors the trip on a scenic feature chip within reach, a
    place or feature search, or a map pin `P` (clicking open water snaps to
    the nearest mapped lake or river shore).
  Loop rows give each loop's whole time, its name and the places it passes, and
  the detail line notes shared out-and-back stems of 1 km or more. With "Past
  a place", the `P` pin sits where the chosen loop meets the place. **Same as Start** and
  **Different end** keep the last search of both kinds while the start stays
  where it was. On the static demo, the last entry of the list shows
  precomputed loops when `[loop]` is configured in `config/demo_routes.toml`.

The page URL keeps the trip, for example
`#from=43.15660,-77.60880&to=43.04810,-76.14740&route=%2B50%25&layer=satellite`
for a drive to another place or `#mode=loop&start=43.15660,-77.60880&min=120&steer=compass&dir=NE&route=Northeast%20loop`
(or `steer=anchor&feature=Lake%20Ontario` / `steer=anchor&anchor=lat,lon`) for
a loop (`layer` is `satellite` or `streets`, and absent for
terrain). Opening such a link runs the search as soon as the data is loaded.

A search answer that arrives after the form's pins or controls have
changed (a drag, Swap, Clear, budget or steer edit, or a newer search) is
dropped, and so is a waypoint answer for a search that has since been
replaced.

## The planner on the public page

A demo built with `--live-url` (`docs/PUBLISH.md`) has a second view, the
planner. It uses the forms, map and results described above, with `/api/*` on
the live router (`scenic serve --public`, `docs/PI.md`). `scenic serve` itself
has none of what follows.

- **Two views.** The page opens on the ready-made drives and never waits for
  the router. **Plan my own**, under the heading, opens the planner; **Explore
  examples** goes back. Each view keeps its own pins and results, and whether it shows a loop. Ready-made
  drives always come from `data/*.json`. A link with `#from=…&to=…` or
  `#mode=loop&start=…` opens the planner directly.
- **Is it up?** One `GET /api/health` per page load, 4 s at most. While the
  router says `loading`, the page looks up to three more times, 5 s apart. A
  line under that button says "Live planning is offline. These drives are
  ready-made." when it is, and is empty otherwise. The page then looks again only when the visitor
  asks, and after one failed try at most once a minute.
- **Searching.** Each search starts with one more look at `/api/health`: it
  answers during a search, so the page can say "Waiting for another search to
  finish…" or "Planning… this can take up to a minute.", and a dead router
  shows within 4 s and not after 90 s. While it waits it looks again every 3 s,
  for 20 s at most. **Cancel** stops the page's wait; the router still
  finishes what it has started.
- **A ready-made drive instead.** When the router is busy, starting, offline
  or out of time, the pins stay and the page offers the ready-made drive whose
  ends are nearest to A and B (either way round), with the distances, or the
  ready-made loops, and **Try again**.
- **On a phone** the next step ("Tap the map to set the start…", then **Find
  routes**, or **Cancel**) sits over the map; the form is in the sheet.

| Answer | What the page does |
|---|---|
| 200 with `"partial": true` | the routes, and "Planned with a time limit; a shorter drive gets a fuller search." |
| 422 `too_far` | says the limit, in the visitor's units |
| 422 `too_long` | "This drive is too long: even the fastest route takes about 6 h 44 min, and drives must stay under 6 h. Pick a shorter drive." |
| 429 `rate_limited` | "Too many searches. Try again in 12 s."; Find waits that long |
| 503 `busy` | one more try after `retry_after` if that is 20 s or less, then the offer |
| 503 `loading`, `unavailable` | the offer; looks again once after 30 s, when the tab is visible |
| 504 `timeout` | "That drive took too long for the live planner. Try a shorter one." and the offer |
| 403, or no answer from `/api/health` either | offline, and the offer |
| no answer, but `/api/health` answers | treated as busy (a router out of connections refuses without CORS headers) |
| 404 `expired` for waypoints | searches again, then asks for the link once more |
| other 400, 404, 422 | the messages under "Errors" |

**Place search** follows the router's `geocoder`. With `off`, the boxes take
only coordinates, so that points can be set without a mouse, and names are not
sent. With `local` they find cities, towns, villages and hamlets. With
`nominatim` the footer adds that names go on to Nominatim. A search is sent only
on Enter or the button. "Past a place" finds lakes and other scenic places in
every case.

The footer says that searches go to a small server run by the site's author,
which does not log addresses or searches.

## Errors

Messages start with a capital and say what to do next. When the problem is
one point, the server names it (`"point": "from"`, `"to"`, `"start"`, or
`"anchor"`) and the page puts a pulsing red ring on that pin (`A`, `B`, `S`,
or `P`). The page shows the server's message for:

- a point outside New York State's bounding box (422, "Drag A into New York"),
- a point more than 2 km from the nearest road in the graph, such as one out
  in a lake for `A`, `B` or `S` (422, `code` `snap_far` with `snap_m` and
  `limit_m`, which the page words in miles or km),
- an anchor pin over 2 km from any road with no mapped water shore within
  45 km (422, `code` `anchor_far`), an unknown feature name (422, `code`
  `unknown_feature`), or an anchor too far for the chosen budget (422, `code`
  `anchor_out_of_reach` with `round_trip_min` and `needed_min`),
- no loop fitting the budget or compass cone (422, `code` `no_loop` or
  `no_loop_that_way`),
- no route between `A` and `B`, for example when both points snap to the same
  junction (404),
- a search sent while the data is still loading (503),
- a place search that Nominatim could not answer (502).

## Place search

Place names are looked up by the server through Nominatim
(nominatim.openstreetmap.org), limited to the United States and to New
York's bounding box. Requests follow the Nominatim usage policy: search
runs only when you press Search (no autocomplete), at most one request per
second across the whole server, and every answer is cached on disk in
`~/.cache/scenic-web/geocode/`. Each entry is written under a lock through
a unique temp file, and an entry that is not JSON of the shape
`{"results": [{name, lat, lon, type}]}` counts as a miss and is fetched
again. Names lose a trailing ", New York, United States" (or ", United
States"). The request carries the query, the box and
the User-Agent `maps-for-wanderers/0.1 (personal research project)`. It
sends no name, email or other personal detail. The place list ends with the
credit "Place search: Nominatim, © OpenStreetMap contributors", as the
Nominatim usage policy asks.

## API

All bodies are JSON; POST requests must send `Content-Type:
application/json`. Errors are `{"error": "...", "point": "from" | "to" |
"start" | "anchor", "code": "...", ...}`, with `point` only when the message
is about one point and `code` for machine-readable error kinds (`snap_far`,
`too_long`, `bad_minutes`, `anchor_out_of_reach`, `anchor_far`,
`unknown_feature`, `no_loop`, `no_loop_that_way`). `too_long` means the
fastest route takes 6 hours or more (`fastest_min`, `limit_min`); no route
or loop in an answer is longer than that. Responses over 1 KB are gzipped when the
client accepts it; in public mode search answers are always gzipped, so read
them with `curl --compressed`. Coordinates are `[lat, lon]` with 5 decimals.

`GET /api/health`

```
{"status": "loading" | "ready" | "error", "bbox": [s, w, n, e], "max_snap_m": 2000,
 "edges": 825892, "moments": 2522, "s_breaks": [0.17, 0.377, 0.585, 0.792],
 "budgets": ["+15%", "+30%", "+50%"], "load_s": 0.8,
 "loop": {"budgets_min": [60, 120, 180], "default_min": 120, "min_minutes": 30,
          "max_minutes": 360, "directions": ["N", "NE", "E", "SE", "S", "SW", "W", "NW"],
          "n_loops": 3},
 "error": "..."}
```
In public mode the answer has no `load_s`, the loop `max_minutes` is the
server's cap (240 by default), and it adds `public`, `busy`, `waiting`,
`queue`, the search limits and `geocoder` (`docs/PI.md`).

`POST /api/geocode` with `{"q": "Watkins Glen"}`

```
{"results": [{"name": "Watkins Glen, Town of Dix, Schuyler County", "lat": 42.38106, "lon": -76.87058,
              "type": "administrative"}]}
```

`POST /api/route` with `{"from": [lat, lon], "to": [lat, lon]}`

```
{"id": "7c0237ed2574", "from": [...], "to": [...], "snap_m": [6, 3], "t0_min": 86.1,
 "S_fast": 0.3, "kept": 109, "search_s": 3.28, "seconds": {...}, "s_breaks": [...],
 "routes": [
   {"key": "r0", "labels": ["fastest"], "role": 0, "origin": "fastest", "minutes": 86.1, "ratio": 1.0,
    "km": 140.6, "scenic_minutes": 4.3, "mean_S": 0.3, "mean_S_pct": 32, "moment_points": 4.8,
    "score": 28.4, "roads": [["I 90", 98.1], ...],
    "moments": [{"id": 232, "type": "water", "m": 1.0, "label": "...", "lat": ..., "lon": ...,
                 "min_along": 12.3, "feature": "Lake Ontario", "parent_feature": "Lake Ontario"}],
    "stop_groups": [{"first": 0, "last": 4, "feature": "Lake Ontario"}, ...],
    "moments_passed": 7,
    "passes": ["Lake Ontario", ...],  // every named feature passed, credited or not
    "line": [[lat, lon], ...],        // display geometry
    "minutes_at": [0.0, 0.42, ...],   // drive time from the start to each point of `line`
    "runs": [[first, last, class]],   // point ranges of `line` by S class (0..4)
    "reasons": [["water", "Lake Ontario"], ["hills", null], ...],  // one per run, or null
    "points_raw": 1674},
   ...]}
```

`routes` holds one entry per distinct route; `labels` lists every role it
fills, and `role` is the index of the first one (0 fastest, k the k-th
budget). `mean_S_pct` is the share of New York road
length (0-100) with S below the route's time-weighted mean S. `moments` are
the credited moments in drive order; `min_along` is the drive time in
minutes from the start to each one, and `lat`, `lon` the point where the
route meets it ("Where a stop is" above). `feature` is the named lake,
river or falls (null when unnamed or generic). `parent_feature` is the
water body it belongs to: Lake George for a stop named after Huddle Bay,
otherwise the feature. `stop_groups` splits `moments` into runs of
consecutive stops with the same `parent_feature`, as index ranges that
cover every stop once; a stop with no feature is its own run. A group's
`feature` is that parent. `line` is simplified per S run with a tolerance that starts at about
0.5 m and doubles until the route has at most 5,000 points. Run ends stay
exact. `minutes_at` has one entry per point of `line`, is exact at every
junction (so at both ends of every run) and is spread by distance within an
edge. `reasons` pairs each run with the signal that adds most to its raw
score, weighted by drive time: `water`, `hills`, `views` or `countryside`
(`W`, `H`, `V`, `L` in `scores.parquet` times their weights in
`config/score.toml`), and for water the named body most of the run follows,
or null. The score also has bonuses, penalties and smoothing, so a reason
says what a run is mostly scored for, not a share. `reasons` is null when
`scores.parquet` has no signal columns. The server keeps the last 8 route and loop searches for `/api/waypoints`.

`POST /api/loop` with `{"start": [lat, lon], "minutes": 120, "steer": "any" | "compass" | "anchor", ...}`

```
{"id": "a19f02cd8810", "mode": "loop", "start": [...], "snap_m": [12], "minutes": 120,
 "steer": {"mode": "compass", "direction": "NE", "bearing": 45},
 "s_base": 0.5, "kept": 36, "built": 72, "search_s": 1.4, "seconds": {...},
 "s_breaks": [...], "note": null,
 "routes": [
   {"key": "r0", "labels": ["Northeast loop"], "role": 1, ...,
    "direction": "NE", "bearing": 41.2, "off_deg": 3.8, "stem_km": 0.4, "tier": 1,
    "anchor_point": null},
   ...]}
```

Returns up to 3 loops with `role` 1 to 3 (never 0) and `s_base` 0.50 as the
scenic-minute baseline. For `"steer": "compass"`, pass `"direction"` (`"N"`
through `"NW"`). For `"steer": "anchor"`, pass either `"anchor": [lat, lon]`
or `"feature": "Lake Ontario"`. Each loop's `anchor_point` is then the
`[lat, lon]` where it meets that place, and the top-level anchor is the first
loop's.

`POST /api/loop/features` with `{"start": [lat, lon], "minutes": 120, "q": "lake", "limit": 8}`

```
{"features": [{"name": "Lake Ontario", "count": 21, "best_m": 1.0, "types": ["water"],
               "round_trip_min": 19, "fits": true, "needed_min": 22,
               "point": [43.25702, -77.60331], "bearing": 2.1, "direction": "N"}, ...]}
```

Local lookup over `moments.parquet` with no external network call. Without `q`
it returns features that fit the budget; with `q` it returns substring matches
with fitting features first.

`POST /api/waypoints` with `{"id": "<search id>", "key": "r3"}`

```
{"key": "r3", "url": "https://www.google.com/maps/dir/?api=1&origin=...", "url_length": 185,
 "origin": [...], "destination": [...],
 "waypoints": [{"n": 1, "lat": 43.26804, "lon": -77.40274, "road": "CR 1", "tier": 1}, ...],
 "meets_target": true, "follow_target": 0.9,
 "summary": {"waypoints": 3, "overlap": 0.9923, "eta_min": 124.5, ...},
 "notes": [], "parts": [], "seconds": 0.61}
```

Google Maps counts stop boxes (origin, waypoints, and destination, even when
`origin` equals `destination` on a closed loop) and locks route editing at 10
stops (`"Maximum number of destinations reached"` or `"Route cannot be modified
further"`). `split_waypoints` caps single links at 7 intermediate waypoints (9
stops, `follow_target=0.9`). When a long route or loop needs more than 7
waypoints or would create a U-turn under the cap, `split_waypoints` splits the
full waypoint chain into 2 or more balanced links in `parts` (each with at most
7 intermediate waypoints, sharing a `"split": true` handoff waypoint) and keeps
the 7-waypoint single-link summary in `single`. On a closed loop `origin`
equals `destination` and the server requires at least one waypoint. Results are
cached per search and route.

## Design

The page carries the look of the author's website (tvh0021.github.io), so
the demo reads as part of it: the same navigation across the top (Home,
Research, CV, Projects and Contact, with Projects marked), the same typefaces
and the same night palette. The page has no email address.

- **A plain map in a quiet frame.** The base map is shown as its provider
  draws it, with no filter and no work on its pixels. The night palette
  belongs to the panel, the ribbon and the controls on the map. Cyan marks
  only what can be operated, or what is chosen. A solid cyan button is what
  to press next: **Explore examples** or **Plan my own**, and **Find**.
- **On the map**: the chosen route in the scenery ramp over a dark casing, the
  other routes as thin slate lines with their time, the pins and the stop
  glyphs. The casing gives the ramp the same dark ground on every base map
  that it has in the ribbon, so one ramp serves both. The slate lines have a
  pale edge, which only shows on satellite.
- **Palette** (`app.css`): ground `#0d1922`, lifted `#152532`, hairlines
  `#294052`, stronger lines `#47637a`, text `#eef3f6`, secondary text
  `#90a8ba`, interaction `#58b9d6`. The ramp is `#69759f`, `#9f7fa9`,
  `#d99284`, `#f5bd62`, `#ffefab`: dusk blue, mauve, apricot, gold, pale gold.
  Its contrast is 3.9, 5.2, 7.1, 10.5 and 15.4 to 1 on the ground colour,
  which is also the casing's. Without the casing the two gold steps would
  fade into the light Terrain and Streets maps. Every step is lighter than the
  last, also in simulated deuteranopia and protanopia, so the order reads
  without the hue. `app.js` repeats the ramp for the map.
- **Type**: Instrument Serif for the title and drive names, Plus Jakarta Sans
  for the rest. Both are self-hosted under `static/vendor/`: the latin-subset
  woff2 files Google Fonts serves (Instrument Serif v5, 15,040 bytes; Plus
  Jakarta Sans v12, one variable file for weights 400 to 600, 27,272 bytes;
  fetched 2026-12-23), unchanged, each with its SIL Open Font License
  (`OFL.txt`). `app.css` declares them with `font-display: swap`.
- **CSP**: fonts fall under `default-src 'self'`, so no font host is allowed.
  `scenic serve` sends the files as `font/woff2`.
- **Narrow screens**, up to 900 px: the map fills the page, the drives or loop
  controls are a row on top that scrolls sideways, and a bottom sheet holds
  the ribbon, the routes and the rest. The sheet has two fixed heights; its
  handle (tap, swipe or keyboard) switches between them, so sheet and map
  gestures do not compete. The taller one stops short of the controls on top
  and of the map's credit lines, so neither covers the other, and the scale
  bar is left out, because the credit lines span the map. A sideways drag on
  the ribbon moves the dot along the road. Text inputs stay at 16 px so
  mobile Safari does not zoom on focus.
- **A phone on its side**, up to 900 px wide and 480 px tall (`SHORT` in
  `app.js`): there is no room to stack a sheet under the map, so the sheet
  stands beside the map as an open column and has no handle. The room the
  route fit sets aside is never more than the map has; a larger figure sent
  the fit to street level with the route off screen.
- **Loading a ready-made drive** keeps the layout still: on a phone the
  ribbon and the route list hold their room and the notice sits over the
  map; on a wide screen the notice appears only if the file takes longer
  than a quarter of a second.
- **When a file fails**, the controls go back to what is on the page: a
  failed loop choice restores the previous choice (or the drive before it if no
  loop was showing), and the message heads the sheet, scrolled into view. A
  map background that will not load is said in the map's credit line; the
  route, ribbon and stops do not need it.

`test_vendored_fonts_referenced_by_app_css_exist` checks that every
`url()` in `app.css` is a self-hosted file that exists.

## Notes

- Searches and waypoint reductions run one at a time (one lock), since the
  route context is not known to be thread-safe. A second search waits for the
  first.
- The server refuses requests whose `Host` header is not `127.0.0.1` or
  `localhost`, which keeps DNS-rebinding pages out. POSTs must be JSON, which
  keeps cross-site form posts out.
- Leaflet 1.9.4 is self-hosted under `static/vendor/leaflet-1.9.4/` (the
  unchanged npm files, BSD-2-Clause, with their subresource integrity hashes
  still checked). All page paths are relative. The Content-Security-Policy
  allows scripts and styles from the page's own origin only, and images from
  the two tile hosts (tile.openstreetmap.org, basemap.nationalmap.gov).
- The referrer policy is `strict-origin-when-cross-origin`: tile requests
  carry the page's origin as Referer, as OSM's tile policy asks, and nothing
  more. Google Maps links still open with `rel="noopener noreferrer"`.
- Text from OpenStreetMap or Nominatim (moment labels, road and place
  names) reaches the page only through `textContent` or DOM nodes; Leaflet
  would parse a string given to `bindTooltip`, `bindPopup`, `setContent` or
  `divIcon({html})` as HTML. `test_page_never_hands_leaflet_html_strings`
  guards the source. Manual check: run a toy server whose moment label,
  waypoint road and place name are `<img src=x onerror="window.__xss=1">`,
  hover and click the moment, place waypoints, search a place, then confirm
  the payload shows as text and `document.querySelectorAll('img[src="x"]')`
  is empty. (Done on 2026-11-02 in headless Chrome: payload shown as text
  in the tooltip, popup, waypoint tooltip, stop list and place list; no
  image created; console clean.)

## Public hosting

`scenic serve --public` serves the API alone to the static page on another
origin, with rate limits, one search at a time and a time limit per search,
and `--runtime` serves from memory-mapped files at about a third of the
memory. Both are off by default and described in `docs/PI.md`.
