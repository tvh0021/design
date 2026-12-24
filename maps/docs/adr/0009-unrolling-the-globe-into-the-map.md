# 9. Unrolling the Globe into the Map

Date: 2026-12-23

## Status

Accepted.

## Context

The Globe / Map switch replaced one picture with another in a single frame. Nothing connected the straight-looking route on the globe to the bent line on the map, which is the point the page exists to make.

## Decision

- Switching views is one motion of `UNROLL_MS` (1.4 s) that can be reversed at any moment by asking for the other view. A single parameter `t` runs from 0 (globe) to 1 (map).
- First `UNROLL_TURN_SHARE` (36%): the globe turns north-up until the map's central meridian faces the viewer, at whole-globe scale. The ordinary renderer draws this; labels, borders and atmosphere fade out.
- Remainder: the surface opens along the meridian opposite the route and flattens. Each point moves in a straight line on screen from its orthographic position to its Robinson position.
- Terrain cannot be blended per pixel, because the globe and map shaders have no shared inverse. For this phase only it is drawn on a 2° latitude/longitude mesh with the same texture. The WebGL depth buffer hides the far side: wherever the surface still folds back on itself, the folded part lies behind the part facing the viewer.
- Coastline (110m), route, plane and pins are placed on the 2D canvas by `unrollPoint`, the same blend. Both end positions have a `y` that depends on latitude alone, so every parallel stays a horizontal line throughout, and a point can only be hidden by another point of its own parallel. That reduces visibility to one inequality per point (`x` must still increase with longitude there), which also gives the outline of the half-open shape exactly.
- Labels, borders, graticule, wind streaks and overlays are left out while the surface is in motion and fade back in over a third of a second once it rests.
- With `prefers-reduced-motion`, or when the mesh is unavailable (no WebGL terrain, or no d3-geo-projection), a snapshot of the old view fades out over the new one in 320 ms instead.
- On the map, the straight line between the two cities is drawn dashed with its extra length over the geodesic ("straight on this map: +1,010 km"). The length is found by sampling the line in projected space, inverting each sample, and summing great-circle steps. It is recomputed when the map's central meridian changes, because a straight line on a Robinson map is only straight for one central meridian. It is hidden when the difference is under a kilometre.

## Alternatives considered

- **Interpolating d3 projections** (blend the raw projection functions and let d3 clip): d3's clipping assumes one projection family per frame; the orthographic clip circle and the Robinson antimeridian cut cannot both apply mid-way, and the terrain would still need a mesh.
- **A cross-fade for everyone**: kept as the fallback. It hides the connection the motion is there to show.

## Consequences

- **Positive**: The route is seen to bend as the surface flattens; the far side never shows through.
- **Negative**: For about a second the terrain is drawn from a mesh with plain texture filtering, so it is a little softer than either resting view, and the coastline is the coarse one. For short routes the map opens at regional zoom, so the globe first zooms out to whole-globe size and the map then zooms in as it opens.
- **Trade-off**: Gestures are ignored while the surface is in motion; Recenter or a new route ends the motion at its target at once.
