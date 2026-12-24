/**
 * Fast stroking of the fixed map lines: coastlines, borders and graticule.
 *
 * d3.geoPath projects, clips and resamples every point again on each frame.
 * These lines never change, so their unit vectors and Robinson rows are worked
 * out once and a frame is one matrix product (globe) or one shift (flat map)
 * per point. Long stretches are subdivided up front along the great circle, so
 * they bend as d3 would bend them. Only for strokes: nothing here closes a
 * clipped area, so a filled shape still needs d3.geoPath.
 */

import { eulerToMatrix, geoToVec, vecToGeo } from './rotation.js';

/** No stretch of a prepared line is longer than this many degrees of arc. */
const MAX_STEP_DEG = 1;
/** Stretches wholly outside the canvas by more than this many px are skipped. */
const MARGIN = 8;

function collectLines(geo, out) {
  if (!geo) return out;
  switch (geo.type) {
    case 'FeatureCollection': geo.features.forEach((f) => collectLines(f, out)); break;
    case 'Feature': collectLines(geo.geometry, out); break;
    case 'GeometryCollection': geo.geometries.forEach((g) => collectLines(g, out)); break;
    case 'LineString': out.push(geo.coordinates); break;
    case 'MultiLineString':
    case 'Polygon': geo.coordinates.forEach((l) => out.push(l)); break;
    case 'MultiPolygon': geo.coordinates.forEach((p) => p.forEach((l) => out.push(l))); break;
    default: break;
  }
  return out;
}

/**
 * Prepares a GeoJSON object for traceGlobe and traceFlat.
 * @param {object} geo
 * @param {(latDeg: number) => [number, number]} [row]  unit Robinson row, see buildRobinsonRows
 * @returns {Array<{ n: number, xyz: Float64Array, flat: Float64Array | null }>}
 */
export function prepareLines(geo, row = null) {
  return collectLines(geo, []).filter((line) => line.length > 1).map((line) => {
    const vecs = [];
    const lngLat = [];
    let prev = null;
    for (const c of line) {
      const v = geoToVec(c[0], c[1]);
      if (prev) {
        const angle = Math.acos(Math.max(-1, Math.min(1, prev[0] * v[0] + prev[1] * v[1] + prev[2] * v[2])));
        const steps = Math.ceil(angle * 180 / Math.PI / MAX_STEP_DEG);
        const s = Math.sin(angle);
        for (let i = 1; i < steps && s > 1e-9; i++) {
          const a = Math.sin(angle * (1 - i / steps)) / s;
          const b = Math.sin(angle * i / steps) / s;
          const m = [a * prev[0] + b * v[0], a * prev[1] + b * v[1], a * prev[2] + b * v[2]];
          vecs.push(m);
          lngLat.push(vecToGeo(m));
        }
      }
      vecs.push(v);
      lngLat.push(c);
      prev = v;
    }
    const n = vecs.length;
    const xyz = new Float64Array(n * 3);
    const flat = row ? new Float64Array(n * 3) : null;
    for (let i = 0; i < n; i++) {
      xyz.set(vecs[i], i * 3);
      if (flat) {
        const r = row(lngLat[i][1]);
        flat[i * 3] = lngLat[i][0];
        flat[i * 3 + 1] = r[0] / 180;
        flat[i * 3 + 2] = r[1];
      }
    }
    return { n, xyz, flat };
  });
}

/**
 * Adds the visible part of the lines to ctx's current path, as seen on the
 * globe with d3 Euler angles `rot`, centre (cx, cy) and radius k. Lines end
 * exactly on the horizon.
 */
export function traceGlobe(ctx, lines, rot, cx, cy, k, width, height) {
  const m = eulerToMatrix(rot);
  const m0 = m[0], m1 = m[1], m2 = m[2];
  const m3 = m[3] * k, m4 = m[4] * k, m5 = m[5] * k;
  const m6 = m[6] * k, m7 = m[7] * k, m8 = m[8] * k;
  const xMax = width + MARGIN;
  const yMax = height + MARGIN;
  for (let l = 0; l < lines.length; l++) {
    const { n, xyz } = lines[l];
    let pen = false; // the canvas path currently ends at the previous point
    let pd = -1, px = 0, py = 0;
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      const a = xyz[j], b = xyz[j + 1], c = xyz[j + 2];
      const d = m0 * a + m1 * b + m2 * c;
      const x = m3 * a + m4 * b + m5 * c; // offsets from the centre, y up
      const y = m6 * a + m7 * b + m8 * c;
      if (i > 0 && (d >= 0 || pd >= 0)) {
        let x0 = px, y0 = py, x1 = x, y1 = y;
        if (d < 0 || pd < 0) {
          // Where the stretch meets the horizon.
          const t = pd / (pd - d);
          let hx = px + (x - px) * t;
          let hy = py + (y - py) * t;
          const s = k / (Math.hypot(hx, hy) || 1);
          hx *= s; hy *= s;
          if (pd < 0) { x0 = hx; y0 = hy; } else { x1 = hx; y1 = hy; }
        }
        x0 += cx; x1 += cx; y0 = cy - y0; y1 = cy - y1;
        if ((x0 < -MARGIN && x1 < -MARGIN) || (x0 > xMax && x1 > xMax)
          || (y0 < -MARGIN && y1 < -MARGIN) || (y0 > yMax && y1 > yMax)) {
          pen = false;
        } else {
          if (!pen) ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
          pen = d >= 0;
        }
      } else {
        pen = false;
      }
      pd = d; px = x; py = y;
    }
  }
}

/**
 * The same on the flat Robinson map: (centerLng, 0) sits at (ox, oy), k is the
 * projection scale. A stretch across the map's edge is split at the edge.
 */
export function traceFlat(ctx, lines, centerLng, ox, oy, k, width, height) {
  const xMax = width + MARGIN;
  const yMax = height + MARGIN;
  for (let l = 0; l < lines.length; l++) {
    const { n, flat } = lines[l];
    let pen = false;
    let pr = 0, px = 0, py = 0;
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      let rel = flat[j] - centerLng;
      if (rel > 180) rel -= 360; else if (rel < -180) rel += 360;
      const half = k * flat[j + 1]; // px per degree of longitude on this parallel
      const x = ox + half * rel;
      const y = oy - k * flat[j + 2];
      if (i > 0) {
        if (Math.abs(rel - pr) > 180) {
          const side = pr > 0 ? 180 : -180;
          const span = Math.abs(side - pr) + Math.abs(-side - rel);
          const t = span > 0 ? Math.abs(side - pr) / span : 0;
          const ye = py + (y - py) * t;
          if (!pen) ctx.moveTo(px, py);
          ctx.lineTo(ox + half * side, ye);
          ctx.moveTo(ox - half * side, ye);
          ctx.lineTo(x, y);
          pen = true;
        } else if ((px < -MARGIN && x < -MARGIN) || (px > xMax && x > xMax)
          || (py < -MARGIN && y < -MARGIN) || (py > yMax && y > yMax)) {
          pen = false;
        } else {
          if (!pen) ctx.moveTo(px, py);
          ctx.lineTo(x, y);
          pen = true;
        }
      }
      pr = rel; px = x; py = y;
    }
  }
}
