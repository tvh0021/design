/**
 * Geodesic Map - Interactive Orthographic & Robinson Globe Renderer
 *
 * Renders an orthographic Earth globe or 2D Robinson flat map onto an HTML5 Canvas
 * using D3.js (d3-geo, topojson-client) and GPU-accelerated WebGL physical ETOPO relief
 * terrain with crisp sovereign country borders.
 * Supports toggle between 3D Orthographic and 2D Robinson (centered on route midpoint),
 * mouse drag rotation/panning, pinch / wheel zoom, smooth slerp transitions,
 * glowing great-circle geodesic paths, sovereign borders, graticules, and city waypoint pins.
 */

import {
  eulerToMatrix, matrixToEuler, multiplyMatrix, transposeMatrix, applyMatrix, rotationBetween,
  angleBetweenEulers, interpolateEulers, pointerToCameraVec, dragEuler, geoToVec, vecToGeo
} from './rotation.js';
import { createWindLayer, windTint } from './wind.js';
import { prepareLines, traceGlobe, traceFlat } from './lines.js';

/**
 * Resolves D3 and TopoJSON from options, global scope, or window.
 */
function resolveDependencies(options = {}) {
  const d3 = options.d3 || (typeof window !== 'undefined' ? window.d3 : null) || globalThis.d3;
  const topojson = options.topojson || (typeof window !== 'undefined' ? window.topojson : null) || globalThis.topojson;
  return { d3, topojson };
}

/**
 * Normalizes city coordinates to [lng, lat].
 * Supports { lat, lng }, { lat, lon }, or [name, country, lat, lng] format.
 */
function getCityCoords(city) {
  if (!city) return null;
  if (typeof city.lng === 'number' && typeof city.lat === 'number') {
    return [city.lng, city.lat];
  }
  if (typeof city.lon === 'number' && typeof city.lat === 'number') {
    return [city.lon, city.lat];
  }
  if (Array.isArray(city) && city.length >= 4 && typeof city[2] === 'number' && typeof city[3] === 'number') {
    return [city[3], city[2]]; // [lng, lat]
  }
  return null;
}

/**
 * Normalizes city name.
 */
function getCityName(city) {
  if (!city) return '';
  if (typeof city.name === 'string') return city.name;
  if (Array.isArray(city) && typeof city[0] === 'string') return city[0];
  return '';
}

/**
 * Normalizes spherical midpoint coordinate to { lat, lng }.
 */
function normalizeMidpoint(mid) {
  if (!mid) return null;
  if (typeof mid.lng === 'number' && typeof mid.lat === 'number') {
    return mid;
  }
  if (typeof mid.lon === 'number' && typeof mid.lat === 'number') {
    return { lat: mid.lat, lng: mid.lon };
  }
  if (Array.isArray(mid) && mid.length >= 2) {
    return { lat: mid[1], lng: mid[0] };
  }
  return null;
}

/**
 * Picks the places to show as dots in the current view. places must be sorted
 * by descending population, so the index is the population rank. project(place,
 * index) returns screen [x, y] or null when the place is off-map. Candidates
 * inside rect are scored
 *   ln(N / (rank + 1)) - centerBias * (r / R) + (stickyBonus if previously shown)
 * where r is the pixel distance from center and R the half-diagonal of rect, so
 * a sparse region still gets dots near its middle. Candidates are then taken in
 * score order, skipping any that crowd a kept dot or a point in exclude (route
 * pins), until limit dots are kept. With centerBias 0 and no previous dots the
 * score is monotonic in rank, i.e. plain top-N by population.
 *
 * The neighborhood option sets what "crowding" means. Every mode keeps a hard
 * floor of minSpacing px between dots; prominence below is ln(N / (rank + 1)) /
 * ln(N), 1 for the top city and 0 for the last.
 *   'fixed'  only the minSpacing floor.
 *   'radius' a kept dot excludes candidates within minSpacing + reach *
 *            prominence px, so a megacity clears a wider ring than a town.
 *   'soft'   before ranking, each candidate loses softWeight * (1 - d /
 *            softRadius) per higher-scored candidate (or route pin) within
 *            softRadius px, so a satellite town is outscored by free-standing
 *            cities but still shows when nothing else is in view.
 * When labelRect is given, a candidate is also skipped unless one of the rects
 * from labelRect(cand) (preferred first) is free of kept dots, kept labels and
 * excludeRects; the chosen rect is stored on the dot as labelRect so the caller
 * draws the label where it was reserved. Every kept dot then has a label.
 *
 * @returns {Array<{place: object, index: number, x: number, y: number, score: number, labelRect?: object}>}
 */
export function selectPlaceDots(places, project, rect, {
  limit = 15, minSpacing = 16, exclude = [], center = null, centerBias = 0, previous = [], stickyBonus = 0.3,
  neighborhood = 'fixed', reach = 0, softRadius = 0, softWeight = 0, labelRect = null, excludeRects = [],
  maxCandidates = Infinity
} = {}) {
  const dots = [];
  if (!Array.isArray(places) || typeof project !== 'function' || !rect || limit <= 0) return dots;
  const cx = center ? center[0] : (rect.x0 + rect.x1) / 2;
  const cy = center ? center[1] : (rect.y0 + rect.y1) / 2;
  // Inscribed radius, not the half-diagonal: the globe disc never reaches the
  // corners, so the half-diagonal would cap in-frame penalties near half of
  // centerBias and let rim megacities outscore everything near the center.
  const halfDiag = Math.min(rect.x1 - rect.x0, rect.y1 - rect.y0) / 2 || 1;
  const prev = new Set();
  for (const d of previous || []) prev.add(d.place);
  const n = places.length;
  const logN = Math.log(Math.max(2, n));
  const cands = [];
  // maxCandidates looks only at the most populous places (a cheaper pass for
  // frames drawn while the view moves); scores still use the full count n.
  const scan = Math.min(n, maxCandidates);
  for (let i = 0; i < scan; i++) {
    const pt = project(places[i], i);
    if (!pt) continue;
    const x = pt[0];
    const y = pt[1];
    if (!(x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1)) continue;
    const prominence = Math.log(n / (i + 1)) / logN;
    let score = Math.log(n / (i + 1));
    if (centerBias) score -= centerBias * (Math.hypot(x - cx, y - cy) / halfDiag);
    if (prev.has(places[i])) score += stickyBonus;
    cands.push({ place: places[i], index: i, x, y, score, prominence });
  }
  cands.sort((a, b) => b.score - a.score || a.index - b.index);

  if (neighborhood === 'soft' && softRadius > 0 && softWeight > 0) {
    // Only the strongest candidates can suppress others in practice, so the
    // top pool are the penalizers; every candidate is penalized, otherwise a
    // weak satellite outside the pool would leapfrog its penalized neighbors.
    // The pool is bucketed on a softRadius grid so this stays linear in C.
    const pool = Math.min(cands.length, Math.max(300, limit * 15));
    const rSq = softRadius * softRadius;
    const falloff = (dx, dy) => {
      const dSq = dx * dx + dy * dy;
      return dSq < rSq ? softWeight * (1 - Math.sqrt(dSq) / softRadius) : 0;
    };
    const cells = new Map();
    const cellKey = (x, y) => `${Math.floor(x / softRadius)},${Math.floor(y / softRadius)}`;
    for (let j = 0; j < pool; j++) {
      const k = cellKey(cands[j].x, cands[j].y);
      const cell = cells.get(k);
      if (cell) cell.push(j); else cells.set(k, [j]);
    }
    const penalties = new Float64Array(cands.length);
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i];
      let penalty = 0;
      // Route pins outrank every candidate.
      for (let j = 0; j < exclude.length; j++) penalty += falloff(exclude[j][0] - c.x, exclude[j][1] - c.y);
      const cx0 = Math.floor(c.x / softRadius);
      const cy0 = Math.floor(c.y / softRadius);
      for (let gx = cx0 - 1; gx <= cx0 + 1; gx++) {
        for (let gy = cy0 - 1; gy <= cy0 + 1; gy++) {
          const cell = cells.get(`${gx},${gy}`);
          if (!cell) continue;
          for (const j of cell) {
            if (j < i) penalty += falloff(cands[j].x - c.x, cands[j].y - c.y);
          }
        }
      }
      penalties[i] = penalty;
    }
    for (let i = 0; i < cands.length; i++) cands[i].score -= penalties[i];
    cands.sort((a, b) => b.score - a.score || a.index - b.index);
  }

  const minSq = minSpacing * minSpacing;
  const keptRects = excludeRects.slice();
  const dotPad = 7;
  const dotRect = (x, y) => ({ x0: x - dotPad, y0: y - dotPad, x1: x + dotPad, y1: y + dotPad });
  const overlaps = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
  for (let c = 0; c < cands.length && dots.length < limit; c++) {
    const cand = cands[c];
    const { x, y } = cand;
    let crowded = false;
    for (let j = 0; j < exclude.length && !crowded; j++) {
      const dx = exclude[j][0] - x;
      const dy = exclude[j][1] - y;
      // Route pins clear the full ring in 'radius' mode, like a top-ranked dot.
      const r = neighborhood === 'radius' && reach > 0 ? minSpacing + reach : minSpacing;
      crowded = dx * dx + dy * dy < r * r;
    }
    for (let j = 0; j < dots.length && !crowded; j++) {
      const dx = dots[j].x - x;
      const dy = dots[j].y - y;
      const dSq = dx * dx + dy * dy;
      if (neighborhood === 'radius' && reach > 0) {
        const r = minSpacing + reach * dots[j].prominence;
        crowded = dSq < r * r;
      } else {
        crowded = dSq < minSq;
      }
    }
    if (crowded) continue;
    if (typeof labelRect === 'function') {
      const own = dotRect(x, y);
      if (keptRects.some((r) => overlaps(own, r))) continue;
      const rects = labelRect(cand) || [];
      const free = rects.find((r) => !keptRects.some((k) => overlaps(r, k))
        && !dots.some((d) => overlaps(r, dotRect(d.x, d.y))));
      if (!free) continue;
      cand.labelRect = free;
      keptRects.push(free);
    }
    dots.push(cand);
  }
  return dots;
}

/**
 * City labels shown at once. ADR 0007 set the desktop count to 8 (ADR 0004 had
 * 15); change it here and nowhere else.
 */
export const PLACE_LABELS_DESKTOP = 8;
export const PLACE_LABELS_PHONE = 6;
/** City labels stop this many degrees from the view centre (was about 78). */
export const LABEL_CUTOFF_DEG = 65;
/** Coastlines, borders and graticule fade out over this many degrees at the limb. */
export const LIMB_FADE_DEG = 15;
/** A short route is zoomed until its chord spans this share of the free viewport. */
export const SHORT_ROUTE_SPAN = 0.22;
/** While the globe moves, cities are reselected once in this many frames. */
export const RESELECT_EVERY = 6;
/** ...and only the most populous MOVING_CANDIDATES cities are considered. */
export const MOVING_CANDIDATES = 1500;

const EARTH_RADIUS_KM = 6371.0088;

/**
 * Globe radius in px that frames a route. Long routes get the whole-globe
 * default (0.46 of the shorter free side); short ones are zoomed until the
 * chord between the two cities spans SHORT_ROUTE_SPAN of that side, capped at
 * maxScale, so nearby cities do not collapse into one dot.
 */
export function orthographicFitScale(distanceKm, availW, availH, maxScale = Infinity) {
  const side = Math.max(1, Math.min(availW, availH));
  const base = side * 0.46;
  if (!(distanceKm > 0)) return base;
  const theta = Math.min(Math.PI, distanceKm / EARTH_RADIUS_KM);
  const chord = 2 * Math.sin(theta / 2);
  return Math.max(base, Math.min(maxScale, side * SHORT_ROUTE_SPAN / chord));
}

/** Milliseconds for a camera turn of angleDeg that also zooms by scaleRatio. */
export function turnDuration(angleDeg, scaleRatio = 1) {
  const zoom = Math.abs(Math.log2(scaleRatio > 0 ? scaleRatio : 1));
  return Math.round(Math.max(260, Math.min(1500, 260 + 6.5 * Math.abs(angleDeg) + 240 * zoom)));
}

/**
 * Determines whether a given [lng, lat] coordinate is visible.
 * In orthographic mode, checks if it lies on the visible front hemisphere (angular distance <= 90°).
 * In Robinson mode, checks if it lies within latitude [-90, 90] and projected viewport bounds.
 */
function isCoordVisible(coord, proj, type = 'orthographic', vpWidth = 800, vpHeight = 600) {
  if (!coord || !proj) return false;
  if (type === 'robinson') {
    if (Math.abs(coord[1]) > 90) return false;
    const pt = proj(coord);
    if (!pt || !isFinite(pt[0]) || !isFinite(pt[1])) return false;
    return pt[0] >= -80 && pt[0] <= vpWidth + 80 && pt[1] >= -80 && pt[1] <= vpHeight + 80;
  }

  const rot = proj.rotate();
  const centerLng = rot[0] === 0 ? 0 : -rot[0];
  const centerLat = rot[1] === 0 ? 0 : -rot[1];

  const toRad = Math.PI / 180;
  const phi0 = centerLat * toRad;
  const lam0 = centerLng * toRad;
  const phi = coord[1] * toRad;
  const lam = coord[0] * toRad;

  const cosDist =
    Math.sin(phi0) * Math.sin(phi) +
    Math.cos(phi0) * Math.cos(phi) * Math.cos(lam - lam0);

  return cosDist >= -1e-9;
}

/**
 * Interpolates two 3D points on a unit sphere using SLERP.
 */
function slerp3D(v0, v1, t) {
  let dot = v0[0] * v1[0] + v0[1] * v1[1] + v0[2] * v1[2];
  dot = Math.max(-1, Math.min(1, dot));

  if (dot > 0.9995) {
    const res = [
      v0[0] + t * (v1[0] - v0[0]),
      v0[1] + t * (v1[1] - v0[1]),
      v0[2] + t * (v1[2] - v0[2])
    ];
    const n = Math.hypot(res[0], res[1], res[2]) || 1;
    return [res[0] / n, res[1] / n, res[2] / n];
  }

  const theta0 = Math.acos(dot);
  const theta = theta0 * t;
  const sinTheta = Math.sin(theta);
  const sinTheta0 = Math.sin(theta0);

  const s0 = Math.cos(theta) - (dot * sinTheta) / sinTheta0;
  const s1 = sinTheta / sinTheta0;

  return [
    s0 * v0[0] + s1 * v1[0],
    s0 * v0[1] + s1 * v1[1],
    s0 * v0[2] + s1 * v1[2]
  ];
}

/**
 * Converts geographic [lng, lat] in degrees to 3D Cartesian coordinates on unit sphere.
 */
function geoToCartesian(lng, lat) {
  const toRad = Math.PI / 180;
  const phi = lat * toRad;
  const lam = lng * toRad;
  return [
    Math.cos(phi) * Math.cos(lam),
    Math.cos(phi) * Math.sin(lam),
    Math.sin(phi)
  ];
}

/**
 * Converts 3D Cartesian coordinates to [lng, lat] in degrees.
 */
function cartesianToGeo(v) {
  const toDeg = 180 / Math.PI;
  const lat = Math.asin(Math.max(-1, Math.min(1, v[2]))) * toDeg;
  const lng = Math.atan2(v[1], v[0]) * toDeg;
  return [lng, lat];
}

/**
 * Robinson LUT values are 16-bit integers split over two 8-bit texture
 * channels. The sampler returns each byte as byte/255, so the shader must
 * rebuild (hi * 256 + lo) / 65535 as r * 65280/65535 + g * 255/65535.
 */
export const LUT16_HI_SCALE = 65280 / 65535;
export const LUT16_LO_SCALE = 255 / 65535;
const LUT16_HI_GLSL = LUT16_HI_SCALE.toFixed(10);
const LUT16_LO_GLSL = LUT16_LO_SCALE.toFixed(10);

/** Encodes a 0..1 value as [hi, lo] bytes. */
export function encodeLut16(v01) {
  const q = Math.max(0, Math.min(65535, Math.round(v01 * 65535)));
  return [Math.floor(q / 256), q % 256];
}

/** Decodes sampler-normalized channels exactly as the Robinson shader does. */
export function decodeLut16(hiNorm, loNorm) {
  return hiNorm * Number(LUT16_HI_GLSL) + loNorm * Number(LUT16_LO_GLSL);
}

const ROBINSON_FS_BODY = `
    varying vec2 v_uv;

    uniform sampler2D u_texture;
    uniform sampler2D u_lut;
    uniform vec2 u_resolution;
    uniform vec2 u_origin;     // screen position (device px) of (center lng, lat 0)
    uniform float u_scale;     // projection scale in device px
    uniform float u_centerLng; // radians
    uniform float u_yMax;      // projected |y| at the poles for scale 1
    uniform float u_xMax;      // projected x at lng 180, lat 0 for scale 1
    uniform float u_lutSize;
    uniform float u_loaded;

    #define PI 3.141592653589793

    vec2 decodeLut(float i) {
      vec4 t = texture2D(u_lut, vec2((i + 0.5) / u_lutSize, 0.5));
      // Each value is a 16-bit integer split hi/lo over two 8-bit channels.
      float lat = (t.r * ${LUT16_HI_GLSL} + t.g * ${LUT16_LO_GLSL}) * 2.0 - 1.0; // normalized lat / 90
      float hw = t.b * ${LUT16_HI_GLSL} + t.a * ${LUT16_LO_GLSL};                // half width / xMax
      return vec2(lat, hw);
    }

    void main() {
      if (u_loaded < 0.5) discard;
      vec2 screenCoord = vec2(v_uv.x * u_resolution.x, (1.0 - v_uv.y) * u_resolution.y);
      float rx = (screenCoord.x - u_origin.x) / u_scale;
      float ry = (u_origin.y - screenCoord.y) / u_scale;

      float ny = ry / u_yMax;               // -1 (south pole) .. 1 (north pole)
      float edgeY = (u_yMax - abs(ry)) * u_scale;
      if (edgeY < -1.0) discard;
      float f = clamp(ny * 0.5 + 0.5, 0.0, 1.0) * (u_lutSize - 1.0);
      float i0 = floor(f);
      vec2 a = decodeLut(i0);
      vec2 b = decodeLut(min(i0 + 1.0, u_lutSize - 1.0));
      vec2 lh = mix(a, b, f - i0);
      float phi = lh.x * PI * 0.5;
      float hw = lh.y * u_xMax;

      float edgeX = (hw - abs(rx)) * u_scale;
      if (edgeX < -1.0) discard;
      float lambda = clamp(rx / hw, -1.0, 1.0) * PI + u_centerLng;

      // No fract(): lambda is continuous across the map, and the texture
      // repeats in u. Wrapping here would put a one-pixel jump at 180 degrees
      // where the GPU picks its smallest mipmap, drawing a dashed seam.
      float texU = lambda / (2.0 * PI) + 0.5;
      float texV = clamp(0.5 - phi / PI, 0.001, 0.999);
      vec3 color = texture2D(u_texture, vec2(texU, texV)).rgb * 0.92;

      float alpha = clamp(min(edgeX, edgeY) + 0.5, 0.0, 1.0) * 0.9;
      gl_FragColor = vec4(color * alpha, alpha); // premultiplied
    }
  `;

/** Returns the Robinson fragment shader source (for tests). */
export function getRobinsonFragmentSource() {
  return ROBINSON_FS_BODY;
}

/** Pixels uploaded per frame while a large terrain texture is brought in. */
const TEXTURE_STRIP_PIXELS = 16384 * 128;

/**
 * True when the view is close enough for the 16k terrain to add detail: the 8k
 * texture has 8192 / 2 pi texels per radian, and the switch comes at 70% of
 * that, in device pixels per radian at the centre, so it is in before it shows.
 */
export function needsUltra(pxPerRadian) {
  return pxPerRadian > 0.7 * 8192 / (2 * Math.PI);
}

/**
 * WebGL Physical Terrain Layer
 * Raymarches NOAA ETOPO1 relief on a true sphere beneath vector borders.
 */
function initWebGLTerrain(container, parentCanvas, width, height, dpr, textureUrl, onLoaded, robinsonLut, hiResUrl, ultraUrl, robinsonRow) {
  if (typeof document === 'undefined') return null;

  const glCanvas = document.createElement('canvas');
  glCanvas.className = 'globe-webgl-terrain';
  glCanvas.style.position = 'absolute';
  glCanvas.style.top = '0';
  glCanvas.style.left = '0';
  glCanvas.style.width = `${width}px`;
  glCanvas.style.height = `${height}px`;
  glCanvas.style.pointerEvents = 'none';
  glCanvas.style.zIndex = '0';

  if (parentCanvas && parentCanvas.parentElement) {
    parentCanvas.parentElement.insertBefore(glCanvas, parentCanvas);
  } else if (container) {
    container.appendChild(glCanvas);
  }

  // Every shader here writes colour already multiplied by alpha. iOS Safari
  // composites the canvas that way even when asked for premultipliedAlpha:
  // false, which turned the faint atmosphere into a solid blue ring.
  const gl = glCanvas.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: true });
  if (!gl) {
    if (glCanvas.parentElement) glCanvas.parentElement.removeChild(glCanvas);
    return null;
  }

  const vsSource = `
    attribute vec2 a_position;
    varying vec2 v_uv;
    void main() {
      v_uv = a_position * 0.5 + 0.5;
      gl_Position = vec4(a_position, 0.0, 1.0);
    }
  `;

  const precisionHeader = `
    #ifdef GL_FRAGMENT_PRECISION_HIGH
    precision highp float;
    #else
    precision mediump float;
    #endif
  `;

  const fsSource = precisionHeader + `
    varying vec2 v_uv;

    uniform sampler2D u_texture;
    uniform vec2 u_resolution;
    uniform vec2 u_center;
    uniform float u_radius;
    uniform mat3 u_geoFromCamera; // camera frame (toward viewer, right, up) -> geographic
    uniform float u_loaded;
    uniform float u_atmosphere;   // 0..1 strength of the atmosphere rim

    #define PI 3.141592653589793

    const vec3 LIGHT = vec3(0.3, 0.5, 0.8);
    const vec3 AIR = vec3(0.42, 0.66, 1.0);

    void main() {
      if (u_loaded < 0.5) {
        discard;
      }
      vec2 screenCoord = vec2(v_uv.x * u_resolution.x, (1.0 - v_uv.y) * u_resolution.y);
      vec2 p = (screenCoord - u_center) / u_radius;
      p.y = -p.y; // screen up
      float r2 = dot(p, p);
      vec3 lightDir = normalize(LIGHT);

      if (r2 > 1.0) {
        // Thin atmosphere outside the limb, brighter toward the light.
        float h = (sqrt(r2) - 1.0) * u_radius;      // device px above the limb
        float thick = max(5.0, u_radius * 0.022);
        if (h > thick * 4.0 || u_atmosphere <= 0.0) discard;
        float lit = clamp(dot(normalize(p), normalize(lightDir.xy)) * 0.5 + 0.5, 0.0, 1.0);
        float a = exp(-h / thick) * (0.10 + 0.50 * lit * lit) * u_atmosphere;
        gl_FragColor = vec4(AIR * a, a); // premultiplied
        return;
      }

      float z = sqrt(1.0 - r2);
      vec3 sphereNorm = vec3(p.x, p.y, z);
      vec3 geo = u_geoFromCamera * vec3(z, p.x, p.y);

      float phi = asin(clamp(geo.z, -1.0, 1.0));
      float lambda = atan(geo.y, geo.x);

      // atan() jumps by 2*pi at the antimeridian. Sampling across that jump
      // makes the GPU pick its smallest mipmap for the pixels on it, which drew
      // a dashed seam down the Pacific. uB is the same longitude with its jump
      // moved to the prime meridian. Each is sampled where it is smooth and the
      // two are cross-faded around 90 degrees east and west, where both are.
      float uA = lambda / (2.0 * PI) + 0.5;
      float uB = fract(uA + 0.5) - 0.5;
      float texV = clamp(0.5 - phi / PI, 0.001, 0.999);
      float nearSeam = smoothstep(0.4, 0.6, abs(lambda) / PI);
      vec4 texColor = mix(
        texture2D(u_texture, vec2(uA, texV)),
        texture2D(u_texture, vec2(uB, texV)),
        nearSeam);

      float diff = clamp(dot(sphereNorm, lightDir), 0.0, 1.0) * 0.45 + 0.55;

      // Air seen edge-on: a faint blue haze just inside the limb, lit side only.
      float lit = clamp(dot(sphereNorm, lightDir) * 0.5 + 0.5, 0.0, 1.0);
      float haze = pow(1.0 - z, 4.0) * (0.10 + 0.32 * lit) * u_atmosphere;

      // The last pixel and a half blends into the atmosphere just outside.
      float edge = smoothstep(1.0, 1.0 - 1.5 / u_radius, sqrt(r2));
      float rimLit = clamp(dot(normalize(p + 1e-6), normalize(lightDir.xy)) * 0.5 + 0.5, 0.0, 1.0);
      float rimA = (0.10 + 0.50 * rimLit * rimLit) * u_atmosphere;
      vec3 color = mix(texColor.rgb * diff, AIR, haze);
      gl_FragColor = mix(vec4(AIR * rimA, rimA), vec4(color * 0.88, 0.88), edge); // premultiplied
    }
  `;

  // Robinson (pseudo-cylindrical) inverse mapping. Robinson has no closed-form
  // inverse, so a lookup table built from d3's own projection (see
  // buildRobinsonLut) maps normalized projected y -> (latitude, half-width at
  // that latitude). The flat map is then just a texture lookup per pixel.
  const fsRobinsonSource = precisionHeader + ROBINSON_FS_BODY;

  function createShader(type, src) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  function createProgram(fsSrc) {
    const vs = createShader(gl.VERTEX_SHADER, vsSource);
    const fs = createShader(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
    return prog;
  }

  const program = createProgram(fsSource);
  if (!program) return null;
  const robinsonProgram = robinsonLut ? createProgram(fsRobinsonSource) : null;

  gl.useProgram(program);

  const quad = new Float32Array([
    -1, -1,
     1, -1,
    -1,  1,
    -1,  1,
     1, -1,
     1,  1
  ]);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);

  const posLoc = gl.getAttribLocation(program, 'a_position');
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

  const uRes = gl.getUniformLocation(program, 'u_resolution');
  const uCenter = gl.getUniformLocation(program, 'u_center');
  const uRadius = gl.getUniformLocation(program, 'u_radius');
  const uGeoFromCamera = gl.getUniformLocation(program, 'u_geoFromCamera');
  const uAtmosphere = gl.getUniformLocation(program, 'u_atmosphere');
  const uLoaded = gl.getUniformLocation(program, 'u_loaded');

  let rob = null;
  let lutTexture = null;
  if (robinsonProgram) {
    const u = (name) => gl.getUniformLocation(robinsonProgram, name);
    rob = {
      posLoc: gl.getAttribLocation(robinsonProgram, 'a_position'),
      uTexture: u('u_texture'), uLut: u('u_lut'), uRes: u('u_resolution'), uOrigin: u('u_origin'),
      uScale: u('u_scale'), uCenterLng: u('u_centerLng'), uYMax: u('u_yMax'), uXMax: u('u_xMax'),
      uLutSize: u('u_lutSize'), uLoaded: u('u_loaded')
    };
    lutTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, lutTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, robinsonLut.size, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, robinsonLut.data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.activeTexture(gl.TEXTURE0);
  }

  // Unrolling mesh (globe <-> flat map). The two per-pixel shaders above have
  // no shared inverse to blend, so for the second or so of the transition the
  // terrain is drawn on a latitude / longitude mesh whose vertices move from
  // their place on the sphere to their place on the Robinson map. The far
  // side of the globe is hidden by the depth buffer: while the surface still
  // folds back on itself, the folded part lies behind the part facing us.
  let mesh = null;
  if (rob && typeof robinsonRow === 'function') {
    const meshVs = `
      attribute vec4 a_vert;          // lng from the central meridian (rad), lat (rad), Robinson half-width, Robinson y
      uniform mat3 u_cameraFromGeo;   // geographic -> camera (toward viewer, right, up)
      uniform float u_centerLng;      // rad
      uniform float u_unroll;         // 0 sphere .. 1 flat
      uniform vec2 u_resolution;      // CSS px
      uniform vec3 u_ortho;           // centre x, centre y, radius (CSS px)
      uniform vec3 u_flat;            // origin x, origin y, scale (CSS px)
      varying vec2 v_tex;
      varying vec3 v_cam;
      #define PI 3.141592653589793
      void main() {
        float lam = a_vert.x + u_centerLng;
        float phi = a_vert.y;
        vec3 geo = vec3(cos(phi) * cos(lam), cos(phi) * sin(lam), sin(phi));
        vec3 cam = u_cameraFromGeo * geo;
        vec2 onSphere = vec2(u_ortho.x + u_ortho.z * cam.y, u_ortho.y - u_ortho.z * cam.z);
        vec2 onMap = vec2(u_flat.x + u_flat.z * a_vert.z * a_vert.x / PI, u_flat.y - u_flat.z * a_vert.w);
        vec2 p = mix(onSphere, onMap, u_unroll);
        float depth = (1.0 - u_unroll) * cam.x;
        gl_Position = vec4(p.x / u_resolution.x * 2.0 - 1.0, 1.0 - p.y / u_resolution.y * 2.0, -depth * 0.9, 1.0);
        v_tex = vec2(lam / (2.0 * PI) + 0.5, 0.5 - phi / PI);
        v_cam = cam;
      }
    `;
    const meshFs = precisionHeader + `
      uniform sampler2D u_texture;
      uniform float u_unroll;
      varying vec2 v_tex;
      varying vec3 v_cam;
      void main() {
        vec3 n = normalize(v_cam);
        float diff = clamp(dot(vec3(n.y, n.z, n.x), normalize(vec3(0.3, 0.5, 0.8))), 0.0, 1.0) * 0.45 + 0.55;
        vec3 color = texture2D(u_texture, vec2(v_tex.x, clamp(v_tex.y, 0.001, 0.999))).rgb;
        float alpha = mix(0.88, 0.9, u_unroll);
        gl_FragColor = vec4(color * mix(diff, 0.92, u_unroll) * alpha, alpha); // premultiplied
      }
    `;
    const vs = createShader(gl.VERTEX_SHADER, meshVs);
    const fs = createShader(gl.FRAGMENT_SHADER, meshFs);
    const prog = vs && fs ? gl.createProgram() : null;
    if (prog) {
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
    }
    if (prog && gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const nx = 180;
      const ny = 90;
      const verts = new Float32Array((nx + 1) * (ny + 1) * 4);
      let v = 0;
      for (let j = 0; j <= ny; j++) {
        const latDeg = -90 + (180 * j) / ny;
        const [hw, yr] = robinsonRow(latDeg);
        for (let i = 0; i <= nx; i++) {
          verts[v++] = (-180 + (360 * i) / nx) * Math.PI / 180;
          verts[v++] = latDeg * Math.PI / 180;
          verts[v++] = hw;
          verts[v++] = yr;
        }
      }
      const index = new Uint16Array(nx * ny * 6);
      let k = 0;
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const a = j * (nx + 1) + i;
          const b = a + nx + 1;
          index[k++] = a; index[k++] = a + 1; index[k++] = b;
          index[k++] = b; index[k++] = a + 1; index[k++] = b + 1;
        }
      }
      const vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
      const ibo = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW);
      const u = (name) => gl.getUniformLocation(prog, name);
      mesh = {
        prog, vbo, ibo, count: index.length,
        aVert: gl.getAttribLocation(prog, 'a_vert'),
        uCameraFromGeo: u('u_cameraFromGeo'), uCenterLng: u('u_centerLng'), uUnroll: u('u_unroll'),
        uRes: u('u_resolution'), uOrtho: u('u_ortho'), uFlat: u('u_flat'), uTexture: u('u_texture')
      };
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    }
  }

  let texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([13, 20, 36, 255]));

  let isLoaded = false;
  let hiResActive = false;
  let ultraActive = false;
  let destroyed = false;
  // What the canvas shows now; an identical request is not drawn again.
  let shown = '';

  // Filtering for the bound texture, once its top level is complete.
  function finishTexture(texW, texH) {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Mipmaps keep a high-resolution texture free of shimmer when the globe is
    // zoomed out and many texels collapse into one screen pixel. WebGL1 requires
    // power-of-two dimensions for mipmapping, so fall back to plain LINEAR otherwise.
    const isPot = (n) => n > 0 && (n & (n - 1)) === 0;
    if (isPot(texW) && isPot(texH)) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      // Anisotropic filtering on the 16k texture is pathological on ANGLE's
      // Metal backend (one frame took tens of seconds on an M1 Max; the same
      // texture with plain trilinear mipmaps drew at full speed), so it is
      // only enabled up to 8k.
      const aniso = gl.getExtension('EXT_texture_filter_anisotropic')
        || gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic');
      if (aniso && texW <= 8192) {
        const maxAniso = gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1;
        gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(4, maxAniso));
      }
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  // Uploads an image into a new texture and swaps it in when it is complete.
  // A large image goes up a strip per frame, because one 16k upload holds the
  // main thread for over half a second. The texture in use stays until then,
  // so running out of memory only means the upgrade does not happen.
  function uploadTexture(img, onDone) {
    const texW = img.width;
    const texH = img.height;
    const next = gl.createTexture();
    const bindNext = () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, next);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    };
    const finish = (ok) => {
      if (img.close) img.close();
      if (!ok || destroyed) {
        gl.deleteTexture(next);
        if (!destroyed) onDone(false);
        return;
      }
      bindNext();
      finishTexture(texW, texH);
      gl.deleteTexture(texture);
      texture = next;
      shown = '';
      onDone(true);
    };
    // Drain stale errors so the check below reflects this upload. Bounded: a
    // lost context reports CONTEXT_LOST_WEBGL forever.
    for (let n = 0; n < 8 && gl.getError() !== gl.NO_ERROR; n++) { /* drain */ }
    bindNext();
    const inStrips = texW > 4096 && !!img.close && typeof requestAnimationFrame === 'function';
    if (!inStrips) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      finish(gl.getError() !== gl.OUT_OF_MEMORY);
      return;
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, texW, texH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    if (gl.getError() === gl.OUT_OF_MEMORY) { finish(false); return; }
    const rows = Math.max(1, Math.floor(TEXTURE_STRIP_PIXELS / texW));
    const strip = (y) => {
      if (destroyed) { finish(false); return; }
      if (y >= texH) { finish(true); return; }
      createImageBitmap(img, 0, y, texW, Math.min(rows, texH - y)).then((part) => {
        requestAnimationFrame(() => {
          if (!destroyed) {
            bindNext();
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, gl.RGBA, gl.UNSIGNED_BYTE, part);
          }
          part.close();
          strip(y + rows);
        });
      }, () => finish(false));
    };
    strip(0);
  }

  // Decodes away from the main thread. An ImageBitmap keeps its pixels, where
  // an <img> is decoded a second time, on the main thread, when it is uploaded.
  function loadImage(url, onReady, onFail, inWorker = false) {
    const viaElement = () => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const ready = typeof img.decode === 'function' ? img.decode().catch(() => {}) : Promise.resolve();
        ready.then(() => onReady(img));
      };
      img.onerror = () => { if (onFail) onFail(); };
      img.src = url;
    };
    if (typeof createImageBitmap !== 'function' || typeof fetch !== 'function') { viaElement(); return; }
    const viaBitmap = () => {
      fetch(url)
        .then((r) => { if (!r.ok) throw new Error(`HTTP error ${r.status}`); return r.blob(); })
        .then((blob) => createImageBitmap(blob))
        .then(onReady, viaElement);
    };
    if (!inWorker || typeof Worker !== 'function') { viaBitmap(); return; }
    let worker = null;
    try {
      worker = new Worker(new URL('./image-worker.js', import.meta.url));
    } catch (e) {
      viaBitmap();
      return;
    }
    worker.onmessage = (e) => {
      worker.terminate();
      if (e.data && e.data.image) onReady(e.data.image); else viaBitmap();
    };
    worker.onerror = () => { worker.terminate(); viaBitmap(); };
    worker.postMessage(new URL(url, document.baseURI).href);
  }

  // The high-res texture is a progressive upgrade: only fetched once the base
  // texture is showing, and only on GPUs that can hold it. Devices that report
  // low memory (Chrome's navigator.deviceMemory) keep the base texture.
  function canUseHiRes() {
    if (!hiResUrl) return false;
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 0;
    if (maxTex < 8192) return false;
    const mem = typeof navigator !== 'undefined' ? navigator.deviceMemory : undefined;
    if (typeof mem === 'number' && mem < 4) return false;
    return true;
  }

  // The 16k ultra-res texture is a progressive upgrade: only fetched once the 8k
  // texture is uploaded, and only on desktop GPUs with ample VRAM. A 16384x8192 RGBA
  // texture with mipmaps consumes ~680 MB of GPU memory, so gates are strict:
  // - MAX_TEXTURE_SIZE must be at least 16384
  // - navigator.deviceMemory must be undefined or >= 8
  // - Must not be a touch device (window.matchMedia('(hover: none)').matches is false)
  function canUseUltra() {
    if (!ultraUrl) return false;
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 0;
    if (maxTex < 16384) return false;
    const mem = typeof navigator !== 'undefined' ? navigator.deviceMemory : undefined;
    if (typeof mem === 'number' && mem < 8) return false;
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      if (window.matchMedia('(hover: none)').matches) return false;
    }
    return true;
  }

  const loaded = () => { if (typeof onLoaded === 'function') onLoaded(); };
  loadImage(textureUrl, (img) => uploadTexture(img, (ok) => {
    if (!ok) return;
    isLoaded = true;
    loaded();
    if (!canUseHiRes()) return;
    loadImage(hiResUrl, (hi) => uploadTexture(hi, (hiOk) => {
      if (!hiOk) return;
      hiResActive = true;
      loaded(); // draws, and so asks for the 16k tier if the view is close enough
    }), null, true);
  }), () => {
    isLoaded = false;
  });

  // Fetches the 16k texture the first time the view is close enough to show it.
  let ultraAsked = false;
  function wantDetail(pxPerRadian) {
    if (ultraAsked || !hiResActive || !needsUltra(pxPerRadian) || !canUseUltra()) return;
    ultraAsked = true;
    loadImage(ultraUrl, (ultra) => uploadTexture(ultra, (ok) => {
      if (!ok) return;
      ultraActive = true;
      loaded();
    }), null, true);
  }

  function resize(newW, newH, newDpr) {
    glCanvas.width = Math.round(newW * newDpr);
    glCanvas.height = Math.round(newH * newDpr);
    glCanvas.style.width = `${newW}px`;
    glCanvas.style.height = `${newH}px`;
    shown = '';
    gl.viewport(0, 0, glCanvas.width, glCanvas.height);
  }

  resize(width, height, dpr);

  function render(w, h, currentDpr, cx, cy, r, rot, atmosphere = 1) {
    if (!isLoaded) return;
    wantDetail(r * currentDpr);
    const view = `globe ${w} ${h} ${currentDpr} ${cx} ${cy} ${r} ${rot} ${atmosphere}`;
    if (view === shown) return;
    shown = view;
    gl.viewport(0, 0, glCanvas.width, glCanvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform2f(uRes, w * currentDpr, h * currentDpr);
    gl.uniform2f(uCenter, cx * currentDpr, cy * currentDpr);
    gl.uniform1f(uRadius, r * currentDpr);
    gl.uniform1f(uLoaded, isLoaded ? 1.0 : 0.0);

    // Row-major M (geographic -> camera) read as column-major is its transpose,
    // which is the camera -> geographic matrix the shader wants.
    gl.uniformMatrix3fv(uGeoFromCamera, false, new Float32Array(eulerToMatrix(rot)));
    gl.uniform1f(uAtmosphere, atmosphere);

    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  /**
   * Flat Robinson terrain. originX/originY: screen px of (centerLng, 0);
   * scale: projection scale in CSS px; centerLng in degrees.
   */
  function renderRobinson(w, h, currentDpr, originX, originY, scale, centerLngDeg) {
    if (!isLoaded || !rob) return false;
    wantDetail(scale * currentDpr);
    const view = `map ${w} ${h} ${currentDpr} ${originX} ${originY} ${scale} ${centerLngDeg}`;
    if (view === shown) return true;
    shown = view;
    gl.viewport(0, 0, glCanvas.width, glCanvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(robinsonProgram);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(rob.posLoc);
    gl.vertexAttribPointer(rob.posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, lutTexture);
    gl.uniform1i(rob.uTexture, 0);
    gl.uniform1i(rob.uLut, 1);
    gl.uniform2f(rob.uRes, w * currentDpr, h * currentDpr);
    gl.uniform2f(rob.uOrigin, originX * currentDpr, originY * currentDpr);
    gl.uniform1f(rob.uScale, scale * currentDpr);
    gl.uniform1f(rob.uCenterLng, centerLngDeg * Math.PI / 180);
    gl.uniform1f(rob.uYMax, robinsonLut.yMax);
    gl.uniform1f(rob.uXMax, robinsonLut.xMax);
    gl.uniform1f(rob.uLutSize, robinsonLut.size);
    gl.uniform1f(rob.uLoaded, 1.0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.activeTexture(gl.TEXTURE0);
    return true;
  }

  /**
   * One frame of the unrolling mesh. unroll 0 is the sphere seen by a camera
   * with Euler angles `rot` (radius r at cx, cy); unroll 1 is the Robinson map
   * with (centerLng, 0) at originX / originY and the given scale. All CSS px.
   */
  function renderMorph(w, h, unroll, cx, cy, r, rot, originX, originY, scale, centerLngDeg) {
    if (!isLoaded || !mesh) return false;
    shown = '';
    gl.viewport(0, 0, glCanvas.width, glCanvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);

    gl.useProgram(mesh.prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vbo);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.ibo);
    gl.enableVertexAttribArray(mesh.aVert);
    gl.vertexAttribPointer(mesh.aVert, 4, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(mesh.uTexture, 0);
    // GLSL matrices are column-major: the transpose of row-major M is M itself there.
    gl.uniformMatrix3fv(mesh.uCameraFromGeo, false, new Float32Array(transposeMatrix(eulerToMatrix(rot))));
    gl.uniform1f(mesh.uCenterLng, centerLngDeg * Math.PI / 180);
    gl.uniform1f(mesh.uUnroll, unroll);
    gl.uniform2f(mesh.uRes, w, h);
    gl.uniform3f(mesh.uOrtho, cx, cy, r);
    gl.uniform3f(mesh.uFlat, originX, originY, scale);
    gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);

    gl.disable(gl.DEPTH_TEST);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    return true;
  }

  function destroy() {
    destroyed = true;
    if (glCanvas.parentElement) {
      glCanvas.parentElement.removeChild(glCanvas);
    }
  }

  return {
    glCanvas,
    resize,
    render,
    renderRobinson,
    renderMorph,
    // Forces the next render to draw, for a caller about to copy the canvas.
    invalidate: () => { shown = ''; },
    hasMorph: () => !!mesh,
    hasRobinson: () => !!rob,
    destroy,
    isLoaded: () => isLoaded,
    isHiRes: () => hiResActive,
    isUltra: () => ultraActive,
    canUseUltra
  };
}

/**
 * Builds the Robinson inverse lookup table from d3's projection so the WebGL
 * overlay lines up exactly with the vector layers drawn by d3.geoPath.
 * Entry i covers normalized projected y from -1 (south pole) to +1 (north pole)
 * and stores latitude/90 and the half-width (x at lng 180) relative to xMax,
 * each as a 16-bit value split over two bytes.
 */
function buildRobinsonLut(d3, size = 512) {
  if (!d3 || typeof d3.geoRobinson !== 'function') return null;
  const unit = d3.geoRobinson().scale(1).translate([0, 0]).rotate([0, 0, 0]).center([0, 0]);
  if (typeof unit.invert !== 'function') return null;
  const xMax = unit([180, 0])[0];
  const yMax = -unit([0, 90])[1];
  if (!(xMax > 0) || !(yMax > 0)) return null;
  const data = new Uint8Array(size * 4);
  const enc16 = encodeLut16;
  for (let i = 0; i < size; i++) {
    const ny = (i / (size - 1)) * 2 - 1;
    const sy = -ny * yMax * 0.99999; // screen y (down) for this projected y
    const inv = unit.invert([0, sy]);
    const lat = inv && Number.isFinite(inv[1]) ? Math.max(-90, Math.min(90, inv[1])) : (ny < 0 ? -90 : 90);
    const hw = unit([180, lat])[0];
    const [l0, l1] = enc16(lat / 90 * 0.5 + 0.5);
    const [h0, h1] = enc16(Math.max(0, Math.min(1, hw / xMax)));
    data[i * 4] = l0; data[i * 4 + 1] = l1; data[i * 4 + 2] = h0; data[i * 4 + 3] = h1;
  }
  return { size, data, xMax, yMax };
}

// Globe <-> map transition: total time, and the share of it spent turning the
// globe upright before it opens.
export const UNROLL_MS = 1400;
export const UNROLL_TURN_SHARE = 0.36;

/**
 * Unit-scale Robinson rows: latitude in degrees -> [half-width (x at lng 180),
 * height above the equator]. Tabulated every half degree from d3's projection
 * so the unrolling mesh and the lines drawn over it agree with the final map.
 * Returns null when d3-geo-projection is not loaded.
 */
export function buildRobinsonRows(d3) {
  if (!d3 || typeof d3.geoRobinson !== 'function') return null;
  let unit;
  try {
    unit = d3.geoRobinson().scale(1).translate([0, 0]).rotate([0, 0, 0]).center([0, 0]);
  } catch (e) {
    return null;
  }
  const probe = unit([180, 0]);
  if (!probe || !(probe[0] > 1)) return null;
  const n = 360;
  const hw = new Float64Array(n + 1);
  const yr = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const lat = -90 + i / 2;
    hw[i] = unit([180, lat])[0];
    yr[i] = -unit([0, lat])[1];
  }
  return (latDeg) => {
    const f = Math.max(0, Math.min(n, (latDeg + 90) * 2));
    const i = Math.min(n - 1, Math.floor(f));
    const t = f - i;
    return [hw[i] + (hw[i + 1] - hw[i]) * t, yr[i] + (yr[i + 1] - yr[i]) * t];
  };
}

/**
 * Screen position of a point part-way through the unroll, and whether it is
 * in view. The sphere is seen north-up with centerLng on the central meridian.
 *
 *   dLng    degrees east of the central meridian, in [-180, 180]
 *   unroll  0 sphere .. 1 flat map
 *   ortho   { cx, cy, k }   globe centre and radius, px
 *   flat    { ox, oy, k }   map position of (centerLng, 0) and map scale, px
 *   row     [half-width, y] of the unit Robinson map at this latitude
 *
 * Both the sphere's and the map's y depend on latitude alone, so every
 * parallel stays a horizontal line throughout and the only way a point can be
 * hidden is by another point of its own parallel. That happens exactly where x
 * stops increasing with longitude, which is the `visible` test below.
 */
export function unrollPoint(dLng, latDeg, unroll, ortho, flat, row) {
  const phi = latDeg * Math.PI / 180;
  const lam = dLng * Math.PI / 180;
  const cosPhi = Math.cos(phi);
  const widthPerRad = flat.k * row[0] / Math.PI;
  const x = (1 - unroll) * (ortho.cx + ortho.k * cosPhi * Math.sin(lam)) + unroll * (flat.ox + widthPerRad * lam);
  const y = (1 - unroll) * (ortho.cy - ortho.k * Math.sin(phi)) + unroll * (flat.oy - flat.k * row[1]);
  const visible = (1 - unroll) * ortho.k * cosPhi * Math.cos(lam) + unroll * widthPerRad >= 0;
  return [x, y, visible];
}

/**
 * The straight line between two places on a map, and its true length on the
 * ground. `unit` is the map projection (with invert). The line is sampled in
 * projected space, each sample is taken back to the sphere, and the
 * great-circle steps between samples are summed.
 *
 * @returns {{ coordinates: Array<[number, number]>, lengthKm: number } | null}
 */
export function straightLineOnMap(unit, a, b, samples = 240) {
  if (typeof unit !== 'function' || typeof unit.invert !== 'function') return null;
  const pa = unit(a);
  const pb = unit(b);
  if (!pa || !pb || !pa.every(isFinite) || !pb.every(isFinite)) return null;
  const toRad = Math.PI / 180;
  const coordinates = [];
  let lengthKm = 0;
  let prev = null;
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const g = i === 0 ? a : i === samples ? b : unit.invert([pa[0] + (pb[0] - pa[0]) * t, pa[1] + (pb[1] - pa[1]) * t]);
    if (!g || !isFinite(g[0]) || !isFinite(g[1])) return null;
    if (prev) {
      const dPhi = (g[1] - prev[1]) * toRad;
      const dLam = (g[0] - prev[0]) * toRad;
      const h = Math.sin(dPhi / 2) ** 2 + Math.cos(prev[1] * toRad) * Math.cos(g[1] * toRad) * Math.sin(dLam / 2) ** 2;
      lengthKm += 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
    }
    coordinates.push([g[0], g[1]]);
    prev = g;
  }
  return { coordinates, lengthKm };
}

/**
 * Creates and initializes an interactive Orthographic / Robinson Earth globe renderer.
 *
 * @param {HTMLElement} containerElement
 * @param {object} worldTopology TopoJSON world topology
 * @param {object} [options]
 * @returns {object} Controller API
 */
export function createGlobeRenderer(containerElement, worldTopology, options = {}) {
  const { d3, topojson } = resolveDependencies(options);

  if (!d3 || typeof d3.geoOrthographic !== 'function') {
    throw new Error(
      'D3 (d3-geo) is required to create a map renderer. Provide it in options.d3 or load d3 globally.'
    );
  }

  // Theme palette. Ground, rule, line, ink and mist are shared with the main
  // site; the relief, the violet route and the amber / rose pins are this app's.
  const palette = {
    spaceBg: '#0d1922',
    ocean: '#122331',
    land: '#243a4c',
    landStroke: 'rgba(238, 243, 246, 0.16)',
    countryBorder: 'rgba(238, 243, 246, 0.28)',
    // Over the terrain texture a faint white line vanishes against snow/ice and
    // bright relief, so borders get a dark halo under a brighter line.
    terrainBorderHalo: 'rgba(9, 18, 25, 0.5)',
    terrainBorder: 'rgba(255, 244, 214, 0.8)',
    terrainBorderMoving: 'rgba(255, 244, 214, 0.62)',
    placeDot: '#eef3f6',
    placeDotOutline: 'rgba(9, 18, 25, 0.9)',
    terrainCoast: 'rgba(9, 18, 25, 0.35)',
    graticule: 'rgba(238, 243, 246, 0.06)',
    mapOutline: 'rgba(71, 99, 122, 0.9)',
    air: 'rgba(107, 168, 255, 0.35)',
    // Periwinkle route: reads clearly over ocean blues and vegetated land without going neon.
    geodesic: '#8f7bff',
    geodesicGlow: 'rgba(143, 123, 255, 0.35)',
    geodesicInnerGlow: 'rgba(143, 123, 255, 0.70)',
    origin: '#f59e0b',
    originAura: 'rgba(245, 158, 11, 0.35)',
    // Rose destination: emerald vanished against vegetated land.
    dest: '#fb4a5c',
    destAura: 'rgba(251, 74, 92, 0.38)',
    midpoint: '#38bdf8',
    midpointAura: 'rgba(56, 189, 248, 0.35)',
    plane: '#ffffff',
    planeOutline: 'rgba(9, 18, 25, 0.85)',
    planeAura: 'rgba(143, 123, 255, 0.28)',
    labelText: '#eef3f6',
    labelOutline: 'rgba(9, 18, 25, 0.86)',
    straightLine: 'rgba(238, 243, 246, 0.85)',
    straightLineShade: 'rgba(13, 25, 34, 0.35)',
    ...(options.palette || {})
  };

  // Dimensions
  let width = options.width || (containerElement ? containerElement.clientWidth : 800) || 800;
  let height = options.height || (containerElement ? containerElement.clientHeight : 600) || 600;

  // Mount primary HTML5 Canvas
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  let canvas = options.canvas || null;

  if (!canvas && doc) {
    canvas = doc.createElement('canvas');
  }

  if (canvas) {
    if (typeof canvas.className === 'string') {
      canvas.className = 'geodesic-globe-canvas';
    }
    if (canvas.style) {
      canvas.style.display = 'block';
      canvas.style.cursor = 'grab';
      canvas.style.position = 'relative';
      canvas.style.zIndex = '1';
    }

    if (containerElement && canvas.parentElement !== containerElement && typeof containerElement.appendChild === 'function') {
      containerElement.appendChild(canvas);
    }
  } else {
    canvas = {
      width,
      height,
      style: {},
      getContext: () => null,
      addEventListener: () => {},
      removeEventListener: () => {}
    };
  }

  const ctx = canvas.getContext ? canvas.getContext('2d') : null;

  // Extract Landmass & Sovereign Country Borders from TopoJSON (or GeoJSON)
  function extractFeatures(topology) {
    let land = null;
    let borders = null;
    if (topology && topojson && typeof topojson.feature === 'function') {
      if (topology.objects) {
        if (topology.objects.land) {
          land = topojson.feature(topology, topology.objects.land);
        }
        if (topology.objects.countries) {
          if (!land) {
            land = topojson.feature(topology, topology.objects.countries);
          }
          try {
            if (typeof topojson.mesh === 'function') {
              borders = topojson.mesh(
                topology,
                topology.objects.countries,
                (a, b) => a !== b
              );
            }
          } catch (e) {
            borders = null;
          }
        }
      } else if (topology.type === 'FeatureCollection' || topology.type === 'Feature') {
        land = topology;
      }
    }
    return { land, borders };
  }

  // Two levels of detail: the base (light, e.g. 110m) topology is always used while
  // the globe is being dragged or animated so interaction stays smooth; an optional
  // detail (e.g. simplified 50m) topology is drawn for idle frames only.
  const baseFeatures = extractFeatures(worldTopology);
  let detailFeatures = null;
  let landFeature = baseFeatures.land;
  let countryBordersFeature = baseFeatures.borders;

  // [eclipse-overlay] Pluggable overlay drawn once per frame (see src/eclipse.js).
  // Anything with a draw(ctx, path, projection, opts) method can be plugged in.
  let eclipseOverlay = options.eclipseOverlay || null;
  function setEclipseOverlay(overlay) {
    eclipseOverlay = overlay || null;
    render();
  }

  function setDetailTopology(topology) {
    const extracted = topology ? extractFeatures(topology) : { land: null, borders: null };
    detailFeatures = extracted.land || extracted.borders ? extracted : null;
    render();
  }

  function selectDetailLevel() {
    const interacting = isMoving();
    const useDetail = !!detailFeatures && !interacting;
    landFeature = useDetail ? (detailFeatures.land || baseFeatures.land) : baseFeatures.land;
    countryBordersFeature = useDetail
      ? (detailFeatures.borders || baseFeatures.borders)
      : baseFeatures.borders;
    return useDetail;
  }

  // Pre-generate graticule (parallels and meridians)
  let graticuleFeature = null;
  if (typeof d3.geoGraticule10 === 'function') {
    graticuleFeature = d3.geoGraticule10();
  } else if (typeof d3.geoGraticule === 'function') {
    graticuleFeature = d3.geoGraticule()();
  }

  // Projection setup
  let projectionType = options.projectionType || 'orthographic'; // 'orthographic' | 'robinson'
  let verticalCenterRatio = typeof options.verticalCenterRatio === 'number' ? options.verticalCenterRatio : 0.5;

  let minScale = Math.min(width, height) * 0.2;
  // Zoom cap: 5x the shorter canvas side (3.5x before the 16k terrain tier).
  // At 5x on a 900 px canvas the 16k texture (2608 texels per radian) is
  // magnified about 1.7x, softer than 1:1 but sharper than the 8k texture was
  // at the old 3.5x cap (2.4x). The Robinson cap below keeps the same ratio.
  let maxScale = Math.min(width, height) * 5;
  // options.scale pins the default radius; otherwise it follows the free viewport.
  const fixedOrthoScale = options.scale || 0;
  let currentScale = fixedOrthoScale || Math.min(width, height) * 0.42;
  const initialRot = options.initialRotation || [0, -20, 0];

  const orthoProj = d3.geoOrthographic()
    .clipAngle(90)
    .precision(0.3)
    .scale(currentScale)
    .translate([width / 2, height * verticalCenterRatio])
    .rotate(initialRot.slice());

  let viewportInsets = { left: 0, right: 0, top: 0, bottom: 0 };
  let robinsonRouteDistance = 0;
  let orthoRouteDistance = 0;
  // Whole-globe radius for the free viewport, and the radius that frames the
  // current route (larger for short routes).
  function freeViewport() {
    return [
      Math.max(1, width - viewportInsets.left - viewportInsets.right - 48),
      Math.max(1, height - viewportInsets.top - viewportInsets.bottom - 48)
    ];
  }
  function defaultOrthoScale() {
    if (fixedOrthoScale) return fixedOrthoScale;
    const [w, h] = freeViewport();
    return orthographicFitScale(0, w, h);
  }
  function routeOrthoScale() {
    if (fixedOrthoScale) return fixedOrthoScale;
    const [w, h] = freeViewport();
    return orthographicFitScale(orthoRouteDistance, w, h, maxScale);
  }
  // D3's Robinson unit sphere spans 2π horizontally and 3.18683 vertically.
  function worldRobinsonScale() {
    const availableWidth = Math.max(1, width - viewportInsets.left - viewportInsets.right - 48);
    const availableHeight = Math.max(1, height - viewportInsets.top - viewportInsets.bottom - 48);
    return Math.max(1, Math.min(availableWidth / (2 * Math.PI), availableHeight / 3.1868315878));
  }
  function defaultRobinsonScale() {
    const availableWidth = Math.max(1, width - viewportInsets.left - viewportInsets.right - 48);
    const availableHeight = Math.max(1, height - viewportInsets.top - viewportInsets.bottom - 48);
    if (robinsonRouteDistance > 0 && robinsonRouteDistance < 1500) {
      // A world overview makes nearby city pins overlap. Open short routes at
      // a regional scale, within the same zoom range as the wheel/pinch controls.
      return Math.min(Math.min(width, height) * 4,
        Math.min(availableWidth, availableHeight) * 6371.0088 / robinsonRouteDistance * 0.55);
    }
    return worldRobinsonScale();
  }
  let robinsonScale = options.robinsonScale || defaultRobinsonScale();
  let minRobinsonScale = worldRobinsonScale() * 0.4;
  let maxRobinsonScale = Math.min(width, height) * 5.75;
  let robinsonCenterLng = 0;
  let robinsonCenterLat = 0;

  // Robinson row table shared by the unrolling mesh and the lines drawn over it.
  let robinsonRow = null;
  try { robinsonRow = buildRobinsonRows(d3); } catch (e) { robinsonRow = null; }

  let robinsonProj = null;
  if (typeof d3.geoRobinson === 'function') {
    robinsonProj = d3.geoRobinson()
      .precision(0.3)
      .scale(robinsonScale)
      .translate([width / 2, height * verticalCenterRatio])
      .rotate([-robinsonCenterLng, 0, 0])
      .center([0, robinsonCenterLat]);
  }

  function getActiveProjection() {
    return projectionType === 'robinson' && robinsonProj ? robinsonProj : orthoProj;
  }

  // Initialize WebGL ETOPO terrain layer if enabled
  const terrainEnabled = options.terrain !== false;
  const terrainUrl = options.terrainTextureUrl || 'data/etopo.jpg';
  // Progressive 8k upgrade; pass terrainHiResUrl: null to disable.
  const terrainHiResUrl = options.terrainHiResUrl === undefined ? 'data/etopo-8k.jpg' : options.terrainHiResUrl;
  // Progressive 16k upgrade; pass terrainUltraUrl: null to disable.
  const terrainUltraUrl = options.terrainUltraUrl === undefined ? 'data/etopo-16k.jpg' : options.terrainUltraUrl;
  let webglTerrain = null;

  if (terrainEnabled) {
    const initDpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
    let robinsonLut = null;
    try { robinsonLut = buildRobinsonLut(d3); } catch (e) { robinsonLut = null; }
    webglTerrain = initWebGLTerrain(containerElement, canvas, width, height, initDpr, terrainUrl, () => {
      render();
    }, robinsonLut, terrainHiResUrl, terrainUltraUrl, robinsonRow);
  }

  // Interaction/animation state (read by render() to pick the detail level)
  let isDragging = false;
  let isPinching = false;
  let animFrameId = null;

  // Application state
  let currentGeodesic = null;
  let currentOrigin = null;
  let currentDest = null;
  let currentRouteGeoJson = null;
  let currentMidpoint = null;

  // Population-ranked city dots ("places"). placeVecs caches unit vectors so
  // the orthographic view can cull the far side before projecting.
  // Label budget: PLACE_LABELS_DESKTOP on desktop-sized canvases,
  // PLACE_LABELS_PHONE on phones, unless the caller fixes it.
  const placeDotLimit = options.placeDotLimit || 0;
  const placeDotBudget = () => placeDotLimit || (width >= 900 ? PLACE_LABELS_DESKTOP : PLACE_LABELS_PHONE);
  // Plain text with a soft dark outline. The two route cities are set larger,
  // in the display face.
  const labelFontPx = (kind = 'place') => (kind === 'route' ? (width >= 900 ? 23 : 19) : (width >= 900 ? 12.5 : 11.5));
  const labelFont = (kind = 'place') => (kind === 'route'
    ? `400 ${labelFontPx(kind)}px "Instrument Serif", "Iowan Old Style", Georgia, serif`
    : `500 ${labelFontPx(kind)}px "Plus Jakarta Sans", "Avenir Next", "Segoe UI", system-ui, sans-serif`);
  const placeDotSpacing = options.placeDotSpacing || 22;
  let placeList = [];
  let placeVecs = null;
  // null = zoom-dependent default, see centerBiasFor().
  const placeDotCenterBias = options.placeDotCenterBias ?? null;
  // How dots keep their distance from each other, see selectPlaceDots().
  const placeNeighborhood = options.placeNeighborhood || 'soft';
  const placeDotReach = options.placeDotReach ?? 110;
  const placeSoftRadius = options.placeSoftRadius ?? 160;
  const placeSoftWeight = options.placeSoftWeight ?? 4;
  // Every dot shows its name (as many as fit without overlapping); hovering or
  // tapping a dot adds its country. placeLabels: false restores hover-only.
  const placeLabels = options.placeLabels ?? options.touchLabels ?? true;
  const placeLabelCount = options.placeLabelCount ?? options.placeTouchLabelCount ?? Infinity;
  const placeTapRadius = 24;
  let placeDots = [];
  let hoveredPlace = null;
  let placeFrame = 0;
  // The last choice of cities for a resting view, reused while nothing changes.
  let settledDots = { key: '', dots: null };
  let placesVersion = 0; // new city list, or new label widths
  // 0..1 opacity of city dots and labels (faded back in after a view change).
  let labelAlpha = 1;
  // 0..1 opacity of the route line and plane; an overlay may dim them.
  let routeEmphasis = 1;
  // 0..1 opacity of graticule, borders and overlays (faded around a view change).
  let detailAlpha = 1;
  let routeRuns = null;
  let windLayer = null;
  // Running globe <-> map transition, see the unrolling section below.
  let morph = null;
  let fadeFrameId = null;
  let straightLine = null;

  // Gesture state (see the interactivity section below).
  let drag = null;
  let settleTimer = null;
  let zoomSettling = false;

  const prefersReducedMotion = () => {
    if (typeof options.reducedMotion === 'boolean') return options.reducedMotion;
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  };
  const isMoving = () => isDragging || isPinching || animFrameId !== null || zoomSettling || morph !== null;

  function orthographicTranslation() {
    const { left, right, top, bottom } = viewportInsets;
    return [(width + left - right) / 2, (height + top - bottom) * verticalCenterRatio];
  }

  function robinsonTranslation() {
    const { left, right, top, bottom } = viewportInsets;
    return [(width + left - right) / 2, (height + top - bottom) / 2];
  }

  // How far the globe is zoomed relative to the scale that fits the route. A
  // window resize arrives as two calls, the new size and then the new insets.
  // Between them the fitted scale is measured against stale insets and can be
  // clamped, so the ratio intended by the first call is kept for the second
  // as long as nothing else has changed the scale in between.
  let keptOrthoRatio = null;
  function orthoZoomRatio() {
    const scale = orthoProj.scale();
    if (keptOrthoRatio && Math.abs(keptOrthoRatio.scale - scale) < 1e-6) return keptOrthoRatio.ratio;
    return scale / routeOrthoScale();
  }
  function refitOrtho(ratio, clamp) {
    const scale = clamp(routeOrthoScale() * ratio);
    orthoProj.scale(scale);
    keptOrthoRatio = { ratio, scale };
  }

  function setViewportInsets(insets = {}) {
    const zoomRatio = robinsonScale / defaultRobinsonScale();
    const orthoRatio = orthoZoomRatio();
    viewportInsets = {
      left: Math.max(0, insets.left || 0), right: Math.max(0, insets.right || 0),
      top: Math.max(0, insets.top || 0), bottom: Math.max(0, insets.bottom || 0)
    };
    robinsonScale = defaultRobinsonScale() * zoomRatio;
    minRobinsonScale = worldRobinsonScale() * 0.4;
    if (robinsonProj) robinsonProj.scale(robinsonScale).translate(robinsonTranslation());
    orthoProj.translate(orthographicTranslation());
    if (!fixedOrthoScale) refitOrtho(orthoRatio, (v) => Math.max(minScale, Math.min(maxScale, v)));
    render();
  }

  // A polar fallback path includes both endpoints and the North Pole. Center
  // its smallest enclosing hemisphere, rather than hiding a southern endpoint.
  function orthographicRouteCenter() {
    if (!currentGeodesic?.isAntipodal || !currentOrigin || !currentDest) return currentMidpoint;
    const origin = getCityCoords(currentOrigin), dest = getCityCoords(currentDest);
    if (!origin || !dest) return currentMidpoint;
    const a = geoToCartesian(...origin), b = geoToCartesian(...dest), pole = [0, 0, 1];
    const u = a.map((v, i) => v - b[i]);
    const v = a.map((value, i) => value - pole[i]);
    let normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const length = Math.hypot(...normal);
    if (length < 1e-10) return currentMidpoint;
    normal = normal.map(value => value / length);
    const dot = normal.reduce((sum, value, i) => sum + value * a[i], 0);
    if (Math.abs(dot) < 1e-10) return currentMidpoint;
    if (dot < 0) normal = normal.map(value => -value);
    const [lng, lat] = cartesianToGeo(normal);
    return { lng, lat };
  }

  // Configure high-DPI scaling
  function updateCanvasDimensions() {
    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    if (ctx && typeof ctx.setTransform === 'function') {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.scale(dpr, dpr);
    }

    orthoProj.translate(orthographicTranslation());
    if (robinsonProj) {
      robinsonProj.translate(robinsonTranslation());
    }

    if (webglTerrain) {
      webglTerrain.resize(width, height, dpr);
    }
  }

  updateCanvasDimensions();

  // Rendering routines

  // Asks for a redraw in the next frame. Any redraw before then serves it, so
  // an overlay animating while the camera moves does not double the work.
  let pendingRender = null;
  function requestRender() {
    if (typeof requestAnimationFrame === 'undefined') { render(); return; }
    if (pendingRender === null) {
      pendingRender = requestAnim(() => { pendingRender = null; render(); });
    }
  }

  // The lines prepared for direct drawing (see lines.js), one entry per feature.
  const preparedLines = new Map();
  function linesOf(feature) {
    let lines = preparedLines.get(feature);
    if (!lines) {
      const unit = typeof d3.geoRobinson === 'function' && robinsonRow
        ? d3.geoRobinson().scale(1).translate([0, 0]).rotate([0, 0, 0]).center([0, 0]) : null;
      lines = prepareLines(feature, unit ? (lat) => [unit([180, lat])[0], -unit([0, lat])[1]] : null);
      preparedLines.set(feature, lines);
    }
    return lines;
  }

  // Picture of the resting map without labels, route or overlay. Taken when
  // the same view is drawn a second time (hovering, the eclipse sweep), and
  // copied back for as long as the view stays put.
  let baseKey = '';
  let baseCanvas = null;
  let baseReady = false;
  function keepBase() {
    if (baseReady || !doc || typeof ctx.drawImage !== 'function') return;
    if (!baseCanvas) baseCanvas = doc.createElement('canvas');
    const bctx = baseCanvas && baseCanvas !== canvas && baseCanvas.getContext ? baseCanvas.getContext('2d') : null;
    if (!bctx) return;
    baseCanvas.width = canvas.width; // also clears it
    baseCanvas.height = canvas.height;
    bctx.drawImage(canvas, 0, 0);
    baseReady = true;
  }

  function render() {
    if (!ctx) return;
    if (pendingRender !== null) {
      cancelAnim(pendingRender);
      pendingRender = null;
    }
    if (morph && morph.unroll > 0) {
      renderUnrolling(morph.unroll);
      return;
    }
    const useDetail = selectDetailLevel();
    const moving = isMoving();
    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
    const activeProj = getActiveProjection();
    const path = d3.geoPath(activeProj, ctx);

    const isRobinson = projectionType === 'robinson';
    const [cx, cy] = activeProj.translate();
    const r = activeProj.scale();
    const rot = activeProj.rotate();

    // Render WebGL terrain: raymarched sphere (orthographic) or flat inverse-mapped map (Robinson)
    let hasTerrain = false;
    if (webglTerrain && webglTerrain.isLoaded()) {
      if (isRobinson) {
        const origin = robinsonProj([robinsonCenterLng, 0]);
        if (origin && Number.isFinite(origin[0]) && Number.isFinite(origin[1])) {
          hasTerrain = webglTerrain.renderRobinson(width, height, dpr, origin[0], origin[1], r, robinsonCenterLng);
        }
      } else {
        webglTerrain.render(width, height, dpr, cx, cy, r, rot, morph ? detailAlpha : 1);
        hasTerrain = true;
      }
    }

    ctx.clearRect(0, 0, width, height);

    const viewKey = moving ? '' : [projectionType, cx, cy, r, rot, robinsonCenterLat, width, height, dpr].join();
    const key = viewKey && [viewKey, useDetail, hasTerrain, detailAlpha].join();
    if (key && key === baseKey && baseReady) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(baseCanvas, 0, 0);
      ctx.restore();
    } else {
      drawBase(path, hasTerrain, moving, isRobinson, cx, cy, r, rot);
      if (key && key === baseKey) keepBase();
      else baseReady = false;
      baseKey = key;
    }

    // 5a. [eclipse-overlay] Optional overlay, under the city dots and route.
    // draw() may return the rects of the labels it drew; city labels keep clear of them.
    let overlayRects = [];
    if (eclipseOverlay && typeof eclipseOverlay.draw === 'function') {
      ctx.save();
      ctx.globalAlpha = detailAlpha;
      const drawn = eclipseOverlay.draw(ctx, path, activeProj, { labels: !(isDragging || isPinching || morph), moving });
      ctx.restore();
      if (Array.isArray(drawn)) {
        overlayRects = drawn.map((b) => ({ x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h }));
      }
    }

    // 5a'. The straight line on the flat map reserves room for its label.
    const pins = routePins(activeProj);
    const straight = isRobinson ? placeStraightLine(activeProj, pins) : null;
    if (straight && straight.rect) overlayRects.push(straight.rect);

    // 5b. Population-ranked city dots for the current view. Choosing them is
    // the most expensive step of a frame, so while the view moves the chosen
    // cities are only re-projected and the choice is refreshed every few frames.
    placeFrame = moving ? placeFrame + 1 : 0;
    if (moving && placeDots.length && placeFrame % RESELECT_EVERY !== 0) {
      placeDots = reprojectPlaceDots(activeProj);
    } else {
      const dotsKey = viewKey && [viewKey, placesVersion, JSON.stringify([viewportInsets, pins, overlayRects])].join();
      if (!dotsKey || dotsKey !== settledDots.key || placeDots !== settledDots.dots) {
        // A city already shown has an edge over its rivals, so the choice is
        // final only once it repeats itself.
        const before = placeDots;
        placeDots = computePlaceDots(activeProj, pins, overlayRects);
        const repeats = placeDots.length === before.length && placeDots.every((d, i) => d.place === before[i].place);
        settledDots = { key: repeats ? dotsKey : '', dots: placeDots };
      }
    }
    if (hoveredPlace && !placeDots.some((d) => d.place === hoveredPlace)) hoveredPlace = null;
    ctx.save();
    ctx.globalAlpha = labelAlpha;
    drawPlaceDots();
    ctx.restore();

    // 6. Straight line on the flat map, for comparison with the geodesic
    if (straight) drawStraightLine(straight);

    // 7. Geodesic flight path
    drawRoute(path);

    // 8. Aircraft marker at the spherical midpoint, nose pointing along the route
    if (currentMidpoint) {
      const midCoord = [currentMidpoint.lng, currentMidpoint.lat];
      if (isCoordVisible(midCoord, activeProj, projectionType, width, height)) {
        const pt = activeProj(midCoord);
        if (pt && isFinite(pt[0]) && isFinite(pt[1])) {
          const heading = routeHeadingAt(0.5, activeProj);
          ctx.save();
          ctx.globalAlpha = routeEmphasis;
          if (heading === null) {
            drawMidpointMarker(pt[0], pt[1]);
          } else {
            drawPlaneMarker(pt[0], pt[1], heading);
          }
          ctx.restore();
        }
      }
    }

    // 9. City pins and labels (origin and destination)
    const taken = overlayRects.slice();
    for (const pin of pins) {
      drawCityPin(pin.x, pin.y, pin.color, pin.aura);
      if (pin.rect) {
        ctx.save();
        ctx.globalAlpha = Math.max(labelAlpha, 0);
        drawLabelAt(pin.rect, pin.name, 'route');
        ctx.restore();
        taken.push(pin.rect);
      }
    }

    // 10. City dot name labels, plus the country for the hovered / tapped dot
    const hoveredDot = hoveredPlace && placeDots.find((d) => d.place === hoveredPlace);
    for (const d of placeDots) d.labeled = false;
    ctx.save();
    ctx.globalAlpha = labelAlpha;
    if (placeLabels) {
      // placeDots is in score order, so the first fits are the most relevant.
      let shown = 0;
      for (const d of placeDots) {
        if (shown >= placeLabelCount) break;
        if (d === hoveredDot) continue;
        // Dots carry the rect reserved for their label at selection time.
        const rect = d.labelRect
          || placeLabelRects(d).find((c) => !taken.some((t) => rectsOverlap(t, c))
            && !placeDots.some((o) => o !== d && pointInRect(o.x, o.y, c, 5)));
        if (!rect) continue;
        drawLabelAt(rect, d.place.name);
        taken.push(rect);
        d.labeled = true;
        shown++;
      }
    }
    if (hoveredDot) {
      const text = hoveredDot.place.country
        ? `${hoveredDot.place.name}, ${hoveredDot.place.country}` : hoveredDot.place.name;
      const align = hoveredDot.labelRect && hoveredDot.labelRect.x1 <= hoveredDot.x ? 'left' : dotAlign(hoveredDot);
      drawLabelAt(labelRect(hoveredDot.x, hoveredDot.y, text, align, 8), text);
      hoveredDot.labeled = true;
    }
    ctx.restore();
    if (windLayer) windLayer.onRender();
  }

  // Everything under the overlay, dots and route: outline, graticule, coast, borders.
  function drawBase(path, hasTerrain, moving, isRobinson, cx, cy, r, rot) {
    // Over terrain these are strokes only, so the prepared lines will do.
    const origin = isRobinson && hasTerrain ? robinsonProj([robinsonCenterLng, 0]) : null;
    const trace = (feature) => {
      if (!hasTerrain) path(feature);
      else if (!isRobinson) traceGlobe(ctx, linesOf(feature), rot, cx, cy, r, width, height);
      else if (robinsonRow) traceFlat(ctx, linesOf(feature), robinsonCenterLng, origin[0], origin[1], r, width, height);
      else path(feature);
    };

    // 1. World outline (map) or plain ocean disc (globe without terrain)
    if (!hasTerrain || isRobinson) {
      ctx.save();
      ctx.beginPath();
      path({ type: 'Sphere' });
      if (!hasTerrain) {
        ctx.fillStyle = palette.ocean;
        ctx.fill();
      }
      if (isRobinson) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = palette.mapOutline;
        ctx.stroke();
      }
      ctx.restore();
    }

    // 2. Graticule lines
    if (graticuleFeature) {
      ctx.save();
      ctx.globalAlpha = detailAlpha;
      ctx.beginPath();
      trace(graticuleFeature);
      ctx.strokeStyle = palette.graticule;
      ctx.lineWidth = isRobinson ? 0.5 : 0.65;
      ctx.stroke();
      ctx.restore();
    }

    // 3. Landmass polygons & coastlines
    if (landFeature) {
      ctx.save();
      ctx.beginPath();
      // At rest on the flat map d3 draws the coast, which also runs along the
      // map's edge where land meets it.
      if (isRobinson && !moving && detailAlpha >= 1) path(landFeature); else trace(landFeature);
      if (!hasTerrain) {
        ctx.fillStyle = palette.land;
        ctx.fill();
      }
      ctx.strokeStyle = hasTerrain ? palette.terrainCoast : palette.landStroke;
      ctx.lineWidth = 0.85;
      ctx.stroke();
      ctx.restore();
    }

    // 4. Sovereign country borders. While the view moves they are one light
    // stroke; the dark halo under them is added once it rests.
    if (countryBordersFeature) {
      ctx.save();
      ctx.globalAlpha = detailAlpha;
      ctx.beginPath();
      trace(countryBordersFeature);
      ctx.lineJoin = 'round';
      if (hasTerrain) {
        if (!moving) {
          ctx.strokeStyle = palette.terrainBorderHalo;
          ctx.lineWidth = 2.2;
          ctx.stroke();
        }
        ctx.strokeStyle = moving ? palette.terrainBorderMoving : palette.terrainBorder;
        ctx.lineWidth = 0.8;
        ctx.stroke();
      } else {
        ctx.strokeStyle = palette.countryBorder;
        ctx.lineWidth = 0.75;
        ctx.stroke();
      }
      ctx.restore();
    }

    // 4a. Quiet limb: lines fade to nothing over the outer LIMB_FADE_DEG of the
    // globe, where foreshortening packs them into a tangle. Without terrain
    // the ocean disc lives on this canvas too, so a thin air ring is drawn instead.
    if (!isRobinson && r > 0 && typeof ctx.createRadialGradient === 'function') {
      ctx.save();
      if (hasTerrain) {
        const inner = r * Math.sin((90 - LIMB_FADE_DEG) * Math.PI / 180);
        const fade = ctx.createRadialGradient(cx, cy, inner, cx, cy, r);
        fade.addColorStop(0, 'rgba(0, 0, 0, 0)');
        fade.addColorStop(1, 'rgba(0, 0, 0, 1)');
        ctx.globalCompositeOperation = 'destination-out';
        ctx.beginPath();
        ctx.arc(cx, cy, r + 2, 0, Math.PI * 2);
        ctx.fillStyle = fade;
        ctx.fill();
      } else {
        const air = ctx.createRadialGradient(cx, cy, r, cx, cy, r * 1.035);
        air.addColorStop(0, palette.air);
        air.addColorStop(1, 'rgba(107, 168, 255, 0)');
        ctx.beginPath();
        ctx.arc(cx, cy, r * 1.035, 0, Math.PI * 2);
        ctx.arc(cx, cy, r, 0, Math.PI * 2, true);
        ctx.fillStyle = air;
        ctx.fill();
      }
      ctx.restore();
    }
  }

  // Route line: a violet glow under a core that is shaded by the typical jet
  // stream along the track (warm into the wind, cool with it) when the
  // geodesic carries alongTrackWindKmh. Neighbouring segments of one shade
  // share a stroke, so a route is a handful of paths, not a hundred.
  function drawRoute(path) {
    if (!currentRouteGeoJson) return;
    ctx.save();
    ctx.globalAlpha = routeEmphasis;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    path(currentRouteGeoJson);
    ctx.strokeStyle = palette.geodesicGlow;
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.strokeStyle = palette.geodesicInnerGlow;
    ctx.lineWidth = 3.5;
    ctx.stroke();
    ctx.lineWidth = 2.5;
    if (!routeRuns) {
      ctx.strokeStyle = palette.geodesic;
      ctx.stroke();
    } else {
      ctx.lineCap = 'butt';
      for (const run of routeRuns) {
        ctx.beginPath();
        path(run.line);
        ctx.strokeStyle = run.color;
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // Splits the route into runs of equal wind shade.
  function buildRouteRuns() {
    routeRuns = null;
    const coords = currentRouteGeoJson && currentRouteGeoJson.coordinates;
    const wind = currentGeodesic && currentGeodesic.alongTrackWindKmh;
    if (options.windTint === false || !coords || !Array.isArray(wind) || wind.length !== coords.length - 1) return;
    if (!wind.some((w) => Math.abs(w) >= 6)) return;
    const runs = [];
    for (let i = 0; i < wind.length; i++) {
      const color = windTint(wind[i]);
      const lastRun = runs[runs.length - 1];
      if (lastRun && lastRun.color === color) lastRun.line.coordinates.push(coords[i + 1]);
      else runs.push({ color, line: { type: 'LineString', coordinates: [coords[i], coords[i + 1]] } });
    }
    routeRuns = runs;
  }

  // ---- Straight line on the flat map ----
  // The geodesic looks bent on the map, so the map also shows what a ruler
  // would draw: the straight line between the two cities, with how much
  // farther that path really is. The line is only straight for the map's
  // current central meridian, so it is worked out again when that changes.
  function updateStraightLine() {
    straightLine = null;
  }

  function currentStraightLine() {
    if (options.straightLine === false || !robinsonProj || typeof d3.geoRobinson !== 'function') return null;
    const a = currentOrigin && getCityCoords(currentOrigin);
    const b = currentDest && getCityCoords(currentDest);
    if (!a || !b || !currentGeodesic || !(currentGeodesic.distanceKm > 0)) return null;
    if (straightLine && straightLine.centerLng === robinsonCenterLng) return straightLine;
    let line = null;
    try {
      const unit = d3.geoRobinson();
      // A d3 stand-in may hand back one shared projection; never reconfigure the live one.
      if (unit !== robinsonProj) {
        line = straightLineOnMap(unit.scale(1).translate([0, 0]).rotate([-robinsonCenterLng, 0, 0]), a, b);
      }
    } catch (e) {
      line = null;
    }
    straightLine = {
      centerLng: robinsonCenterLng,
      a,
      b,
      lengthKm: line ? line.lengthKm : null,
      extraKm: line ? Math.max(0, line.lengthKm - currentGeodesic.distanceKm) : null
    };
    return straightLine;
  }

  // Screen geometry of the straight line and the rect of its label, or null
  // when the straight line and the geodesic are the same to within a kilometre.
  function placeStraightLine(proj, pins = []) {
    const line = currentStraightLine();
    if (!line || !(line.extraKm >= 1)) return null;
    const p0 = proj(line.a);
    const p1 = proj(line.b);
    if (!p0 || !p1 || !p0.every(isFinite) || !p1.every(isFinite)) return null;
    const placed = { p0, p1, rect: null, text: '' };
    if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) < 70) return placed;
    placed.text = `straight on this map: +${Math.round(line.extraKm).toLocaleString('en-US')} km`;
    // The label sits beside the middle of the line, on the side away from the route.
    const mx = (p0[0] + p1[0]) / 2;
    const my = (p0[1] + p1[1]) / 2;
    const mid = currentMidpoint ? proj([currentMidpoint.lng, currentMidpoint.lat]) : null;
    const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    let nx = -(p1[1] - p0[1]) / len;
    let ny = (p1[0] - p0[0]) / len;
    if (mid && mid.every(isFinite) && (mid[0] - mx) * nx + (mid[1] - my) * ny > 0) { nx = -nx; ny = -ny; }
    const probe = labelRect(0, 0, placed.text, 'right', 0);
    const w = probe.x1 - probe.x0;
    const h = probe.y1 - probe.y0;
    // Away from the route first, then the route's side. A side is taken only
    // if the label stays on the canvas and clear of both city names; with
    // neither free the line is drawn without its label.
    const clearOfPins = (r) => pins.every((pin) => !(pin.rect && rectsOverlap(r, pin.rect)) && !pointInRect(pin.x, pin.y, r, 6));
    for (const side of [1, -1]) {
      const off = side * (10 + Math.abs(nx) * w / 2 + Math.abs(ny) * h / 2);
      const cxl = mx + nx * off;
      const cyl = my + ny * off;
      const rect = { x0: cxl - w / 2, y0: cyl - h / 2, x1: cxl + w / 2, y1: cyl + h / 2, padX: probe.padX, kind: 'place' };
      if (fitsCanvas(rect) && clearOfPins(rect)) { placed.rect = rect; break; }
    }
    return placed;
  }

  function drawStraightLine(placed) {
    ctx.save();
    ctx.globalAlpha = detailAlpha * routeEmphasis;
    ctx.beginPath();
    ctx.moveTo(placed.p0[0], placed.p0[1]);
    ctx.lineTo(placed.p1[0], placed.p1[1]);
    ctx.lineCap = 'butt';
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = palette.straightLineShade;
    ctx.stroke();
    if (typeof ctx.setLineDash === 'function') ctx.setLineDash([7, 5]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = palette.straightLine;
    ctx.stroke();
    if (typeof ctx.setLineDash === 'function') ctx.setLineDash([]);
    if (placed.rect) {
      ctx.globalAlpha = labelAlpha * routeEmphasis;
      drawLabelAt(placed.rect, placed.text);
    }
    ctx.restore();
  }

  // ---- Unrolling: the globe opens into the map ----
  // The switch between the two views is one reversible motion, driven by
  // morph.t (0 globe .. 1 map). For the first UNROLL_TURN_SHARE the globe
  // turns north-up with the map's central meridian facing us, drawn by the
  // ordinary globe renderer while labels, borders and atmosphere fade. For the
  // rest it opens along the opposite meridian and flattens: terrain on the
  // WebGL mesh, and the coastline, route, plane and pins placed by
  // unrollPoint(), which uses the same blend. Labels and borders return once
  // the map has settled.
  let coastRings = null;

  function canUnroll() {
    return options.unroll !== false
      && typeof requestAnimationFrame !== 'undefined'
      && !prefersReducedMotion()
      && !!robinsonRow && !!robinsonProj
      && !!webglTerrain && webglTerrain.hasMorph() && webglTerrain.isLoaded();
  }

  function uprightRotation() {
    return [robinsonCenterLng === 0 ? 0 : -robinsonCenterLng, 0, 0];
  }

  function applyMorph() {
    const s = easeInOut(morph.t);
    const upright = uprightRotation();
    const kUp = defaultOrthoScale();
    if (s < UNROLL_TURN_SHARE) {
      const p = s / UNROLL_TURN_SHARE;
      orthoProj.rotate(p <= 0 ? morph.globe.rot.slice() : interpolateEulers(morph.globe.rot, upright, p));
      orthoProj.scale(morph.globe.k * Math.pow(kUp / morph.globe.k, p));
      morph.unroll = 0;
      labelAlpha = Math.max(0, 1 - p * 3);
      detailAlpha = 1 - p;
    } else {
      orthoProj.rotate(upright).scale(kUp);
      morph.unroll = Math.min(1, (s - UNROLL_TURN_SHARE) / (1 - UNROLL_TURN_SHARE));
      labelAlpha = 0;
      detailAlpha = 0;
    }
  }

  function stepMorph(now) {
    if (!morph) return;
    const dt = morph.last === null ? 16 : Math.min(64, Math.max(0, now - morph.last));
    morph.last = now;
    morph.t += (morph.target === 'robinson' ? 1 : -1) * dt / (options.unrollDuration || UNROLL_MS);
    if (morph.t >= 1 || morph.t <= 0) {
      finishMorph();
      return;
    }
    applyMorph();
    render();
    morph.raf = requestAnim(stepMorph);
  }

  function startMorph(globeEnd, t, target) {
    morph = { t, target, globe: globeEnd, unroll: 0, last: null, raf: null };
    projectionType = 'orthographic';
    if (webglTerrain && webglTerrain.glCanvas) webglTerrain.glCanvas.style.display = 'block';
    applyMorph();
    render();
    morph.raf = requestAnim(stepMorph);
  }

  // Ends the transition at its target view, at once if it is still running.
  function finishMorph() {
    if (!morph) return;
    const { target, globe } = morph;
    if (morph.raf) cancelAnim(morph.raf);
    morph = null;
    if (target === 'robinson') {
      projectionType = 'robinson';
      fadeDetails();
    } else {
      projectionType = 'orthographic';
      orthoProj.rotate(globe.rot.slice()).scale(globe.k);
      labelAlpha = 1;
      detailAlpha = 1;
      render();
      notifyRotate();
    }
  }

  // Labels, borders and overlays return over a third of a second.
  function fadeDetails() {
    if (fadeFrameId) cancelAnim(fadeFrameId);
    fadeFrameId = null;
    if (typeof requestAnimationFrame === 'undefined' || prefersReducedMotion()) {
      labelAlpha = 1;
      detailAlpha = 1;
      render();
      return;
    }
    const start = nowMs();
    const frame = (now) => {
      const p = Math.min(1, Math.max(0, (now - start) / 340));
      labelAlpha = p;
      detailAlpha = p;
      fadeFrameId = p < 1 ? requestAnim(frame) : null;
      render();
    };
    labelAlpha = 0;
    detailAlpha = 0;
    render();
    fadeFrameId = requestAnim(frame);
  }

  function buildCoastRings() {
    const rings = [];
    const visit = (g) => {
      if (!g) return;
      if (g.type === 'FeatureCollection') g.features.forEach((f) => visit(f.geometry));
      else if (g.type === 'Feature') visit(g.geometry);
      else if (g.type === 'GeometryCollection') g.geometries.forEach(visit);
      else if (g.type === 'Polygon') g.coordinates.forEach((r) => rings.push(r));
      else if (g.type === 'MultiPolygon') g.coordinates.forEach((poly) => poly.forEach((r) => rings.push(r)));
    };
    visit(baseFeatures.land);
    const toRad = Math.PI / 180;
    return rings.map((ring) => {
      // Per vertex: longitude, cos(lat), sin(lat), Robinson half-width and height.
      const data = new Float64Array(ring.length * 5);
      for (let i = 0; i < ring.length; i++) {
        const row = robinsonRow(ring[i][1]);
        data[i * 5] = ring[i][0];
        data[i * 5 + 1] = Math.cos(ring[i][1] * toRad);
        data[i * 5 + 2] = Math.sin(ring[i][1] * toRad);
        data[i * 5 + 3] = row[0];
        data[i * 5 + 4] = row[1];
      }
      return data;
    });
  }

  function renderUnrolling(unroll) {
    const [cx, cy] = orthoProj.translate();
    const ortho = { cx, cy, k: orthoProj.scale() };
    const centerLng = robinsonCenterLng;
    const origin = robinsonProj([centerLng, 0]);
    const flat = { ox: origin[0], oy: origin[1], k: robinsonProj.scale() };
    const toRad = Math.PI / 180;
    const relLng = (lng) => ((lng - centerLng + 540) % 360) - 180;
    const place = (coord) => unrollPoint(relLng(coord[0]), coord[1], unroll, ortho, flat, robinsonRow(coord[1]));

    webglTerrain.renderMorph(width, height, unroll, cx, cy, ortho.k, uprightRotation(), flat.ox, flat.oy, flat.k, centerLng);
    ctx.clearRect(0, 0, width, height);
    placeDots = [];
    hoveredPlace = null;

    // Outline: on each parallel the surface is in view out to the longitude
    // where it starts to fold back (180 degrees once that row has opened).
    const edge = [];
    for (let lat = -90; lat <= 90; lat += 2) {
      const row = robinsonRow(lat);
      const sphere = (1 - unroll) * ortho.k * Math.cos(lat * toRad);
      const map = unroll * flat.k * row[0] / Math.PI;
      const cosEdge = sphere > 1e-9 ? -map / sphere : -1;
      const reach = cosEdge <= -1 ? 180 : Math.acos(cosEdge) / toRad;
      edge.push([lat, reach, row]);
    }
    ctx.save();
    ctx.beginPath();
    edge.forEach(([lat, reach, row], i) => {
      const pt = unrollPoint(reach, lat, unroll, ortho, flat, row);
      if (i === 0) ctx.moveTo(pt[0], pt[1]); else ctx.lineTo(pt[0], pt[1]);
    });
    for (let i = edge.length - 1; i >= 0; i--) {
      const [lat, reach, row] = edge[i];
      const pt = unrollPoint(-reach, lat, unroll, ortho, flat, row);
      ctx.lineTo(pt[0], pt[1]);
    }
    ctx.closePath();
    ctx.lineWidth = 1;
    ctx.strokeStyle = palette.mapOutline;
    ctx.stroke();
    ctx.restore();

    // Coastline (coarse outline), same blend as the mesh.
    if (!coastRings) coastRings = buildCoastRings();
    const sK = (1 - unroll) * ortho.k;
    const mK = unroll * flat.k / Math.PI;
    const yS = (1 - unroll) * ortho.cy + unroll * flat.oy;
    const xS = (1 - unroll) * ortho.cx + unroll * flat.ox;
    ctx.save();
    ctx.beginPath();
    for (const ring of coastRings) {
      let pen = false;
      let prevRel = 0;
      for (let i = 0; i < ring.length; i += 5) {
        const rel = relLng(ring[i]);
        const lam = rel * toRad;
        const cosPhi = ring[i + 1];
        const visible = sK * cosPhi * Math.cos(lam) + mK * ring[i + 3] >= 0;
        if (!visible || (pen && Math.abs(rel - prevRel) > 180)) {
          pen = false;
          if (!visible) continue;
        }
        const x = xS + sK * cosPhi * Math.sin(lam) + mK * ring[i + 3] * lam;
        const y = yS - sK * ring[i + 2] - unroll * flat.k * ring[i + 4];
        if (pen) ctx.lineTo(x, y); else ctx.moveTo(x, y);
        pen = true;
        prevRel = rel;
      }
    }
    ctx.strokeStyle = palette.terrainCoast;
    ctx.lineWidth = 0.85;
    ctx.stroke();
    ctx.restore();

    // Route: straight on the globe, bending into its arc as the map opens.
    const trace = (coords) => {
      let pen = false;
      let prevRel = 0;
      ctx.beginPath();
      for (const c of coords) {
        const rel = relLng(c[0]);
        const pt = unrollPoint(rel, c[1], unroll, ortho, flat, robinsonRow(c[1]));
        if (!pt[2] || (pen && Math.abs(rel - prevRel) > 180)) {
          pen = false;
          if (!pt[2]) continue;
        }
        if (pen) ctx.lineTo(pt[0], pt[1]); else ctx.moveTo(pt[0], pt[1]);
        pen = true;
        prevRel = rel;
      }
    };
    if (currentRouteGeoJson) {
      ctx.save();
      ctx.globalAlpha = routeEmphasis;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      trace(currentRouteGeoJson.coordinates);
      ctx.strokeStyle = palette.geodesicGlow;
      ctx.lineWidth = 6;
      ctx.stroke();
      ctx.strokeStyle = palette.geodesicInnerGlow;
      ctx.lineWidth = 3.5;
      ctx.stroke();
      ctx.lineWidth = 2.5;
      if (!routeRuns) {
        ctx.strokeStyle = palette.geodesic;
        ctx.stroke();
      } else {
        ctx.lineCap = 'butt';
        for (const run of routeRuns) {
          trace(run.line.coordinates);
          ctx.strokeStyle = run.color;
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    if (currentMidpoint) {
      const pt = place([currentMidpoint.lng, currentMidpoint.lat]);
      const before = routePointAt(0.49);
      const after = routePointAt(0.51);
      if (pt[2]) {
        ctx.save();
        ctx.globalAlpha = routeEmphasis;
        const p0 = before && place(before);
        const p1 = after && place(after);
        if (p0 && p1 && p0[2] && p1[2] && Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) > 1e-6) {
          drawPlaneMarker(pt[0], pt[1], Math.atan2(p1[1] - p0[1], p1[0] - p0[0]));
        } else {
          drawMidpointMarker(pt[0], pt[1]);
        }
        ctx.restore();
      }
    }

    for (const [city, color, aura] of [[currentOrigin, palette.origin, palette.originAura], [currentDest, palette.dest, palette.destAura]]) {
      const coord = city && getCityCoords(city);
      if (!coord) continue;
      const pt = place(coord);
      if (pt[2]) drawCityPin(pt[0], pt[1], color, aura);
    }
    if (windLayer) windLayer.onRender();
  }

  // Reduced motion, or no mesh to unroll: the old view is held as a picture
  // over the new one and faded out.
  function crossFadeFrom() {
    if (typeof document === 'undefined' || !containerElement || typeof containerElement.appendChild !== 'function') return null;
    try {
      if (webglTerrain) webglTerrain.invalidate();
      render();
      const shot = document.createElement('canvas');
      shot.width = canvas.width;
      shot.height = canvas.height;
      const sctx = shot.getContext('2d');
      if (!sctx) return null;
      if (webglTerrain && webglTerrain.glCanvas && webglTerrain.glCanvas.style.display !== 'none') {
        sctx.drawImage(webglTerrain.glCanvas, 0, 0, shot.width, shot.height);
      }
      sctx.drawImage(canvas, 0, 0);
      shot.className = 'globe-crossfade';
      shot.style.width = `${width}px`;
      shot.style.height = `${height}px`;
      shot.setAttribute('aria-hidden', 'true');
      return shot;
    } catch (e) {
      return null;
    }
  }

  function playCrossFade(shot) {
    if (!shot) return;
    containerElement.querySelectorAll?.('.globe-crossfade').forEach((el) => el.remove());
    containerElement.appendChild(shot);
    const leave = () => shot.classList.add('is-leaving');
    if (typeof requestAnimationFrame !== 'undefined') requestAnimationFrame(() => requestAnimationFrame(leave));
    else leave();
    setTimeout(() => shot.remove(), 520);
  }

  // Label side for a dot: away from the nearer canvas edge.
  function dotAlign(d) {
    return d.x > width * 0.6 ? 'left' : 'right';
  }

  // Candidate label rects for a dot's name, preferred side first. Rects that
  // would run off the canvas are dropped, so no label is cut off at an edge.
  function placeLabelRects(d) {
    const first = dotAlign(d);
    const second = first === 'left' ? 'right' : 'left';
    return [
      labelRect(d.x, d.y, d.place.name, first, 8),
      labelRect(d.x, d.y, d.place.name, second, 8)
    ].filter(fitsCanvas);
  }

  function fitsCanvas(r) {
    return r.x0 >= 4 && r.x1 <= width - 4 && r.y0 >= 4 && r.y1 <= height - 4;
  }

  // Screen positions, colours and label rects of the two route cities. Each
  // label sits on the side away from the other city, flipped if that would
  // run off the canvas.
  function routePins(proj) {
    const pins = [];
    for (const [city, color, aura] of [[currentOrigin, palette.origin, palette.originAura], [currentDest, palette.dest, palette.destAura]]) {
      const coord = city && getCityCoords(city);
      if (!coord || !isCoordVisible(coord, proj, projectionType, width, height)) continue;
      const pt = proj(coord);
      if (!pt || !isFinite(pt[0]) || !isFinite(pt[1])) continue;
      pins.push({ x: pt[0], y: pt[1], name: getCityName(city), color, aura, isOrigin: city === currentOrigin, rect: null });
    }
    for (const pin of pins) {
      if (!pin.name) continue;
      const other = pins.find((o) => o !== pin);
      let align = pin.isOrigin ? 'left' : 'right';
      if (other && Math.abs(other.x - pin.x) > 1) align = other.x > pin.x ? 'left' : 'right';
      let rect = labelRect(pin.x, pin.y, pin.name, align, 11, 'route');
      if (!fitsCanvas(rect)) {
        const flipped = labelRect(pin.x, pin.y, pin.name, align === 'left' ? 'right' : 'left', 11, 'route');
        if (fitsCanvas(flipped)) rect = flipped;
      }
      pin.rect = rect;
    }
    return pins;
  }

  function pointInRect(x, y, r, pad = 0) {
    return x > r.x0 - pad && x < r.x1 + pad && y > r.y0 - pad && y < r.y1 + pad;
  }

  function setPlaces(list) {
    placesVersion++;
    placeList = Array.isArray(list)
      ? list.filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && p.name)
      : [];
    const toRad = Math.PI / 180;
    placeVecs = new Float64Array(placeList.length * 3);
    for (let i = 0; i < placeList.length; i++) {
      const phi = placeList[i].lat * toRad;
      const lam = placeList[i].lng * toRad;
      placeVecs[i * 3] = Math.cos(phi) * Math.cos(lam);
      placeVecs[i * 3 + 1] = Math.cos(phi) * Math.sin(lam);
      placeVecs[i * 3 + 2] = Math.sin(phi);
    }
    hoveredPlace = null;
    render();
  }

  // Visible screen area: the canvas minus the HUD insets.
  function placeRect() {
    const pad = 6;
    return {
      x0: viewportInsets.left + pad,
      x1: width - viewportInsets.right - pad,
      y0: viewportInsets.top + pad,
      y1: height - viewportInsets.bottom - pad
    };
  }

  function computePlaceDots(proj, pins = routePins(proj), keepClear = []) {
    if (!placeList.length || typeof proj !== 'function') return [];
    const rect = placeRect();
    if (rect.x1 <= rect.x0 || rect.y1 <= rect.y0) return [];
    const toRad = Math.PI / 180;
    let cull;
    // Angular radius of the view in degrees: 180 when the whole world is in
    // frame (Robinson), <= 90 for a hemisphere or a zoomed region.
    let viewHalfAngle = 180;

    if (projectionType === 'robinson') {
      // Projected y depends only on latitude, so the center column bounds the band.
      const [tx] = proj.translate();
      const latAt = (y, fallback) => {
        const g = typeof proj.invert === 'function' ? proj.invert([tx, y]) : null;
        return g && Number.isFinite(g[1]) && Math.abs(g[1]) <= 90 ? g[1] : fallback;
      };
      const latMax = latAt(rect.y0, 90) + 1;
      const latMin = latAt(rect.y1, -90) - 1;
      cull = (p) => p.lat > latMax || p.lat < latMin;
      // Half the longitude span across the rect at the equator, from the
      // projection's px-per-degree there. (invert() wraps longitudes to +-180,
      // so it cannot measure a span that crosses the antimeridian.)
      const lng0 = -proj.rotate()[0];
      const p0 = proj([lng0, 0]);
      const p1 = proj([lng0 + 1, 0]);
      const pxPerDeg = p0 && p1 ? Math.abs(p1[0] - p0[0]) : 0;
      viewHalfAngle = pxPerDeg > 0 ? Math.min(180, (rect.x1 - rect.x0) / pxPerDeg / 2) : 180;
    } else {
      // Skip places farther from the view center than the farthest visible corner.
      const rot = proj.rotate();
      const [tx, ty] = proj.translate();
      const k = proj.scale();
      const phi0 = -rot[1] * toRad;
      const lam0 = -rot[0] * toRad;
      const c = [Math.cos(phi0) * Math.cos(lam0), Math.cos(phi0) * Math.sin(lam0), Math.sin(phi0)];
      const d = Math.max(
        Math.hypot(rect.x0 - tx, rect.y0 - ty), Math.hypot(rect.x1 - tx, rect.y0 - ty),
        Math.hypot(rect.x0 - tx, rect.y1 - ty), Math.hypot(rect.x1 - tx, rect.y1 - ty)
      );
      // No labels beyond LABEL_CUTOFF_DEG from the centre: cities squeezed onto the limb read as clutter.
      const cosLimit = Math.max(Math.cos(LABEL_CUTOFF_DEG * toRad), d >= k ? 0 : Math.cos(Math.asin(d / k)) - 1e-4);
      const rIn = Math.min(rect.x1 - rect.x0, rect.y1 - rect.y0) / 2;
      viewHalfAngle = rIn >= k ? 90 : Math.asin(rIn / k) / toRad;
      cull = (p, i) => (
        c[0] * placeVecs[i * 3] + c[1] * placeVecs[i * 3 + 1] + c[2] * placeVecs[i * 3 + 2]
      ) < cosLimit;
    }

    const exclude = pins.map((pin) => [pin.x, pin.y]);
    const pinLabelRects = pins.filter((pin) => pin.rect).map((pin) => pin.rect).concat(keepClear);
    lastCull = cull;

    return selectPlaceDots(placeList, (p, i) => {
      if (cull(p, i)) return null;
      const pt = proj([p.lng, p.lat]);
      return pt && isFinite(pt[0]) && isFinite(pt[1]) ? pt : null;
    }, rect, {
      limit: placeDotBudget(),
      minSpacing: placeDotSpacing,
      exclude,
      center: [(rect.x0 + rect.x1) / 2, (rect.y0 + rect.y1) / 2],
      centerBias: placeDotCenterBias ?? centerBiasFor(viewHalfAngle),
      previous: placeDots,
      neighborhood: placeNeighborhood,
      reach: placeDotReach,
      softRadius: placeSoftRadius,
      softWeight: placeSoftWeight,
      labelRect: placeLabels ? (c) => placeLabelRects({ x: c.x, y: c.y, place: c.place }) : null,
      excludeRects: pinLabelRects,
      maxCandidates: isMoving() ? MOVING_CANDIDATES : Infinity
    });
  }

  // Between full selections: same cities, new screen positions. A city that
  // has left the view or the label cutoff is dropped until the next selection.
  let lastCull = null;
  function reprojectPlaceDots(proj) {
    const rect = placeRect();
    const out = [];
    for (const dot of placeDots) {
      if (lastCull && projectionType !== 'robinson' && orthoCulled(proj, dot.index)) continue;
      const pt = proj([dot.place.lng, dot.place.lat]);
      if (!pt || !isFinite(pt[0]) || !isFinite(pt[1])) continue;
      if (pt[0] < rect.x0 || pt[0] > rect.x1 || pt[1] < rect.y0 || pt[1] > rect.y1) continue;
      const dx = pt[0] - dot.x;
      const dy = pt[1] - dot.y;
      if (dot.labelRect) {
        const lr = dot.labelRect;
        dot.labelRect = { ...lr, x0: lr.x0 + dx, x1: lr.x1 + dx, y0: lr.y0 + dy, y1: lr.y1 + dy };
        if (!fitsCanvas(dot.labelRect)) continue;
      }
      dot.x = pt[0];
      dot.y = pt[1];
      out.push(dot);
    }
    return out;
  }

  function orthoCulled(proj, index) {
    const rot = proj.rotate();
    const toRad = Math.PI / 180;
    const phi0 = -rot[1] * toRad;
    const lam0 = -rot[0] * toRad;
    const dot = Math.cos(phi0) * Math.cos(lam0) * placeVecs[index * 3]
      + Math.cos(phi0) * Math.sin(lam0) * placeVecs[index * 3 + 1] + Math.sin(phi0) * placeVecs[index * 3 + 2];
    return dot < Math.cos(LABEL_CUTOFF_DEG * toRad);
  }

  // Center bias for a view of the given angular radius. Full strength
  // (2/3)·ln(N) from a hemisphere (<= 80 deg) inward, fading to 0 at a
  // whole-world view so the world map still shows the global top 15 instead
  // of piling dots at its center. 2·ln(N) was tried first and clustered dots
  // too tightly around the center.
  function centerBiasFor(halfAngleDeg) {
    const full = (2 / 3) * Math.log(Math.max(2, placeList.length));
    const t = Math.min(1, Math.max(0, (180 - halfAngleDeg) / 100));
    return full * t;
  }

  function drawPlaceDots() {
    if (!placeDots.length) return;
    ctx.save();
    for (const dot of placeDots) {
      const hovered = dot.place === hoveredPlace;
      ctx.beginPath();
      ctx.arc(dot.x, dot.y, hovered ? 4.2 : 2.6, 0, Math.PI * 2);
      ctx.fillStyle = palette.placeDot;
      ctx.fill();
      ctx.strokeStyle = palette.placeDotOutline;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.restore();
  }

  // Nearest visible dot within radius px of a canvas point, or null.
  function placeDotAt(x, y, radius) {
    let best = null;
    let bestSq = radius * radius;
    for (const dot of placeDots) {
      const dSq = (dot.x - x) * (dot.x - x) + (dot.y - y) * (dot.y - y);
      if (dSq <= bestSq) {
        best = dot;
        bestSq = dSq;
      }
    }
    return best;
  }

  function setHoveredPlace(place) {
    if (place === hoveredPlace) return;
    hoveredPlace = place;
    requestRender();
  }

  // Interpolated route coordinate at fraction t in [0, 1] along the sampled geodesic.
  function routePointAt(t) {
    const coords = currentRouteGeoJson && currentRouteGeoJson.coordinates;
    if (!coords || coords.length < 2) return null;
    const f = Math.max(0, Math.min(1, t)) * (coords.length - 1);
    const i = Math.min(coords.length - 2, Math.floor(f));
    const u = f - i;
    const a = coords[i];
    const b = coords[i + 1];
    let dLng = b[0] - a[0];
    if (dLng > 180) dLng -= 360;
    if (dLng < -180) dLng += 360;
    return [a[0] + dLng * u, a[1] + (b[1] - a[1]) * u];
  }

  // Screen-space heading (radians, canvas orientation) of travel at fraction t.
  // Returns null when either neighbour sample is off-globe or unprojectable.
  function routeHeadingAt(t, proj) {
    const eps = 0.01;
    const before = routePointAt(t - eps);
    const after = routePointAt(t + eps);
    if (!before || !after) return null;
    if (!isCoordVisible(before, proj, projectionType, width, height)) return null;
    if (!isCoordVisible(after, proj, projectionType, width, height)) return null;
    const p0 = proj(before);
    const p1 = proj(after);
    if (!p0 || !p1 || !isFinite(p0[0]) || !isFinite(p0[1]) || !isFinite(p1[0]) || !isFinite(p1[1])) return null;
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    if (Math.hypot(dx, dy) < 1e-6) return null;
    return Math.atan2(dy, dx);
  }

  // Top-down airliner silhouette, nose along +x before rotation by heading.
  function drawPlaneMarker(x, y, heading) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(heading);
    const s = 1.15;
    ctx.scale(s, s);

    ctx.beginPath();
    ctx.arc(0, 0, 11, 0, Math.PI * 2);
    ctx.fillStyle = palette.planeAura;
    ctx.fill();

    ctx.beginPath();
    // Nose
    ctx.moveTo(10, 0);
    ctx.lineTo(7.5, -1.4);
    // Right wing (screen-down side)
    ctx.lineTo(2.2, -1.4);
    ctx.lineTo(-2.5, -8.5);
    ctx.lineTo(-5, -8.5);
    ctx.lineTo(-3, -1.4);
    // Fuselage to tail
    ctx.lineTo(-7.2, -1.1);
    ctx.lineTo(-9.5, -4.2);
    ctx.lineTo(-11, -4.2);
    ctx.lineTo(-10.2, -0.9);
    ctx.lineTo(-10.2, 0.9);
    ctx.lineTo(-11, 4.2);
    ctx.lineTo(-9.5, 4.2);
    ctx.lineTo(-7.2, 1.1);
    // Left wing
    ctx.lineTo(-3, 1.4);
    ctx.lineTo(-5, 8.5);
    ctx.lineTo(-2.5, 8.5);
    ctx.lineTo(2.2, 1.4);
    ctx.lineTo(7.5, 1.4);
    ctx.closePath();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = palette.planeOutline;
    ctx.lineWidth = 2.2;
    ctx.stroke();
    ctx.fillStyle = palette.plane;
    ctx.fill();
    ctx.restore();
  }

  // Draw spherical midpoint marker (fallback when the heading cannot be resolved)
  function drawMidpointMarker(x, y) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, 6, 0, Math.PI * 2);
    ctx.strokeStyle = palette.midpointAura;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.beginPath();
    ctx.strokeStyle = palette.geodesic;
    ctx.lineWidth = 1;
    ctx.moveTo(x - 9, y);
    ctx.lineTo(x - 3, y);
    ctx.moveTo(x + 3, y);
    ctx.lineTo(x + 9, y);
    ctx.moveTo(x, y - 9);
    ctx.lineTo(x, y - 3);
    ctx.moveTo(x, y + 3);
    ctx.lineTo(x, y + 9);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(x, y, 1.5, 0, Math.PI * 2);
    ctx.fillStyle = palette.midpoint;
    ctx.fill();
    ctx.restore();
  }

  // Route city pin. Its label is drawn separately (see routePins).
  function drawCityPin(x, y, color, haloColor) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, 8, 0, Math.PI * 2);
    ctx.fillStyle = haloColor;
    ctx.fill();

    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }

  // Measured label widths. Cleared when the web fonts arrive (see render hooks).
  const textWidths = new Map();

  function rectsOverlap(a, b) {
    return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
  }

  // Label geometry shared by drawing and overlap checks. The rect hugs the
  // text; kind 'route' is the larger display face of the two route cities.
  function labelRect(x, y, name, align = 'right', offset = 8, kind = 'place') {
    const font = labelFont(kind);
    const key = `${font}|${name}`;
    let textW = textWidths.get(key);
    if (textW === undefined) {
      ctx.save();
      ctx.font = font;
      textW = ctx.measureText(name).width;
      ctx.restore();
      textWidths.set(key, textW);
    }
    const padX = 2;
    const w = textW + padX * 2;
    const h = labelFontPx(kind) * 1.35;
    const x0 = align === 'left' ? x - w - offset : x + offset;
    const y0 = y - h / 2;
    return { x0, y0, x1: x0 + w, y1: y0 + h, padX, kind };
  }

  // Plain text with a soft dark outline, so it reads over ocean, ice and relief.
  function drawLabelAt(rect, name, kind = rect.kind || 'place') {
    ctx.save();
    ctx.font = labelFont(kind);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const tx = rect.x0 + (rect.padX || 0);
    const ty = (rect.y0 + rect.y1) / 2;
    if (typeof ctx.strokeText === 'function') {
      ctx.lineJoin = 'round';
      ctx.strokeStyle = palette.labelOutline;
      ctx.lineWidth = kind === 'route' ? 4.5 : 3.5;
      ctx.strokeText(name, tx, ty);
    }
    ctx.fillStyle = palette.labelText;
    ctx.fillText(name, tx, ty);
    ctx.restore();
    return rect;
  }

  // Animation controller
  const requestAnim = typeof requestAnimationFrame !== 'undefined'
    ? requestAnimationFrame
    : (cb) => setTimeout(cb, 16);
  const cancelAnim = typeof cancelAnimationFrame !== 'undefined'
    ? cancelAnimationFrame
    : (id) => clearTimeout(id);
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);
  const clampOrthoScale = (k) => Math.max(minScale, Math.min(maxScale, k));

  function stopAnimation() {
    if (animFrameId) {
      cancelAnim(animFrameId);
      animFrameId = null;
    }
  }

  function notifyRotate() {
    if (typeof options.onRotate === 'function') options.onRotate(orthoProj.rotate());
  }

  // Turns the globe so (targetLng, targetLat) faces the viewer, north up, and
  // optionally zooms to targetScale on the way. The turn takes the shortest
  // arc and its duration grows with the angle (see turnDuration). With
  // prefers-reduced-motion the view changes at once.
  function rotateTo(targetLng, targetLat, animate = true, targetScale = null) {
    finishMorph();
    stopAnimation();

    const target = [targetLng === 0 ? 0 : -targetLng, targetLat === 0 ? 0 : -targetLat, 0];
    const startScale = orthoProj.scale();
    const endScale = targetScale ? clampOrthoScale(targetScale) : startScale;

    const finish = () => {
      orthoProj.rotate(target);
      if (endScale !== startScale) {
        orthoProj.scale(endScale);
        if (typeof options.onZoom === 'function') options.onZoom(endScale);
      }
      render();
      notifyRotate();
    };

    if (!animate || prefersReducedMotion()) {
      finish();
      return;
    }

    const startRot = orthoProj.rotate().slice();
    const duration = options.animationDuration
      || turnDuration(angleBetweenEulers(startRot, target), endScale / startScale);
    const startTime = nowMs();

    function frame(now) {
      const progress = Math.min(1, Math.max(0, (now - startTime) / duration));
      if (progress < 1) {
        const ease = easeInOut(progress);
        orthoProj.rotate(interpolateEulers(startRot, target, ease));
        if (endScale !== startScale) orthoProj.scale(startScale * Math.pow(endScale / startScale, ease));
        animFrameId = requestAnim(frame);
        render();
        notifyRotate();
      } else {
        animFrameId = null;
        finish();
      }
    }

    animFrameId = requestAnim(frame);
  }

  // Keep the north-up world outline in view and align its central meridian
  // with the route. Polar fallback midpoints use the endpoints' longitude.
  function centerRobinsonOnRoute() {
    if (!robinsonProj || !currentMidpoint) return;
    robinsonRouteDistance = currentGeodesic?.distanceKm || 0;
    let { lng, lat } = currentMidpoint;
    if (Math.abs(lat) > 80) {
      const origin = getCityCoords(currentOrigin);
      const dest = getCityCoords(currentDest);
      if (origin && dest) {
        const deltaLng = ((dest[0] - origin[0] + 540) % 360) - 180;
        lng = origin[0] + deltaLng / 2;
      }
    }
    robinsonCenterLng = ((lng + 540) % 360) - 180;
    robinsonCenterLat = robinsonRouteDistance > 0 && robinsonRouteDistance < 1500 ? currentMidpoint.lat : 0;
    robinsonScale = defaultRobinsonScale();
    robinsonProj.scale(robinsonScale)
      .rotate([-robinsonCenterLng, 0, 0]).center([0, robinsonCenterLat]);
  }

  // Recenter projection
  function recenter(animate = true) {
    finishMorph();
    if (!currentMidpoint) {
      if (projectionType === 'robinson') {
        if (robinsonProj) {
          robinsonCenterLng = 0;
          robinsonCenterLat = 0;
          robinsonRouteDistance = 0;
          robinsonScale = defaultRobinsonScale();
          robinsonProj.scale(robinsonScale).rotate([0, 0, 0]).center([0, 0]);
          render();
        }
      } else {
        orthoRouteDistance = 0;
        rotateTo(0, 0, animate, routeOrthoScale());
      }
      return;
    }

    if (projectionType === 'robinson') {
      if (robinsonProj) {
        robinsonScale = defaultRobinsonScale();
        centerRobinsonOnRoute();
        render();
      }
    } else {
      const center = orthographicRouteCenter();
      rotateTo(center.lng, center.lat, animate, routeOrthoScale());
    }
  }

  // Turns either view to face a place at whole-world scale, without changing
  // the route. Used by overlays that take the stage.
  function lookAt(lng, lat, animate = true) {
    if (morph) {
      // Mid-transition: move the end it is heading for instead of cutting it short.
      if (morph.target === 'robinson') {
        robinsonCenterLng = ((lng + 540) % 360) - 180;
        robinsonCenterLat = 0;
        robinsonScale = worldRobinsonScale();
        robinsonProj.scale(robinsonScale).rotate([-robinsonCenterLng, 0, 0]).center([0, 0]);
      } else {
        morph.globe = { rot: [lng === 0 ? 0 : -lng, lat === 0 ? 0 : -lat, 0], k: clampOrthoScale(defaultOrthoScale()) };
      }
      return;
    }
    if (projectionType === 'robinson' && robinsonProj) {
      robinsonCenterLng = ((lng + 540) % 360) - 180;
      robinsonCenterLat = 0;
      robinsonScale = worldRobinsonScale();
      robinsonProj.scale(robinsonScale).rotate([-robinsonCenterLng, 0, 0]).center([0, 0]);
      render();
    } else {
      rotateTo(lng, lat, animate, defaultOrthoScale());
    }
  }

  // Switch projection type between 'orthographic' and 'robinson'
  // With animate (the default) the globe unrolls into the map and back; asking
  // for the other view mid-way turns the motion around. Reduced motion, or a
  // browser without the WebGL mesh, cross-fades instead.
  function setProjectionType(type, animate = true) {
    if (type !== 'orthographic' && type !== 'robinson') return;
    if (morph) {
      if (type === morph.target) return;
      morph.target = type;
      if (!animate) finishMorph();
      if (typeof options.onProjectionChange === 'function') options.onProjectionChange(type);
      return;
    }
    if (type === projectionType) return;
    if (type === 'robinson' && !robinsonProj) return;

    stopAnimation();
    cancelGestures();
    const unroll = animate && canUnroll();
    const shot = animate && !unroll ? crossFadeFrom() : null;

    if (type === 'robinson') {
      const globeEnd = { rot: orthoProj.rotate().slice(), k: orthoProj.scale() };
      if (currentMidpoint) centerRobinsonOnRoute();
      if (unroll) {
        startMorph(globeEnd, 0, 'robinson');
      } else {
        projectionType = 'robinson';
        if (webglTerrain && webglTerrain.glCanvas) {
          webglTerrain.glCanvas.style.display = webglTerrain.hasRobinson() ? 'block' : 'none';
        }
      }
    } else {
      projectionType = 'orthographic';
      if (webglTerrain && webglTerrain.glCanvas && terrainEnabled) {
        webglTerrain.glCanvas.style.display = 'block';
      }
      let globeEnd = { rot: orthoProj.rotate().slice(), k: orthoProj.scale() };
      if (currentMidpoint) {
        const center = orthographicRouteCenter();
        globeEnd = {
          rot: [center.lng === 0 ? 0 : -center.lng, center.lat === 0 ? 0 : -center.lat, 0],
          k: clampOrthoScale(routeOrthoScale())
        };
      }
      if (unroll) {
        startMorph(globeEnd, 1, 'orthographic');
      } else {
        orthoProj.rotate(globeEnd.rot).scale(globeEnd.k);
        notifyRotate();
      }
    }

    if (!unroll) {
      render();
      playCrossFade(shot);
    }
    if (typeof options.onProjectionChange === 'function') {
      options.onProjectionChange(type);
    }
  }

  // Set active geodesic flight route
  function setRoute(geodesicResult, originCity, destCity, animate = true) {
    finishMorph();
    currentGeodesic = geodesicResult || null;
    currentOrigin = originCity || null;
    currentDest = destCity || null;

    if (geodesicResult) {
      currentMidpoint = normalizeMidpoint(geodesicResult.sphericalMidpoint);
      if (geodesicResult.pathCoordinates && geodesicResult.pathCoordinates.length > 0) {
        currentRouteGeoJson = {
          type: 'LineString',
          coordinates: geodesicResult.pathCoordinates
        };
      } else {
        const originCoord = getCityCoords(originCity);
        const destCoord = getCityCoords(destCity);
        if (originCoord && destCoord) {
          currentRouteGeoJson = {
            type: 'LineString',
            coordinates: [originCoord, destCoord]
          };
        } else {
          currentRouteGeoJson = null;
        }
      }
    } else {
      currentMidpoint = null;
      currentRouteGeoJson = null;
    }

    // A new route always opens framed: zoom left over from the last one is dropped.
    orthoRouteDistance = currentGeodesic?.distanceKm || 0;
    updateStraightLine();
    buildRouteRuns();
    if (windLayer) windLayer.setRoute(currentRouteGeoJson ? currentRouteGeoJson.coordinates : null);
    if (projectionType === 'robinson') {
      if (currentMidpoint && robinsonProj) {
        centerRobinsonOnRoute();
      }
      render();
    } else if (currentMidpoint) {
      const center = orthographicRouteCenter();
      rotateTo(center.lng, center.lat, !!animate, routeOrthoScale());
    } else {
      render();
    }
  }

  // Adjust vertical projection center (e.g. upper region on mobile drawer)
  function setVerticalCenterRatio(ratio, animate = true) {
    const targetRatio = Math.max(0.1, Math.min(0.9, ratio));
    if (!animate || typeof requestAnimationFrame === 'undefined') {
      verticalCenterRatio = targetRatio;
      updateCanvasDimensions();
      render();
      return;
    }

    const startRatio = verticalCenterRatio;
    const startTime = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const duration = 280;

    function anim(now) {
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / duration);
      const ease = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
      verticalCenterRatio = startRatio + (targetRatio - startRatio) * ease;
      orthoProj.translate(orthographicTranslation());
      if (robinsonProj) {
        robinsonProj.translate(robinsonTranslation());
      }
      render();
      if (t < 1) {
        requestAnimationFrame(anim);
      }
    }
    requestAnimationFrame(anim);
  }

  // Resize canvas and update projection viewport
  function resize(newWidth, newHeight) {
    const robinsonZoomRatio = robinsonScale / defaultRobinsonScale();
    const orthoRatio = orthoZoomRatio();
    if (typeof newWidth === 'number' && typeof newHeight === 'number') {
      width = newWidth;
      height = newHeight;
    } else if (containerElement && containerElement.clientWidth && containerElement.clientHeight) {
      width = containerElement.clientWidth;
      height = containerElement.clientHeight;
    }
    minScale = Math.min(width, height) * 0.2;
    maxScale = Math.min(width, height) * 5;
    robinsonScale = defaultRobinsonScale() * robinsonZoomRatio;
    minRobinsonScale = worldRobinsonScale() * 0.4;
    maxRobinsonScale = Math.min(width, height) * 5.75;
    if (robinsonProj) robinsonProj.scale(robinsonScale);
    if (!fixedOrthoScale) refitOrtho(orthoRatio, clampOrthoScale);

    updateCanvasDimensions();
    render();
  }

  // Interactivity. Mouse and touch share one drag model.
  //
  // Globe: the point grabbed stays under the pointer. The camera turn is the
  // shortest rotation carrying the grabbed direction to the pointer's, which
  // also rolls the view. The globe keeps that roll when the drag ends: it
  // turns freely, and alignNorth() brings north back to the top on request.
  // Map: the grabbed point stays under the pointer too, by shifting the
  // central meridian by the row width at the grabbed latitude.

  // Unit-scale Robinson, used to convert pixels to degrees at any latitude.
  const robinsonUnit = (() => {
    try {
      if (typeof d3.geoRobinson !== 'function' || !robinsonProj || typeof robinsonProj.invert !== 'function') return null;
      const unit = d3.geoRobinson().scale(1).translate([0, 0]).rotate([0, 0, 0]).center([0, 0]);
      return typeof unit.invert === 'function' ? unit : null;
    } catch (e) {
      return null;
    }
  })();

  // Geographic point under a canvas point on the flat map, or null off the map.
  function robinsonGeoAt(x, y) {
    if (!robinsonUnit) return null;
    const g = robinsonProj.invert([x, y]);
    if (!g || !isFinite(g[0]) || !isFinite(g[1]) || Math.abs(g[1]) > 89) return null;
    const back = robinsonProj(g);
    if (!back || Math.hypot(back[0] - x, back[1] - y) > 1.5) return null;
    return g;
  }

  // Moves the flat map so geographic point g sits at canvas point (x, y).
  function placeRobinsonPoint(g, x, y) {
    const p = robinsonProj(g);
    if (!p) return;
    const rowHalfWidth = robinsonUnit([180, g[1]])[0] * robinsonScale; // px for 180 degrees at this latitude
    if (rowHalfWidth > 1) {
      robinsonCenterLng = ((robinsonCenterLng - (x - p[0]) * 180 / rowHalfWidth + 540) % 360) - 180;
    }
    // Projected y depends on latitude alone, so the vertical shift is exact.
    const yCenter = -robinsonUnit([0, robinsonCenterLat])[1];
    const lat = robinsonUnit.invert([0, -(yCenter + (y - p[1]) / robinsonScale)]);
    if (lat && isFinite(lat[1])) robinsonCenterLat = Math.max(-80, Math.min(80, lat[1]));
    robinsonProj.rotate([-robinsonCenterLng, 0, 0]).center([0, robinsonCenterLat]);
  }

  function beginDrag(clientX, clientY) {
    if (morph) return;
    stopAnimation();
    const [x, y] = canvasPoint(clientX, clientY);
    isDragging = true;
    drag = { x, y, samples: [{ t: nowMs(), x, y }] };
    if (projectionType === 'robinson' && robinsonProj) {
      drag.geo = robinsonGeoAt(x, y);
      drag.lng = robinsonCenterLng;
      drag.lat = robinsonCenterLat;
    } else {
      const [cx, cy] = orthoProj.translate();
      drag.from = pointerToCameraVec(x, y, cx, cy, orthoProj.scale());
      drag.rot = orthoProj.rotate().slice();
    }
  }

  // x, y in canvas px. Also used by the glide, which keeps moving a virtual
  // pointer from its own frames and so draws at once. Pointer events may come
  // several to a frame (Safari, fast mice); they share one redraw.
  function moveDrag(x, y, draw = requestRender) {
    if (!drag) return;
    drag.lastX = x;
    drag.lastY = y;
    if (projectionType === 'robinson' && robinsonProj) {
      if (drag.geo) {
        placeRobinsonPoint(drag.geo, x, y);
      } else {
        const kLng = 180 / (Math.PI * robinsonScale);
        const kLat = 90 / (1.5934157939 * robinsonScale);
        robinsonCenterLng = ((drag.lng - (x - drag.x) * kLng + 540) % 360) - 180;
        robinsonCenterLat = Math.max(-80, Math.min(80, drag.lat + (y - drag.y) * kLat));
        robinsonProj.rotate([-robinsonCenterLng, 0, 0]).center([0, robinsonCenterLat]);
      }
      draw();
    } else if (drag.from) {
      const [cx, cy] = orthoProj.translate();
      const to = pointerToCameraVec(x, y, cx, cy, orthoProj.scale());
      orthoProj.rotate(dragEuler(drag.rot, drag.from, to));
      draw();
      notifyRotate();
    }
  }

  function trackPointer(x, y) {
    const t = nowMs();
    drag.samples.push({ t, x, y });
    while (drag.samples.length > 2 && t - drag.samples[0].t > 90) drag.samples.shift();
  }

  // Release: keep turning for a moment at the release speed, then settle.
  function endDrag() {
    if (!drag) return;
    isDragging = false;
    const samples = drag.samples;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = (last.t - first.t) / 1000;
    let vx = dt > 0.012 ? (last.x - first.x) / dt : 0;
    let vy = dt > 0.012 ? (last.y - first.y) / dt : 0;
    const stale = nowMs() - last.t > 70; // the pointer had stopped before release
    let speed = Math.hypot(vx, vy);
    if (stale || speed < 140 || prefersReducedMotion()) {
      drag = null;
      settle();
      return;
    }
    const cap = 2600;
    if (speed > cap) { vx *= cap / speed; vy *= cap / speed; speed = cap; }
    const tau = 0.26; // seconds; the glide covers speed * tau px in total
    const start = nowMs();
    const x0 = last.x;
    const y0 = last.y;
    function frame(now) {
      const t = Math.max(0, (now - start) / 1000);
      const travelled = tau * (1 - Math.exp(-t / tau));
      if (speed * Math.exp(-t / tau) > 12 && drag) {
        animFrameId = requestAnim(frame);
        moveDrag(x0 + vx * travelled, y0 + vy * travelled, render);
      } else {
        animFrameId = null;
        drag = null;
        settle();
      }
    }
    animFrameId = requestAnim(frame);
  }

  // Draws the resting (detailed) frame. The globe stays as the gesture left
  // it, rolled or not; only a roll too small to see is cleared.
  function settle() {
    const rot = orthoProj.rotate().slice();
    const roll = rot[2] || 0;
    if (roll && (projectionType === 'robinson' || Math.abs(roll) < 0.05)) {
      orthoProj.rotate([rot[0], rot[1], 0]);
    }
    render();
    notifyRotate();
  }

  // Turns the globe about the centre of the view until north is at the top.
  function alignNorth(animate = true) {
    if (projectionType === 'robinson' || morph) return;
    stopAnimation();
    cancelGestures();
    const rot = orthoProj.rotate().slice();
    const target = [rot[0], rot[1], 0];
    if (!animate || prefersReducedMotion() || Math.abs(rot[2] || 0) < 0.05) {
      orthoProj.rotate(target);
      render();
      notifyRotate();
      return;
    }
    const start = nowMs();
    const duration = Math.max(220, Math.min(620, 200 + angleBetweenEulers(rot, target) * 6));
    function frame(now) {
      const t = Math.min(1, Math.max(0, (now - start) / duration));
      if (t < 1) {
        animFrameId = requestAnim(frame);
        orthoProj.rotate(interpolateEulers(rot, target, easeOut(t)));
        render();
      } else {
        animFrameId = null;
        orthoProj.rotate(target);
        render();
      }
      notifyRotate();
    }
    animFrameId = requestAnim(frame);
  }

  // Finds a north-up camera that puts geographic vector g at canvas point
  // (x, y). Returns Euler angles, or null when no upright view can do it.
  function uprightCameraFor(g, x, y, startRot) {
    const [cx, cy] = orthoProj.translate();
    const k = orthoProj.scale();
    const at = (e) => {
      const v = applyMatrix(eulerToMatrix(e), g);
      return [cx + k * v[1], cy - k * v[2], v[0]];
    };
    let e = [startRot[0], startRot[1], 0];
    for (let i = 0; i < 6; i++) {
      const p = at(e);
      const ex = x - p[0];
      const ey = y - p[1];
      if (Math.hypot(ex, ey) < 0.05) break;
      const h = 0.05;
      const pl = at([e[0] + h, e[1], 0]);
      const pp = at([e[0], e[1] + h, 0]);
      const a = (pl[0] - p[0]) / h, b = (pp[0] - p[0]) / h;
      const c = (pl[1] - p[1]) / h, d = (pp[1] - p[1]) / h;
      const det = a * d - b * c;
      if (Math.abs(det) < 1e-9) return null;
      e = [e[0] + (d * ex - b * ey) / det, Math.max(-89.5, Math.min(89.5, e[1] + (a * ey - c * ex) / det)), 0];
    }
    const p = at(e);
    return Math.hypot(x - p[0], y - p[1]) < 0.75 && p[2] > 0.05 ? e : null;
  }

  // Zooms to newScale, keeping the point under canvas point (x, y) in place
  // where the projection allows it.
  function zoomAt(x, y, newScale) {
    if (projectionType === 'robinson' && robinsonProj) {
      const g = robinsonGeoAt(x, y);
      robinsonScale = Math.max(minRobinsonScale, Math.min(maxRobinsonScale, newScale));
      robinsonProj.scale(robinsonScale);
      if (g) placeRobinsonPoint(g, x, y);
      requestRender();
      return;
    }
    const next = clampOrthoScale(newScale);
    const [cx, cy] = orthoProj.translate();
    const k = orthoProj.scale();
    const rot = orthoProj.rotate().slice();
    let anchor = null;
    if (Math.hypot(x - cx, y - cy) < k * 0.94 && Math.hypot(x - cx, y - cy) < next * 0.94) {
      anchor = applyMatrix(transposeMatrix(eulerToMatrix(rot)), pointerToCameraVec(x, y, cx, cy, k));
    }
    orthoProj.scale(next);
    if (anchor) {
      if (Math.abs(rot[2] || 0) < 0.05) {
        // A north-up globe stays north-up while it zooms.
        const upright = uprightCameraFor(anchor, x, y, rot);
        if (upright) orthoProj.rotate(upright);
      } else {
        // A rolled globe keeps its roll: the shortest turn that holds the point.
        orthoProj.rotate(dragEuler(rot, applyMatrix(eulerToMatrix(rot), anchor), pointerToCameraVec(x, y, cx, cy, next)));
      }
    }
    requestRender();
    if (typeof options.onZoom === 'function') options.onZoom(next);
    if (anchor) notifyRotate();
  }

  // Drops any gesture in progress (a view change takes over the camera).
  function cancelGestures() {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = null;
    zoomSettling = false;
    isDragging = false;
    isPinching = false;
    drag = null;
  }

  // Wheel and pinch frames count as movement (light rendering); the resting
  // frame follows once the gesture has paused.
  function scheduleZoomSettle() {
    zoomSettling = true;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      zoomSettling = false;
      if (!isMoving()) settle();
    }, 160);
  }

  function onMouseDown(e) {
    if (e.button !== 0) return;
    beginDrag(e.clientX, e.clientY);
    canvas.style.cursor = 'grabbing';
    if (typeof window !== 'undefined') {
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    }
  }

  function onMouseMove(e) {
    if (!isDragging || !drag) return;
    const [x, y] = canvasPoint(e.clientX, e.clientY);
    trackPointer(x, y);
    moveDrag(x, y);
  }

  function onMouseUp() {
    if (!isDragging) return;
    canvas.style.cursor = 'grab';
    if (typeof window !== 'undefined') {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    }
    endDrag();
  }

  // Touch: one finger drags, two fingers pinch about their midpoint.
  let touchStartDist = 0;
  let touchStartScale = 0;

  function onTouchStart(e) {
    onTapStart(e);
    if (e.touches.length === 1) {
      isPinching = false;
      beginDrag(e.touches[0].clientX, e.touches[0].clientY);
    } else if (e.touches.length === 2) {
      if (morph) return;
      stopAnimation();
      isDragging = false;
      drag = null;
      isPinching = true;
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      touchStartDist = Math.hypot(dx, dy);
      touchStartScale = projectionType === 'robinson' ? robinsonScale : orthoProj.scale();
    }
  }

  function onTouchMove(e) {
    if (e.cancelable) e.preventDefault();

    if (e.touches.length === 1 && isDragging && drag) {
      const [x, y] = canvasPoint(e.touches[0].clientX, e.touches[0].clientY);
      trackPointer(x, y);
      moveDrag(x, y);
    } else if (e.touches.length === 2 && isPinching && touchStartDist > 0) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const [mx, my] = canvasPoint(
        (e.touches[0].clientX + e.touches[1].clientX) / 2,
        (e.touches[0].clientY + e.touches[1].clientY) / 2
      );
      zoomAt(mx, my, touchStartScale * (Math.hypot(dx, dy) / touchStartDist));
    }
  }

  function onTouchEnd(e) {
    if (e.type !== 'touchcancel') onTapEnd(e);
    if (e.touches.length === 0) {
      const wasPinching = isPinching;
      isPinching = false;
      touchStartDist = 0;
      if (isDragging) endDrag();
      else if (wasPinching) settle();
    } else if (e.touches.length === 1) {
      isPinching = false;
      beginDrag(e.touches[0].clientX, e.touches[0].clientY);
    }
  }

  // Wheel zoom toward the pointer. The step follows the wheel delta, so a
  // trackpad's stream of small deltas zooms as smoothly as a mouse wheel's notches.
  function onWheel(e) {
    if (e.cancelable) e.preventDefault();
    if (morph) return;
    stopAnimation();
    const delta = (e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY) || 0;
    const factor = Math.max(0.8, Math.min(1.25, Math.exp(-delta * 0.0012)));
    const [x, y] = canvasPoint(
      typeof e.clientX === 'number' ? e.clientX : orthoProj.translate()[0],
      typeof e.clientY === 'number' ? e.clientY : orthoProj.translate()[1]
    );
    const current = projectionType === 'robinson' && robinsonProj ? robinsonScale : orthoProj.scale();
    scheduleZoomSettle();
    zoomAt(x, y, current * factor);
  }

  // City dot hover (desktop) and tap (touch) labels
  function canvasPoint(clientX, clientY) {
    const r = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
    return r ? [clientX - r.left, clientY - r.top] : [clientX, clientY];
  }

  function onHoverMove(e) {
    if (isDragging || !placeDots.length) {
      if (!isDragging && hoveredPlace) setHoveredPlace(null);
      return;
    }
    const [x, y] = canvasPoint(e.clientX, e.clientY);
    const dot = placeDotAt(x, y, 10);
    canvas.style.cursor = dot ? 'pointer' : 'grab';
    setHoveredPlace(dot ? dot.place : null);
  }

  function onHoverLeave() {
    if (!isDragging) canvas.style.cursor = 'grab';
    setHoveredPlace(null);
  }

  let tapStart = null;
  function onTapStart(e) {
    tapStart = e.touches && e.touches.length === 1
      ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }

  function onTapEnd(e) {
    const t = e.changedTouches && e.changedTouches[0];
    if (!tapStart || !t || (e.touches && e.touches.length > 0)) return;
    const moved = Math.hypot(t.clientX - tapStart.x, t.clientY - tapStart.y);
    tapStart = null;
    if (moved > 8) return;
    const [x, y] = canvasPoint(t.clientX, t.clientY);
    const dot = placeDotAt(x, y, placeTapRadius);
    setHoveredPlace(dot ? dot.place : null);
  }

  // Attach event listeners
  canvas.addEventListener('mousemove', onHoverMove);
  canvas.addEventListener('mouseleave', onHoverLeave);
  canvas.addEventListener('mousedown', onMouseDown);
  canvas.addEventListener('touchstart', onTouchStart, { passive: false });
  canvas.addEventListener('touchmove', onTouchMove, { passive: false });
  canvas.addEventListener('touchend', onTouchEnd);
  canvas.addEventListener('touchcancel', onTouchEnd);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  // Optional ResizeObserver
  let resizeObserver = null;
  if (typeof ResizeObserver !== 'undefined' && containerElement && !options.fixedSize) {
    resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const cr = entry.contentRect;
        if (cr.width > 0 && cr.height > 0) {
          resize(cr.width, cr.height);
        }
      }
    });
    resizeObserver.observe(containerElement);
  }

  // Typical jet stream streaks (see src/wind.js). options.wind: false leaves them out.
  if (options.wind !== false && doc && ctx && canvas.parentElement && typeof doc.createElement === 'function') {
    try {
      windLayer = createWindLayer({
        document: doc,
        container: containerElement,
        before: canvas,
        reducedMotion: prefersReducedMotion,
        getView: () => ({
          width,
          height,
          dpr: typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1,
          project: windProjector(),
          atRest: !isMoving() && detailAlpha >= 1,
          strength: routeEmphasis
        })
      });
    } catch (e) {
      windLayer = null;
    }
  }

  // Screen position of a point for the wind layer, with a 0..1 weight that
  // fades streaks out toward the limb of the globe. null when out of sight.
  // Returns one such function per frame: the camera is read once, and `out`
  // may be passed in to be reused, as this runs a thousand times a frame.
  function windProjector() {
    const proj = getActiveProjection();
    if (projectionType === 'robinson') {
      return (lng, lat) => {
        const pt = proj([lng, lat]);
        return pt && isFinite(pt[0]) && isFinite(pt[1]) ? [pt[0], pt[1], 1] : null;
      };
    }
    const m = eulerToMatrix(proj.rotate());
    const [cx, cy] = proj.translate();
    const k = proj.scale();
    const toRad = Math.PI / 180;
    return (lng, lat, out = [0, 0, 0]) => {
      const c = Math.cos(lat * toRad);
      const a = c * Math.cos(lng * toRad);
      const b = c * Math.sin(lng * toRad);
      const z = Math.sin(lat * toRad);
      const cosDist = m[0] * a + m[1] * b + m[2] * z;
      if (cosDist < 0.12) return null;
      out[0] = cx + k * (m[3] * a + m[4] * b + m[5] * z);
      out[1] = cy - k * (m[6] * a + m[7] * b + m[8] * z);
      out[2] = Math.min(1, (cosDist - 0.12) / 0.3);
      return out;
    };
  }

  if (Array.isArray(options.places)) setPlaces(options.places);

  // Initial draw
  render();

  // Teardown routine
  function destroy() {
    stopAnimation();
    if (pendingRender !== null) cancelAnim(pendingRender);
    pendingRender = null;
    if (settleTimer) clearTimeout(settleTimer);

    canvas.removeEventListener('mousemove', onHoverMove);
    canvas.removeEventListener('mouseleave', onHoverLeave);
    canvas.removeEventListener('mousedown', onMouseDown);
    canvas.removeEventListener('touchstart', onTouchStart);
    canvas.removeEventListener('touchmove', onTouchMove);
    canvas.removeEventListener('touchend', onTouchEnd);
    canvas.removeEventListener('touchcancel', onTouchEnd);
    canvas.removeEventListener('wheel', onWheel);

    if (typeof window !== 'undefined') {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    }

    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }

    if (webglTerrain) {
      webglTerrain.destroy();
      webglTerrain = null;
    }
    if (windLayer) {
      windLayer.destroy();
      windLayer = null;
    }

    if (canvas.parentElement) {
      canvas.parentElement.removeChild(canvas);
    }
  }

  return {
    setRoute,
    recenter,
    rotateTo,
    lookAt,
    alignNorth,
    // Degrees the globe is rolled away from north-up; 0 on the flat map.
    getRoll: () => {
      if ((morph ? morph.target : projectionType) === 'robinson') return 0;
      return (morph && morph.globe ? morph.globe.rot : orthoProj.rotate())[2] || 0;
    },
    resize,
    setProjectionType,
    getProjectionType: () => (morph ? morph.target : projectionType),
    isUnrolling: () => morph !== null,
    getUnroll: () => (morph ? { t: morph.t, unroll: morph.unroll, target: morph.target } : null),
    getStraightLine: () => { const l = currentStraightLine(); return l ? { lengthKm: l.lengthKm, extraKm: l.extraKm } : null; },
    setViewportInsets,
    setRobinsonViewportInsets: setViewportInsets,
    setVerticalCenterRatio,
    getVerticalCenterRatio: () => verticalCenterRatio,
    destroy,
    render,
    requestRender,
    setDetailTopology,
    setEclipseOverlay, // [eclipse-overlay]
    // 0..1 opacity of the route line and plane, for overlays that take the stage.
    setRouteEmphasis: (alpha) => { routeEmphasis = Math.max(0, Math.min(1, Number(alpha))); render(); },
    // Call after web fonts load: label widths are re-measured.
    refreshFonts: () => { textWidths.clear(); placesVersion++; render(); },
    getFitScale: () => (projectionType === 'robinson' ? defaultRobinsonScale() : routeOrthoScale()),
    isMoving,
    setPlaces,
    getPlaceDots: () => placeDots.map((d) => ({ name: d.place.name, country: d.place.country, x: d.x, y: d.y, index: d.index, score: d.score, labeled: !!d.labeled })),
    getHoveredPlace: () => (hoveredPlace ? { name: hoveredPlace.name, country: hoveredPlace.country } : null),
    getRotation: () => getActiveProjection().rotate().slice(),
    getScale: () => getActiveProjection().scale(),
    getProjection: () => getActiveProjection(),
    getCanvas: () => canvas,
    // Terrain texture tier currently uploaded: 'none' | 'base' | 'hires' | 'ultra'.
    getTerrainTier: () => !webglTerrain || !webglTerrain.isLoaded() ? 'none'
      : webglTerrain.isUltra() ? 'ultra' : webglTerrain.isHiRes() ? 'hires' : 'base',
    getTerrain: () => webglTerrain,
    getWindLayer: () => windLayer
  };
}
