/**
 * Eclipse Overlay — Total Solar Eclipse of 2027 August 2
 *
 * Self-contained map overlay drawing the path of totality, the central line,
 * the point of greatest eclipse, and markers every 1000 km along the central
 * line giving the duration of totality and the local clock time of
 * mid-totality. The markers and their badges only appear once the view is
 * zoomed in (see dotsAt / labelsAt), so the default view shows just the band.
 * Data comes from maps/data/eclipse-2027-08-02.json (built by
 * maps/scripts/build_eclipse.py).
 *
 * The overlay is deliberately isolated so it can be removed in one sweep:
 *   1. delete this file, maps/data/eclipse-2027-08-02.json and maps/scripts/build_eclipse.py
 *   2. delete the "[eclipse-overlay]" blocks in app.js, globe.js, hud.js, style.css
 *   3. delete maps/tests/test_eclipse.js and its entry in package.json
 * `grep -rn "eclipse-overlay" maps/ package.json` lists every touch point.
 *
 * TRIAL (ADR 0008): with ECLIPSE_EVENT_TRIAL on, switching the overlay on is
 * an event rather than a static layer: the camera turns to the track, the
 * flight route dims, and the Moon's umbra sweeps along the track under a time
 * scrubber. Set ECLIPSE_EVENT_TRIAL to false (or open the page with
 * ?eclipse-event=0) to get the static track and description card back.
 */

/** The one switch for the eclipse-as-event trial. false = static track, as before. */
export const ECLIPSE_EVENT_TRIAL = true;

/** Where the camera turns for the event: the track's middle, over Libya and Egypt. */
export const ECLIPSE_VIEW = { lng: 25, lat: 28 };

/** Resolves the trial switch, letting ?eclipse-event=0|1 override the constant. */
export function eclipseEventEnabled(search = '') {
  const match = /[?&]eclipse-event=([01])\b/.exec(String(search || ''));
  return match ? match[1] === '1' : ECLIPSE_EVENT_TRIAL;
}

/** "10:06:38 UT" -> seconds after 00:00 UT (NaN if unparseable). */
export function parseUt(text) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(text || ''));
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0) : NaN;
}

/** Seconds after midnight -> "13:07" (wraps past midnight). */
export function formatClock(seconds) {
  const total = ((Math.round(seconds / 60) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * The umbra at a given UT, interpolated between the 2-minute outlines in the
 * dataset. Before the first and after the last outline (about three minutes at
 * each end, while the shadow lies along the Earth's limb) the nearest outline
 * is used, and `clamped` says so.
 *
 * @param {Array} frames  properties.frames of the "shadow" feature
 * @param {number} ut     seconds after 00:00 UT
 */
export function shadowAt(frames, ut) {
  if (!Array.isArray(frames) || !frames.length || !Number.isFinite(ut)) return null;
  const first = frames[0];
  const last = frames[frames.length - 1];
  const t = Math.max(first.ut, Math.min(last.ut, ut));
  let i = 0;
  while (i < frames.length - 2 && frames[i + 1].ut <= t) i++;
  const a = frames[i];
  const b = frames[Math.min(i + 1, frames.length - 1)];
  const f = b.ut > a.ut ? (t - a.ut) / (b.ut - a.ut) : 0;
  const mix = (p, q) => {
    let dLng = q[0] - p[0];
    if (dLng > 180) dLng -= 360;
    if (dLng < -180) dLng += 360;
    return [p[0] + dLng * f, p[1] + (q[1] - p[1]) * f];
  };
  const near = f < 0.5 ? a : b;
  return {
    ut,
    clamped: t !== ut,
    centre: mix(a.centre, b.centre),
    ring: a.ring.map((p, k) => mix(p, b.ring[k])),
    durationSeconds: a.durationSeconds + (b.durationSeconds - a.durationSeconds) * f,
    utcOffset: near.utcOffset,
    zone: near.zone,
    utc: formatClock(ut),
    localTime: formatClock(ut + near.utcOffset * 3600)
  };
}

const DEFAULT_URL = 'data/eclipse-2027-08-02.json';
const LABEL_FONT = '600 10.5px "Plus Jakarta Sans", system-ui, sans-serif';
const TITLE_FONT = '500 9.5px "Plus Jakarta Sans", system-ui, sans-serif';

export const ECLIPSE_PALETTE = {
  totalFill: 'rgba(17, 24, 39, 0.55)',
  totalStroke: 'rgba(253, 224, 71, 0.95)',
  totalGlow: 'rgba(253, 224, 71, 0.35)',
  central: 'rgba(255, 251, 235, 0.85)',
  marker: '#fde047',
  markerOutline: 'rgba(8, 12, 28, 0.9)',
  labelBg: 'rgba(7, 10, 19, 0.88)',
  labelBorder: 'rgba(253, 224, 71, 0.45)',
  labelText: '#fef3c7',
  labelMuted: 'rgba(254, 243, 199, 0.7)',
  // Event trial: the band steps back so the moving shadow reads.
  eventFill: 'rgba(9, 18, 25, 0.26)',
  eventStroke: 'rgba(253, 224, 71, 0.6)',
  umbra: 'rgba(3, 7, 12, 0.86)',
  umbraSoft: 'rgba(3, 7, 12, 0.3)',
  umbraRim: 'rgba(255, 236, 170, 0.85)'
};

/**
 * d3-geo fills the side of a spherical polygon that lies to the right of its
 * winding. A ring that encloses more than a hemisphere was therefore wound the
 * wrong way for its intended interior; flip it.
 */
export function normalizeWinding(feature, d3) {
  if (!feature || !feature.geometry || feature.geometry.type !== 'Polygon') return feature;
  if (!d3 || typeof d3.geoArea !== 'function') return feature;
  const area = d3.geoArea(feature);
  if (area > 2 * Math.PI) {
    feature.geometry.coordinates = feature.geometry.coordinates.map((ring) => ring.slice().reverse());
  }
  return feature;
}

/** "383" -> "6m 23s" */
export function formatTotality(seconds) {
  if (!Number.isFinite(seconds)) return '';
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

/**
 * Splits a GeoJSON FeatureCollection into the named layers the renderer draws.
 */
export function parseEclipseData(collection, d3) {
  if (!collection || !Array.isArray(collection.features)) {
    throw new Error('Eclipse data must be a GeoJSON FeatureCollection');
  }
  const byKind = {};
  const markers = [];
  for (const f of collection.features) {
    const kind = f && f.properties && f.properties.kind;
    if (kind === 'marker') markers.push(f);
    else if (kind) byKind[kind] = f;
  }
  if (!byKind.total) {
    throw new Error('Eclipse data must contain a "total" polygon');
  }
  markers.sort((a, b) => (a.properties.distanceKm || 0) - (b.properties.distanceKm || 0));
  return {
    name: collection.name || 'Solar eclipse',
    date: collection.properties && collection.properties.date,
    meta: collection.properties || {},
    total: normalizeWinding(byKind.total, d3),
    central: byKind.central || null,
    greatest: byKind.greatest || null,
    // Umbra outlines for the event trial; absent in older datasets.
    frames: (byKind.shadow && byKind.shadow.properties && Array.isArray(byKind.shadow.properties.frames))
      ? byKind.shadow.properties.frames : null,
    markers
  };
}

/**
 * Creates the overlay. `draw` is called by the globe renderer once per frame,
 * between the political borders and the city dots.
 *
 * @param {object} [options]
 * @param {boolean} [options.visible=true]
 * @param {object}  [options.data]   Pre-parsed GeoJSON (skips fetching)
 * @param {string}  [options.url]    Data URL (default data/eclipse-2027-08-02.json)
 * @param {Function} [options.fetch]
 * @param {object}  [options.d3]
 * @param {Function} [options.onChange]  Called after data loads or visibility flips
 */
export function createEclipseOverlay(options = {}) {
  const d3 = options.d3 || (typeof window !== 'undefined' ? window.d3 : undefined);
  const palette = { ...ECLIPSE_PALETTE, ...(options.palette || {}) };
  let visible = options.visible !== undefined ? !!options.visible : true;
  let layers = null;
  let loadError = null;
  // Event trial state: when eventMode is on and the dataset has outlines, the
  // umbra is drawn at `time` (seconds after 00:00 UT).
  let eventMode = !!options.eventMode;
  let time = NaN;
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};

  function setData(collection) {
    layers = parseEclipseData(collection, d3);
    if (!Number.isFinite(time)) {
      const g = layers.greatest && layers.greatest.properties;
      time = parseUt(g && g.utc);
    }
    onChange();
  }

  /** Totality on the ground, first to last contact of the umbra, in UT seconds. */
  function getTimeRange() {
    if (!layers) return null;
    const start = parseUt(layers.meta.totalityBegins);
    const end = parseUt(layers.meta.totalityEnds);
    return Number.isFinite(start) && Number.isFinite(end) ? { start, end } : null;
  }

  function getInstant(ut = time) {
    return layers && layers.frames ? shadowAt(layers.frames, ut) : null;
  }

  if (options.data) {
    setData(options.data);
  } else {
    const url = options.url || DEFAULT_URL;
    const fetchFn = options.fetch || (typeof fetch === 'function' ? fetch : null);
    if (fetchFn) {
      Promise.resolve()
        .then(() => fetchFn(url))
        .then((r) => {
          if (!r || !r.ok) throw new Error(`HTTP error ${r && r.status} fetching ${url}`);
          return r.json();
        })
        .then(setData)
        .catch((err) => { loadError = err; });
    }
  }

  function isCoordVisible(coord, proj) {
    if (!coord) return false;
    const rot = proj.rotate();
    const center = [-rot[0], -rot[1]];
    if (d3 && typeof d3.geoDistance === 'function' && proj.clipAngle && proj.clipAngle() !== null) {
      return d3.geoDistance(coord, center) < Math.PI / 2 - 0.02;
    }
    const pt = proj(coord);
    return !!pt && isFinite(pt[0]) && isFinite(pt[1]);
  }

  // Zoom gating, in screen pixels per degree of longitude at the view centre.
  // Below `dotsAt` only the band, the central line and the greatest-eclipse dot
  // are drawn; from `dotsAt` the 1000 km dots appear; from `labelsAt` the
  // duration / local-time badges appear. The default globe sits near 4 px/deg.
  const dotsAt = Number.isFinite(options.dotsAt) ? options.dotsAt : 7;
  const labelsAt = Number.isFinite(options.labelsAt) ? options.labelsAt : 12;

  function pixelsPerDegree(proj) {
    if (!proj || typeof proj.scale !== 'function') return Infinity; // unknown: show everything
    let center = null;
    if (typeof proj.invert === 'function' && typeof proj.translate === 'function') {
      center = proj.invert(proj.translate());
    }
    if (!center || !isFinite(center[0]) || !isFinite(center[1])) {
      if (typeof proj.rotate === 'function') {
        const rot = proj.rotate();
        center = [-rot[0], -rot[1]];
      } else {
        return proj.scale() * Math.PI / 180;
      }
    }
    const a = proj(center);
    const b = proj([center[0] + 1, center[1]]);
    if (!a || !b || !isFinite(a[0]) || !isFinite(b[0])) return proj.scale() * Math.PI / 180;
    return Math.hypot(b[0] - a[0], b[1] - a[1]);
  }

  /** 'none' | 'dots' | 'labels' for the current zoom. */
  function detailLevel(proj) {
    const ppd = pixelsPerDegree(proj);
    return ppd >= labelsAt ? 'labels' : ppd >= dotsAt ? 'dots' : 'none';
  }

  /**
   * @param {CanvasRenderingContext2D} ctx
   * @param {Function} path   d3.geoPath bound to ctx and the active projection
   * @param {object} proj     the active d3 projection
   * @param {object} [opts]   { labels: boolean } — allow the marker badges (still zoom-gated)
   */
  function draw(ctx, path, proj, opts = {}) {
    if (!visible || !layers || !ctx || typeof path !== 'function') return [];
    const staged = eventMode && !!layers.frames;
    const detail = detailLevel(proj);
    const showDots = detail !== 'none';
    const showLabels = detail === 'labels' && opts.labels !== false;

    ctx.save();
    ctx.lineJoin = 'round';

    // Path of totality: darkened band with a bright glowing edge.
    ctx.beginPath();
    path(layers.total);
    ctx.fillStyle = staged ? palette.eventFill : palette.totalFill;
    ctx.fill();
    if (!staged) {
      ctx.strokeStyle = palette.totalGlow;
      ctx.lineWidth = 4;
      ctx.stroke();
    }
    ctx.strokeStyle = staged ? palette.eventStroke : palette.totalStroke;
    ctx.lineWidth = staged ? 0.9 : 1.25;
    ctx.stroke();

    // Central line.
    if (layers.central) {
      ctx.beginPath();
      path(layers.central);
      ctx.strokeStyle = palette.central;
      ctx.lineWidth = 0.9;
      ctx.setLineDash([6, 5]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Event trial: the umbra where it is at the scrubbed time.
    if (staged) {
      const now = shadowAt(layers.frames, time);
      if (now) {
        const ring = now.ring.concat([now.ring[0]]);
        const umbra = normalizeWinding({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] } }, d3);
        ctx.beginPath();
        path(umbra);
        ctx.strokeStyle = palette.umbraSoft;
        ctx.lineWidth = 9;
        ctx.stroke();
        ctx.fillStyle = palette.umbra;
        ctx.fill();
        ctx.strokeStyle = palette.umbraRim;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }

    // Markers: greatest eclipse first (it always gets its label), then the
    // 1000 km markers nearest to it outward. Labels that would overlap an
    // already-drawn label are skipped; the dot is still drawn.
    const placed = [];
    const ordered = [];
    if (layers.greatest) ordered.push({ feature: layers.greatest, greatest: true });
    if (showDots) {
      layers.markers
        .slice()
        .sort((a, b) => Math.abs(a.properties.distanceKm) - Math.abs(b.properties.distanceKm))
        .forEach((feature) => ordered.push({ feature, greatest: false }));
    }

    for (const { feature, greatest } of ordered) {
      const coord = feature.geometry && feature.geometry.coordinates;
      if (!isCoordVisible(coord, proj)) continue;
      const pt = proj(coord);
      if (!pt || !isFinite(pt[0]) || !isFinite(pt[1])) continue;
      const [x, y] = pt;
      ctx.beginPath();
      ctx.arc(x, y, greatest ? 4.5 : 3, 0, Math.PI * 2);
      ctx.fillStyle = palette.marker;
      ctx.fill();
      ctx.lineWidth = greatest ? 1.5 : 1.2;
      ctx.strokeStyle = palette.markerOutline;
      ctx.stroke();
      if (showLabels) {
        const p = feature.properties || {};
        const text = `${formatTotality(p.durationSeconds)} · ${p.localTime || ''}`.trim();
        const rect = badgeRect(ctx, x, y, text, greatest ? 'above' : (p.distanceKm > 0 ? 'below' : 'above'));
        if (!placed.some((r) => overlaps(r, rect))) {
          rect.title = greatest ? 'Greatest eclipse' : null;
          drawBadge(ctx, rect, text, rect.title);
          placed.push(rect);
        }
      }
    }

    ctx.restore();
    // The renderer keeps city labels clear of these.
    return placed.map((r) => ({ x: r.x, y: r.title ? r.y - 14 : r.y, w: r.w, h: r.title ? r.h + 14 : r.h }));
  }

  function badgeRect(ctx, x, y, text, side) {
    ctx.font = LABEL_FONT;
    const padX = 6;
    const h = 18;
    const w = (ctx.measureText ? ctx.measureText(text).width : text.length * 6) + padX * 2;
    const bx = x - w / 2;
    const by = side === 'below' ? y + 8 : y - 8 - h;
    return { x: bx, y: by, w, h, cx: x, side };
  }

  function overlaps(a, b) {
    const pad = 3;
    return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
  }

  function drawBadge(ctx, rect, text, title) {
    const { x, y, w, h } = rect;
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.fillStyle = palette.labelBg;
    ctx.fill();
    ctx.strokeStyle = palette.labelBorder;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.font = LABEL_FONT;
    ctx.fillStyle = palette.labelText;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(text, x + w / 2, y + h / 2);
    if (title) {
      ctx.font = TITLE_FONT;
      ctx.fillStyle = palette.labelMuted;
      ctx.fillText(title, x + w / 2, y - 7);
    }
  }

  /** Short facts for the HUD description card. */
  function getSummary() {
    if (!layers) return null;
    const g = (layers.greatest && layers.greatest.properties) || {};
    return {
      name: layers.name,
      date: layers.date,
      greatest: {
        coordinates: layers.greatest ? layers.greatest.geometry.coordinates : null,
        duration: formatTotality(g.durationSeconds),
        localTime: g.localTime,
        utc: g.utc,
        zone: g.zone,
        pathWidthKm: g.pathWidthKm
      },
      totalityBegins: layers.meta.totalityBegins,
      totalityEnds: layers.meta.totalityEnds,
      markerCount: layers.markers.length
    };
  }

  return {
    draw,
    setVisible: (v) => {
      const next = !!v;
      if (next === visible) return;
      visible = next;
      onChange();
    },
    isVisible: () => visible,
    isLoaded: () => !!layers,
    detailLevel,
    getLayers: () => layers,
    getSummary,
    getError: () => loadError,
    // Event trial
    hasShadow: () => !!(layers && layers.frames),
    setEventMode: (on) => { if (!!on !== eventMode) { eventMode = !!on; onChange(); } },
    isEventMode: () => eventMode,
    getTimeRange,
    getTime: () => time,
    setTime: (ut) => { if (Number.isFinite(ut) && ut !== time) { time = ut; if (visible) onChange(); } },
    getInstant,
    setData
  };
}
