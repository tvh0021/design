/**
 * Rotation helpers for the globe camera.
 *
 * d3-geo describes the camera as three Euler angles, rotate([lambda, phi, gamma]).
 * Dragging, gliding and turning are easier on rotation matrices and unit
 * quaternions, so this module converts between the three. The conventions
 * match d3-geo exactly: a geographic unit vector g = (cos lat cos lng,
 * cos lat sin lng, sin lat) maps to r = M g, where r = (toward the viewer,
 * screen right, screen up) for the orthographic projection.
 */

const RAD = Math.PI / 180;

/** Geographic [lng, lat] in degrees -> unit vector. */
export function geoToVec(lng, lat) {
  const phi = lat * RAD;
  const lam = lng * RAD;
  const c = Math.cos(phi);
  return [c * Math.cos(lam), c * Math.sin(lam), Math.sin(phi)];
}

/** Unit vector -> [lng, lat] in degrees. */
export function vecToGeo(v) {
  return [Math.atan2(v[1], v[0]) / RAD, Math.asin(Math.max(-1, Math.min(1, v[2]))) / RAD];
}

/** d3 rotate([lambda, phi, gamma]) (degrees) -> row-major 3x3 matrix M. */
export function eulerToMatrix(euler) {
  const l = (euler[0] || 0) * RAD;
  const p = (euler[1] || 0) * RAD;
  const g = (euler[2] || 0) * RAD;
  const cl = Math.cos(l), sl = Math.sin(l);
  const cp = Math.cos(p), sp = Math.sin(p);
  const cg = Math.cos(g), sg = Math.sin(g);
  // M = Rgamma * Rphi * Rlambda
  return [
    cp * cl, -cp * sl, -sp,
    sl * cg - sp * cl * sg, cl * cg + sp * sl * sg, -cp * sg,
    sp * cl * cg + sl * sg, -sp * sl * cg + cl * sg, cp * cg
  ];
}

/** Row-major rotation matrix -> d3 Euler angles in degrees. */
export function matrixToEuler(m) {
  const phi = -Math.asin(Math.max(-1, Math.min(1, m[2])));
  let lambda;
  let gamma;
  if (Math.abs(m[2]) > 1 - 1e-12) {
    // View centre on a pole: lambda and gamma turn about the same axis.
    gamma = 0;
    lambda = Math.atan2(m[3], m[4]);
  } else {
    lambda = Math.atan2(-m[1], m[0]);
    gamma = Math.atan2(-m[5], m[8]);
  }
  const clean = (x) => (Math.abs(x) < 1e-9 ? 0 : x);
  return [clean(lambda / RAD), clean(phi / RAD), clean(gamma / RAD)];
}

export function multiplyMatrix(a, b) {
  const out = new Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return out;
}

export function transposeMatrix(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

export function applyMatrix(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2]
  ];
}

/** Shortest rotation (matrix) taking unit vector a onto unit vector b. */
export function rotationBetween(a, b) {
  const ax = a[1] * b[2] - a[2] * b[1];
  const ay = a[2] * b[0] - a[0] * b[2];
  const az = a[0] * b[1] - a[1] * b[0];
  const s = Math.hypot(ax, ay, az);
  const c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  if (s < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  return axisAngleMatrix([ax / s, ay / s, az / s], Math.atan2(s, c));
}

export function axisAngleMatrix(axis, angle) {
  const [x, y, z] = axis;
  const c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
  return [
    t * x * x + c, t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c
  ];
}

/** Rotation matrix -> unit quaternion [w, x, y, z]. */
export function matrixToQuat(m) {
  const tr = m[0] + m[4] + m[8];
  let w, x, y, z;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    w = s / 4; x = (m[7] - m[5]) / s; y = (m[2] - m[6]) / s; z = (m[3] - m[1]) / s;
  } else if (m[0] > m[4] && m[0] > m[8]) {
    const s = Math.sqrt(1 + m[0] - m[4] - m[8]) * 2;
    w = (m[7] - m[5]) / s; x = s / 4; y = (m[1] + m[3]) / s; z = (m[2] + m[6]) / s;
  } else if (m[4] > m[8]) {
    const s = Math.sqrt(1 + m[4] - m[0] - m[8]) * 2;
    w = (m[2] - m[6]) / s; x = (m[1] + m[3]) / s; y = s / 4; z = (m[5] + m[7]) / s;
  } else {
    const s = Math.sqrt(1 + m[8] - m[0] - m[4]) * 2;
    w = (m[3] - m[1]) / s; x = (m[2] + m[6]) / s; y = (m[5] + m[7]) / s; z = s / 4;
  }
  return [w, x, y, z];
}

export function quatToMatrix(q) {
  const [w, x, y, z] = q;
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)
  ];
}

/** Spherical interpolation between two unit quaternions along the short way. */
export function slerpQuat(a, b, t) {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  let sign = 1;
  if (dot < 0) { dot = -dot; sign = -1; }
  let ka, kb;
  if (dot > 0.9995) {
    ka = 1 - t; kb = t;
  } else {
    const theta = Math.acos(Math.min(1, dot));
    const s = Math.sin(theta);
    ka = Math.sin((1 - t) * theta) / s;
    kb = Math.sin(t * theta) / s;
  }
  const out = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) out[i] = ka * a[i] + kb * sign * b[i];
  const n = Math.hypot(out[0], out[1], out[2], out[3]) || 1;
  return out.map((v) => v / n);
}

/** Angle in degrees between two camera orientations given as Euler angles. */
export function angleBetweenEulers(a, b) {
  const qa = matrixToQuat(eulerToMatrix(a));
  const qb = matrixToQuat(eulerToMatrix(b));
  const dot = Math.abs(qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3]);
  return 2 * Math.acos(Math.min(1, dot)) / RAD;
}

/** Euler angles a fraction t of the way from a to b, by the shortest turn. */
export function interpolateEulers(a, b, t) {
  const qa = matrixToQuat(eulerToMatrix(a));
  const qb = matrixToQuat(eulerToMatrix(b));
  return matrixToEuler(quatToMatrix(slerpQuat(qa, qb, t)));
}

/**
 * Unit vector, in the camera frame (toward viewer, right, up), under a pointer
 * at (px, py) for a globe of radius `scale` centred at (cx, cy). Points off
 * the disc are pulled back onto the limb so a drag can continue past the edge.
 */
export function pointerToCameraVec(px, py, cx, cy, scale) {
  let x = (px - cx) / scale;
  let y = -(py - cy) / scale;
  const r2 = x * x + y * y;
  const limit = 0.985;
  if (r2 > limit * limit) {
    const k = limit / Math.sqrt(r2);
    x *= k; y *= k;
  }
  return [Math.sqrt(Math.max(0, 1 - x * x - y * y)), x, y];
}

/**
 * Camera Euler angles after dragging: the geographic point that sat under
 * `from` (camera-frame vector at drag start, orientation startEuler) now sits
 * under `to`.
 */
export function dragEuler(startEuler, from, to) {
  const m0 = eulerToMatrix(startEuler);
  return matrixToEuler(multiplyMatrix(rotationBetween(from, to), m0));
}
