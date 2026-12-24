/**
 * Wind layer: the typical jet stream, drawn rather than stated.
 *
 * Streaks drift east in the two mid-latitude bands, each bright at its head
 * and fading along its tail. Their speed, length and opacity follow
 * getJetStreamSpeed(lat), the same latitude-only
 * climatological model that sets the flight time, so this is a picture of a
 * typical jet stream and never live wind. Streaks appear only near the route
 * and fade out while the view is being moved.
 *
 * The layer owns one canvas placed between the terrain and the map lines. The
 * globe renderer tells it how to project a point and whether the view is at
 * rest; nothing else is shared.
 */

import { getJetStreamSpeed, JET_MAX_SPEED_KMH } from './geodesic.js';

/** Streaks are born within this many degrees of the route. */
export const WIND_REACH_DEG = 22;
/** Longitude drift, in degrees per second on the ground track, at peak speed. */
export const WIND_DRIFT_DEG_PER_S = 6.5;
/** Tail length in degrees of arc: this much when calm, plus the gain at peak speed. */
export const WIND_TAIL_DEG = { calm: 2.5, gain: 6 };
/**
 * Above this many pixels per degree the streaks stop growing with the map.
 * A whole globe on a desktop is about 6 px per degree; a short route opens
 * far closer in, where a tail fixed in degrees would cross the screen.
 */
export const STREAK_FULL_SIZE_PX_PER_DEG = 7;

/** Factor applied to a streak's tail and drift at the given map scale. */
export function streakScale(pxPerDeg) {
  return pxPerDeg > STREAK_FULL_SIZE_PX_PER_DEG ? STREAK_FULL_SIZE_PX_PER_DEG / pxPerDeg : 1;
}

/** Points along one streak, tail first, so it bends with its parallel on the globe. */
const STREAK_POINTS = 5;
/** Screen area, in square pixels, that each streak gets to itself. */
export const STREAK_AREA_PX = 300;

/**
 * How many streaks to keep for a route `spanDeg` degrees long drawn at
 * `pxPerDeg`. The streaks live in a band 2 x WIND_REACH_DEG wide around the
 * route, about half of which lies in the jet stream. A small map gets few
 * streaks, so they never merge into a haze; a large one stops at `cap`.
 */
export function streakCount(spanDeg, pxPerDeg, cap) {
  const area = (spanDeg + 2 * WIND_REACH_DEG) * WIND_REACH_DEG * pxPerDeg * pxPerDeg;
  return Math.max(12, Math.min(cap, Math.round(area / STREAK_AREA_PX)));
}
const STREAK_CLEAR = 'rgba(238, 243, 246, 0)';
const STREAK_FULL = 'rgba(238, 243, 246, 1)';

/**
 * False when a projected streak should not be drawn: on the flat map one that
 * straddles the map's edge has its ends on opposite sides, and a line between
 * them would cross the whole map. Evenly spaced points along a parallel land
 * evenly spaced on screen, so one stretch far longer than another gives it away.
 * @param {Array<[number, number]>} points  screen points, in order
 */
export function streakIsWhole(points) {
  let shortest = Infinity;
  let longest = 0;
  for (let i = 1; i < points.length; i++) {
    const d = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    if (d < shortest) shortest = d;
    if (d > longest) longest = d;
  }
  return longest <= 3 * shortest + 2;
}

/** Warm for a headwind, cool for a tailwind; the plain route colour when calm. */
export const WIND_TINT = { head: [255, 154, 98], tail: [95, 180, 255], calm: [143, 123, 255] };

/**
 * Route colour for an along-track wind in km/h (negative = headwind).
 * Returned in `levels` steps so neighbouring segments can share one stroke.
 */
export function windTint(alongKmh, levels = 6) {
  const m = Math.min(1, Math.abs(alongKmh || 0) / 70);
  const step = Math.round(m * levels) / levels;
  const to = alongKmh < 0 ? WIND_TINT.head : WIND_TINT.tail;
  const c = WIND_TINT.calm.map((v, i) => Math.round(v + (to[i] - v) * step));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

/**
 * Picks a starting point for a streak near the route, or null. Density follows
 * the jet speed, so most streaks sit in the core of each band and none in the
 * tropics or at the poles. `random` is injectable for tests.
 */
export function spawnStreak(route, random = Math.random) {
  if (!Array.isArray(route) || route.length < 2) return null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const base = route[Math.floor(random() * route.length)];
    const dLat = (random() * 2 - 1) * WIND_REACH_DEG;
    const lat = base[1] + dLat;
    if (Math.abs(lat) > 80) continue;
    const cos = Math.max(0.2, Math.cos(lat * Math.PI / 180));
    const dEast = (random() * 2 - 1) * WIND_REACH_DEG; // degrees of arc east-west
    const speed = getJetStreamSpeed(lat);
    if (random() * JET_MAX_SPEED_KMH > speed) continue;
    const near = 1 - Math.hypot(dLat, dEast) / (WIND_REACH_DEG * Math.SQRT2);
    return {
      lng: base[0] + dEast / cos,
      lat,
      speed,
      near: Math.max(0, Math.min(1, near * 1.6)),
      age: 0,
      life: 2.2 + random() * 2.4
    };
  }
  return null;
}

/**
 * @param {object} config
 * @param {Document} config.document
 * @param {HTMLElement} config.container
 * @param {HTMLElement} [config.before]   insert the canvas before this node
 * @param {Function} config.getView  () => { width, height, dpr, project(lng, lat, out?) -> [x, y, weight] | null, atRest, strength }
 * @param {Function} [config.reducedMotion]  () => boolean
 * @param {number} [config.count]
 */
export function createWindLayer(config) {
  const doc = config.document;
  const canvas = doc.createElement('canvas');
  canvas.className = 'globe-wind-layer';
  Object.assign(canvas.style, { position: 'absolute', top: '0', left: '0', pointerEvents: 'none', zIndex: '0' });
  if (config.before && config.before.parentElement) config.before.parentElement.insertBefore(canvas, config.before);
  else config.container.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  const reduced = typeof config.reducedMotion === 'function' ? config.reducedMotion : () => false;

  let route = null;
  let routeSpanDeg = 0;
  let pxPerDeg = 0;
  let streaks = [];
  let alpha = 0;
  let last = 0;
  let frameId = null;
  let destroyed = false;
  let size = [0, 0, 0];
  let blank = true; // nothing is on the canvas
  // The screen points of a streak, reused by every streak.
  const slots = Array.from({ length: STREAK_POINTS }, () => [0, 0, 0]);
  const pts = new Array(STREAK_POINTS);

  function fit(view) {
    if (size[0] === view.width && size[1] === view.height && size[2] === view.dpr) return;
    size = [view.width, view.height, view.dpr];
    canvas.width = Math.round(view.width * view.dpr);
    canvas.height = Math.round(view.height * view.dpr);
    canvas.style.width = `${view.width}px`;
    canvas.style.height = `${view.height}px`;
    blank = true;
  }

  // Length of the route in degrees of arc, near enough for sizing the streak field.
  function spanOf(coords) {
    let sum = 0;
    for (let i = 1; i < coords.length; i++) {
      const dLng = ((coords[i][0] - coords[i - 1][0] + 540) % 360) - 180;
      const dLat = coords[i][1] - coords[i - 1][1];
      sum += Math.hypot(dLat, dLng * Math.cos(coords[i][1] * Math.PI / 180));
    }
    return sum;
  }

  function populate(view) {
    const cap = config.count || (view.width >= 900 ? 220 : 130);
    let count = cap;
    pxPerDeg = 0;
    if (!config.count) {
      // One degree of latitude at the middle of the route gives the scale of the map on screen.
      const mid = route[route.length >> 1];
      const a = view.project(mid[0], mid[1]);
      const b = view.project(mid[0], mid[1] + (mid[1] > 0 ? -1 : 1));
      if (a && b) {
        pxPerDeg = Math.hypot(a[0] - b[0], a[1] - b[1]);
        count = streakCount(routeSpanDeg, pxPerDeg, cap);
      }
    }
    if (streaks.length > count) streaks.length = count;
    while (streaks.length < count) {
      const s = spawnStreak(route);
      if (!s) break;
      s.age = Math.random() * s.life; // stagger so they do not pulse together
      streaks.push(s);
    }
  }

  function draw(view, dt) {
    fit(view);
    if (!ctx) return;
    ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    if (!blank) ctx.clearRect(0, 0, view.width, view.height);
    blank = true;
    if (!route || alpha < 0.01) return;
    blank = false;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = pxPerDeg && pxPerDeg < 1.5 ? 1.2 : 1.6; // finer on a map small enough that streaks are a few pixels long
    const zoom = streakScale(pxPerDeg); // close in, streaks keep their size on screen
    for (let i = 0; i < streaks.length; i++) {
      let s = streaks[i];
      s.age += dt;
      if (s.age >= s.life) {
        s = spawnStreak(route);
        if (!s) { streaks.splice(i--, 1); continue; }
        streaks[i] = s;
      }
      const k = s.speed / JET_MAX_SPEED_KMH;
      const cos = Math.max(0.2, Math.cos(s.lat * Math.PI / 180));
      s.lng += (WIND_DRIFT_DEG_PER_S * k / cos) * dt * zoom;
      const tail = (WIND_TAIL_DEG.calm + WIND_TAIL_DEG.gain * k) / cos * zoom;
      let weight = 1;
      let seen = true;
      for (let j = 0; j < STREAK_POINTS; j++) {
        const p = view.project(s.lng - tail * (1 - j / (STREAK_POINTS - 1)), s.lat, slots[j]);
        if (!p) { seen = false; break; }
        pts[j] = p;
        if (p[2] < weight) weight = p[2];
      }
      if (!seen || !streakIsWhole(pts)) continue;
      const fade = Math.sin(Math.PI * Math.min(1, s.age / s.life));
      const a = alpha * fade * s.near * (0.25 + 0.6 * k) * weight;
      if (a < 0.012) continue;
      const end = pts[0];
      const head = pts[STREAK_POINTS - 1];
      const shade = ctx.createLinearGradient(end[0], end[1], head[0], head[1]);
      shade.addColorStop(0, STREAK_CLEAR);
      shade.addColorStop(1, STREAK_FULL);
      ctx.strokeStyle = shade;
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.moveTo(end[0], end[1]);
      for (let j = 1; j < STREAK_POINTS; j++) ctx.lineTo(pts[j][0], pts[j][1]);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  function tick(now) {
    frameId = null;
    if (destroyed) return;
    const view = config.getView();
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
    last = now;
    const target = view.atRest ? view.strength : 0;
    // Out quickly when the globe is grabbed, back in gently once it rests.
    const rate = target > alpha ? 2.2 : 9;
    alpha += (target - alpha) * Math.min(1, rate * dt);
    // Faded out while the view moves: nothing to draw, and no reason to keep
    // ticking. The renderer's next frame starts the clock again (onRender).
    const resting = target === 0 && alpha < 0.01;
    if (route && !resting) populate(view);
    draw(view, dt);
    if (!resting) schedule();
  }

  function schedule() {
    if (destroyed || frameId !== null || reduced() || !route) return;
    if (typeof requestAnimationFrame !== 'function') return;
    frameId = requestAnimationFrame(tick);
  }

  /** With reduced motion the streaks are drawn once, still, with each map frame. */
  function drawStill() {
    if (destroyed || !reduced()) return;
    const view = config.getView();
    alpha = view.atRest ? view.strength : 0;
    if (route) populate(view);
    draw(view, 0);
  }

  return {
    canvas,
    setRoute(coords) {
      route = Array.isArray(coords) && coords.length > 1 ? coords : null;
      routeSpanDeg = route ? spanOf(route) : 0;
      streaks = [];
      last = 0;
      if (reduced()) drawStill();
      else schedule();
    },
    /** Called by the renderer after each of its own frames. */
    onRender() {
      if (reduced()) drawStill();
      else schedule();
    },
    getStreakCount: () => streaks.length,
    getAlpha: () => alpha,
    destroy() {
      destroyed = true;
      if (frameId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameId);
      if (canvas.parentElement) canvas.parentElement.removeChild(canvas);
    }
  };
}
