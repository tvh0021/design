/**
 * Geodesic Flight Visualizer - Application Coordinator
 *
 * Coordinates asynchronous initialization, data fetching, geodesic calculations,
 * 3D Orthographic / 2D Robinson map rendering, and the route caption and controls.
 */

import { CityDirectory } from './directory.js';
import { computeGeodesic } from './geodesic.js';
import { createGlobeRenderer } from './globe.js';
import { FlightHUD } from './hud.js';
import { createEclipseOverlay, eclipseEventEnabled, formatTotality, ECLIPSE_VIEW } from './eclipse.js'; // [eclipse-overlay]

/**
 * [eclipse-overlay] Short description for the HUD card. Numbers come from the
 * dataset when it has loaded; the prose is fixed.
 */
export function describeEclipse(summary) {
  const g = (summary && summary.greatest) || {};
  const duration = g.duration || '6m 23s';
  const local = g.localTime ? `${g.localTime} local time` : 'early afternoon local time';
  const width = g.pathWidthKm ? `${g.pathWidthKm} km` : 'about 258 km';
  return {
    title: 'Total solar eclipse · 2 August 2027',
    lines: [
      `The Moon's shadow crosses the Atlantic, southern Spain, Morocco, Algeria, Tunisia, Libya, Egypt, Saudi Arabia, Yemen and Somalia before ending in the Indian Ocean. The path is ${width} wide.`,
      `Greatest eclipse is near Luxor, Egypt: ${duration} of totality at ${local}, the longest totality on land this century.`,
      'Markers every 1000 km along the central line give the duration of totality and the local clock time of mid-totality there.'
    ]
  };
}

/**
 * [eclipse-overlay] Readout beside the eclipse name while the shadow is
 * scrubbed: Universal Time, the clock time under the shadow, and how long
 * totality lasts there.
 */
export function describeEclipseInstant(instant) {
  if (!instant) return '';
  const where = /nautical/.test(instant.zone || '') ? 'at sea' : 'local time';
  return `${instant.utc} UT, ${instant.localTime} ${where}, totality lasts ${formatTotality(instant.durationSeconds)}`;
}

/**
 * Initializes the complete Geodesic Flight application.
 *
 * @param {object} [options]
 * @returns {Promise<object>} Application controller interface
 */
export async function initApp(options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);

  // UI Container references
  const globeContainer = options.globeContainer || (doc ? doc.getElementById('globe-container') : null);
  const hudContainer = options.hudContainer || (doc ? doc.getElementById('hud-container') : null);
  const loadingSplash = options.loadingSplash || (doc ? doc.getElementById('loading-splash') : null);

  if (!globeContainer || !hudContainer) {
    throw new Error('Application requires #globe-container and #hud-container elements');
  }

  const fetchFn = options.fetch || (typeof window !== 'undefined' && window.fetch ? window.fetch.bind(window) : globalThis.fetch);
  const citiesUrl = options.citiesUrl || 'data/cities10k.json';
  const worldUrl = options.worldUrl || 'data/world-110m.json';
  // Higher-detail borders, fetched after first paint and only drawn on idle frames.
  const detailWorldUrl = options.detailWorldUrl === undefined ? 'data/world-50m.json' : options.detailWorldUrl;

  try {
    // 1. Load city directory and world topology concurrently
    const [citiesData, worldTopology] = await Promise.all([
      options.citiesData
        ? Promise.resolve(options.citiesData)
        : fetchFn(citiesUrl).then((r) => {
            if (!r.ok) throw new Error(`HTTP error ${r.status} fetching ${citiesUrl}`);
            return r.json();
          }),
      options.worldTopology
        ? Promise.resolve(options.worldTopology)
        : fetchFn(worldUrl).then((r) => {
            if (!r.ok) throw new Error(`HTTP error ${r.status} fetching ${worldUrl}`);
            return r.json();
          })
    ]);

    // 2. Initialize CityDirectory and load cities index
    const directory = options.directory || new CityDirectory();
    if (!options.citiesDataAlreadyLoaded && !options.directory) {
      directory.load(citiesData);
    }

    // Insets place the projection in the free area on desktop and mobile.
    const initialVerticalRatio = 0.50;

    // Check URL query parameters for custom initial route or projection
    const urlParams = typeof window !== 'undefined' && window.location?.search ? new URLSearchParams(window.location.search) : null;
    const initialProjParam = urlParams?.get('proj');
    const initialOriginParam = urlParams?.get('origin');
    const initialDestParam = urlParams?.get('dest');

    const resolvedProjection = options.initialProjection || (initialProjParam === 'robinson' ? 'robinson' : 'orthographic');

    let initialOrigin = options.initialOrigin;
    if (!initialOrigin && initialOriginParam) {
      const matches = directory.search(initialOriginParam);
      if (matches.length > 0) initialOrigin = matches[0];
    }
    if (!initialOrigin) {
      const losAngelesMatches = directory.search('Los Angeles');
      initialOrigin = losAngelesMatches.length > 0 ? losAngelesMatches[0] : {
        id: 27,
        name: 'Los Angeles',
        country: 'United States',
        lat: 34.1139,
        lng: -118.4068
      };
    }

    let initialDest = options.initialDest;
    if (!initialDest && initialDestParam) {
      const matches = directory.search(initialDestParam);
      if (matches.length > 0) initialDest = matches[0];
    }
    if (!initialDest) {
      const londonMatches = directory.search('London');
      initialDest = londonMatches.length > 0 ? londonMatches[0] : {
        id: 33,
        name: 'London',
        country: 'United Kingdom',
        lat: 51.5072,
        lng: -0.1275
      };
    }

    // 3. Initialize Interactive Map Renderer
    const canvas = options.canvas || (doc ? doc.createElement('canvas') : undefined);
    // Set once the caption exists: shows the compass while the globe is rolled.
    let syncCompass = null;
    const globe = createGlobeRenderer(globeContainer, worldTopology, {
      onRotate: () => { if (syncCompass) syncCompass(); },
      d3: options.d3,
      topojson: options.topojson,
      canvas,
      verticalCenterRatio: initialVerticalRatio,
      projectionType: resolvedProjection,
      ...(urlParams?.get('neighborhood') ? { placeNeighborhood: urlParams.get('neighborhood') } : {}),
      ...(urlParams?.get('reach') ? { placeDotReach: Number(urlParams.get('reach')) } : {}),
      ...(urlParams?.get('spacing') ? { placeDotSpacing: Number(urlParams.get('spacing')) } : {}),
      // ?texture=4k|8k caps the progressive terrain upgrade (default: up to 16k).
      ...(urlParams?.get('texture') === '4k' ? { terrainHiResUrl: null, terrainUltraUrl: null } : {}),
      ...(urlParams?.get('texture') === '8k' ? { terrainUltraUrl: null } : {}),
      ...(options.globeOptions || {})
    });

    // Population-ranked cities for the zoom-dependent city dots. Curated
    // places (kind 'place') are not population-ranked, so they are left out.
    if (typeof globe.setPlaces === 'function' && Array.isArray(directory.records)) {
      globe.setPlaces(directory.records.filter((r) => r && r.kind === 'city'));
    }

    if (urlParams?.get('debug') === '1' && typeof window !== 'undefined') {
      window.__globe = globe;
      // Mirror the terrain tier into the DOM so headless captures can read it.
      setInterval(() => { document.documentElement.dataset.terrainTier = globe.getTerrainTier(); }, 500);
    }

    let currentOrigin = initialOrigin;
    let currentDest = initialDest;
    let currentGeodesic = null;
    let isSwapping = false;

    // [eclipse-overlay] 2 August 2027 total solar eclipse ground track.
    // Starts hidden; ?eclipse=1 shows it on load. Pass eclipseUrl: null to
    // leave the overlay out entirely (e.g. in tests).
    const eclipseUrl = options.eclipseUrl === undefined ? 'data/eclipse-2027-08-02.json' : options.eclipseUrl;
    // Set once the caption exists: redraws an eclipse card that opened before its data arrived.
    let refreshEclipseCard = null;
    const eclipseOverlay = (eclipseUrl || options.eclipseData)
      ? createEclipseOverlay({
          d3: options.d3 || (typeof window !== 'undefined' ? window.d3 : undefined),
          data: options.eclipseData,
          url: eclipseUrl,
          fetch: fetchFn,
          visible: options.eclipseVisible !== undefined ? !!options.eclipseVisible : urlParams?.get('eclipse') === '1',
          onChange: () => {
            if (refreshEclipseCard) refreshEclipseCard();
            return typeof globe.requestRender === 'function' ? globe.requestRender() : globe.render();
          }
        })
      : null;
    if (eclipseOverlay && typeof globe.setEclipseOverlay === 'function') {
      globe.setEclipseOverlay(eclipseOverlay);
    }

    // [eclipse-overlay] Event trial (ADR 0008). One switch decides it:
    // ECLIPSE_EVENT_TRIAL in src/eclipse.js, or ?eclipse-event=0|1 in the URL.
    // Off, the overlay is the static track with its description card.
    const eclipseEvent = !!eclipseOverlay && (options.eclipseEvent !== undefined
      ? !!options.eclipseEvent
      : eclipseEventEnabled(typeof window !== 'undefined' && window.location ? window.location.search : ''));
    const ECLIPSE_SWEEP_SECONDS = 16; // wall-clock length of one played sweep
    const ECLIPSE_SLIDER_STEP = 10;   // seconds of Universal Time per slider stop
    let eclipsePlayFrame = null;
    let eclipseSwitchUsed = false; // the visitor has pressed the switch; from then on it decides
    let pendingEclipseOpen = null; // ?eclipse=1 waiting for the eclipse data, however long it takes
    const reducedMotion = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    function stopEclipsePlay() {
      if (eclipsePlayFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(eclipsePlayFrame);
      eclipsePlayFrame = null;
      if (hud) hud.setEclipsePlaying(false);
    }

    function startEclipsePlay() {
      const range = eclipseOverlay.getTimeRange();
      if (!range || typeof requestAnimationFrame !== 'function') return;
      stopEclipsePlay();
      // Played from the end, the sweep starts over. The slider moves in
      // steps, so its last stop can sit just short of the end.
      if (eclipseOverlay.getTime() >= range.end - ECLIPSE_SLIDER_STEP - 1) eclipseOverlay.setTime(range.start);
      hud.setEclipsePlaying(true);
      let last = null;
      const rate = (range.end - range.start) / ECLIPSE_SWEEP_SECONDS;
      const step = (now) => {
        const dt = last === null ? 0 : Math.min(0.1, (now - last) / 1000);
        last = now;
        const next = Math.min(range.end, eclipseOverlay.getTime() + rate * dt);
        eclipseOverlay.setTime(next);
        hud.setEclipseTime(next);
        if (next >= range.end) {
          eclipsePlayFrame = null;
          hud.setEclipsePlaying(false);
        } else {
          eclipsePlayFrame = requestAnimationFrame(step);
        }
      };
      eclipsePlayFrame = requestAnimationFrame(step);
    }

    // Switching the eclipse on takes the stage: the camera turns to the track
    // and the flight route dims. Switching it off gives the route back.
    function stageEclipse(visible, animate = true) {
      eclipseOverlay.setEventMode(visible && eclipseEvent);
      eclipseOverlay.setVisible(visible);
      if (!eclipseEvent) return;
      stopEclipsePlay();
      if (typeof globe.setRouteEmphasis === 'function') globe.setRouteEmphasis(visible ? 0.22 : 1);
      if (visible) {
        if (typeof globe.lookAt === 'function') globe.lookAt(ECLIPSE_VIEW.lng, ECLIPSE_VIEW.lat, animate);
        const range = eclipseOverlay.getTimeRange();
        if (range && !reducedMotion() && animate) {
          eclipseOverlay.setTime(range.start);
          hud.setEclipseTime(range.start);
          startEclipsePlay();
        }
      } else {
        globe.recenter(animate);
      }
    }

    function eclipseScrubber() {
      const range = eclipseEvent && eclipseOverlay.hasShadow() ? eclipseOverlay.getTimeRange() : null;
      if (!range) return null;
      return {
        title: 'Total solar eclipse, 2 August 2027',
        min: range.start,
        max: range.end,
        step: ECLIPSE_SLIDER_STEP,
        value: eclipseOverlay.getTime(),
        get playing() { return eclipsePlayFrame !== null; },
        startLabel: `${eclipseOverlay.getInstant(range.start).utc} UT`,
        endLabel: `${eclipseOverlay.getInstant(range.end).utc} UT`,
        format: (ut) => describeEclipseInstant(eclipseOverlay.getInstant(ut)),
        onInput: (ut) => { stopEclipsePlay(); eclipseOverlay.setTime(ut); },
        onPlay: (playing) => (playing ? startEclipsePlay() : stopEclipsePlay())
      };
    }

    if (detailWorldUrl && typeof globe.setDetailTopology === 'function') {
      Promise.resolve()
        .then(() => fetchFn(detailWorldUrl))
        .then((r) => (r && r.ok ? r.json() : null))
        .then((topology) => { if (topology) globe.setDetailTopology(topology); })
        .catch(() => { /* detail layer is optional; base topology stays in use */ });
    }

    /**
     * Updates geodesic computation, telemetry card, and globe camera/path.
     */
    let routeShown = false;
    function updateRoute(origin, dest, animate = true) {
      currentOrigin = origin;
      currentDest = dest;

      // [eclipse-overlay] A new route takes the stage back from the eclipse.
      // Not on the first route, which ?eclipse=1 may open with the eclipse on.
      if (routeShown && eclipseEvent && hud.getEclipseVisible()) hud.setEclipseVisible(false);
      routeShown = true;

      if (origin && dest) {
        currentGeodesic = computeGeodesic(origin, dest);
        hud.updateTelemetry(currentGeodesic, origin, dest);
        globe.setRoute(currentGeodesic, origin, dest, animate);
      } else {
        currentGeodesic = null;
        hud.updateTelemetry(null, origin, dest);
        globe.setRoute(null, origin, dest, false);
      }
      updateViewportInsets();
      return currentGeodesic;
    }

    // 5. Initialize FlightHUD with reactive event handlers
    const hud = new FlightHUD(hudContainer, {
      directory,
      initialOrigin,
      initialDest,
      document: doc,
      initialProjection: resolvedProjection,
      onOriginSelect: (city) => {
        if (isSwapping) return;
        updateRoute(city, currentDest, true);
      },
      onDestSelect: (city) => {
        if (isSwapping) return;
        updateRoute(currentOrigin, city, true);
      },
      onSwap: (origin, dest) => {
        isSwapping = true;
        updateRoute(origin, dest, true);
        queueMicrotask(() => {
          isSwapping = false;
        });
      },
      onRecenter: () => {
        globe.recenter();
      },
      onAlignNorth: () => {
        if (typeof globe.alignNorth === 'function') globe.alignNorth();
      },
      onLayoutChange: () => updateViewportInsets(),
      onProjectionChange: (projectionType) => {
        globe.setProjectionType(projectionType);
        if (syncCompass) syncCompass();
        // [eclipse-overlay] While the eclipse has the stage, the new view faces its track too.
        if (eclipseOverlay && eclipseEvent && eclipseOverlay.isVisible() && typeof globe.lookAt === 'function') {
          globe.lookAt(ECLIPSE_VIEW.lng, ECLIPSE_VIEW.lat, false);
        }
      },
      // [eclipse-overlay]
      ...(eclipseOverlay ? {
        eclipseToggle: {
          visible: eclipseOverlay.isVisible(),
          onToggle: (visible) => { eclipseSwitchUsed = true; stageEclipse(visible); },
          closeSwitchesOff: eclipseEvent, // the card is the event's only control, with or without its data
          getDescription: () => describeEclipse(eclipseOverlay.getSummary()),
          // Read when the card opens, by which time the dataset has loaded.
          get scrubber() { return eclipseScrubber(); }
        }
      } : {})
    });

    syncCompass = () => {
      if (typeof hud.setCompass === 'function' && typeof globe.getRoll === 'function') hud.setCompass(globe.getRoll());
    };
    syncCompass();

    // The globe is framed in the space the caption and controls leave free:
    // to the right of the caption on desktop, between the control row and the
    // caption on a phone.
    // Same condition as the stacked layout in style.css: phones, and tablets held upright.
    const STACKED_LAYOUT = '(max-width: 639px), (max-width: 1023px) and (orientation: portrait)';
    // On a phone the legend is the last thing on the screen. With long city names
    // and the eclipse line above it, it can be pushed off the bottom: then it is
    // not shown, and it comes back when there is room again.
    function fitLegend() {
      const legend = hud.legendElement;
      if (!legend || !legend.classList || typeof legend.getBoundingClientRect !== 'function') return;
      if (typeof window === 'undefined') return;
      legend.classList.remove('is-crowded');
      if (legend.getBoundingClientRect().bottom > window.innerHeight) legend.classList.add('is-crowded');
    }
    function updateViewportInsets() {
      if (typeof globe.setViewportInsets !== 'function') return;
      const isMobile = typeof window !== 'undefined' && (typeof window.matchMedia === 'function'
        ? window.matchMedia(STACKED_LAYOUT).matches : window.innerWidth < 640);
      const panel = hud.hudElement;
      const searching = panel.classList && panel.classList.contains('is-searching');
      if (isMobile && searching) return; // the search sheet covers the globe; keep its framing
      fitLegend();
      const controls = hud.projToggle;
      const controlsBottom = controls ? (controls.offsetTop || 0) + (controls.offsetHeight || 0) : 0;
      const extra = typeof hud.getBottomInset === 'function' ? hud.getBottomInset() : 0; // [eclipse-overlay]
      // On a phone the legend line sits under the caption and takes room too.
      const legend = hud.legendElement;
      const legendHeight = legend && legend.offsetHeight ? legend.offsetHeight + 12 : 0;
      globe.setViewportInsets(isMobile ? {
        top: controlsBottom + 4,
        bottom: (panel.offsetHeight || 0) + 20 + extra + legendHeight
      } : {
        left: (panel.offsetLeft || 0) + (panel.offsetWidth || 0) + 24,
        top: Math.max(0, controlsBottom - 24),
        bottom: extra
      });
    }

    // [eclipse-overlay] The switch can be pressed before the eclipse data has
    // arrived, and the card then opens without its time slider. When the data
    // comes in, the open card is drawn again with the slider, and the sweep
    // that could not start at the press starts now.
    refreshEclipseCard = () => {
      if (pendingEclipseOpen) {
        const open = pendingEclipseOpen;
        pendingEclipseOpen = null; // opening changes the overlay, which calls back here
        if (!open()) pendingEclipseOpen = open;
      }
      if (!eclipseEvent || !eclipseOverlay || hud.eclipseRange) return;
      if (typeof hud.isEclipseCardVisible !== 'function' || !hud.isEclipseCardVisible()) return;
      if (!eclipseOverlay.isLoaded() || !eclipseOverlay.hasShadow()) return;
      hud.showEclipseCard();
      const range = eclipseOverlay.getTimeRange();
      if (range && hud.getEclipseVisible() && !reducedMotion()) {
        eclipseOverlay.setTime(range.start);
        hud.setEclipseTime(range.start);
        startEclipsePlay();
      }
    };

    const panelObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => updateViewportInsets()) : null;
    if (panelObserver) panelObserver.observe(hud.hudElement);

    // Canvas labels use the web fonts; redraw once they have loaded.
    if (doc && doc.fonts && typeof doc.fonts.load === 'function') {
      Promise.all([
        doc.fonts.load('23px "Instrument Serif"'),
        doc.fonts.load('500 12.5px "Plus Jakarta Sans"')
      ]).then(() => (typeof globe.refreshFonts === 'function' ? globe.refreshFonts() : globe.render())).catch(() => {});
    }

    // 6. Perform initial route computation and animation
    updateRoute(initialOrigin, initialDest, false);

    // [eclipse-overlay] ?eclipse=1 opens on the event, once its data is in.
    if (eclipseOverlay && eclipseOverlay.isVisible() && eclipseEvent) {
      const open = () => {
        if (eclipseSwitchUsed) return true; // switched off (or off and on again) while the data was on its way
        if (!eclipseOverlay.isLoaded()) return false;
        stageEclipse(true, false);
        hud.showEclipseCard();
        return true;
      };
      if (!open()) pendingEclipseOpen = open;
    }

    // 7. Window resize handler
    const onResize = () => {
      const targetRatio = 0.50;
      if (globe && typeof globe.setVerticalCenterRatio === 'function') {
        globe.setVerticalCenterRatio(targetRatio, false);
      }
      if (globe && typeof globe.resize === 'function') {
        globe.resize();
        updateViewportInsets();
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', onResize);
    }

    // 8. Dismiss loading splash screen
    if (loadingSplash) {
      loadingSplash.classList.add('hidden');
      setTimeout(() => {
        loadingSplash.style.display = 'none';
      }, 500);
    }

    return {
      directory,
      globe,
      hud,
      getOrigin: () => currentOrigin,
      getDest: () => currentDest,
      getGeodesic: () => currentGeodesic,
      updateRoute,
      recenter: () => globe.recenter(),
      setProjection: (type) => hud.setProjection(type),
      getProjection: () => globe.getProjectionType(),
      eclipse: eclipseOverlay, // [eclipse-overlay]
      setEclipseVisible: (v) => hud.setEclipseVisible(v), // [eclipse-overlay]
      resize: (w, h) => globe.resize(w, h),
      destroy: () => {
        if (typeof window !== 'undefined') {
          window.removeEventListener('resize', onResize);
        }
        if (panelObserver) panelObserver.disconnect();
        if (eclipseOverlay) stopEclipsePlay(); // [eclipse-overlay]
        globe.destroy();
        hud.destroy();
      }
    };
  } catch (err) {
    if (loadingSplash) {
      const splashText = loadingSplash.querySelector('.splash-text');
      if (splashText) splashText.textContent = `Initialization Error: ${err.message}`;
    }
    throw err;
  }
}

// Auto-bootstrap when loaded in browser window
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const isTest = typeof process !== 'undefined' && process.env?.NODE_ENV === 'test';
  if (!isTest) {
    window.addEventListener('DOMContentLoaded', () => {
      initApp().catch((err) => {
        console.error('Failed to bootstrap Geodesic Flight visualizer:', err);
      });
    });
  }
}
