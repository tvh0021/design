/**
 * Close-up terrain in tiles.
 *
 * The whole-earth texture (4096 px around the equator) is always drawn. Where
 * the view shows more detail than it holds, 512 px tiles cut from the 8k
 * (level 1) and 16k (level 2) maps are laid over it. Only tiles in view are
 * fetched, and they share one atlas texture of fixed size, so memory does not
 * grow with zoom. Each level is the next one's half-size copy, so the shader
 * blends between levels where a mipmapped texture would blend between mipmaps.
 */

/** Map pixels across one tile. */
const TILE = 512;
/** A tile in the atlas: one more pixel on each side, so filtering never reaches the next tile. */
const SLOT = TILE + 2;
/** Margin of a tile file, in px (see scripts/build_tiles.sh). */
const FILE_MARGIN = 16;
const ATLAS_COLS = 8;
/** Room for the worst view of a 2560 x 1340 window at 2x: about 90 level 2 and 30 level 1 tiles. */
const ATLAS_ROWS = 15;
const PAGE_W = 32;
const PAGE_H = 24;
/** A level is fetched once the view exceeds the one below by this much; before that its share of the blend is too faint to see. */
const WORTH = 1.12;
const MAX_LOADING = 6;
const MAX_TRIES = 3;

const tilesAcross = (level) => 2 ** (level + 3);
/** Texels per radian of longitude held by a level; level 0 is the whole-earth texture. */
const texelsPerRadian = (level) => tilesAcross(level) * TILE / (2 * Math.PI);
/** First row of a level in the page table: level 2 on top, level 1 under it. */
const pageRow = (level) => (level === 2 ? 0 : 16);

/** Leans the blend toward the finer level, to match how crisp a mipmapped texture looks. */
const SHARPEN = 1.2;

/** GLSL: detail(base, uv, pxPerRadian) returns base with the tiles laid over it. */
export const TILE_GLSL = `
    uniform sampler2D u_atlas;
    uniform sampler2D u_page; // per tile: atlas column, atlas row, unused, 1 when in place
    uniform bool u_fineOnly;  // level 2 alone will do for the whole view

    vec4 tileTexel(vec2 uv, vec2 tiles, float pageRow) {
      vec2 p = clamp(uv * tiles * ${TILE}.0, vec2(0.5), tiles * ${TILE}.0 - 0.5);
      vec2 t = floor(p / ${TILE}.0);
      vec4 slot = texture2D(u_page, (t + vec2(0.5, pageRow + 0.5)) / vec2(${PAGE_W}.0, ${PAGE_H}.0));
      vec2 at = floor(slot.xy * 255.0 + 0.5) * ${SLOT}.0 + 1.0 + p - t * ${TILE}.0;
      return vec4(texture2D(u_atlas, at / vec2(${ATLAS_COLS * SLOT}.0, ${ATLAS_ROWS * SLOT}.0)).rgb, slot.a);
    }

    vec3 detail(vec3 base, vec2 uv, float pxPerRadian) {
      float level = log2(max(pxPerRadian * ${SHARPEN}, 1.0) / ${texelsPerRadian(0).toFixed(4)});
      if (level > 0.0) {
        vec4 t = tileTexel(uv, vec2(${tilesAcross(1)}.0, ${tilesAcross(1) / 2}.0), ${pageRow(1)}.0);
        base = mix(base, t.rgb, t.a * min(level, 1.0));
      }
      if (level > 1.0) {
        vec4 t = tileTexel(uv, vec2(${tilesAcross(2)}.0, ${tilesAcross(2) / 2}.0), ${pageRow(2)}.0);
        base = mix(base, t.rgb, t.a * min(level - 1.0, 1.0));
      }
      return base;
    }

    // detail() for such a view: one tile, or what stands in for it until it is in place.
    vec3 fineDetail(sampler2D whole, vec2 uv) {
      vec4 t = tileTexel(uv, vec2(${tilesAcross(2)}.0, ${tilesAcross(2) / 2}.0), ${pageRow(2)}.0);
      if (t.a < 0.5) t = tileTexel(uv, vec2(${tilesAcross(1)}.0, ${tilesAcross(1) / 2}.0), ${pageRow(1)}.0);
      if (t.a < 0.5) t = texture2D(whole, uv, -16.0); // full-size level: this close it is always magnified
      return t.rgb;
    }
`;

/**
 * The tiles a view needs: coarse level first, nearest the middle first.
 * @param {(pt: [number, number]) => [number, number] | null} invert  screen px -> [lng, lat]
 * @param {(x: number, y: number, lat: number) => number} density  device px per radian of
 *   the terrain map at a screen point, in the direction that is squeezed most
 * @returns {Array<{ level: number, x: number, y: number }>} with `fineOnly` set when
 *   level 2 alone will do for the whole view
 */
export function tilesInView(invert, width, height, density, maxLevel = 2) {
  const found = new Map();
  let fineOnly = maxLevel === 2;
  const nx = 40;
  const ny = 24;
  for (let j = 0; j <= ny; j++) {
    for (let i = 0; i <= nx; i++) {
      const px = width * i / nx;
      const py = height * j / ny;
      const g = invert([px, py]);
      if (!g || !Number.isFinite(g[0]) || !(Math.abs(g[1]) <= 90)) { fineOnly = false; continue; }
      const d = density(px, py, g[1]) * SHARPEN;
      if (d < texelsPerRadian(2) * 0.8) fineOnly = false; // from here on level 1 adds nothing to see
      const far = Math.hypot(px - width / 2, py - height / 2);
      for (let level = 1; level <= maxLevel && d > texelsPerRadian(level - 1) * WORTH; level++) {
        const n = tilesAcross(level);
        const x = Math.floor((((g[0] + 540) % 360) / 360) * n) % n;
        const y = Math.min(n / 2 - 1, Math.floor((90 - g[1]) / 180 * n / 2));
        const key = `${level}/${x}-${y}`;
        const seen = found.get(key);
        if (!seen) found.set(key, { key, level, x, y, far });
        else if (far < seen.far) seen.far = far;
      }
    }
  }
  const room = ATLAS_COLS * ATLAS_ROWS;
  const list = [...found.values()].sort((a, b) => a.level - b.level || a.far - b.far).slice(0, room);
  list.fineOnly = fineOnly && found.size <= room;
  return list;
}

/**
 * Fetches, decodes and keeps the tiles of one WebGL context.
 * @param {WebGLRenderingContext} gl
 * @param {object} config
 * @param {string} config.url         folder holding LEVEL/X-Y.jpg
 * @param {Function} config.onTile    called after a tile has been placed
 */
export function createTileLayer(gl, { url, onTile }) {
  const tiles = new Map(); // key -> { slot, used, state: 'loading' | 'ready' | 'failed', tries }
  const page = new Uint8Array(PAGE_W * PAGE_H * 4);
  const free = Array.from({ length: ATLAS_COLS * ATLAS_ROWS }, (_, i) => i);
  const pageTexture = gl.createTexture();
  const atlas = gl.createTexture();
  const base = new URL(`${url}/`, document.baseURI).href;
  const landed = []; // decoded, waiting for their frame
  let wanted = [];
  let atlasReady = false;
  let noRoom = false; // the GPU had no memory for the atlas: stay with the whole-earth texture
  let loading = 0;
  let clock = 0;
  let frame = null;
  let worker = null;
  let destroyed = false;

  function setup(unit, texture, filter, w, h, data) {
    gl.activeTexture(unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, wrap, gl.CLAMP_TO_EDGE);
    for (const f of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, f, filter);
    gl.activeTexture(gl.TEXTURE0);
  }
  setup(gl.TEXTURE2, pageTexture, gl.NEAREST, PAGE_W, PAGE_H, page);
  setup(gl.TEXTURE3, atlas, gl.LINEAR, 1, 1, null); // full size once a tile is wanted

  function startWorker() {
    try {
      worker = new Worker(new URL('./image-worker.js', import.meta.url));
      worker.onmessage = (e) => receive(e.data.key, e.data.image);
      worker.onerror = () => { // no worker here: give its tiles back to the queue, decoded on this thread
        worker.terminate();
        worker = null;
        const here = new Set(landed.map(([key]) => key));
        for (const [key, t] of tiles) if (t.state === 'loading' && !here.has(key)) tiles.delete(key);
        loading = 0;
        pump();
      };
    } catch (e) {
      worker = null;
    }
  }

  function request({ key, level, x, y }) {
    // Files at the map's edge have no margin on that side, and need none.
    const left = x > 0 ? FILE_MARGIN - 1 : 0;
    const top = y > 0 ? FILE_MARGIN - 1 : 0;
    const right = x < tilesAcross(level) - 1 ? 1 : 0;
    const bottom = y < tilesAcross(level) / 2 - 1 ? 1 : 0;
    const crop = [left, top, TILE + (x > 0 ? 1 : 0) + right, TILE + (y > 0 ? 1 : 0) + bottom];
    const src = `${base}${key}.jpg`;
    if (worker) { worker.postMessage({ key, url: src, crop }); return; }
    fetch(src).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP error ${r.status}`))))
      .then((blob) => createImageBitmap(blob, ...crop))
      .then((image) => receive(key, image), () => receive(key, null));
  }

  function setPage(key, slot) {
    const [level, x, y] = key.split(/[/-]/).map(Number);
    page.set(slot === null ? [0, 0, 0, 0] : [slot % ATLAS_COLS, Math.floor(slot / ATLAS_COLS), 0, 255],
      ((y + pageRow(level)) * PAGE_W + x) * 4);
  }

  // A free place in the atlas, or the one unused longest; null while every tile held is in view.
  function takeSlot() {
    if (free.length) return free.pop();
    let oldest = null;
    for (const [key, t] of tiles) {
      if (t.state === 'ready' && t.used < clock && (!oldest || t.used < oldest[1].used)) oldest = [key, t];
    }
    if (!oldest) return null;
    tiles.delete(oldest[0]);
    setPage(oldest[0], null);
    return oldest[1].slot;
  }

  function pump() {
    for (const want of wanted) {
      if (loading >= MAX_LOADING) return;
      const t = tiles.get(want.key);
      if (t && (t.state !== 'failed' || t.tries >= MAX_TRIES)) continue;
      tiles.set(want.key, { slot: null, used: clock, state: 'loading', tries: (t ? t.tries : 0) + 1 });
      loading++;
      request(want);
    }
  }

  function receive(key, image) {
    const t = tiles.get(key);
    if (destroyed || !t || t.state !== 'loading') { if (image) image.close(); return; }
    loading--;
    if (!image) t.state = 'failed';
    else if (t.used < clock) { tiles.delete(key); image.close(); } // the view has moved on
    else {
      landed.push([key, image]);
      if (frame === null) frame = requestAnimationFrame(place);
    }
    pump();
  }

  // One tile goes up per frame, so bringing them in never holds up a drag.
  function place() {
    frame = null;
    const [key, image] = landed.shift();
    const t = tiles.get(key);
    const slot = takeSlot();
    if (slot === null) tiles.delete(key);
    else {
      t.slot = slot;
      t.state = 'ready';
      setPage(key, slot);
      const [, x, y] = key.split(/[/-]/).map(Number);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.activeTexture(gl.TEXTURE3);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, (slot % ATLAS_COLS) * SLOT + (x > 0 ? 0 : 1),
        Math.floor(slot / ATLAS_COLS) * SLOT + (y > 0 ? 0 : 1), gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.activeTexture(gl.TEXTURE2);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PAGE_W, PAGE_H, gl.RGBA, gl.UNSIGNED_BYTE, page);
      gl.activeTexture(gl.TEXTURE0);
      onTile();
    }
    image.close();
    if (landed.length) frame = requestAnimationFrame(place);
  }

  return {
    /** Names the tiles of the current view; missing ones are fetched. */
    want(list) {
      wanted = noRoom ? [] : list;
      clock++;
      if (!wanted.length) return;
      if (!atlasReady) {
        // Clear old errors first. Bounded: a lost context reports one forever.
        for (let n = 0; n < 8 && gl.getError() !== gl.NO_ERROR; n++) { /* drain */ }
        setup(gl.TEXTURE3, atlas, gl.LINEAR, ATLAS_COLS * SLOT, ATLAS_ROWS * SLOT, null);
        if (gl.getError() === gl.OUT_OF_MEMORY) { noRoom = true; wanted = []; return; }
        startWorker();
        atlasReady = true;
      }
      for (const w of list) {
        const t = tiles.get(w.key);
        if (t && t.state === 'failed' && t.used < clock - 1) tiles.delete(w.key); // back in view: try again
        else if (t) t.used = clock;
      }
      pump();
    },
    /** True when the shader may use fineDetail(). */
    fineOnly: () => !!wanted.fineOnly,
    /** Tiles of the current view not in place yet. */
    pending: () => wanted.filter((w) => {
      const t = tiles.get(w.key);
      return !t || t.state === 'loading' || (t.state === 'failed' && t.tries < MAX_TRIES);
    }).length,
    /** Finest level with a tile of the current view in place. */
    level: () => wanted.reduce((m, w) => (tiles.get(w.key)?.state === 'ready' ? Math.max(m, w.level) : m), 0),
    destroy() {
      destroyed = true;
      if (worker) worker.terminate();
      if (frame !== null) cancelAnimationFrame(frame);
      for (const [, image] of landed) image.close();
      gl.deleteTexture(atlas);
      gl.deleteTexture(pageTexture);
    }
  };
}
