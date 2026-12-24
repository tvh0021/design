# Geodesic Map Context

Interactive browser-based visualization of shortest-distance geodesic paths between global cities on an orthographically projected Earth.

## Language

**Geodesic Path**:
The shortest curved path between two points on the surface of a sphere, lying along a great circle.
_Avoid_: Straight line, flight route, trajectory

**Great Circle**:
The intersection of the sphere with a plane passing through the center of the sphere.
_Avoid_: Circumference, orbit

**Spherical Midpoint**:
The point on the sphere surface equidistant from both points along the minor great-circle arc, calculated via normalized 3D Cartesian unit vectors.
_Avoid_: Average coordinates, center point

**Orthographic Center**:
The latitude and longitude coordinate set as the center pole $(lat_0, lon_0)$ of the orthographic projection so that the visible hemisphere directly faces the midpoint.
_Avoid_: Map center, camera position

**Antipodal Pair**:
Two points that are diametrically opposite on the globe (from $179.999^\circ$ apart), for which infinitely many great circle paths exist and the midpoint is geometrically degenerate. By domain convention, the polar path passing through the North Pole is selected with an explicit degeneracy indicator.
_Avoid_: Opposite cities, inverse locations

**Near-Antipodal Pair**:
Two points between $178.5^\circ$ and $179.999^\circ$ apart (Madrid and Wellington). One shortest path exists and is drawn; the caption notes how little longer the other way round is.
_Avoid_: Antipodal (reserved for the degenerate case)

**City Record**:
A compact geographical tuple representing a global municipality: `[name, country, lat, lng]`, filtered from the top 10,000 cities by population.
_Avoid_: Location, waypoint, pin

**Typical Jet Stream**:
The fixed climatological wind profile by latitude used for the flight-time adjustment, the route shading and the drifting streaks. Always worded as "typical".
_Avoid_: Live wind, current wind, weather forecast, "optimal tailwind"

**Caption**:
The short text block that states the route: the two cities, distance, time in the air, and the wind line.
_Avoid_: Panel, card, drawer, telemetry

**Unrolling**:
The reversible transition between the globe and the flat map: the globe turns north-up, opens along the meridian opposite the route, and flattens.
_Avoid_: Projection toggle, morph (in user-facing text)

**Straight Line on the Map**:
The ruler line between the two cities on the flat map, drawn dashed with its extra length over the geodesic. It depends on the map's central meridian.
_Avoid_: Rhumb line (it is not one on a Robinson map), direct route
