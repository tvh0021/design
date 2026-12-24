# Ideas (parked)

Ideas that have been proposed and deliberately not built yet. Nothing here is a commitment.

## Fly it under the real Sun

Parked December 2026. A large change; revisit after the smaller visual work has settled.

Choose a departure time and scrub the flight while day and night move across the globe. A caption
reports what the passenger would see, for example "Sunset over Hudson Bay, 3h 10m of darkness,
sunrise off Ireland". Westbound flights at high latitude can hold a sunset for hours. With the date
set to 2 August 2027, the Moon's shadow crosses too, which folds the eclipse overlay into the main
idea.

What it needs:

- A plane that moves along the route with a time scrubber. This was proposed separately and
  declined on its own, so it would arrive only as part of this idea. `computeGeodesic` already
  works out each segment's ground speed and would need to return cumulative time.
- The Sun's position from date and time. It is a short formula, so no outside service is needed.
- A day/night terminator drawn on the globe and on the flat map. City lights would need one extra
  static night image.
- Cruise altitude in the sunrise and sunset calculation, since it shifts them by several minutes.
- For the eclipse crossing, the shadow geometry exported from `scripts/build_eclipse.py`.

Rough size: large, on top of the plane motion and the eclipse shadow geometry.
