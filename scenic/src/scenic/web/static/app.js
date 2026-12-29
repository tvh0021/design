/* Maps for Wanderers: one page, Leaflet, no build step. The server is scenic/web/server.py.
 *
 * Local (default): the page talks to `scenic serve` through /api/*. Static (<html data-mode="demo">,
 * written by `scenic demo build`): ready-made A-to-B routes and Drive-around loops from data/*.json by
 * relative path; no /api calls, no geocoding. A static page built with `--live-url` also has the
 * planner: "Plan my own" switches it to the local mode's forms, with /api/* on the live router
 * (`scenic serve --public`, docs/PI.md), and back.
 *
 * Text from OpenStreetMap or Nominatim (moment labels, road names, place names) goes into
 * the page only through textContent or DOM nodes, never as an HTML string: Leaflet treats a
 * string passed to bindTooltip, bindPopup, setContent or divIcon({html}) as HTML. */
"use strict";

(function () {
  // Scenery classes, least to most: dusk blue through mauve and apricot to gold and pale
  // gold (--s0 to --s4 in app.css). Each step is also lighter than the last, so the order reads
  // without the hue. On the map the line lies on a dark casing, so it reads the same as in the ribbon.
  const S_COLORS = ["#69759f", "#9f7fa9", "#d99284", "#f5bd62", "#ffefab"];
  const S_WORDS = ["Bottom fifth", "Second fifth", "Middle fifth", "Fourth fifth", "Top fifth"];
  const GROUND = "#0d1922", QUIET = "#40566a", HALO = "#ffffff";
  const REASON_WORDS = { water: "water", hills: "hills", views: "open views", countryside: "countryside" };
  const REASON_MIN_CLASS = 2; // a stretch in the bottom two fifths is not scenic, so no reason is given for it
  const MOMENT_NAMES = { water: "Water", vista: "Vista", gorge: "Gorge", osm: "Landmark", town: "Town center" };
  const GLYPHS = { // 16 x 16, stroked
    water: "M1.5 6.2c1.6-1.7 2.9-1.7 4.3 0s2.8 1.7 4.4 0 2.8-1.7 4.3 0M1.5 10.8c1.6-1.7 2.9-1.7 4.3 0s2.8 1.7 4.4 0 2.8-1.7 4.3 0",
    vista: "M1.5 12.5 6 5l2.7 4.4 1.9-2.6 3.9 5.7z",
    gorge: "M1.5 3.5h3.2L7 12.5h2l2.3-9h3.2",
    osm: "M4.5 14V2.5h8L10.3 5.2l2.2 2.7h-8",
    town: "M3 13.5V7l5-4 5 4v6.5z",
  };
  const COORD_RE = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/;
  const HOME_KEY = "scenic.home"; // {lat, lon, label}; generic so a loop mode can start from it too
  const UNITS_KEY = "scenic.units"; // "mi" | "km"
  const STRIP_KEY = "scenic.strip"; // "open" | "shut"
  const KM_PER_MI = 1.609344;
  const SNAP_NOTE_M = 500;
  const STATIC = document.documentElement.dataset.mode === "demo"; // built by `scenic demo build`
  const LIVE = STATIC ? liveOrigin() : null; // the live router's origin, when the build names one
  let DEMO = STATIC; // showing ready-made drives; false in the planner's view of a static page (setView)

  function liveOrigin() {
    const m = document.querySelector('meta[name="wanderers-live"]');
    try { return m ? new URL(m.content).origin : null; } catch (e) { return null; }
  }

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };
  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* storage off: keep it for this page */ } },
  };

  const PIN_LETTERS = { a: "A", b: "B", h: "S", x: "P" };
  const PIN_TITLES = { a: "Start", b: "End", h: "Start and finish", x: "Place or scenic feature" };
  const POINT_PINS = { from: "a", to: "b", start: "h", anchor: "x" };
  const LOOP_DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const SAMPLES_AB = {
    "finger-lakes": { from: [43.1566, -77.6088], fromLabel: "Rochester", to: [42.3806, -76.8733], toLabel: "Watkins Glen" },
    catskills: { from: [41.9270, -73.9974], fromLabel: "Kingston", to: [42.4529, -75.0638], toLabel: "Oneonta" },
    adirondacks: { from: [43.4262, -73.7123], fromLabel: "Lake George", to: [44.2795, -73.9799], toLabel: "Lake Placid" },
    // shown when the map reaches beyond New York (showArea)
    "white-mountains": { from: [44.4759, -73.2121], fromLabel: "Burlington, VT", to: [43.6591, -70.2568], toLabel: "Portland, ME" },
    "hudson-poconos": { from: [41.9270, -73.9974], fromLabel: "Kingston, NY", to: [41.4759, -75.1821], toLabel: "Hawley, PA" },
    "washington-lancaster": { from: [38.9072, -77.0369], fromLabel: "Washington, DC", to: [40.0379, -76.3055], toLabel: "Lancaster, PA" },
  };
  const SAMPLES_LOOP = {
    auburn: { start: [42.9318, -76.5661], label: "Auburn", minutes: 120 },
    ithaca: { start: [42.4440, -76.5019], label: "Ithaca", minutes: 120 },
    "lake-placid": { start: [44.2795, -73.9799], label: "Lake Placid", minutes: 120 },
    "bar-harbor": { start: [44.3876, -68.2039], label: "Bar Harbor, ME", minutes: 120 },
    brattleboro: { start: [42.8509, -72.5579], label: "Brattleboro, VT", minutes: 120 },
    "port-jervis": { start: [41.3751, -74.6927], label: "Port Jervis, NY", minutes: 120 },
  };

  function emptySlot() {
    return { search: null, selected: null, waypoints: {}, lastError: null };
  }

  const state = {
    ready: false, health: null, mode: "ab",
    a: null, b: null, h: null, x: null,
    markers: { a: null, b: null, h: null, x: null }, badPin: null,
    loop: { minutes: 120, steer: "any", dir: null, feature: null, featurePoint: null, chips: [] },
    byMode: { ab: emptySlot(), loop: emptySlot() },
    gen: 0, // bumped whenever A or B changes; a search answer for an older generation is dropped
    loopGen: 0, // bumped whenever loop inputs change
    search: null, selected: null, waypoints: {},
    at: null, atFrom: null, // the ribbon cursor, in the ribbon's own unit, and what put it there
    showWaypoints: false, // while a Google Maps button is hovered or focused
    busy: false, lastError: null, presets: null, preset: null, pendingSampleRun: null,
    units: store.get(UNITS_KEY) === "km" ? "km" : "mi",
  };
  let searchToken = 0; // the latest route request; older answers are dropped
  let chipToken = 0;
  let busyTimer = null, busyShow = null;

  // ---- map -------------------------------------------------------------------

  const PHONE = window.matchMedia("(max-width: 900px)");
  // a phone on its side: too short for a sheet under the map, so the sheet stands beside it (app.css)
  const SHORT = window.matchMedia("(max-width: 900px) and (max-height: 480px)");
  const map = L.map("map", { zoomControl: true, preferCanvas: false }).setView([42.9, -75.8], 7);
  // Base layers and their terms: docs/PUBLISH.md. No API keys. Tiles send the page's origin as
  // Referer (OSM's tile policy asks for one); the page itself never sends a full URL off-site.
  const TILE_OPTS = { maxZoom: 19, referrerPolicy: "strict-origin-when-cross-origin" };
  const streets = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    ...TILE_OPTS,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  });
  const USGS_ATTR = 'Map services and data from the <a href="https://www.usgs.gov/programs/national-geospatial-program/national-map">' +
    "U.S. Geological Survey, National Geospatial Program</a>";
  const topo = L.tileLayer(
    "https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}", {
      ...TILE_OPTS, maxNativeZoom: 16, attribution: USGS_ATTR,
    });
  const satellite = L.tileLayer(
    "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}", {
      ...TILE_OPTS, maxNativeZoom: 16, attribution: USGS_ATTR,
    });
  const BASES = { topo, satellite, streets };

  topo.addTo(map);

  // The routes, ribbon and stops need no tiles, so a map background that will not load is only
  // said, in the map's credit line, and unsaid as soon as a tile arrives.
  let tilesFailed = 0;
  function tilesNote(on) {
    map.attributionControl.setPrefix(on ? "The map background could not load" : false);
  }
  for (const layer of [streets, topo, satellite]) {
    layer.on("tileerror", () => { tilesFailed += 1; if (tilesFailed === 4) tilesNote(true); });
    layer.on("tileload", () => { if (tilesFailed >= 4) tilesNote(false); tilesFailed = 0; });
  }

  // the routes, stops and place names are OpenStreetMap data whatever the base layer (ODbL)
  map.attributionControl.setPrefix(false);
  map.attributionControl.addAttribution('Routes: <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> data');
  L.control.scale({ imperial: true, metric: true }).addTo(map);

  // base layer switch: on the map on a wide screen, in the sheet on a phone
  const baseSwitch = el("div", "segmented bases");
  baseSwitch.setAttribute("role", "group");
  baseSwitch.setAttribute("aria-label", "Base map");
  for (const [name, word] of [["topo", "Terrain"], ["satellite", "Satellite"], ["streets", "Streets"]]) {
    const b = el("button", null, word);
    b.type = "button";
    b.dataset.base = name;
    b.addEventListener("click", () => setBase(name));
    baseSwitch.appendChild(b);
  }
  const baseCorner = L.control({ position: "topright" });
  baseCorner.onAdd = () => { const d = el("div"); L.DomEvent.disableClickPropagation(d); return d; };
  baseCorner.addTo(map);
  function placeBaseSwitch() {
    if (PHONE.matches) document.querySelector(".tools").prepend(baseSwitch);
    else baseCorner.getContainer().appendChild(baseSwitch);
  }
  placeBaseSwitch();

  function setBase(name) {
    for (const [n, layer] of Object.entries(BASES)) {
      if (n === name) { if (!map.hasLayer(layer)) layer.addTo(map); } else if (map.hasLayer(layer)) map.removeLayer(layer);
    }
    for (const b of baseSwitch.children) b.setAttribute("aria-pressed", String(b.dataset.base === name));
    if (DEMO ? state.search : hashDone) writeHash(); // not before the link has been read
  }

  const routeLayer = L.layerGroup().addTo(map);
  const scenicLayer = L.layerGroup().addTo(map);
  const labelLayer = L.layerGroup().addTo(map);
  const momentLayer = L.layerGroup().addTo(map);
  const waypointLayer = L.layerGroup().addTo(map);

  const svgEl = (tag, attrs) => {
    const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
    return e;
  };
  const glyphPath = (type) => svgEl("path", { d: GLYPHS[type] || GLYPHS.osm });
  function glyph(type) {
    const g = svgEl("svg", { viewBox: "0 0 16 16", class: "glyph", "aria-hidden": "true" });
    g.appendChild(glyphPath(type));
    return g;
  }

  function pinIcon(which) {
    const div = el("div", `ab-pin ${which}${state.badPin === which ? " bad" : ""}`, PIN_LETTERS[which] || which.toUpperCase());
    return L.divIcon({ className: "", html: div, iconSize: [26, 26], iconAnchor: [13, 13] });
  }

  function setBadPin(which) {
    if (state.badPin === which) return;
    state.badPin = which;
    for (const w of ["a", "b", "h", "x"]) {
      const m = state.markers[w];
      if (m) m.setIcon(pinIcon(w));
    }
  }

  function syncMarkers() {
    const want = {
      a: state.mode === "ab" ? state.a : null,
      b: state.mode === "ab" ? state.b : null,
      h: state.mode === "loop" ? state.h : null,
      x: state.mode === "loop" && state.loop.steer === "anchor" ? (state.x || state.loop.featurePoint) : null,
    };
    for (const [w, pt] of Object.entries(want)) {
      const m = state.markers[w];
      if (!pt) {
        if (m && map.hasLayer(m)) map.removeLayer(m);
        continue;
      }
      if (!m) {
        const mk = L.marker(pt, { draggable: !DEMO, icon: pinIcon(w), autoPan: true,
          title: PIN_TITLES[w], zIndexOffset: w === "x" ? 950 : 1000 }).addTo(map);
        mk.on("dragend", (e) => {
          const p = e.target.getLatLng();
          if (w === "x") {
            state.x = [p.lat, p.lng];
            state.loop.feature = null;
            state.loop.featurePoint = null;
            $("q-x").value = fmt(p.lat, p.lng);
            $("anchor-note").hidden = true;
            syncChipSelection();
            onLoopChanged(false);
          } else if (w === "h") {
            state.h = [p.lat, p.lng];
            $("q-h").value = fmt(p.lat, p.lng);
            onLoopChanged(true);
          } else {
            state[w] = [p.lat, p.lng];
            $("q-" + w).value = fmt(p.lat, p.lng);
            onPointsChanged();
          }
        });
        state.markers[w] = mk;
      } else {
        m.setLatLng(pt);
        m.setIcon(pinIcon(w));
        if (!map.hasLayer(m)) m.addTo(map);
      }
    }
  }

  function setPoint(which, latlng, label) {
    const ll = L.latLng(latlng);
    state[which] = [ll.lat, ll.lng];
    if (which === "x") {
      state.loop.feature = null;
      state.loop.featurePoint = null;
      $("anchor-note").hidden = true;
      syncChipSelection();
    }
    $("q-" + which).value = label || fmt(ll.lat, ll.lng);
    $("res-" + which).hidden = true;
    syncMarkers();
    if (which === "a" || which === "b") onPointsChanged();
    else onLoopChanged(which === "h");
  }

  function removePoint(which) {
    if (state.markers[which]) { map.removeLayer(state.markers[which]); state.markers[which] = null; }
    state[which] = null;
    if (which === "x") {
      state.loop.feature = null;
      state.loop.featurePoint = null;
      $("anchor-note").hidden = true;
      syncChipSelection();
      $("clear-x").hidden = true;
    }
    $("q-" + which).value = "";
    $("res-" + which).hidden = true;
  }

  function fmt(lat, lon) { return `${lat.toFixed(5)}, ${lon.toFixed(5)}`; }

  function syncStarters() {
    $("empty-ab").hidden = DEMO || state.mode !== "ab" || state.busy || !!state.search;
    $("empty-loop").hidden = DEMO || state.mode !== "loop" || state.busy || !!state.search;
  }

  function syncMapCursor() {
    const picking = !DEMO && (state.mode === "ab" ? (!state.a || !state.b)
      : (!state.h || state.loop.steer === "anchor"));
    $("map").classList.toggle("picking", picking);
  }

  function onPointsChanged() {
    state.gen += 1;
    hideOffer();
    state.pendingSampleRun = null;
    if (state.mode === "ab") {
      if (state.busy) { searchToken += 1; setBusy(false); } // the pending search is for the old points
      if (state.search) clearResults(); // routes and Maps links were for the old points
      if (state.badPin) showError("");
      else setBadPin(null);
    } else {
      state.byMode.ab = emptySlot();
    }
    updateFind();
    updateHome();
    syncStarters();
    syncMapCursor();
    // keep the link in step with the points (not before a #from=…&to=… link has been read)
    if (DEMO || hashDone) writeHash();
    updateHint();
  }

  function updateHint() {
    $("hint").textContent = !state.a ? "Click the map to set the start, then the end."
      : !state.b ? "Click the map to set the end, or press Same as Start for a loop."
      : "Drag the markers to adjust, or press Find routes.";
    syncPlanBar();
  }

  function onLoopChanged(refreshAnchorChips) {
    state.loopGen += 1;
    hideOffer();
    state.pendingSampleRun = null;
    if (state.mode === "loop") {
      if (state.busy) { searchToken += 1; setBusy(false); }
      if (state.search) clearResults();
      if (state.badPin) showError("");
      else setBadPin(null);
    } else {
      state.byMode.loop = emptySlot();
    }
    $("clear-x").hidden = !(state.x || state.loop.feature);
    syncMarkers();
    updateFind();
    updateHome();
    updateLoopHint();
    syncStarters();
    syncMapCursor();
    if (refreshAnchorChips && state.mode === "loop" && state.loop.steer === "anchor") refreshChips();
    if (hashDone) writeHash();
  }

  function steerReady() {
    if (state.loop.steer === "compass") return !!state.loop.dir;
    if (state.loop.steer === "anchor") return !!(state.x || state.loop.feature);
    return true;
  }

  function updateFind() {
    // on a static page Find also works while the router is offline: it looks again, then offers a ready-made drive
    const ready = (state.ready || STATIC) && !state.busy && !cooling();
    $("find").disabled = !(ready && state.a && state.b);
    $("find-loop").disabled = !(ready && state.h && steerReady());
    syncPlanBar();
  }

  function updateLoopHint() {
    $("hint-loop").textContent = !state.h ? "Click the map to set the start."
      : state.loop.steer === "compass" && !state.loop.dir ? "Pick a compass direction above."
      : state.loop.steer === "anchor" && !state.x && !state.loop.feature
        ? "Pick a scenic feature chip, search a place, or click the map (water is fine)."
      : state.loop.steer === "anchor" ? "Click the map or drag P to move the place, or press Find loops."
      : "Drag S to adjust the start, or press Find loops.";
    syncPlanBar();
  }

  map.on("click", (e) => {
    if (cursorNear(e.latlng)) return; // a tap on the selected drive moves the dot there
    if (DEMO) return; // read-only: the presets set A and B
    if (state.mode === "loop") {
      if (!state.h) setPoint("h", e.latlng);
      else if (state.loop.steer === "anchor") setPoint("x", e.latlng);
      else $("hint-loop").textContent = "The start is set. Drag the marker to move it.";
      return;
    }
    if (!state.a) setPoint("a", e.latlng);
    else if (!state.b) setPoint("b", e.latlng);
    else $("hint").textContent = "Both points are set. Drag a marker to move it, or press Clear to start over.";
  });

  // ---- units -------------------------------------------------------------------

  function dist(km, digits) {
    const v = state.units === "mi" ? km / KM_PER_MI : km;
    return `${v.toFixed(digits === undefined ? 0 : digits)} ${state.units}`;
  }

  function setUnits(u) {
    state.units = u;
    store.set(UNITS_KEY, u);
    $("u-mi").setAttribute("aria-pressed", String(u === "mi"));
    $("u-km").setAttribute("aria-pressed", String(u === "km"));
    if (state.search) { renderRoutes(); renderDetail(); renderRibbon(); }
    if (state.lastError) showError(state.lastError); // distances in errors follow the units too
    if (offer) showOffer(offer);
  }

  // ---- home ----------------------------------------------------------------------

  function loadHome() {
    try {
      const h = JSON.parse(store.get(HOME_KEY) || "null");
      if (h && Number.isFinite(h.lat) && Number.isFinite(h.lon)) return h;
    } catch (e) { /* bad entry: no home */ }
    return null;
  }

  function updateHome() {
    const h = loadHome();
    const title = h ? `Start from ${h.label || fmt(h.lat, h.lon)}` : "Set a home point first";
    for (const id of ["home-a", "home-h"]) {
      $(id).disabled = !h;
      $(id).title = title;
    }
    $("home-set-a").disabled = !state.a;
    $("home-set-b").disabled = !state.b;
    $("home-set-h").disabled = !state.h;
  }

  function setHome(which) {
    const p = state[which];
    if (!p) return;
    const label = $("q-" + which).value.trim() || fmt(p[0], p[1]);
    store.set(HOME_KEY, JSON.stringify({ lat: p[0], lon: p[1], label }));
    updateHome();
    if (which === "h") $("hint-loop").textContent = `Home saved: ${label}. "From home" puts it in S.`;
    else $("hint").textContent = `Home saved: ${label}. "From home" puts it in A.`;
  }

  function fromHome(target) {
    const which = typeof target === "string" ? target : "a";
    const h = loadHome();
    if (!h) return;
    setPoint(which, [h.lat, h.lon], h.label);
    map.panTo([h.lat, h.lon]);
  }

  // ---- API -------------------------------------------------------------------

  async function api(path, body, signal) {
    if (STATIC && !LIVE) throw new Error("The demo has no server."); // never reached: demo code paths read data/*.json
    const opts = body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    if (LIVE) Object.assign(opts, { cache: "no-store", credentials: "omit", signal });
    let r;
    try {
      r = await fetch(LIVE ? LIVE + path : path, opts);
    } catch (e) {
      const err = new Error(LIVE ? "The live planner is not responding."
        : "The server is not responding. If you run it, check that `scenic serve` is still running.");
      err.network = true;
      throw err;
    }
    let data = null;
    try { data = await r.json(); } catch (e) { /* not JSON */ }
    if (!r.ok) {
      const err = new Error(cap((data && data.error) || `HTTP ${r.status}. Try again.`));
      err.point = (data && POINT_PINS[data.point]) || null;
      err.data = data; // raw numbers (snap_m, limit_m) for messages in the page's units
      err.status = r.status;
      err.code = (data && data.code) || null;
      throw err;
    }
    if (LIVE && !data) throw Object.assign(new Error("The live planner is not responding."), { network: true }); // cut off mid-answer
    return data;
  }

  // The server sends distances as numbers; the words are built here, in the chosen units.
  function errorText(err) {
    const d = err && err.data;
    if (d && d.code === "snap_far" && Number.isFinite(d.snap_m) && Number.isFinite(d.limit_m)) {
      const [which, pin] = d.point === "to" ? ["end", "B"]
        : d.point === "start" ? ["start", "S"]
        : d.point === "anchor" ? ["anchor", "P"]
        : ["start", "A"];
      return `The ${which} point is ${dist(d.snap_m / 1000, 1)} from the nearest road in the graph ` +
        `(limit ${dist(d.limit_m / 1000, 1)}). Drag ${pin} onto a road.`;
    }
    if (d && d.code === "anchor_out_of_reach" && Number.isFinite(d.round_trip_min) && Number.isFinite(d.needed_min)) {
      return `That place is at least ${Math.round(d.round_trip_min)} min out and back from the start. ` +
        `Try ${Math.round(d.needed_min)} min or more, or pick a closer place.`;
    }
    if (LIVE && d && d.code === "too_far" && Number.isFinite(d.limit_km)) {
      return `Live planning covers drives up to ${dist(d.limit_km)} in a straight line. ` +
        "Move A and B closer, or pick a ready-made drive.";
    }
    if (LIVE && d && d.code === "rate_limited") return `Too many searches. Try again in ${d.retry_after || 15} s.`;
    if (LIVE && d && d.code === "bad_minutes" && Number.isFinite(d.max)) return `Pick a loop between ${d.min} and ${d.max} minutes.`;
    return err && err.message !== undefined ? err.message : err || "";
  }

  // showError(message or Error, pin); an Error is kept so a units switch can re-word it
  function showError(err, pin) {
    const msg = typeof err === "string" ? err : errorText(err);
    state.lastError = msg && typeof err !== "string" ? err : null;
    const e = $("error");
    e.textContent = cap(msg || "");
    e.hidden = !msg;
    if (msg && PHONE.matches) $("panel").scrollTop = 0; // it heads the sheet, which may be scrolled past it
    setBadPin(msg ? pin || (err && err.point) || null : null);
  }

  function setBusy(on, text) {
    state.busy = on;
    if (!on) stopSearch(); // done, cancelled, or for points that have changed
    if (busyTimer) { clearInterval(busyTimer); busyTimer = null; }
    if (busyShow) { clearTimeout(busyShow); busyShow = null; }
    if (on && DEMO && !PHONE.matches) {
      // a ready-made drive is usually there at once: the notice waits, so the list does not jump down and back
      $("busy").hidden = true;
      busyShow = setTimeout(() => { $("busy").hidden = false; }, 250);
    } else {
      $("busy").hidden = !on;
    }
    if (LIVE) $("busy-secs").textContent = "";
    if (on && text) {
      const t0 = Date.now();
      $("busy-text").textContent = text;
      busyTimer = setInterval(() => {
        const s = Math.floor((Date.now() - t0) / 1000);
        if (s >= 2 && LIVE) $("busy-secs").textContent = `${s} s`; // apart from the announced text, which stays put
        else if (s >= 2) $("busy-text").textContent = `${text} (${s} s)`;
      }, 500);
    } else if (text) {
      $("busy-text").textContent = text;
    }
    syncStarters();
    updateFind();
  }

  // ---- health ------------------------------------------------------------------

  // The area the route data covers: "New York State", or "the Northeast" on the 12-area map.
  const area = () => (state.health && state.health.region) || "New York State";
  const NEW_YORK = "New York State";

  // On a larger map than the page was written for: name it and show all of it.
  function showArea(h) {
    if (!h.region || h.region === NEW_YORK || showArea.done === h.region) return;
    showArea.done = h.region;
    document.title = `Maps for Wanderers: scenic drives across ${h.title}`;
    document.querySelector(".page-head .kind").textContent = `Scenic drives across ${h.title}`;
    $("states").textContent = h.states;
    for (const c of document.querySelectorAll(".starter .chip")) c.hidden = !c.hidden; // the examples beyond New York
    const placed = state.a || state.b || state.h || state.search || location.hash.length > 1;
    if (!placed) map.fitBounds([[h.bbox[0], h.bbox[1]], [h.bbox[2], h.bbox[3]]], { animate: false });
  }

  async function pollHealth() {
    try {
      const h = await api("/api/health");
      state.health = h;
      if (h.status === "ready") {
        state.ready = true;
        showArea(h);
        if (h.loop) {
          $("min-custom").min = String(h.loop.min_minutes || 30);
          $("min-custom").max = String(h.loop.max_minutes || 360);
        }
        $("loading").hidden = true;
        updateFind();
        maybeRunFromHash();
        if (state.pendingSampleRun === "ab" && state.mode === "ab" && state.a && state.b) {
          state.pendingSampleRun = null;
          findRoutes();
        } else if (state.pendingSampleRun === "loop" && state.mode === "loop" && state.h && steerReady()) {
          state.pendingSampleRun = null;
          findLoops();
        }
        if (state.mode === "loop" && state.loop.steer === "anchor" && state.h) refreshChips();
        return;
      }
      if (h.status === "error") {
        $("loading").className = "banner error";
        $("loading-text").textContent = "The route data failed to load: " + (h.error || "unknown error") +
          ". Run `scenic setup --check` to inspect the data files, then restart `scenic serve`.";
        $("loading").querySelector(".spinner")?.remove();
        return;
      }
    } catch (e) {
      $("loading-text").textContent = "Waiting for the server…";
    }
    setTimeout(pollHealth, 1000);
  }

  // ---- geocoding ---------------------------------------------------------------

  // the live router's place search: "off", "local" (its own list of towns) or "nominatim"
  const geocoder = () => (state.health && state.health.geocoder) || "off";
  const placeCredit = () => (LIVE && geocoder() === "local" ? "Place names: © OpenStreetMap contributors"
    : "Place search: Nominatim, © OpenStreetMap contributors");
  function placeItem(r) {
    const li = el("li", null, r.name); // OSM text: textContent only
    if (LIVE && geocoder() === "local" && r.type) li.appendChild(el("span", "meta", `, ${r.type}`));
    return li;
  }

  // both ends in view once both are set (on the public page, where there is no list of samples to do it)
  function showPins() {
    if (LIVE && state.mode === "ab" && state.a && state.b) fitTo(L.latLngBounds([state.a, state.b]), false);
  }

  function wireSearch(which) {
    let asked = 0; // the newest search in this field; a slower reply to an older one is dropped
    $("form-" + which).addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const q = $("q-" + which).value.trim();
      const list = $("res-" + which);
      if (!q) return;
      const mine = ++asked;
      const m = COORD_RE.exec(q);
      if (m) {
        const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
        setPoint(which, [lat, lon]);
        map.panTo([lat, lon]);
        showPins();
        return;
      }
      if (LIVE && geocoder() === "off") {
        showError("Place search is off here. Click the map, or type a latitude and longitude such as 43.1566, -77.6088.");
        return;
      }
      showError("");
      list.hidden = false;
      list.replaceChildren(el("li", "none", "Searching…"));
      try {
        const data = await api("/api/geocode", { q });
        if (mine !== asked) return;
        list.replaceChildren();
        if (!data.results.length) {
          list.appendChild(el("li", "none", LIVE && geocoder() === "local"
            ? `No town by that name. This search knows ${area() === NEW_YORK ? "New York" : area()}'s cities, towns, villages and hamlets; for a lake or a park, click the map.`
            : `No places in ${area()} match that name. Try a town or county name.`));
          return;
        }
        for (const r of data.results) {
          const li = placeItem(r);
          li.addEventListener("click", () => {
            setPoint(which, [r.lat, r.lon], r.name);
            map.setView([r.lat, r.lon], Math.max(map.getZoom(), 11));
            showPins();
          });
          list.appendChild(li);
        }
        list.appendChild(el("li", "none attr", placeCredit()));
      } catch (e) {
        if (mine !== asked) return;
        list.hidden = true;
        showError(e);
      }
    });
  }

  // A drive to another place ("ab") or back to its start ("loop"): the page's parts, before anything is drawn.
  function switchMode(mode) {
    state.byMode[state.mode] = {
      search: state.search, selected: state.selected,
      waypoints: state.waypoints, lastError: state.lastError,
    };
    leaveDrive();
    hideOffer(); // an offer made after a failed search belongs to the kind of drive it was made for
    state.mode = mode;
    $("panel-ab").hidden = DEMO || mode !== "ab";
    $("panel-loop").hidden = mode !== "loop";
    if (DEMO) { renderPresets(); return; }
    const [from, to] = mode === "loop" ? ["a", "h"] : ["h", "a"]; // to the visitor there is one start
    $("q-" + to).value = $("q-" + from).value;
    if (String(state[from]) === String(state[to])) return;
    state[to] = state[from];
    state.byMode[mode] = emptySlot(); // found from another start
  }

  function setMode(mode, wantRoute) {
    if ((mode !== "ab" && mode !== "loop") || mode === state.mode) return;
    if (DEMO && mode === "loop" && !(state.presets && state.presets.loop)) return;
    if (state.busy) {
      searchToken += 1;
      presetToken += 1;
      setBusy(false);
    }
    switchMode(mode);
    const slot = state.byMode[mode] || emptySlot();
    state.search = slot.search;
    state.selected = slot.selected;
    state.waypoints = slot.waypoints;
    state.lastError = slot.lastError;
    if (DEMO) {
      if (mode === "loop") {
        state.h = state.presets.loop.start.slice();
        syncDemoLoopControls();
        if (!state.search || wantRoute) {
          loadDemoLoop(wantRoute || null);
          return;
        }
      } else if (!state.search) {
        const first = state.presets && state.presets.presets && state.presets.presets[0];
        if (first) {
          loadPreset(first.id, wantRoute || null);
          return;
        }
      }
      syncMarkers();
      if (state.lastError) showError(state.lastError);
      else showError("");
      renderAll(true);
      writeHash();
      return;
    }
    syncMarkers();
    if (state.lastError) showError(state.lastError);
    else showError("");
    updateHome();
    updateFind();
    updateLoopHint();
    syncStarters();
    syncMapCursor();
    if (mode === "loop" && state.loop.steer === "anchor" && state.ready && state.h) refreshChips();
    renderAll(false);
    if (hashDone) writeHash();
  }

  function clampMinutes(v) {
    const lo = (state.health && state.health.loop && state.health.loop.min_minutes) || 30;
    const hi = (state.health && state.health.loop && state.health.loop.max_minutes) || 360;
    return Math.max(lo, Math.min(hi, Math.round(v)));
  }

  function setMinutes(mins, fromCustom) {
    if (!Number.isFinite(mins)) return;
    if (DEMO) {
      const lp = state.presets && state.presets.loop;
      const m = Math.round(mins);
      if (!lp || !lp.budgets.includes(m)) return;
      state.loop.minutes = m;
      syncDemoLoopControls();
      if (state.mode === "loop") loadDemoLoop();
      return;
    }
    const m = clampMinutes(mins);
    state.loop.minutes = m;
    for (const b of document.querySelectorAll("#budget .segmented button")) {
      b.setAttribute("aria-pressed", String(!fromCustom && Number(b.dataset.min) === m));
    }
    $("min-custom").value = fromCustom || ![60, 120, 180].includes(m) ? String(m) : "";
    onLoopChanged(true);
  }

  function setSteer(steer) {
    if (!["any", "compass", "anchor"].includes(steer)) return;
    if (DEMO) {
      state.loop.steer = steer;
      syncDemoLoopControls();
      if (state.mode === "loop") loadDemoLoop();
      return;
    }
    state.loop.steer = steer;
    for (const b of document.querySelectorAll("#steer > .segmented button")) {
      b.setAttribute("aria-pressed", String(b.dataset.steer === steer));
    }
    $("rose").hidden = steer !== "compass";
    $("anchor-box").hidden = steer !== "anchor";
    onLoopChanged(steer === "anchor");
  }

  function setDir(dir) {
    const d = LOOP_DIRS.includes(dir) ? dir : null;
    if (DEMO) {
      if (!d) return;
      state.loop.dir = d;
      syncDemoLoopControls();
      if (state.mode === "loop") loadDemoLoop();
      return;
    }
    state.loop.dir = d;
    for (const b of document.querySelectorAll("#rose button")) {
      b.setAttribute("aria-pressed", String(b.dataset.dir === d));
    }
    onLoopChanged(false);
  }

  function syncChipSelection() {
    for (const b of document.querySelectorAll("#chips button.chip")) {
      b.setAttribute("aria-pressed", String(!!state.loop.feature && b.dataset.feature === state.loop.feature));
    }
  }

  function selectFeature(feat, pan) {
    state.x = null;
    state.loop.feature = feat.name;
    state.loop.featurePoint = Array.isArray(feat.point) ? feat.point.slice() : null;
    $("q-x").value = feat.name;
    $("res-x").hidden = true;
    $("anchor-note").hidden = true;
    syncChipSelection();
    if (pan && state.loop.featurePoint) map.panTo(state.loop.featurePoint);
    onLoopChanged(false);
  }

  async function refreshChips() {
    const ul = $("chips");
    if (!state.ready || !state.h) { ul.replaceChildren(); return; }
    const tok = ++chipToken;
    try {
      const data = await api("/api/loop/features", { start: state.h, minutes: state.loop.minutes, limit: 8 });
      if (tok !== chipToken) return;
      const fits = (data.features || []).filter((f) => f.fits).slice(0, 8);
      state.loop.chips = fits;
      ul.replaceChildren();
      for (const f of fits) {
        const li = el("li");
        const btn = el("button", "chip", f.name); // OSM feature text: textContent only
        btn.type = "button";
        btn.dataset.feature = f.name;
        btn.title = `About ${Math.round(f.round_trip_min)} min out and back`;
        btn.setAttribute("aria-pressed", String(state.loop.feature === f.name));
        btn.addEventListener("click", () => selectFeature(f, true));
        li.appendChild(btn);
        ul.appendChild(li);
      }
      if (state.loop.feature && !state.loop.featurePoint) {
        const hit = fits.find((f) => f.name.toLowerCase() === state.loop.feature.toLowerCase());
        if (hit && Array.isArray(hit.point)) {
          state.loop.featurePoint = hit.point.slice();
          syncMarkers();
        }
      }
    } catch (e) {
      if (tok === chipToken) ul.replaceChildren();
    }
  }

  function wireAnchorSearch() {
    let anchorSearchToken = 0;
    $("form-x").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const q = $("q-x").value.trim();
      const list = $("res-x");
      if (!q) return;
      const m = COORD_RE.exec(q);
      if (m) {
        anchorSearchToken++;
        const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
        setPoint("x", [lat, lon]);
        map.panTo([lat, lon]);
        return;
      }
      const tok = ++anchorSearchToken;
      showError("");
      list.hidden = false;
      list.replaceChildren(el("li", "none", "Searching…"));
      const featCall = state.ready && state.h
        ? api("/api/loop/features", { start: state.h, minutes: state.loop.minutes, q, limit: 8 })
        : Promise.resolve({ features: [] });
      const placeCall = LIVE && geocoder() === "off" ? Promise.resolve({ results: [] }) : api("/api/geocode", { q });
      const [fr, gr] = await Promise.allSettled([featCall, placeCall]);
      if (tok !== anchorSearchToken) return;
      const feats = fr.status === "fulfilled" && fr.value && Array.isArray(fr.value.features) ? fr.value.features : [];
      const places = gr.status === "fulfilled" && gr.value && Array.isArray(gr.value.results) ? gr.value.results : [];
      list.replaceChildren();
      if (!feats.length && !places.length) {
        if (gr.status === "rejected") {
          list.hidden = true;
          showError(gr.reason);
          return;
        }
        list.appendChild(el("li", "none", `No scenic features or places in ${area()} match that name.`));
        return;
      }
      if (feats.length) {
        list.appendChild(el("li", "none group-head", "Scenic features"));
        for (const f of feats) {
          const li = el("li");
          li.appendChild(el("span", null, f.name)); // OSM feature text: textContent only
          const meta = f.fits
            ? ` · ~${Math.round(f.round_trip_min)} min out and back`
            : ` · needs about ${Math.round(f.needed_min)} min`;
          li.appendChild(el("span", "meta", meta));
          li.addEventListener("click", () => selectFeature(f, true));
          list.appendChild(li);
        }
      }
      if (places.length) {
        list.appendChild(el("li", "none group-head", "Places"));
        for (const r of places) {
          const li = placeItem(r);
          li.addEventListener("click", () => {
            setPoint("x", [r.lat, r.lon], r.name);
            map.setView([r.lat, r.lon], Math.max(map.getZoom(), 11));
          });
          list.appendChild(li);
        }
        list.appendChild(el("li", "none attr", placeCredit()));
      }
    });
  }

  // ---- routes and loops --------------------------------------------------------

  function routeName(r) { return r.labels.join(" = "); }
  const isLoop = () => !!state.search && state.search.mode === "loop";
  const selectedRoute = () => (state.search && state.search.routes.find((r) => r.key === state.selected)) || null;
  // "+19 min" over the fastest drive, or the whole time for the fastest drive and for loops
  function timeText(r) {
    const x = Math.round(r.minutes - state.search.t0_min);
    return isLoop() || r.role === 0 || !(x > 0) ? `${Math.round(r.minutes)} min` : `+${x} min`;
  }

  // the same time in hours, from an hour up: "3h20m"
  function hoursText(r) {
    const [, plus, n] = /^(\+?)(\d+)/.exec(timeText(r));
    return n < 60 ? "" : `${plus}${Math.floor(n / 60)}h${String(n % 60).padStart(2, "0")}m`;
  }

  function revealResults() {
    if (DEMO || $("results").hidden) return;
    if (PHONE.matches) setSheet(false);
    const panel = $("panel"), res = $("results");
    const pr = panel.getBoundingClientRect(), rr = res.getBoundingClientRect();
    if (PHONE.matches || rr.top > pr.bottom - 72) res.scrollIntoView({ block: PHONE.matches ? "start" : "nearest" });
  }

  async function findRoutes() {
    if (!(state.ready || STATIC) || !state.a || !state.b) return;
    const token = ++searchToken, gen = state.gen;
    showError("");
    hideOffer();
    setBusy(true, LIVE ? planning : "Searching for scenic routes… (a few seconds)");
    try {
      const body = { from: state.a, to: state.b };
      const data = await (LIVE ? askRouter("/api/route", body, sayBusy) : api("/api/route", body));
      if (token !== searchToken || gen !== state.gen || state.mode !== "ab") return; // points changed or a newer search started
      state.search = data;
      if (LIVE) data.request = body; // to ask again if the router has forgotten this search
      state.waypoints = {};
      const pick = data.routes.find((r) => r.labels.includes("+30%")) || data.routes[data.routes.length - 1];
      state.selected = pick.key;
      writeHash();
      renderAll(true);
      revealResults();
    } catch (e) {
      if (token !== searchToken || gen !== state.gen || state.mode !== "ab") return;
      if (LIVE) searchFailed(e); else showError(e, e.point);
    } finally {
      if (token === searchToken) setBusy(false);
    }
  }

  async function findLoops() {
    if (!(state.ready || STATIC) || !state.h || !steerReady()) return;
    const token = ++searchToken, gen = state.loopGen;
    showError("");
    hideOffer();
    $("anchor-note").hidden = true;
    setBusy(true, LIVE ? planning : "Looking for loops… (a few seconds)");
    const body = { start: state.h, minutes: state.loop.minutes, steer: state.loop.steer };
    if (state.loop.steer === "compass") {
      body.direction = state.loop.dir;
    } else if (state.loop.steer === "anchor") {
      if (state.loop.feature) body.feature = state.loop.feature;
      else body.anchor = state.x;
    }
    try {
      const data = await (LIVE ? askRouter("/api/loop", body, sayBusy) : api("/api/loop", body));
      if (token !== searchToken || gen !== state.loopGen || state.mode !== "loop") return;
      if (data.steer && data.steer.mode === "anchor") {
        if (data.steer.kind === "shore" && data.steer.name) {
          state.x = null;
          state.loop.feature = data.steer.name;
          state.loop.featurePoint = Array.isArray(data.steer.point) ? data.steer.point : null;
          $("q-x").value = data.steer.name;
          $("clear-x").hidden = false;
          syncChipSelection();
          syncMarkers();
          if (data.note) {
            $("anchor-note").textContent = data.note;
            $("anchor-note").hidden = false;
          }
        } else if (data.steer.kind === "feature" && Array.isArray(data.steer.point)) {
          state.loop.featurePoint = data.steer.point;
          syncMarkers();
        }
      }
      state.search = data;
      if (LIVE) data.request = body;
      state.waypoints = {};
      state.selected = data.routes[0].key;
      writeHash();
      renderAll(true);
      revealResults();
    } catch (e) {
      if (token !== searchToken || gen !== state.loopGen || state.mode !== "loop") return;
      if (LIVE) searchFailed(e); else showError(e, e.point);
    } finally {
      if (token === searchToken) setBusy(false);
    }
  }

  function clearResults() {
    state.search = null; state.selected = null; state.waypoints = {};
    setCursor(null);
    renderMap(false);
    renderRibbon();
    $("results").hidden = true;
    syncStarters();
  }

  // On a phone the drives, places and choices sit in short scrolling rows: show the chosen ones.
  function showChosen() {
    if (!PHONE.matches) return;
    for (const b of document.querySelectorAll("#preset-list [aria-pressed=true], #chips [aria-pressed=true]")) {
      const row = b.closest("#preset-list, .anchor-box"), a = b.getBoundingClientRect(), c = row.getBoundingClientRect();
      row.scrollLeft += a.left - c.left - 16;
    }
    const on = $("routes").querySelector("[aria-checked=true]"), panel = $("panel");
    if (!on || document.body.classList.contains("sheet-tall")) return;
    const a = on.getBoundingClientRect(), c = panel.getBoundingClientRect();
    if (a.top < c.top || a.bottom > c.bottom) panel.scrollTop += a.top - c.top - 8;
  }

  function renderAll(fit) {
    renderRoutes();
    renderDetail();
    renderRibbon(); // before the map: it takes its height from the map
    map.invalidateSize({ pan: false });
    renderMap(fit);
    showChosen();
    syncPlanBar();
  }

  function textNode(s) { return el("span", null, s); }

  // ---- the map -----------------------------------------------------------------

  // room for what lies over the map: controls on a wide screen, the top rows and the sheet on a phone
  function fitPadding() {
    if (!PHONE.matches) return { paddingTopLeft: [64, 62], paddingBottomRight: [40, 48] };
    let top = LIVE ? $("plan-toggle").getBoundingClientRect().bottom : 0;
    for (const id of ["presets", "panel-loop"]) {
      if (DEMO && !$(id).hidden) for (const c of $(id).querySelectorAll("*")) top = Math.max(top, c.getBoundingClientRect().bottom);
    }
    if (LIVE && !$("plan-bar").hidden) top = Math.max(top, $("plan-bar").getBoundingClientRect().bottom);
    const low = SHORT.matches ? 0 : Math.min(292, 0.46 * window.innerHeight) - (document.body.classList.contains("strip-shut") ? 114 : 0); // --sheet in app.css
    const box = $("map").getBoundingClientRect();
    let above = Math.max(0, top - box.top) + 22, below = low + (SHORT.matches ? 30 : 58);
    // never more room set aside than the map has: the fit would then go to street level
    const spare = Math.max(0, box.height - Math.max(110, 0.3 * box.height));
    if (above + below > spare) {
      const k = spare / (above + below);
      above *= k;
      below *= k;
    }
    return { paddingTopLeft: [30, above], paddingBottomRight: [30, below] };
  }

  function fitTo(bounds, animate) {
    if (bounds.isValid()) map.fitBounds(bounds, { ...fitPadding(), animate });
  }

  function routeBounds(r) {
    const b = L.latLngBounds(r.line);
    if (isLoop() && state.loop.steer === "anchor" && (state.x || state.loop.featurePoint)) b.extend(state.x || state.loop.featurePoint);
    return b;
  }

  // Bring a route into view unless all of it already is.
  function showWhole(r) {
    if (!isWhole(r)) fitTo(routeBounds(r), true);
  }
  function isWhole(r) {
    if (!r.line.length) return true;
    const b = routeBounds(r), pad = fitPadding(), size = map.getSize();
    const nw = map.latLngToContainerPoint(b.getNorthWest()), se = map.latLngToContainerPoint(b.getSouthEast());
    return nw.x >= 8 && nw.y >= pad.paddingTopLeft[1] - 24 && se.x <= size.x - 8 && se.y <= size.y - pad.paddingBottomRight[1] + 24;
  }

  function renderMap(fit) {
    routeLayer.clearLayers(); scenicLayer.clearLayers(); momentLayer.clearLayers(); labelLayer.clearLayers();
    drawWaypoints();
    const s = state.search;
    if (!s) return;
    if (fit) {
      const bounds = L.latLngBounds([]);
      for (const r of s.routes) if (r.line.length) bounds.extend(routeBounds(r));
      fitTo(bounds, false);
    }
    for (const r of s.routes) if (r.key !== state.selected && r.line.length) drawAlternative(r);
    const sel = selectedRoute();
    if (sel && sel.line.length) {
      drawScenery(sel);
      drawMoments(sel);
    }
    drawLabels();
  }

  // the other choices: thin slate lines, unscored (the pale edge shows only on satellite), named by their time where they part from the rest
  function drawAlternative(r) {
    L.polyline(r.line, { color: HALO, weight: 5, opacity: 0.75, lineJoin: "round", interactive: false }).addTo(routeLayer);
    const line = L.polyline(r.line, { color: QUIET, weight: 2.5, lineJoin: "round", interactive: false }).addTo(routeLayer);
    line.routeKey = r.key;
    L.polyline(r.line, { weight: 18, opacity: 0, lineJoin: "round" }) // easier to hit than 2 px
      .on("click", (ev) => { L.DomEvent.stopPropagation(ev); select(r.key); })
      .on("mouseover", () => highlight(r.key, true)).on("mouseout", () => highlight(r.key, false))
      .addTo(routeLayer);
  }

  function highlight(key, on) {
    routeLayer.eachLayer((l) => {
      if (l.routeKey === key) l.setStyle(on ? { color: GROUND, weight: 4 } : { color: QUIET, weight: 2.5 });
    });
    labelLayer.eachLayer((l) => { if (l.routeKey === key) l.labelNode.classList.toggle("hot", on); });
  }

  // One label per alternative, at the point of its line farthest from every other line and label.
  function drawLabels() {
    labelLayer.clearLayers();
    const s = state.search;
    if (!s || s.routes.length < 2) return;
    const view = map.getSize(), pad = fitPadding();
    const px = new Map(s.routes.map((r) => [r.key, r.line.map((p) => map.latLngToContainerPoint(p))]));
    const taken = [];
    const sel = selectedRoute();
    if (sel) for (const m of sel.moments) taken.push(map.latLngToContainerPoint([m.lat, m.lon]));
    for (const w of ["a", "b", "h", "x"]) {
      const m = state.markers[w];
      if (m && map.hasLayer(m)) taken.push(map.latLngToContainerPoint(m.getLatLng()));
    }
    for (const r of s.routes) {
      if (r.key === state.selected || !r.line.length) continue;
      const others = s.routes.filter((o) => o.key !== r.key).map((o) => px.get(o.key));
      const mine = px.get(r.key), skip = Math.max(1, Math.floor(mine.length / 90));
      let best = null, bestD = 14; // closer than this to another line, a label would name both
      for (let i = 0; i < mine.length; i += skip) {
        const p = mine[i];
        if (p.x < 36 || p.x > view.x - 36 || p.y < pad.paddingTopLeft[1] - 8 || p.y > view.y - pad.paddingBottomRight[1] + 12) continue;
        let d = 160;
        for (const line of others) for (let k = 0; k < line.length && d > bestD; k += 4) d = Math.min(d, Math.hypot(line[k].x - p.x, line[k].y - p.y));
        for (const q of taken) d = Math.min(d, Math.max(Math.abs(q.x - p.x) - 34, 2 * (Math.abs(q.y - p.y) - 12)));
        if (d > bestD) { bestD = d; best = i; }
      }
      if (best === null) continue;
      taken.push(mine[best]);
      const node = el("div", "alt-label", timeText(r));
      const box = el("div");
      box.appendChild(node);
      const mk = L.marker(r.line[best], { icon: L.divIcon({ className: "", html: box, iconSize: [0, 0] }), keyboard: false, zIndexOffset: 200 })
        .on("click", (ev) => { L.DomEvent.stopPropagation(ev); select(r.key); })
        .on("mouseover", () => highlight(r.key, true)).on("mouseout", () => highlight(r.key, false));
      mk.routeKey = r.key;
      mk.labelNode = node;
      mk.addTo(labelLayer);
    }
  }
  map.on("zoomend", () => { const r = selectedRoute(); if (r) { drawMoments(r); drawLabels(); } });

  function drawScenery(r) {
    // the casing gives the ramp the same dark ground on every base map that it has in the ribbon
    L.polyline(r.line, { color: GROUND, weight: 9.5, lineJoin: "round", interactive: false }).addTo(routeLayer);
    for (const [a, b, c] of r.runs) {
      L.polyline(r.line.slice(a, b + 1), { color: S_COLORS[Math.min(c, S_COLORS.length - 1)], weight: 4 + 0.5 * c,
        opacity: 1, lineJoin: "round", lineCap: "butt", interactive: false }).addTo(scenicLayer);
    }
  }

  const whenText = (m) => (Number.isFinite(m.min_along) ? `${Math.round(m.min_along)} min` : "");

  function momentPopup(m) {
    const div = el("div");
    div.appendChild(el("strong", null, cap(m.label)));
    const when = whenText(m);
    div.appendChild(el("div", "ptype", `${MOMENT_NAMES[m.type] || cap(m.type)}${when ? `, ${when} into the drive` : ""}`));
    const a = el("a", null, "Satellite view in Google Maps");
    a.href = `https://www.google.com/maps/search/?api=1&query=${m.lat},${m.lon}`;
    a.target = "_blank"; a.rel = "noopener noreferrer";
    div.appendChild(a);
    return div;
  }

  // Stops too close together to tell apart at this zoom share the first one's glyph.
  function drawMoments(r) {
    momentLayer.clearLayers();
    const shown = [];
    for (const m of r.moments) {
      const p = map.latLngToLayerPoint([m.lat, m.lon]);
      if (shown.some((q) => q.distanceTo(p) < 20)) continue;
      shown.push(p);
      const pin = el("div", "stop-pin");
      pin.appendChild(glyph(m.type));
      L.marker([m.lat, m.lon], { icon: L.divIcon({ className: "", html: pin, iconSize: [24, 24] }), keyboard: false, zIndexOffset: 400 })
        .bindPopup(() => momentPopup(m)).bindTooltip(textNode(cap(m.label)), { direction: "top", offset: [0, -14] })
        .addTo(momentLayer);
    }
  }

  // Google Maps waypoints are only the means of keeping Google on the route, so they show
  // only while its button is hovered or focused.
  function drawWaypoints() {
    waypointLayer.clearLayers();
    const w = state.showWaypoints && state.waypoints[state.selected];
    if (!w || !w.data) return;
    for (const p of w.data.waypoints) {
      const cls = "wp-pin" + (p.split ? " split" : "") + (p.tier > 1 ? " weak" : "");
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "", html: el("div", cls, String(p.n)), iconSize: [20, 20] }),
        interactive: false, keyboard: false, zIndexOffset: 600 }).addTo(waypointLayer);
    }
  }

  function setWaypointsShown(on) {
    if (state.showWaypoints === on) return;
    state.showWaypoints = on;
    drawWaypoints();
  }

  // ---- along the drive: one axis for the strips, the ribbon and the dot on the road --------

  // Drive time at every point of the line (`minutes_at`, from the edge times), or distance when a
  // payload has none. Everything drawn from it labels itself with the same unit.
  function axis(r) {
    if (r._axis) return r._axis;
    let v = r.minutes_at, time = true;
    if (!Array.isArray(v) || v.length !== r.line.length) {
      time = false;
      v = new Array(r.line.length).fill(0);
      for (let i = 1; i < v.length; i++) {
        const [la1, lo1] = r.line[i - 1], [la2, lo2] = r.line[i];
        const kx = 111.32 * Math.cos(((la1 + la2) / 2) * Math.PI / 180);
        v[i] = v[i - 1] + Math.hypot((lo2 - lo1) * kx, (la2 - la1) * 110.57);
      }
    }
    r._axis = { v, time, total: v[v.length - 1] || 1 };
    return r._axis;
  }

  function stopPlace(r, m) { // a stop's position on the axis
    const ax = axis(r);
    if (ax.time && Number.isFinite(m.min_along)) return m.min_along;
    let best = 0, bd = Infinity;
    r.line.forEach((p, i) => { const d = Math.hypot(p[0] - m.lat, (p[1] - m.lon) * 0.74); if (d < bd) { bd = d; best = i; } });
    return ax.v[best];
  }

  function pointAt(r, at) {
    const { v } = axis(r);
    let lo = 0, hi = v.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (v[mid] <= at) lo = mid; else hi = mid; }
    const f = v[hi] > v[lo] ? Math.min(1, Math.max(0, (at - v[lo]) / (v[hi] - v[lo]))) : 0;
    const p = r.line[lo], q = r.line[hi];
    return { latlng: [p[0] + f * (q[0] - p[0]), p[1] + f * (q[1] - p[1])], index: lo };
  }

  function runAt(r, index) {
    const k = r.runs.findIndex(([a, b]) => index >= a && index < b);
    return k < 0 ? r.runs.length - 1 : k;
  }

  // "Top fifth, mostly water: Keuka Lake". "Mostly", because the score also has smoothing and penalties.
  function runText(r, k) {
    const c = r.runs[k][2], why = r.reasons && r.reasons[k];
    const cls = S_WORDS[Math.min(c, S_WORDS.length - 1)];
    if (!why || c < REASON_MIN_CLASS) return `${cls} for scenery`;
    return `${cls}, mostly ${REASON_WORDS[why[0]] || why[0]}${why[1] ? `: ${why[1]}` : ""}`;
  }

  function axisText(r, at) { return axis(r).time ? `${Math.round(at)} min` : dist(at, 1); }

  function nearestStop(r, at) {
    let best = null, bd = Infinity;
    for (const m of r.moments) { const d = Math.abs(stopPlace(r, m) - at); if (d < bd) { bd = d; best = m; } }
    return best;
  }

  function stopText(r, m, at) {
    const gap = stopPlace(r, m) - at, far = axis(r).time ? Math.round(Math.abs(gap)) : Math.abs(gap);
    if (axis(r).time ? far < 1 : far < 0.5) return cap(m.label);
    const amount = axis(r).time ? `${far} min` : dist(far, 1);
    return `${cap(m.label)}, ${gap > 0 ? `in ${amount}` : `${amount} back`}`;
  }

  // ---- the ribbon -------------------------------------------------------------------

  let plot = null; // { x(at), at(x), cursor, dot } of the ribbon on screen
  const hereIcon = L.divIcon({ className: "", html: el("div", "here"), iconSize: [18, 18] });
  const here = L.marker([0, 0], { icon: hereIcon, interactive: false, keyboard: false, zIndexOffset: 1200 });

  function renderRibbon() {
    const r = selectedRoute(), box = $("ribbon"), host = $("profile");
    box.hidden = !r || !r.line.length;
    foldStrip();
    host.replaceChildren();
    plot = null;
    if (box.hidden) return;
    const ax = axis(r), W = Math.max(200, host.clientWidth), phone = PHONE.matches;
    const STOPS = 22, BARS = phone ? 52 : 68, TOP = STOPS + BARS, H = TOP + (phone ? 40 : 44); // 90 px of profile, then reasons and axis
    const x = (at) => (at / ax.total) * W;
    const svg = svgEl("svg", { class: "plot", width: W, height: H, viewBox: `0 0 ${W} ${H}`, "aria-hidden": "true" });
    r.runs.forEach(([a, b, c]) => {
      const x0 = x(ax.v[a]), x1 = x(ax.v[b]), h = BARS * (0.2 + 0.2 * Math.min(c, 4));
      svg.appendChild(svgEl("rect", { x: x0.toFixed(2), y: (TOP - h).toFixed(1), width: Math.max(0.3, x1 - x0 + 0.25).toFixed(2), height: h.toFixed(1),
        fill: S_COLORS[Math.min(c, 4)] }));
    });
    svg.appendChild(svgEl("line", { class: "base", x1: 0, x2: W, y1: TOP + 0.5, y2: TOP + 0.5 }));
    drawReasons(svg, r, x, TOP);
    drawTicks(svg, r, x, W, TOP, H);
    let last = -99; // stops closer than a glyph's width share one
    for (const m of r.moments) {
      const cx = Math.min(W - 8, Math.max(8, x(stopPlace(r, m))));
      if (cx - last < 17) continue;
      last = cx;
      const g = svgEl("g", { transform: `translate(${(cx - 8).toFixed(1)} 2)`, class: "glyph", stroke: "#eef3f6", fill: "none", "stroke-width": 1.5,
        "stroke-linejoin": "round", "stroke-linecap": "round" });
      g.appendChild(glyphPath(m.type));
      svg.appendChild(g);
    }
    const cursor = svgEl("g", {});
    cursor.appendChild(svgEl("line", { class: "cursor", x1: 0, x2: 0, y1: 0, y2: TOP }));
    cursor.appendChild(svgEl("circle", { class: "cursor-dot", cx: 0, cy: TOP, r: 5 }));
    svg.appendChild(cursor);
    host.appendChild(svg);
    host.setAttribute("aria-valuemin", "0");
    host.setAttribute("aria-valuemax", String(Math.round(ax.total)));
    plot = { x, at: (px) => Math.min(ax.total, Math.max(0, (px / W) * ax.total)), cursor };
    setCursor(state.at, state.atFrom);
  }

  // The thin band under the profile: what each scenic stretch is mostly scored for.
  function drawReasons(svg, r, x, top) {
    if (!Array.isArray(r.reasons)) return;
    const ax = axis(r), gap = 0.012 * ax.total, segs = [];
    r.runs.forEach(([a, b, c], k) => {
      if (c < REASON_MIN_CLASS || !r.reasons[k]) return;
      const [why, name] = r.reasons[k], from = ax.v[a], to = ax.v[b], prev = segs[segs.length - 1];
      if (prev && prev.why === why && from - prev.to <= gap) prev.to = to;
      else segs.push({ why, from, to, names: {} });
      if (name) { const n = segs[segs.length - 1].names; n[name] = (n[name] || 0) + to - from; }
    });
    for (const g of segs) {
      const x0 = x(g.from), x1 = x(g.to), room = x1 - x0;
      if (room < 3) continue;
      svg.appendChild(svgEl("line", { class: "reason-rule", x1: (x0 + 1).toFixed(1), x2: (x1 - 1).toFixed(1), y1: top + 5.5, y2: top + 5.5 }));
      const word = cap(REASON_WORDS[g.why] || g.why), name = Object.keys(g.names).sort((p, q) => g.names[q] - g.names[p])[0];
      const fits = [name && `${word}: ${name}`, word].find((t) => t && t.length * 6.6 + 4 <= room);
      if (!fits) continue;
      const t = svgEl("text", { class: "reason", x: (x0 + 1).toFixed(1), y: top + 19 });
      t.textContent = fits; // OSM names: textContent only
      svg.appendChild(t);
    }
  }

  function drawTicks(svg, r, x, W, top, H) {
    const ax = axis(r), k = ax.time || state.units === "km" ? 1 : KM_PER_MI, total = ax.total / k;
    const step = (ax.time ? [5, 10, 15, 30, 60, 120] : [1, 2, 5, 10, 20, 50, 100]).find((n) => (n / total) * W >= 74) || 120;
    const word = (n) => !ax.time ? `${n} ${state.units}` : n < 60 ? `${n} min` : `${Math.floor(n / 60)} h${n % 60 ? ` ${n % 60}` : ""}`;
    const put = (at, text, anchor) => {
      const t = svgEl("text", { x: x(at * k).toFixed(1), y: H - 3, "text-anchor": anchor });
      t.textContent = text;
      svg.appendChild(t);
    };
    put(0, ax.time ? "Drive time" : "Distance", "start");
    const end = ax.time ? `${Math.round(total)} min` : dist(ax.total);
    for (let n = step; n < total; n += step) {
      if (x(n * k) < 96 || W - x(n * k) < 66) continue;
      put(n, word(n), "middle");
    }
    put(total, end, "end");
  }

  function setCursor(at, from) {
    const r = selectedRoute();
    const on = Number.isFinite(at) && !!plot && !!r;
    state.at = on ? at : null;
    state.atFrom = on ? from : null;
    $("ribbon").classList.toggle("scrubbing", on);
    $("ribbon-tip").hidden = !on;
    for (const b of document.querySelectorAll(".stop.near")) b.classList.remove("near");
    if (!on) {
      if (plot) plot.cursor.setAttribute("visibility", "hidden");
      if (map.hasLayer(here)) map.removeLayer(here);
      $("profile").setAttribute("aria-valuenow", "0");
      $("profile").setAttribute("aria-valuetext", "Start of the drive");
      return;
    }
    const px = plot.x(at), { latlng, index } = pointAt(r, at);
    plot.cursor.setAttribute("visibility", "visible");
    plot.cursor.setAttribute("transform", `translate(${px.toFixed(1)} 0)`);
    const what = runText(r, runAt(r, index)), stop = nearestStop(r, at), tip = $("ribbon-tip");
    tip.replaceChildren(el("strong", null, axisText(r, at)), document.createTextNode(what)); // OSM names: DOM text only
    if (PHONE.matches && stop) tip.appendChild(document.createTextNode(`. ${stopText(r, stop, at)}`));
    tip.style.left = PHONE.matches ? "0" : `${Math.max(0, Math.min($("ribbon-key").clientWidth - tip.offsetWidth, px - tip.offsetWidth / 2)).toFixed(0)}px`;
    here.setLatLng(latlng);
    if (!map.hasLayer(here)) here.addTo(map);
    here.unbindTooltip();
    if (stop && !PHONE.matches) here.bindTooltip(textNode(stopText(r, stop, at)), { permanent: true, direction: "top", offset: [0, -14] });
    if (from !== "map") keepInView(latlng);
    if (stop) {
      const b = document.querySelector(`.stop[data-stop="${r.moments.indexOf(stop)}"]`);
      if (b) b.classList.add("near");
    }
    $("profile").setAttribute("aria-valuenow", String(Math.round(at)));
    $("profile").setAttribute("aria-valuetext", `${axisText(r, at)}. ${what}.${stop ? ` ${stopText(r, stop, at)}.` : ""}`);
  }

  function keepInView(latlng) { // only matters when the map is zoomed in past the whole drive
    const p = map.latLngToContainerPoint(latlng), size = map.getSize(), pad = fitPadding();
    const top = pad.paddingTopLeft[1] - 10, bottom = size.y - pad.paddingBottomRight[1] + 24;
    if (p.x < 20 || p.x > size.x - 20 || p.y < top || p.y > bottom) {
      map.panBy([p.x < 20 || p.x > size.x - 20 ? p.x - size.x / 2 : 0, p.y < top || p.y > bottom ? p.y - (top + bottom) / 2 : 0], { animate: false });
    }
  }

  // The place on the selected drive under the pointer, if it is on or beside the road.
  function cursorNear(latlng) {
    const r = selectedRoute();
    if (!r || !r.line.length) return false;
    const q = map.latLngToLayerPoint(latlng), { v } = axis(r);
    if (!r._px || r._pxZoom !== map.getZoom() || r._pxOrigin !== map.getPixelOrigin()) {
      r._px = r.line.map((p) => map.latLngToLayerPoint(p));
      r._pxZoom = map.getZoom();
      r._pxOrigin = map.getPixelOrigin();
    }
    let bd = PHONE.matches ? 26 : 18, at = null;
    for (let i = 1; i < r._px.length; i++) {
      const a = r._px[i - 1], b = r._px[i], dx = b.x - a.x, dy = b.y - a.y, n = dx * dx + dy * dy;
      const f = n ? Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / n)) : 0;
      const d = Math.hypot(a.x + f * dx - q.x, a.y + f * dy - q.y);
      if (d < bd) { bd = d; at = v[i - 1] + f * (v[i] - v[i - 1]); }
    }
    if (at === null) return false;
    setCursor(at, "map");
    return true;
  }

  // ---- the choices: what each drive costs and what it adds ----------------------------------

  // OSM names one river several ways ("Niagara River – Tonawanda Channel"); compare the first part
  const bodyName = (n) => n.split(" – ")[0];

  // Named stops on `r` that the fastest drive does not pass, best first. "Adds" is against the
  // fastest drive only: another choice may pass the same lake.
  function addedNames(r, fastest) {
    const seen = new Set((fastest ? fastest.passes || fastest.moments.map((m) => m.parent_feature || m.feature).filter(Boolean) : []).map(bodyName));
    const out = [];
    for (const m of [...r.moments].sort((p, q) => q.m - p.m)) {
      const name = m.parent_feature || m.feature;
      if (!name || seen.has(bodyName(name))) continue;
      seen.add(bodyName(name));
      out.push(name);
    }
    return out;
  }

  // Under 2 more scenic minutes than the next quicker drive buys almost nothing.
  const POOR_GAIN = 2;
  function quicker(r) {
    const less = state.search.routes.filter((o) => o.minutes < r.minutes).sort((p, q) => q.minutes - p.minutes);
    return isLoop() ? null : less[0] || null;
  }
  function isPoor(r) { const q = quicker(r); return !!q && r.scenic_minutes - q.scenic_minutes < POOR_GAIN; }

  function choiceText(r) {
    const names = addedNames(r, isLoop() ? null : state.search.routes.find((o) => o.role === 0)).slice(0, 3);
    if (isLoop()) return `${r.labels[0]}${names.length ? `, past ${names.join(", ")}` : ""}`;
    if (r.role === 0 && state.search.partial && r.labels.length > 1) return "Fastest; no better detour turned up in the time allowed";
    if (r.role === 0) return `Fastest${r.labels.length > 1 ? `, and the most scenic within ${r.labels.slice(1).join(" and ")}` : ""}`;
    const text = names.length ? `Adds ${names.join(", ")}` : "More scenic road past the same places";
    if (!isPoor(r)) return text;
    const q = quicker(r), than = q.role === 0 ? "the fastest" : `the ${timeText(q)} drive`;
    return `${names.length ? `${text}; hardly` : "Hardly"} more scenic road than ${than}`;
  }

  function sceneryStrip(r, longest) {
    const track = el("span", "track"), strip = el("span", "strip"), ax = axis(r);
    const span = (o) => (ax.time ? o.minutes : o.km);
    const top = Math.max(...longest.map(span));
    strip.style.width = `${(100 * span(r) / top).toFixed(2)}%`;
    strip.style.background = `linear-gradient(to right, ${r.runs.map(([a, b, c]) =>
      `${S_COLORS[Math.min(c, S_COLORS.length - 1)]} ${(100 * ax.v[a] / ax.total).toFixed(2)}% ${(100 * ax.v[b] / ax.total).toFixed(2)}%`).join(", ")})`;
    track.appendChild(strip);
    const fastest = !isLoop() && longest.find((o) => o.role === 0);
    if (fastest) {
      const mark = el("span", "mark");
      mark.style.left = `${(100 * span(fastest) / top).toFixed(2)}%`;
      track.appendChild(mark);
    }
    return track;
  }

  function renderRoutes() {
    const s = state.search;
    $("results").hidden = !s;
    syncStarters();
    if (!s) return;
    const box = $("routes"), hadFocus = box.contains(document.activeElement);
    box.setAttribute("aria-label", isLoop() ? "Loop" : "Route");
    box.replaceChildren();
    for (const r of s.routes) {
      const on = r.key === state.selected;
      const b = el("button", "choice" + (isPoor(r) ? " poor" : ""));
      b.type = "button";
      b.dataset.key = r.key;
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on ? 0 : -1;
      b.appendChild(el("span", "t", timeText(r)));
      b.appendChild(sceneryStrip(r, s.routes));
      const hm = el("span", "hm", hoursText(r));
      hm.setAttribute("aria-hidden", "true"); // the minutes have been said
      b.appendChild(hm);
      b.appendChild(el("span", "adds", choiceText(r))); // OSM names: textContent only
      b.addEventListener("click", () => select(r.key));
      b.addEventListener("pointerenter", () => highlight(r.key, true));
      b.addEventListener("pointerleave", () => highlight(r.key, false));
      box.appendChild(b);
      if (on && hadFocus) b.focus({ preventScroll: true });
    }
  }

  $("routes").addEventListener("keydown", (ev) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[ev.key];
    if (!step || !state.search) return;
    ev.preventDefault();
    const all = state.search.routes, i = all.findIndex((r) => r.key === state.selected);
    select(all[(i + step + all.length) % all.length].key);
  });

  function renderDetail() {
    const d = $("detail"), s = state.search, r = selectedRoute();
    setWaypointsShown(false);
    d.replaceChildren();
    if (!r) return;
    const scen = Number.isFinite(r.mean_S_pct) ? ` On average, scenier than ${r.mean_S_pct}% of New York road miles.` : "";
    let sum = `${Math.round(r.minutes)} min and ${dist(r.km)}.${scen}`;
    if (Number.isFinite(r.stem_km) && r.stem_km >= 1) sum += ` It leaves and returns on the same road for the first ${dist(r.stem_km, 1)}.`;
    (s.snap_m || []).forEach((m, i) => {
      if (m > SNAP_NOTE_M) sum += ` ${isLoop() ? "The start" : i ? "B" : "A"} is ${dist(m / 1000, 1)} from the nearest road.`;
    });
    if (isLoop() && s.note && $("anchor-note").hidden) sum += ` ${s.note}`;
    d.appendChild(el("p", "note", sum));
    if (s.partial) d.appendChild(el("p", "note", "Planned with a time limit; a shorter drive gets a fuller search."));
    d.appendChild(mapsBlock(r));
    const box = el("div");
    box.appendChild(el("h2", null, r.moments.length ? "Stops along the way" : "No scenic stops on this drive"));
    if (r.moments.length) {
      const ol = el("ol", "moments");
      for (const g of stopGroups(r)) ol.appendChild(stopItem(r, g));
      box.appendChild(ol);
    }
    d.appendChild(box);
  }

  // runs of consecutive stops at the same named feature (server `stop_groups`; one per stop if absent)
  function stopGroups(r) {
    if (Array.isArray(r.stop_groups) && r.stop_groups.length) return r.stop_groups;
    return r.moments.map((m, i) => ({ first: i, last: i, feature: null }));
  }

  // one line per stop, or per run of stops along one lake or river
  function stopItem(r, g) {
    const m = r.moments[g.first], n = g.last - g.first + 1, li = el("li"), b = el("button", "stop");
    b.type = "button";
    b.dataset.stop = String(g.first);
    b.appendChild(glyph(m.type));
    b.appendChild(el("span", "when", whenText(m)));
    b.appendChild(el("span", "name", n > 1 ? `${g.feature}, ${n} stops until ${whenText(r.moments[g.last])}` : cap(m.label))); // OSM text: textContent only
    b.setAttribute("aria-label", `${MOMENT_NAMES[m.type] || cap(m.type)}: ${b.textContent}`);
    b.addEventListener("click", (ev) => {
      if (PHONE.matches) setSheet(false);
      map.setView([m.lat, m.lon], Math.max(map.getZoom(), 12), { animate: false });
      setCursor(stopPlace(r, m), "list");
      const pop = L.popup({ offset: [0, -8] }).setLatLng([m.lat, m.lon]).setContent(momentPopup(m)).openOn(map);
      const box = pop.getElement(), link = box && box.querySelector("a");
      if (ev.detail !== 0 || !link) return;
      // chosen from the keyboard: its link is the next thing to reach, and closing it comes back here
      link.focus({ preventScroll: true });
      pop.once("remove", () => { if (box.contains(document.activeElement) && document.body.contains(b)) b.focus({ preventScroll: true }); });
    });
    li.appendChild(b);
    return li;
  }

  // Google Maps: one action for the selected route. The first click reduces the route to
  // waypoints and shows the result here; the link that opens Google is shown only after that.
  function mapsBlock(r) {
    const box = el("div", "gm");
    const w = state.waypoints[r.key];
    if (DEMO && (!w || w.error)) { // precomputed; nothing to retry
      box.appendChild(el("p", "note", "No Google Maps link was made for this route" + (w && w.error ? `: ${w.error}` : ".")));
      return box;
    }
    if (!w || w.error) {
      const btn = el("button", "primary", w && w.error ? "Try the Google Maps link again" : "Get a Google Maps link");
      btn.type = "button";
      btn.addEventListener("click", () => getWaypoints(r.key));
      box.appendChild(btn);
      if (w && w.error) box.appendChild(el("p", "note warn", w.error));
      return box;
    }
    if (w.pending) {
      const btn = el("button", "primary");
      btn.type = "button"; btn.disabled = true;
      btn.append(el("span", "spinner"), document.createTextNode(LIVE ? " Placing waypoints, up to a minute…" : " Placing waypoints…"));
      box.appendChild(btn);
      return box;
    }
    const x = w.data, pct = Math.round(x.summary.overlap * 100);
    const parts = Array.isArray(x.parts) && x.parts.length > 1 ? x.parts : null;
    const link = (cls, text, url) => {
      const a = el("a", cls, text);
      a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer";
      a.addEventListener("pointerenter", () => setWaypointsShown(true));
      a.addEventListener("pointerleave", () => setWaypointsShown(document.activeElement === a));
      a.addEventListener("focus", () => setWaypointsShown(true));
      a.addEventListener("blur", () => setWaypointsShown(false));
      return a;
    };
    if (parts) {
      parts.forEach((p, i) => {
        const prev = i > 0 ? parts[i - 1] : null, item = el("div", "gm-part");
        item.appendChild(link("primary", `Open Part ${p.part} in Google Maps`, p.url));
        const from = prev && prev.handoff_n ? `Waypoint ${prev.handoff_n}` : "Start";
        const to = p.handoff_n ? `waypoint ${p.handoff_n}${p.handoff_road ? ` on ${p.handoff_road}` : ""}` : "finish";
        item.appendChild(el("p", "note", `${from} to ${to}, ${Math.round(p.eta_min)} min, ${dist(p.km)}`)); // OSM road name: textContent only
        box.appendChild(item);
      });
    } else {
      box.appendChild(link("primary", "Open in Google Maps", x.url));
    }
    const n = x.waypoints.length;
    if (!n && pct === 100) box.appendChild(el("p", "note", "Google picks this same route on its own."));
    else box.appendChild(el("p", "note", `${n || "No"} waypoint${n === 1 ? "" : "s"} keep${n === 1 ? "s" : ""} Google on ${pct}% of this drive` +
      `${parts ? `, in ${parts.length} links because Google Maps locks editing at 10 stops` : ""}.`));
    if (!x.meets_target) box.appendChild(el("p", "note warn", "Google may leave this route in places. Compare the two before you drive."));
    if (parts && x.single && x.single.url) {
      box.appendChild(link("open-sub note", `One link instead, following ${Math.round(x.single.overlap * 100)}%`, x.single.url));
    }
    return box;
  }

  async function getWaypoints(key, renewed) {
    const s = state.search;
    if (!s || DEMO) return;
    const sid = s.id, links = state.waypoints; // the answer belongs to this search only, also while another tab or view is open
    const cur = links[key];
    if (cur && (cur.pending || cur.data)) return;
    links[key] = { pending: true };
    renderDetail();
    let result;
    try {
      result = { data: await (LIVE ? askRouter("/api/waypoints", { id: sid, key }) : api("/api/waypoints", { id: sid, key })) };
    } catch (e) {
      if (LIVE && e.code === "expired" && !renewed && state.waypoints === links) { renewWaypoints(s, key); return; }
      result = { error: LIVE ? errorText(e) : e.message };
      if (LIVE && e.code === "rate_limited") coolDown(e.data.retry_after);
    }
    links[key] = result;
    if (state.waypoints === links && state.selected === key) renderDetail();
  }

  function select(key) {
    const r = state.search && state.search.routes.find((x) => x.key === key);
    if (!r) return;
    if (state.selected !== key) { setCursor(null); map.closePopup(); }
    state.selected = key;
    if (r.anchor_point && state.loop.steer === "anchor" && !state.x) { // P sits where this loop meets the place
      state.loop.featurePoint = r.anchor_point.slice();
      syncMarkers();
    }
    writeHash();
    renderAll(false);
    showWhole(r);
  }

  // ---- URL hash: #from=lat,lon&to=lat,lon&route=+30%&layer=satellite ----------

  function currentBase() {
    for (const [name, layer] of Object.entries(BASES)) if (map.hasLayer(layer)) return name;
    return "topo";
  }

  function writeHash() {
    const parts = [];
    if (DEMO && state.mode === "loop") {
      parts.push("mode=loop", "min=" + state.loop.minutes);
      if (state.loop.steer === "compass" && state.loop.dir) {
        parts.push("steer=compass", "dir=" + encodeURIComponent(state.loop.dir));
      } else if (state.loop.steer === "anchor" && state.loop.feature) {
        parts.push("steer=anchor", "feature=" + encodeURIComponent(state.loop.feature));
      }
      const sel = state.search && state.search.routes.find((r) => r.key === state.selected);
      if (sel) parts.push("route=" + encodeURIComponent(sel.labels[0]));
    } else if (DEMO && state.preset) {
      parts.push("preset=" + encodeURIComponent(state.preset));
      const sel = state.search && state.search.routes.find((r) => r.key === state.selected);
      if (sel) parts.push("route=" + encodeURIComponent(sel.labels[0]));
    } else if (!DEMO && state.mode === "loop") {
      parts.push("mode=loop");
      if (state.h) {
        parts.push(`start=${state.h[0].toFixed(5)},${state.h[1].toFixed(5)}`);
        parts.push("min=" + state.loop.minutes);
        if (state.loop.steer === "compass") {
          parts.push("steer=compass");
          if (state.loop.dir) parts.push("dir=" + encodeURIComponent(state.loop.dir));
        } else if (state.loop.steer === "anchor") {
          parts.push("steer=anchor");
          if (state.loop.feature) parts.push("feature=" + encodeURIComponent(state.loop.feature));
          else if (state.x) parts.push(`anchor=${state.x[0].toFixed(5)},${state.x[1].toFixed(5)}`);
        }
        const sel = state.search && state.search.routes.find((r) => r.key === state.selected);
        if (sel) parts.push("route=" + encodeURIComponent(sel.labels[0]));
      }
    } else if (!DEMO && state.a && state.b) {
      parts.push(`from=${state.a[0].toFixed(5)},${state.a[1].toFixed(5)}`, `to=${state.b[0].toFixed(5)},${state.b[1].toFixed(5)}`);
      const sel = state.search && state.search.routes.find((r) => r.key === state.selected);
      if (sel) parts.push("route=" + encodeURIComponent(sel.labels[0]));
    }
    const base = currentBase();
    if (base !== "topo") parts.push("layer=" + base);
    history.replaceState(null, "", parts.length ? "#" + parts.join("&") : location.pathname);
  }

  let hashDone = false;
  setBase(BASES[new URLSearchParams(location.hash.slice(1)).get("layer")] ? new URLSearchParams(location.hash.slice(1)).get("layer") : "topo");
  function maybeRunFromHash() {
    if (hashDone) return;
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get("mode") === "loop") {
      setMode("loop");
      const m = Number(h.get("min"));
      if (Number.isFinite(m) && m > 0) setMinutes(m, ![60, 120, 180].includes(Math.round(m)));
      const st = h.get("steer") || (h.get("dir") ? "compass" : (h.get("feature") || h.get("feat") || h.get("anchor") ? "anchor" : "any"));
      if (st === "compass") {
        setSteer("compass");
        if (h.get("dir")) setDir(h.get("dir").toUpperCase());
      } else if (st === "anchor") {
        setSteer("anchor");
        const feat = (h.get("feature") || h.get("feat") || "").trim();
        const px = COORD_RE.exec(h.get("anchor") || "");
        if (feat) selectFeature({ name: feat, point: null }, false);
        else if (px) setPoint("x", [parseFloat(px[1]), parseFloat(px[2])]);
      }
      const ps = COORD_RE.exec(h.get("start") || h.get("from") || "");
      if (ps) setPoint("h", [parseFloat(ps[1]), parseFloat(ps[2])]);
      hashDone = true;
      writeHash();
      if (!ps || !steerReady()) return;
      const want = h.get("route");
      findLoops().then(() => {
        if (!want || !state.search) return;
        const r = state.search.routes.find((x) => x.labels.includes(want));
        if (r) select(r.key);
      });
      return;
    }
    const pa = COORD_RE.exec(h.get("from") || ""), pb = COORD_RE.exec(h.get("to") || "");
    if (!pa || !pb) {
      hashDone = true;
      return;
    }
    setPoint("a", [parseFloat(pa[1]), parseFloat(pa[2])]);
    setPoint("b", [parseFloat(pb[1]), parseFloat(pb[2])]);
    hashDone = true;
    const want = h.get("route");
    findRoutes().then(() => {
      if (!want || !state.search) return;
      const r = state.search.routes.find((x) => x.labels.includes(want));
      if (r) select(r.key);
    });
  }

  // ---- demo: preset routes and Drive-around loops from data/*.json --------------

  async function demoFetch(file) { // relative path, so the site works under any folder
    const r = await fetch(file, { cache: "no-cache" });
    if (!r.ok) throw new Error(`Could not load ${file} (HTTP ${r.status}).`);
    try {
      return await r.json();
    } catch (e) {
      throw new Error(`Could not read ${file}: the file is incomplete. Reload the page to try again.`);
    }
  }

  function renderPresets() {
    const ul = $("preset-list");
    const held = ul.contains(document.activeElement); // rebuilding the row must not drop keyboard focus
    ul.replaceChildren();
    const add = (name, about, on, show) => {
      const li = el("li", "preset"), b = el("button", "preset-btn");
      b.type = "button";
      b.setAttribute("aria-pressed", String(on));
      b.append(el("span", "preset-name", name), el("span", "preset-sub", about));
      b.addEventListener("click", show);
      li.appendChild(b);
      ul.appendChild(li);
    };
    const loop = state.mode === "loop", lp = state.presets.loop;
    for (const p of state.presets.presets) {
      const ends = [p.from_label, p.to_label].filter(Boolean).join(" to ");
      // the ends only when the name does not already give them
      const known = p.name.includes(p.from_label) && p.name.includes(p.to_label);
      add(p.name, `${ends && !known ? ends + ", " : ""}${Math.round(p.t0_min)} min at best`, !loop && p.id === state.preset, () => loadPreset(p.id));
    }
    if (lp) {
      add(`A loop from ${lp.name.split(",")[0]}`, `${lp.name} and back, ${lp.budgets[0] / 60} to ${lp.budgets[lp.budgets.length - 1] / 60} h`, loop, () => {
        setMode("loop");
        if (!PHONE.matches) $("panel-loop").scrollIntoView({ block: "nearest" });
      });
    }
    const on = held && ul.querySelector("[aria-pressed=true]");
    if (on) on.focus({ preventScroll: true });
  }

  function syncDemoLoopControls() {
    const lp = state.presets && state.presets.loop;
    if (!lp) return;
    if (!lp.budgets.includes(state.loop.minutes)) state.loop.minutes = lp.default_min;
    const byMin = (lp.by_min && lp.by_min[String(state.loop.minutes)]) || { compass: {}, features: [] };
    const compassMap = byMin.compass || {};
    const feats = byMin.features || [];

    for (const b of document.querySelectorAll("#budget .segmented button")) {
      const bm = Number(b.dataset.min);
      b.hidden = !lp.budgets.includes(bm);
      b.setAttribute("aria-pressed", String(bm === state.loop.minutes));
    }

    const hasCompass = Object.keys(compassMap).length > 0;
    const hasFeats = feats.length > 0;
    $("steer-compass").disabled = !hasCompass;
    $("steer-anchor").disabled = !hasFeats;
    if ((state.loop.steer === "compass" && !hasCompass) || (state.loop.steer === "anchor" && !hasFeats)) {
      state.loop.steer = "any";
    }
    for (const b of document.querySelectorAll("#steer > .segmented button")) {
      b.setAttribute("aria-pressed", String(b.dataset.steer === state.loop.steer));
    }
    $("rose").hidden = state.loop.steer !== "compass";
    $("anchor-box").hidden = state.loop.steer !== "anchor";

    if (state.loop.steer === "compass" && (!state.loop.dir || !compassMap[state.loop.dir])) {
      state.loop.dir = LOOP_DIRS.find((d) => !!compassMap[d]) || null;
    }
    for (const b of document.querySelectorAll("#rose button")) {
      b.disabled = !compassMap[b.dataset.dir];
      b.setAttribute("aria-pressed", String(b.dataset.dir === state.loop.dir));
    }

    if (state.loop.steer === "anchor" && hasFeats) {
      const cur = (state.loop.feature || "").toLowerCase();
      const match = feats.find((f) => f.name.toLowerCase() === cur || f.id === cur) || feats[0];
      state.loop.feature = match.name;
      state.loop.featurePoint = Array.isArray(match.point) ? match.point.slice() : null;
    }
    const ul = $("chips");
    ul.replaceChildren();
    for (const f of feats) {
      const li = el("li");
      const btn = el("button", "chip", f.name); // OSM feature text: textContent only
      btn.type = "button";
      btn.dataset.feature = f.name;
      btn.title = `About ${Math.round(f.round_trip_min)} min out and back`;
      btn.setAttribute("aria-pressed", String(state.loop.feature === f.name));
      btn.addEventListener("click", () => {
        state.loop.feature = f.name;
        state.loop.featurePoint = Array.isArray(f.point) ? f.point.slice() : null;
        syncChipSelection();
        loadDemoLoop();
      });
      li.appendChild(btn);
      ul.appendChild(li);
    }
  }

  function demoLoopFile() {
    const lp = state.presets && state.presets.loop;
    const byMin = lp && lp.by_min && lp.by_min[String(state.loop.minutes)];
    if (!byMin) return null;
    if (state.loop.steer === "compass") return (state.loop.dir && byMin.compass && byMin.compass[state.loop.dir]) || null;
    if (state.loop.steer === "anchor") {
      const hit = (byMin.features || []).find((f) => f.name === state.loop.feature);
      return (hit && hit.file) || null;
    }
    return byMin.any || null;
  }

  // a stop's popup and the marker on the ribbon belong to the drive they were opened on
  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") map.closePopup(); });

  function leaveDrive() {
    map.closePopup();
    setCursor(null);
  }

  let presetToken = 0;
  async function loadDemoLoop(wantRoute) {
    const file = demoLoopFile();
    if (!file) return;
    const token = ++presetToken;
    showError("");
    $("anchor-note").hidden = true;
    setBusy(true, "Loading the loops…");
    try {
      const data = await demoFetch(file);
      if (token !== presetToken || state.mode !== "loop") return;
      state.h = data.search.start.slice();
      if (state.loop.steer === "anchor" && data.search.note) {
        $("anchor-note").textContent = data.search.note;
        $("anchor-note").hidden = false;
      }
      state.search = data.search;
      state.waypoints = {};
      for (const [k, w] of Object.entries(data.waypoints || {})) {
        state.waypoints[k] = w.error ? { error: w.error } : { data: w };
      }
      const pick = (wantRoute && data.search.routes.find((r) => r.labels.includes(wantRoute))) || data.search.routes[0];
      leaveDrive();
      state.shownLoop = { ...state.loop }; // what the page now shows, to go back to if the next choice fails
      state.selected = pick.key;
      const meets = pick.anchor_point || (data.search.steer && data.search.steer.point);
      if (state.loop.steer === "anchor" && Array.isArray(meets)) state.loop.featurePoint = meets.slice();
      syncMarkers();
      writeHash();
      renderAll(true);
    } catch (e) {
      if (token !== presetToken) return;
      // the controls go back to the loops still on the page, or to the A to B drive when none is
      if (state.shownLoop) {
        Object.assign(state.loop, state.shownLoop);
        syncDemoLoopControls();
        syncMarkers();
      } else {
        setMode("ab");
      }
      showError(e);
    } finally {
      if (token === presetToken) setBusy(false);
    }
  }

  async function loadPreset(id, wantRoute) {
    const p = state.presets.presets.find((x) => x.id === id);
    if (!p) return;
    const token = ++presetToken;
    showError("");
    setBusy(true, "Loading the preset…");
    try {
      const data = await demoFetch(p.file);
      if (token !== presetToken) return;
      // only now: a failed fetch leaves the shown preset highlighted and in the link
      state.preset = id;
      if (state.mode === "loop") switchMode("ab");
      else renderPresets();
      setPoint("a", data.search.from, p.from_label || null);
      setPoint("b", data.search.to, p.to_label || null);
      state.search = data.search;
      state.waypoints = {};
      for (const [k, w] of Object.entries(data.waypoints || {})) state.waypoints[k] = w.error ? { error: w.error } : { data: w };
      const pick = (wantRoute && data.search.routes.find((r) => r.labels.includes(wantRoute))) ||
        data.search.routes.find((r) => r.labels.includes("+30%")) || data.search.routes[data.search.routes.length - 1];
      leaveDrive();
      state.selected = pick.key;
      writeHash();
      renderAll(true);
    } catch (e) {
      if (token === presetToken) showError(e);
    } finally {
      if (token === presetToken) setBusy(false);
    }
  }

  async function startDemo() {
    $("demo-foot").hidden = false;
    $("demo-privacy").hidden = false;
    $("presets").hidden = false;
    $("loading").hidden = true;
    if (LIVE) startLive(); // beside the ready-made drives, never before them
    try {
      state.presets = await demoFetch("data/presets.json");
    } catch (e) {
      showError(e);
      return;
    }
    const lp = state.presets.loop || null;
    if (lp) {
      $("demo-loop-name").textContent = lp.name;
      $("demo-loop-origin").hidden = !DEMO;
      if (DEMO) {
        state.loop.minutes = lp.default_min;
        syncDemoLoopControls();
      }
    }
    renderPresets();
    if (!DEMO) return; // a link to a planned drive has opened the planner
    const h = new URLSearchParams(location.hash.slice(1));
    if (lp && h.get("mode") === "loop") {
      const wantMin = Number(h.get("min"));
      if (lp.budgets.includes(wantMin)) state.loop.minutes = wantMin;
      const st = h.get("steer") || (h.get("dir") ? "compass" : (h.get("feature") || h.get("feat") ? "anchor" : "any"));
      state.loop.steer = ["any", "compass", "anchor"].includes(st) ? st : "any";
      if (state.loop.steer === "compass" && h.get("dir")) {
        state.loop.dir = h.get("dir").toUpperCase();
      } else if (state.loop.steer === "anchor") {
        const wantFeat = (h.get("feature") || h.get("feat") || "").trim();
        if (wantFeat) state.loop.feature = wantFeat;
      }
      setMode("loop", h.get("route"));
      return;
    }
    const want = h.get("preset");
    const first = state.presets.presets.find((p) => p.id === want) || state.presets.presets[0];
    if (first) loadPreset(first.id, want === first.id ? h.get("route") : null);
  }

  // ---- the live router behind a static page (`scenic demo build --live-url`) ----
  // Everything here runs only when LIVE is set. The ready-made drives never depend on it: the page
  // looks once whether the router is up, and again only when the visitor asks for something.

  const PROBE_MS = 4000, SEARCH_MS = 90000; // the router allows 20 s in its queue and 60 s of search
  const RECHECK_MS = 60000; // while it is offline, the visitor can look again once a minute
  const planning = "Planning… this can take up to a minute.";
  const live = { status: "checking", asked: false, probe: null, again: 0, coolUntil: 0, coolTimer: null, ctl: null };
  let offer = null; // {why} while a ready-made drive is offered in place of a planned one
  let plannerWired = false;
  const otherView = {}; // what the view not on screen holds: pins, loop settings, results

  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const cooling = () => live.coolUntil > Date.now();
  const inSeconds = (t) => Math.max(1, Math.ceil((t - Date.now()) / 1000));
  const whenVisible = () => new Promise((done) => {
    if (!document.hidden) { done(); return; }
    document.addEventListener("visibilitychange", () => done(), { once: true });
  });

  // api() that gives up after `ms`, or when the visitor's own `signal` says so
  async function apiWithin(path, body, ms, signal) {
    const ctl = new AbortController(), stop = () => ctl.abort(), timer = setTimeout(stop, ms);
    if (signal) { if (signal.aborted) stop(); else signal.addEventListener("abort", stop); }
    try {
      return await api(path, body, ctl.signal);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", stop);
    }
  }

  function setLive(status, health) {
    const back = status === "live" && !state.ready;
    live.status = status;
    state.ready = status === "live";
    if (health && health.status === "ready") {
      state.health = health;
      const lp = health.loop || {};
      $("min-custom").min = String(lp.min_minutes || 30);
      $("min-custom").max = String(lp.max_minutes || 360);
      const words = health.geocoder === "off" ? "Click the map, or type lat, lon" : "Click the map, or type a town";
      for (const w of ["a", "b", "h"]) {
        $("q-" + w).placeholder = words;
        $("form-" + w).querySelector("[type=submit]").textContent = health.geocoder === "off" ? "Set" : "Search";
      }
      $("live-privacy").textContent = "Searches you plan here are sent to a small server run by the site's author. " +
        "It does not log addresses or what you searched." +
        (health.geocoder === "nominatim" ? " Place names you search go on to OpenStreetMap's Nominatim, and the answers are kept." : "");
    }
    syncLive();
    updateFind();
    if (back && !DEMO && state.mode === "loop" && state.loop.steer === "anchor") refreshChips();
    if (offer && status === "live" && ["offline", "starting"].includes(offer.why)) showOffer({ why: "back" });
  }

  function syncLive() {
    const line = $("live-line"), b = $("plan-toggle");
    b.textContent = !DEMO ? "Explore examples" : live.asked && live.status === "checking" ? "Checking…" : "Plan my own";
    b.setAttribute("aria-busy", String(DEMO && live.asked && live.status === "checking"));
    line.textContent = live.status === "live" ? "" // only trouble is worth a line
      : live.status === "checking" ? (DEMO ? "" : "Checking whether live planning is up…")
      : DEMO ? "Live planning is offline. These drives are ready-made." : "Live planning is offline.";
    if (DEMO && live.asked && live.status === "offline" && live.again > Date.now()) {
      line.textContent += " You can check again in a minute.";
    }
    line.classList.toggle("asked", live.asked);
    $("demo-foot").hidden = !DEMO;
    $("live-privacy").hidden = DEMO;
  }

  // Is the router up? A router that is still loading gets three more looks, 5 s apart.
  function probe(unasked) {
    if (live.probe) return live.probe;
    const wasOffline = live.status === "offline";
    live.probe = (async () => {
      live.status = "checking";
      syncLive();
      for (let i = 0; i < 4; i++) {
        let h = null;
        try { h = await apiWithin("/api/health", undefined, PROBE_MS); } catch (e) { /* offline */ }
        if (h && h.status === "ready") { setLive("live", h); return true; }
        if (!h || h.status !== "loading") break;
        if (i < 3) { await sleep(5000); await whenVisible(); }
      }
      if (wasOffline && !unasked) live.again = Date.now() + RECHECK_MS;
      setLive("offline");
      return false;
    })().finally(() => { live.probe = null; });
    return live.probe;
  }

  function probeLater(ms) {
    clearTimeout(live.later);
    live.later = setTimeout(async () => {
      await whenVisible();
      if (live.status === "offline") probe(true);
    }, ms);
  }

  const routerError = (code, message) => Object.assign(new Error(message || code), { code });

  // One request to the router's queue: a quick look first (it answers during a search, so the page
  // can say whether it has to wait), then the request, and one more try if the queue was full.
  async function askRouter(path, body, say = () => {}) {
    const ctl = new AbortController(), signal = ctl.signal;
    if (path !== "/api/waypoints") { stopSearch(); live.ctl = ctl; }
    if (live.probe) await live.probe;
    if (signal.aborted) throw routerError("cancelled");
    if (live.status === "offline" && live.again > Date.now()) throw routerError("offline", "The live planner is offline.");
    const look = async () => {
      try { return await apiWithin("/api/health", undefined, PROBE_MS, signal); } catch (e) { return null; }
    };
    const wasOffline = live.status === "offline";
    const h = await look();
    if (signal.aborted) throw routerError("cancelled");
    if (!h || h.status === "error") {
      if (wasOffline) live.again = Date.now() + RECHECK_MS;
      setLive("offline");
      throw routerError("offline", "The live planner is offline.");
    }
    if (h.status === "ready") setLive("live", h);
    say(h.busy ? "Waiting for another search to finish…" : planning);
    let watching = !!h.busy;
    if (watching) (async () => { // at most as long as the router lets a request wait
      for (let i = 0; i < 7 && watching && !signal.aborted; i++) {
        await sleep(3000);
        const now = watching && !signal.aborted && i < 6 ? await look() : null;
        if (watching && !signal.aborted && (!now || !now.waiting)) { watching = false; say(planning); }
      }
    })();
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await apiWithin(path, body, SEARCH_MS, signal);
        } catch (e) {
          if (signal.aborted) throw routerError("cancelled");
          if (e.network) {
            // no answer: either the router is gone, or it turned the connection away without CORS headers
            const up = await look();
            if (signal.aborted) throw routerError("cancelled");
            if (!up || up.status === "error") { setLive("offline"); throw routerError("offline", "The live planner is offline."); }
            throw routerError("busy", "The live planner is busy. Try again in a moment.");
          }
          if (e.status === 403) { setLive("offline"); throw routerError("offline", "The live planner is offline."); }
          const wait = e.data && e.data.retry_after;
          if (e.code === "busy" && attempt === 0 && wait <= 20) {
            watching = false;
            say(`The live planner is busy. Trying again in ${wait} s…`);
            await Promise.race([sleep(wait * 1000), new Promise((done) => signal.addEventListener("abort", done, { once: true }))]);
            if (signal.aborted) throw routerError("cancelled");
            say(planning);
            continue;
          }
          if (e.code === "loading" || e.code === "unavailable") { setLive("offline"); probeLater(30000); }
          throw e;
        }
      }
    } finally {
      watching = false;
    }
  }

  const sayBusy = (text) => { if ($("busy-text").textContent !== text) setBusy(true, text); };

  function stopSearch() {
    if (live.ctl) live.ctl.abort();
    live.ctl = null;
  }

  function cancelSearch() {
    searchToken += 1;
    setBusy(false);
    const find = $(state.mode === "loop" ? "find-loop" : "find");
    (find.offsetParent ? find : $("plan-go")).focus({ preventScroll: true });
  }

  function searchFailed(e) {
    if (e.code === "cancelled") return;
    if (e.code === "rate_limited") { showError(e); coolDown(e.data.retry_after); return; }
    const why = { offline: "offline", busy: "busy", loading: "starting", unavailable: "starting", timeout: "timeout" }[e.code];
    if (why) showOffer({ why });
    else showError(e, e.point);
    if (PHONE.matches) $("panel").scrollTop = 0;
    else (why ? $("offer") : $("error")).scrollIntoView({ block: "nearest" });
  }

  // after "too many searches": Find waits, and says for how long
  function coolDown(seconds) {
    live.coolUntil = Date.now() + 1000 * (seconds || 15);
    clearInterval(live.coolTimer);
    const names = { find: "Find routes", "find-loop": "Find loops" };
    const tick = () => {
      const on = cooling();
      for (const [id, name] of Object.entries(names)) $(id).textContent = on ? `Wait ${inSeconds(live.coolUntil)} s` : name;
      if (!on) {
        clearInterval(live.coolTimer);
        if (state.lastError && state.lastError.code === "rate_limited") showError("");
      }
      updateFind();
    };
    live.coolTimer = setInterval(tick, 500);
    tick();
  }

  // ---- a ready-made drive in place of a planned one

  function nearestReadyMade() {
    const all = state.presets, km = (p, q) => map.distance(p, q) / 1000;
    if (!all) return null;
    if (state.mode === "loop") {
      return all.loop && state.h ? { loop: all.loop, text: `There are ready-made loops from ${all.loop.name}, ${dist(km(state.h, all.loop.start))} from S.` } : null;
    }
    if (!state.a || !state.b) return null;
    let best = null;
    for (const p of all.presets) {
      for (const [s, t] of [[p.from, p.to], [p.to, p.from]]) {
        const da = km(state.a, s), db = km(state.b, t);
        if (!best || da + db < best.da + best.db) best = { preset: p, da, db };
      }
    }
    if (best && Math.max(best.da, best.db) < 2) return { ...best, text: `There is a ready-made drive between the same places: ${best.preset.name}.` };
    return best && { ...best, text: `The nearest ready-made drive is ${best.preset.name}: its ends are ${dist(best.da)} from A and ${dist(best.db)} from B.` };
  }

  function hideOffer() {
    offer = null;
    if (LIVE) $("offer").hidden = true;
  }

  function showOffer(what) {
    offer = what;
    clearInterval(live.offerTimer);
    const box = $("offer"), near = nearestReadyMade();
    const why = { offline: "The live planner is offline.", busy: "The live planner is busy.",
      starting: "The live planner is starting up.", back: "The live planner is back.",
      timeout: "That drive took too long for the live planner. Try a shorter one." }[what.why];
    const say = el("p", null, near ? `${why} ${near.text}` : why), row = el("div", "actions");
    if (near) {
      const b = el("button", "btn", near.loop ? "Show those loops" : "Show that drive");
      b.type = "button";
      b.addEventListener("click", () => {
        setView(false, near.loop ? "loop" : near.preset.id);
        $("plan-toggle").focus({ preventScroll: true });
      });
      row.appendChild(b);
    }
    const again = el("button", "btn", "Try again");
    again.type = "button";
    again.addEventListener("click", () => (state.mode === "loop" ? findLoops() : findRoutes()));
    row.appendChild(again);
    const wait = () => {
      const left = live.status === "offline" && live.again > Date.now();
      again.disabled = left;
      again.textContent = left ? `Try again in ${inSeconds(live.again)} s` : "Try again";
      if (!left || offer !== what) clearInterval(live.offerTimer);
    };
    live.offerTimer = setInterval(wait, 500);
    wait();
    box.replaceChildren(say, row);
    box.hidden = false;
  }

  // the router forgets old searches; plan the same drive once more, then ask for its link
  async function renewWaypoints(old, key) {
    const label = old.routes.find((r) => r.key === key).labels[0], token = searchToken, links = state.waypoints;
    const stale = () => state.search !== old || token !== searchToken;
    const drop = () => { delete links[key]; if (state.waypoints === links) renderDetail(); }; // the button is there again
    let error = null;
    try {
      const data = await askRouter(old.mode === "loop" ? "/api/loop" : "/api/route", old.request);
      if (stale()) { drop(); return; }
      const r = data.routes.find((x) => x.labels.includes(label));
      if (r) {
        data.request = old.request;
        const kept = state.selected === key;
        state.search = data;
        state.waypoints = {};
        state.selected = kept ? r.key : (data.routes.find((x) => x.key === state.selected) || r).key;
        renderAll(false);
        getWaypoints(r.key, true);
        return;
      }
      error = "That search has expired. Search again.";
    } catch (e) {
      if (stale() || e.code === "cancelled") { drop(); return; }
      error = errorText(e);
    }
    state.waypoints[key] = { error };
    renderDetail();
  }

  // ---- the two views of the page: ready-made drives, and the planner

  const INPUTS = ["q-a", "q-b", "q-h", "q-x", "min-custom"];

  // `show`: the ready-made drive to open, or "loop"
  function setView(plan, show, fromLink) {
    if (DEMO !== plan) return;
    presetToken += 1;
    if (state.busy) { searchToken += 1; setBusy(false); }
    showError("");
    hideOffer();
    setCursor(null);
    state.byMode[state.mode] = { search: state.search, selected: state.selected, waypoints: state.waypoints, lastError: null };
    otherView[DEMO ? "made" : "plan"] = {
      mode: state.mode, a: state.a, b: state.b, h: state.h, x: state.x, loop: state.loop, byMode: state.byMode,
      inputs: INPUTS.map((id) => $(id).value),
    };
    const v = otherView[plan ? "plan" : "made"] || {
      mode: "ab", a: null, b: null, h: null, x: null, byMode: { ab: emptySlot(), loop: emptySlot() }, inputs: INPUTS.map(() => ""),
      loop: { minutes: 120, steer: "any", dir: null, feature: null, featurePoint: null, chips: [] },
    };
    for (const w of Object.keys(state.markers)) { // made again below: only the planner's can be dragged
      if (state.markers[w]) map.removeLayer(state.markers[w]);
      state.markers[w] = null;
    }
    DEMO = !plan;
    document.documentElement.dataset.mode = plan ? "planner" : "demo";
    if (plan && !plannerWired) { plannerWired = true; wirePlanner(); }
    const mode = !show ? v.mode : show === "loop" ? "loop" : "ab";
    Object.assign(state, { mode, a: v.a, b: v.b, h: v.h, x: v.x, loop: v.loop, byMode: v.byMode }, v.byMode[mode]);
    INPUTS.forEach((id, i) => { $(id).value = v.inputs[i]; });
    state.gen += 1;
    state.loopGen += 1;
    const lp = state.presets && state.presets.loop, loop = mode === "loop";
    $("presets").hidden = plan;
    $("panel-ab").hidden = !plan || loop;
    $("panel-loop").hidden = !loop;
    $("demo-loop-origin").hidden = plan || !lp;
    if (!plan && state.presets) renderPresets();
    if (plan) {
      setPlanControls();
      updateHint();
      updateLoopHint();
      updateHome();
      if (loop && state.loop.steer === "anchor") refreshChips();
    } else if (lp) {
      syncDemoLoopControls();
    }
    syncLive();
    updateFind();
    syncStarters();
    syncMapCursor();
    syncMarkers();
    $("panel").scrollTop = 0;
    if (PHONE.matches) setSheet(false);
    if (!plan && state.presets && (show || !state.search)) {
      if (loop) loadDemoLoop();
      else loadPreset(show || state.preset || state.presets.presets[0].id);
      return;
    }
    renderAll(!!state.search);
    if (plan && !fromLink && !(state.a || state.b || state.h || state.search)) { // the ready-made drives reach further than the planner
      const [s, w, n, e] = state.health.bbox, b = L.latLngBounds([[s, w], [n, e]]);
      if (!b.contains(map.getBounds())) fitTo(b, false);
    }
    hashDone = !fromLink;
    if (!fromLink) writeHash();
  }

  function setPlanControls() {
    for (const b of document.querySelectorAll("#budget .segmented button")) {
      b.hidden = false;
      b.setAttribute("aria-pressed", String(!$("min-custom").value && Number(b.dataset.min) === state.loop.minutes));
    }
    for (const b of document.querySelectorAll("#steer > .segmented button")) {
      b.disabled = false;
      b.setAttribute("aria-pressed", String(b.dataset.steer === state.loop.steer));
    }
    for (const b of document.querySelectorAll("#rose button")) {
      b.disabled = false;
      b.setAttribute("aria-pressed", String(b.dataset.dir === state.loop.dir));
    }
    $("rose").hidden = state.loop.steer !== "compass";
    $("anchor-box").hidden = state.loop.steer !== "anchor";
    $("chips").replaceChildren();
    $("anchor-note").hidden = true;
    $("clear-x").hidden = !(state.x || state.loop.feature);
  }

  async function togglePlan() {
    if (!DEMO) { setView(false); return; }
    live.asked = true;
    if (live.status !== "live" && !(live.status === "offline" && live.again > Date.now())) await probe();
    syncLive();
    if (live.status !== "live" && PHONE.matches) { // the answer heads the sheet: open it, at its top
      if (!SHORT.matches) setSheet(true);
      $("panel").scrollTop = 0;
    }
    if (live.status === "live" && DEMO) {
      setView(true);
      if (!PHONE.matches) $(state.mode === "loop" ? "q-h" : "q-a").focus({ preventScroll: true });
    }
  }

  // On a phone the planner's next step sits over the map, where the pins go.
  function syncPlanBar() {
    if (!LIVE) return;
    const bar = $("plan-bar"), loop = state.mode === "loop", find = $(loop ? "find-loop" : "find");
    bar.hidden = DEMO || (!!state.search && !state.busy);
    if (bar.hidden) return;
    const text = state.busy ? $("busy-text").textContent : $(loop ? "hint-loop" : "hint").textContent.replace("Click the map", "Tap the map");
    if ($("plan-say").textContent !== text) $("plan-say").textContent = text;
    const b = $("plan-go");
    b.textContent = state.busy ? "Cancel" : find.textContent;
    b.classList.toggle("bright", !state.busy);
    b.hidden = !state.busy && find.disabled && !cooling();
    b.disabled = !state.busy && find.disabled;
  }

  function startLive() {
    const toggle = el("button", "btn bright"), line = el("p", "hint live-line");
    toggle.type = "button"; toggle.id = "plan-toggle";
    toggle.addEventListener("click", togglePlan);
    line.id = "live-line"; line.setAttribute("role", "status");
    document.querySelector(".page-head").after(toggle, line);
    const box = el("div", "banner"), privacy = el("p"), secs = el("span", "secs"), cancel = el("button", "btn", "Cancel");
    box.id = "offer"; box.hidden = true; box.setAttribute("role", "status");
    $("error").after(box);
    privacy.id = "live-privacy"; privacy.hidden = true;
    $("demo-privacy").before(privacy);
    const src = $("demo-foot").querySelector("a").previousSibling; // the planner is on this page, so the note does not send anyone off to run it
    src.textContent = src.textContent.replace("; to plan your own, run the planner from its ", ". See the planner’s ");
    $("demo-privacy").textContent += " This page also asks the live planner, a small server run by the site’s author, whether it is up.";
    secs.id = "busy-secs"; secs.setAttribute("aria-hidden", "true");
    cancel.type = "button"; cancel.id = "cancel";
    cancel.addEventListener("click", cancelSearch);
    $("busy").append(secs, cancel);
    $("busy").classList.add("with-cancel");
    const bar = el("div", "plan-bar"), say = el("span"), go = el("button", "btn bright");
    bar.id = "plan-bar"; bar.hidden = true;
    say.id = "plan-say"; say.setAttribute("role", "status");
    go.id = "plan-go"; go.type = "button";
    go.addEventListener("click", () => (state.busy ? cancelSearch() : state.mode === "loop" ? findLoops() : findRoutes()));
    bar.append(say, go);
    $("map").after(bar);
    for (const e of [toggle, bar]) { acrossTop.push(e); overWatch.observe(e); }
    probe();
    // a link to a planned drive opens the planner: the search waits for the probe, or ends in an offer
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get("start") || (h.get("from") && h.get("to"))) {
      setView(true, null, true);
      maybeRunFromHash();
    }
  }

  // ---- wiring ----------------------------------------------------------------

  function wireDropdownKeys(inputId, listId) {
    const inp = $(inputId), list = $(listId), form = inp.form;
    // the highlighted result: shown by a class, and named to a screen reader from the field
    const mark = (li, i) => {
      for (const x of list.querySelectorAll(".kb-active")) x.classList.remove("kb-active");
      if (!li) return inp.removeAttribute("aria-activedescendant");
      li.classList.add("kb-active");
      li.id = `${listId}-${i}`;
      inp.setAttribute("aria-activedescendant", li.id);
    };
    let keyed = false; // was the last thing done in this form done by keyboard?
    form.addEventListener("keydown", () => { keyed = true; });
    form.addEventListener("pointerdown", () => { keyed = false; });
    new MutationObserver(() => {
      mark(null);
      // results of a search started on the Search button by keyboard: the arrow keys work from the field
      const on = document.activeElement;
      if (keyed && !list.hidden && on && on.type === "submit" && form.contains(on) && list.querySelector("li:not(.none)")) inp.focus();
    }).observe(list, { childList: true, attributes: true, attributeFilter: ["hidden"] });
    inp.addEventListener("input", () => {
      mark(null);
      if (!inp.value.trim()) list.hidden = true;
    });
    inp.addEventListener("keydown", (ev) => {
      if (list.hidden) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        list.hidden = true;
        return;
      }
      const items = [...list.querySelectorAll("li:not(.none)")];
      if (!items.length) return;
      const cur = items.findIndex((li) => li.classList.contains("kb-active"));
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        const next = cur < 0 ? (ev.key === "ArrowDown" ? 0 : items.length - 1)
          : (cur + (ev.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
        mark(items[next], next);
        items[next].scrollIntoView({ block: "nearest" });
      } else if (ev.key === "Enter" && cur >= 0) {
        ev.preventDefault();
        items[cur].click();
      }
    });
  }

  // ---- ribbon and sheet: pointer, touch and keyboard
  const profile = $("profile");
  const scrub = (ev) => { if (plot) setCursor(plot.at(ev.clientX - profile.getBoundingClientRect().left), "ribbon"); };
  profile.addEventListener("pointerdown", (ev) => { profile.setPointerCapture(ev.pointerId); scrub(ev); });
  profile.addEventListener("pointermove", (ev) => { // not for a map drag that wanders over the ribbon
    if (!ev.buttons || profile.hasPointerCapture(ev.pointerId)) scrub(ev);
  });
  profile.addEventListener("pointerleave", (ev) => { // a finger leaves the dot where it was lifted
    if (ev.pointerType === "mouse" && state.atFrom === "ribbon" && document.activeElement !== profile) setCursor(null);
  });
  profile.addEventListener("keydown", (ev) => {
    const r = selectedRoute();
    if (!r) return;
    const { total } = axis(r), now = state.at === null ? 0 : state.at;
    const to = { ArrowRight: now + 1, ArrowUp: now + 1, ArrowLeft: now - 1, ArrowDown: now - 1, PageUp: now + 10, PageDown: now - 10,
      Home: 0, End: total }[ev.key];
    if (ev.key === "Escape") setCursor(null);
    if (to === undefined) return;
    ev.preventDefault();
    setCursor(Math.min(total, Math.max(0, to)), "ribbon");
  });
  profile.addEventListener("blur", () => { if (state.atFrom === "ribbon" && !PHONE.matches) setCursor(null); });
  map.on("mousemove", (ev) => {
    if (PHONE.matches) return; // a tap, handled by the map's click
    if (!cursorNear(ev.latlng) && state.atFrom === "map") setCursor(null);
  });
  map.on("mouseout", () => { if (!PHONE.matches && state.atFrom === "map") setCursor(null); });

  for (const type of ["water", "vista", "gorge", "osm"]) {
    const li = el("li");
    li.append(glyph(type), textNode(MOMENT_NAMES[type]));
    $("stop-key").appendChild(li);
  }

  function setSheet(tall) {
    document.body.classList.toggle("sheet-tall", tall);
    $("sheet-toggle").setAttribute("aria-expanded", String(tall));
    $("sheet-label").textContent = tall ? "Show more map" : STATIC && !DEMO && !state.search ? "Show all settings" : "Show stops and links";
    if (!tall) { $("panel").scrollTop = 0; setTimeout(showChosen, 260); } // once the sheet has its height
  }
  // On a phone the open sheet stops short of what stands across the top of the map and of the map's
  // credit lines: --over (app.css) is the room those take below the navigation.
  const credits = map.attributionControl.getContainer();
  const acrossTop = ["presets", "panel-loop"].map($); // and the live planner's button and bar (startLive)
  const overWatch = new ResizeObserver(() => {
    const top = $("map").getBoundingClientRect().top;
    const end = Math.max(0, ...acrossTop.map((e) => (getComputedStyle(e).position === "fixed" ? e.getBoundingClientRect().bottom - top : 0)));
    document.documentElement.style.setProperty("--over", Math.ceil(end + credits.offsetHeight + 4) + "px");
  });
  for (const e of [...acrossTop, credits]) overWatch.observe(e);
  let gripY = null, gripMoved = false;
  $("sheet-toggle").addEventListener("pointerdown", (ev) => { gripY = ev.clientY; gripMoved = false; ev.currentTarget.setPointerCapture(ev.pointerId); });
  $("sheet-toggle").addEventListener("pointerup", (ev) => {
    const dy = gripY === null ? 0 : ev.clientY - gripY;
    gripY = null;
    gripMoved = Math.abs(dy) > 24;
    if (!gripMoved) return;
    setSheet(dy < 0);
    // a mouse drag ends in a click, which the flag swallows; a touch drag sends none, so it is cleared here
    setTimeout(() => { gripMoved = false; }, 350);
  });
  $("sheet-toggle").addEventListener("click", () => {
    if (gripMoved) { gripMoved = false; return; } // the drag already set it
    setSheet(!document.body.classList.contains("sheet-tall"));
  });
  if (!STATIC) setSheet(true); // the planner starts with its form

  // The scenery strip put away to its top line, or back; the choice is remembered.
  // Before a drive is found the planner has no strip, and a phone's sheet keeps its whole height.
  let stripShut = false;
  function foldStrip() { document.body.classList.toggle("strip-shut", stripShut && (DEMO || !$("ribbon").hidden)); }
  function setStrip(shut) {
    stripShut = shut;
    foldStrip();
    $("strip-toggle").setAttribute("aria-expanded", String(!shut));
    $("strip-label").textContent = shut ? "Show" : "Hide";
  }
  setStrip(store.get(STRIP_KEY) === "shut");
  $("strip-toggle").addEventListener("click", () => {
    const r = selectedRoute(), shut = !stripShut, whole = isWhole(r);
    store.set(STRIP_KEY, shut ? "shut" : "open");
    setStrip(shut);
    map.invalidateSize({ pan: false });
    if (whole) showWhole(r); // a drive that was in view stays in view
  });

  let ribbonWidth = 0;
  new ResizeObserver(() => {
    map.invalidateSize({ pan: false });
    if (profile.clientWidth !== ribbonWidth && !$("ribbon").hidden) { ribbonWidth = profile.clientWidth; renderRibbon(); }
  }).observe($("map"));
  PHONE.addEventListener("change", () => { placeBaseSwitch(); renderAll(true); });
  SHORT.addEventListener("change", () => { if (SHORT.matches) setSheet(false); renderAll(true); }); // a phone turned on its side, or back
  $("u-mi").addEventListener("click", () => setUnits("mi"));
  $("u-km").addEventListener("click", () => setUnits("km"));
  for (const b of document.querySelectorAll("#budget .segmented button")) {
    b.addEventListener("click", () => setMinutes(Number(b.dataset.min), false));
  }
  for (const b of document.querySelectorAll("#steer > .segmented button")) {
    b.addEventListener("click", () => setSteer(b.dataset.steer));
  }
  for (const b of document.querySelectorAll("#rose button")) {
    b.addEventListener("click", () => setDir(b.dataset.dir));
  }
  setUnits(state.units);

  function wirePlanner() {
    wireSearch("a");
    wireSearch("b");
    wireSearch("h");
    wireAnchorSearch();
    wireDropdownKeys("q-a", "res-a");
    wireDropdownKeys("q-b", "res-b");
    wireDropdownKeys("q-h", "res-h");
    wireDropdownKeys("q-x", "res-x");
    document.addEventListener("click", (ev) => {
      if (ev.target.closest && ev.target.closest(".place")) return;
      for (const id of ["res-a", "res-b", "res-h", "res-x"]) $(id).hidden = true;
    });
    document.addEventListener("keydown", (ev) => {
      if (!(ev.metaKey || ev.ctrlKey) || ev.key !== "Enter") return;
      if (state.mode === "ab" && !$("find").disabled) { ev.preventDefault(); findRoutes(); }
      else if (state.mode === "loop" && !$("find-loop").disabled) { ev.preventDefault(); findLoops(); }
    });
    for (const b of document.querySelectorAll(".sample-ab")) {
      b.addEventListener("click", () => {
        const s = SAMPLES_AB[b.dataset.sample];
        if (!s) return;
        setPoint("a", s.from, s.fromLabel);
        setPoint("b", s.to, s.toLabel);
        map.fitBounds(L.latLngBounds([s.from, s.to]), { padding: [40, 40] });
        if (state.ready) findRoutes();
        else { state.pendingSampleRun = "ab"; $("hint").textContent = "Points set. Searching as soon as the graph finishes loading…"; }
      });
    }
    for (const b of document.querySelectorAll(".sample-loop")) {
      b.addEventListener("click", () => {
        const s = SAMPLES_LOOP[b.dataset.sampleLoop];
        if (!s) return;
        setMinutes(s.minutes, false);
        setSteer("any");
        setPoint("h", s.start, s.label);
        map.setView(s.start, 10);
        if (state.ready) findLoops();
        else { state.pendingSampleRun = "loop"; $("hint-loop").textContent = "Start set. Searching as soon as the graph finishes loading…"; }
      });
    }
    for (const [id, mode, next] of [["same-start", "loop", "end-other"], ["end-other", "ab", "same-start"]]) {
      $(id).addEventListener("click", () => { setMode(mode); $(next).focus({ preventScroll: true }); });
    }
    $("find").addEventListener("click", findRoutes);
    $("find-loop").addEventListener("click", findLoops);
    $("clear").addEventListener("click", () => {
      removePoint("a");
      removePoint("b");
      clearResults();
      showError("");
      writeHash();
      onPointsChanged();
    });
    $("clear-loop").addEventListener("click", () => {
      removePoint("h");
      removePoint("x");
      $("chips").replaceChildren();
      clearResults();
      showError("");
      onLoopChanged(false);
      writeHash();
    });
    $("clear-x").addEventListener("click", () => {
      removePoint("x");
      onLoopChanged(false);
    });
    $("min-custom").addEventListener("change", () => {
      const raw = $("min-custom").value.trim();
      if (raw === "") {
        if (![60, 120, 180].includes(Math.round(state.loop.minutes))) {
          $("min-custom").value = String(Math.round(state.loop.minutes));
        }
        return;
      }
      const v = Number(raw);
      if (Number.isFinite(v)) setMinutes(v, true);
    });
    $("min-custom").addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      const v = Number($("min-custom").value.trim());
      if (!(Number.isFinite(v) && v > 0)) return;
      setMinutes(v, true);
      if (!$("find-loop").disabled) findLoops();
    });
    $("swap").addEventListener("click", () => {
      const a = state.a, b = state.b, qa = $("q-a").value, qb = $("q-b").value;
      if (!a && !b) return;
      for (const [w, p, q] of [["a", b, qb], ["b", a, qa]]) {
        if (p) setPoint(w, p, q);
        else removePoint(w);
      }
      clearResults();
      showError("");
      onPointsChanged();
    });
    $("home-a").addEventListener("click", () => fromHome("a"));
    $("home-h").addEventListener("click", () => fromHome("h"));
    $("home-set-a").addEventListener("click", () => setHome("a"));
    $("home-set-b").addEventListener("click", () => setHome("b"));
    $("home-set-h").addEventListener("click", () => setHome("h"));
  }

  if (STATIC) {
    startDemo();
  } else {
    wirePlanner();
    if (new URLSearchParams(location.hash.slice(1)).get("mode") === "loop") setMode("loop");
    onPointsChanged();
    updateLoopHint();
    syncStarters();
    syncMapCursor();
    pollHealth();
  }
})();
