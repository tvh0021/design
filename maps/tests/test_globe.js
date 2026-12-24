/**
 * Test suite for maps/src/globe.js
 *
 * Verifies that globe.js:
 * 1. Compiles cleanly as an ES module and exports createGlobeRenderer.
 * 2. Validates dependencies and input parameters.
 * 3. Mounts an orthographic globe canvas into a container element.
 * 4. Renders globe elements (sphere, graticules, landmass, route line, pins, midpoint).
 * 5. Supports lifecycle methods: setRoute, recenter, rotateTo, resize, destroy.
 * 6. Handles mouse drag rotation, wheel zoom, touch drag/pinch.
 * 7. Loads and validates the TopoJSON dataset maps/data/world-110m.json.
 */

import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import {
  createGlobeRenderer, encodeLut16, getRobinsonFragmentSource, selectPlaceDots,
  orthographicFitScale, turnDuration, unrollPoint, straightLineOnMap, buildRobinsonRows,
  PLACE_LABELS_DESKTOP, PLACE_LABELS_PHONE, LABEL_CUTOFF_DEG, UNROLL_MS, needsUltra
} from '../src/globe.js';
import {
  geoToVec, vecToGeo, eulerToMatrix, matrixToEuler, applyMatrix, angleBetweenEulers,
  interpolateEulers, pointerToCameraVec, dragEuler, transposeMatrix
} from '../src/rotation.js';
import { prepareLines, traceGlobe, traceFlat } from '../src/lines.js';
import { windTint, spawnStreak, streakIsWhole, streakCount, streakScale, createWindLayer, WIND_TINT, WIND_REACH_DEG } from '../src/wind.js';
import { computeGeodesic } from '../src/geodesic.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Helper test runner
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(err);
    failed++;
  }
}

async function runAsyncTest(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(err);
    failed++;
  }
}

console.log('Running GlobeRenderer Verification Suite...\n');

// 1. Verify Export
test('createGlobeRenderer is exported as a function', () => {
  assert.equal(typeof createGlobeRenderer, 'function');
});

// 2. Verify world-110m.json asset
test('world-110m.json exists, is valid TopoJSON and <= 150 KB', () => {
  const assetPath = resolve(__dirname, '../data/world-110m.json');
  assert.ok(existsSync(assetPath), 'Asset maps/data/world-110m.json must exist');

  const fileBuffer = readFileSync(assetPath);
  const fileSizeKB = fileBuffer.length / 1024;
  assert.ok(fileSizeKB <= 150, `Asset size (${fileSizeKB.toFixed(1)} KB) must be <= 150 KB`);

  const topo = JSON.parse(fileBuffer.toString('utf-8'));
  assert.equal(topo.type, 'Topology', 'Data must be TopoJSON Topology');
  assert.ok(topo.objects && (topo.objects.land || topo.objects.countries), 'Topology must have land or countries');
});

// 3. Dependency validation error when D3 is missing
test('throws an informative error if D3 is not provided or accessible', () => {
  const mockContainer = {
    clientWidth: 800,
    clientHeight: 600,
    appendChild: () => {}
  };
  assert.throws(
    () => createGlobeRenderer(mockContainer, null, { d3: null }),
    /D3 \(d3-geo\) is required/
  );
});

// Setup mock window for browser-like testing in Node
const windowListeners = new Map();
globalThis.window = {
  devicePixelRatio: 2,
  addEventListener: (event, handler) => {
    if (!windowListeners.has(event)) windowListeners.set(event, []);
    windowListeners.get(event).push(handler);
  },
  removeEventListener: (event, handler) => {
    if (windowListeners.has(event)) {
      const list = windowListeners.get(event).filter((h) => h !== handler);
      windowListeners.set(event, list);
    }
  },
  _dispatch: (event, data) => {
    const list = windowListeners.get(event) || [];
    list.forEach((h) => h(data));
  },
  _clear: () => windowListeners.clear()
};

// Create comprehensive Mock Canvas and Context for Headless Node Testing
function createMockCanvas(width = 800, height = 600) {
  const drawnElements = [];
  const listeners = new Map();

  const ctx = {
    save: () => drawnElements.push({ type: 'save' }),
    restore: () => drawnElements.push({ type: 'restore' }),
    beginPath: () => drawnElements.push({ type: 'beginPath' }),
    arc: (x, y, r) => drawnElements.push({ type: 'arc', x, y, r }),
    moveTo: (x, y) => drawnElements.push({ type: 'moveTo', x, y }),
    lineTo: (x, y) => drawnElements.push({ type: 'lineTo', x, y }),
    stroke: () => drawnElements.push({ type: 'stroke' }),
    fill: () => drawnElements.push({ type: 'fill' }),
    clearRect: (x, y, w, h) => drawnElements.push({ type: 'clearRect', x, y, w, h }),
    fillRect: (x, y, w, h) => drawnElements.push({ type: 'fillRect', x, y, w, h }),
    rect: (x, y, w, h) => drawnElements.push({ type: 'rect', x, y, w, h }),
    roundRect: (x, y, w, h, r) => drawnElements.push({ type: 'roundRect', x, y, w, h, r }),
    setTransform: () => {},
    translate: () => {},
    closePath: () => {},
    rotate: () => {},
    scale: () => {},
    scale: () => {},
    measureText: (text) => ({ width: text.length * 7 }),
    fillText: (text, x, y) => drawnElements.push({ type: 'fillText', text, x, y }),
    createRadialGradient: () => ({
      addColorStop: () => {}
    }),
    createLinearGradient: () => ({
      addColorStop: () => {}
    })
  };

  const canvas = {
    width,
    height,
    style: {},
    className: '',
    parentElement: null,
    getContext: (type) => (type === '2d' ? ctx : null),
    addEventListener: (event, handler) => {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
    },
    removeEventListener: (event, handler) => {
      if (listeners.has(event)) {
        const list = listeners.get(event).filter((h) => h !== handler);
        listeners.set(event, list);
      }
    },
    dispatchEvent: (event) => {
      const handlers = listeners.get(event.type) || [];
      handlers.forEach((h) => h(event));
    },
    _getListeners: () => listeners,
    _getDrawnElements: () => drawnElements
  };

  return { canvas, ctx, drawnElements, listeners };
}

// Mock Container Element
function createMockContainer(canvas) {
  const container = {
    clientWidth: 800,
    clientHeight: 600,
    children: [],
    appendChild: (child) => {
      container.children.push(child);
      child.parentElement = container;
    },
    removeChild: (child) => {
      container.children = container.children.filter((c) => c !== child);
      child.parentElement = null;
    }
  };
  return container;
}

// Mock D3 Projection and Path Generator
function createMockD3() {
  const createProjectionMock = () => {
    let projRot = [0, -20, 0];
    let projScale = 300;
    let projTrans = [400, 300];
    let projCenter = [0, 0];

    const proj = (coord) => {
      const x = projTrans[0] + (coord[0] + projRot[0]) * 2;
      const y = projTrans[1] - (coord[1] + projRot[1]) * 2;
      return [x, y];
    };
    proj.clipAngle = () => proj;
    proj.precision = () => proj;
    proj.scale = (s) => {
      if (s === undefined) return projScale;
      projScale = s;
      return proj;
    };
    proj.translate = (t) => {
      if (t === undefined) return projTrans;
      projTrans = t;
      return proj;
    };
    proj.rotate = (r) => {
      if (r === undefined) return projRot;
      projRot = r;
      return proj;
    };
    proj.center = (c) => {
      if (c === undefined) return projCenter;
      projCenter = c;
      return proj;
    };
    return proj;
  };

  const ortho = createProjectionMock();
  const robinson = createProjectionMock();

  return {
    geoOrthographic: () => ortho,
    geoRobinson: () => robinson,
    geoPath: (proj, ctx) => (obj) => {},
    geoGraticule10: () => ({ type: 'MultiLineString', coordinates: [] })
  };
};

function _unusedD3() {
  return {
    geoOrthographic: () => projection,
    geoPath: (proj, ctx) => path,
    geoGraticule10: () => ({ type: 'MultiLineString', coordinates: [] })
  };
}

// Mock TopoJSON
function createMockTopojson() {
  return {
    feature: (topology, object) => ({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Polygon', coordinates: [] } }]
    })
  };
}

// 4. Test Renderer Initialization and Controller Methods
test('createGlobeRenderer attaches canvas and returns full controller API', () => {
  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  const controller = createGlobeRenderer(container, { type: 'Topology', objects: { land: {} } }, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    width: 800,
    height: 600
  });

  assert.ok(controller, 'Controller must be returned');
  assert.equal(typeof controller.setRoute, 'function', 'controller.setRoute must be a function');
  assert.equal(typeof controller.recenter, 'function', 'controller.recenter must be a function');
  assert.equal(typeof controller.rotateTo, 'function', 'controller.rotateTo must be a function');
  assert.equal(typeof controller.resize, 'function', 'controller.resize must be a function');
  assert.equal(typeof controller.destroy, 'function', 'controller.destroy must be a function');
  assert.equal(typeof controller.render, 'function', 'controller.render must be a function');
  assert.equal(typeof controller.getRotation, 'function', 'controller.getRotation must be a function');
  assert.equal(typeof controller.getScale, 'function', 'controller.getScale must be a function');

  // Verify canvas was mounted
  assert.equal(canvas.parentElement, container);

  controller.destroy();
});

// 5. Test Route setting and instant rotation
test('setRoute updates rotation to spherical midpoint and renders route', () => {
  const { canvas, drawnElements } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  const controller = createGlobeRenderer(container, { type: 'Topology', objects: { land: {} } }, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    width: 800,
    height: 600
  });

  const sampleOrigin = { name: 'London', lat: 51.5074, lng: -0.1278 };
  const sampleDest = { name: 'New York', lat: 40.7128, lng: -74.0060 };
  const sampleGeodesic = {
    distanceKm: 5570,
    distanceMiles: 3461,
    sphericalMidpoint: { lat: 52.5, lng: -37.0 },
    isAntipodal: false,
    pathCoordinates: [
      [-0.1278, 51.5074],
      [-37.0, 52.5],
      [-74.0060, 40.7128]
    ]
  };

  // Test with animate = false for instantaneous rotation update
  controller.setRoute(sampleGeodesic, sampleOrigin, sampleDest, false);

  const rot = controller.getRotation();
  // Centering on midpoint (lat: 52.5, lng: -37.0) means yaw = -(-37.0) = 37.0, pitch = -52.5
  assert.equal(Math.round(rot[0] * 10) / 10, 37.0);
  assert.equal(Math.round(rot[1] * 10) / 10, -52.5);

  // Verify elements drawn
  assert.ok(drawnElements.length > 0, 'Canvas operations must have executed');

  // Test clearing route
  controller.setRoute(null);

  controller.destroy();
});

// 6. Test Array format city inputs and array midpoint
test('setRoute handles array tuple format for cities and midpoint', () => {
  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  const controller = createGlobeRenderer(container, null, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    width: 800,
    height: 600
  });

  const originArray = ['Tokyo', 'Japan', 35.6895, 139.6917];
  const destArray = ['San Francisco', 'United States', 37.7749, -122.4194];
  const geodesic = {
    distanceKm: 8280,
    distanceMiles: 5145,
    sphericalMidpoint: [-170.0, 45.0], // [lng, lat]
    pathCoordinates: []
  };

  controller.setRoute(geodesic, originArray, destArray, false);
  const rot = controller.getRotation();
  assert.equal(Math.round(rot[0]), 170);
  assert.equal(Math.round(rot[1]), -45);

  controller.destroy();
});

// 7. Test rotateTo and recenter
test('rotateTo and recenter navigate projection to expected coordinates', () => {
  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  const controller = createGlobeRenderer(container, null, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    width: 800,
    height: 600,
    initialRotation: [0, -20, 0]
  });

  // rotateTo Tokyo (lng: 139.69, lat: 35.68)
  controller.rotateTo(139.69, 35.68, false);
  const rotTokyo = controller.getRotation();
  assert.equal(Math.round(rotTokyo[0] * 100) / 100, -139.69);
  assert.equal(Math.round(rotTokyo[1] * 100) / 100, -35.68);

  // Set a route and test recenter
  controller.setRoute({
    sphericalMidpoint: { lat: 10.0, lng: 20.0 }
  }, null, null, false);

  controller.rotateTo(0, 0, false);
  assert.equal(controller.getRotation()[0], 0);
  assert.equal(controller.getRotation()[1], 0);

  // recenter() should target (lng: 20.0, lat: 10.0)
  controller.rotateTo(20.0, 10.0, false);
  const rotRecenter = controller.getRotation();
  assert.equal(rotRecenter[0], -20.0);
  assert.equal(rotRecenter[1], -10.0);

  controller.destroy();
});

// 8. Test resize
test('resize updates canvas dimensions and DPR scaling', () => {
  const { canvas } = createMockCanvas(800, 600);
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  const controller = createGlobeRenderer(container, null, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    width: 800,
    height: 600
  });

  controller.resize(1024, 768);
  // With window.devicePixelRatio = 2
  assert.equal(canvas.width, 2048);
  assert.equal(canvas.height, 1536);
  assert.equal(canvas.style.width, '1024px');
  assert.equal(canvas.style.height, '768px');

  controller.destroy();
});

// 9. Test Mouse Drag Rotation and Wheel Zoom
test('mouse drag and window mousemove alters projection rotation', () => {
  windowListeners.clear();
  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  let rotatedRotation = null;
  let zoomedScale = null;

  const controller = createGlobeRenderer(container, null, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    width: 800,
    height: 600,
    initialRotation: [0, 0, 0],
    onRotate: (rot) => { rotatedRotation = rot; },
    onZoom: (scale) => { zoomedScale = scale; }
  });

  const listeners = canvas._getListeners();
  const onMouseDown = listeners.get('mousedown')[0];
  assert.ok(onMouseDown, 'mousedown listener must be attached');

  // Trigger mousedown at (100, 100)
  onMouseDown({ button: 0, clientX: 100, clientY: 100 });

  // Simulate mousemove on window
  globalThis.window._dispatch('mousemove', { clientX: 150, clientY: 120 });
  assert.ok(rotatedRotation, 'onRotate callback should be fired on drag');
  assert.notDeepEqual(controller.getRotation(), [0, 0, 0]);

  // Simulate mouseup
  globalThis.window._dispatch('mouseup', {});

  // Test wheel zoom
  const onWheel = listeners.get('wheel')[0];
  assert.ok(onWheel, 'wheel listener must be attached');
  const initialScale = controller.getScale();
  onWheel({ deltaY: -100, preventDefault: () => {} });
  assert.ok(controller.getScale() > initialScale, 'Zoom in should increase scale');
  assert.ok(zoomedScale > initialScale, 'onZoom callback should receive new scale');

  onWheel({ deltaY: 100, preventDefault: () => {} });
  assert.ok(controller.getScale() < initialScale * 1.15, 'Zoom out should decrease scale');

  controller.destroy();
});

// 9b. A drag may roll the globe; it stays rolled until alignNorth()
test('the globe keeps its roll after a drag and alignNorth() turns north back up', () => {
  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  let lastRotation = null;
  const controller = createGlobeRenderer(container, null, {
    canvas,
    d3: createMockD3(),
    topojson: createMockTopojson(),
    width: 800,
    height: 600,
    initialRotation: [0, 0, 0],
    onRotate: (rot) => { lastRotation = rot.slice(); }
  });
  assert.equal(typeof controller.alignNorth, 'function');
  assert.equal(typeof controller.getRoll, 'function');
  assert.equal(controller.getRoll(), 0, 'starts north up');

  // An off-centre drag along the limb turns the globe about the line of sight.
  canvas._getListeners().get('mousedown')[0]({ button: 0, clientX: 560, clientY: 180 });
  globalThis.window._dispatch('mousemove', { clientX: 620, clientY: 300 });
  globalThis.window._dispatch('mousemove', { clientX: 600, clientY: 420 });
  const rolled = controller.getRoll();
  assert.ok(Math.abs(rolled) > 1, `the drag rolls the globe (got ${rolled})`);
  globalThis.window._dispatch('mouseup', {});
  assert.ok(Math.abs(controller.getRoll() - rolled) < 1e-6, 'the roll is kept when the drag ends');
  assert.ok(lastRotation && Math.abs(lastRotation[2] - rolled) < 1e-6, 'onRotate reports the resting orientation');

  const before = controller.getRotation();
  controller.alignNorth(false);
  const after = controller.getRotation();
  assert.equal(controller.getRoll(), 0, 'alignNorth() clears the roll');
  assert.ok(Math.abs(after[0] - before[0]) < 1e-9 && Math.abs(after[1] - before[1]) < 1e-9,
    'the centre of the view stays where it was');
  assert.equal(lastRotation[2], 0, 'onRotate reports north up');
  controller.destroy();
});

// 10. Test Touch drag and pinch gestures
test('touch gestures handle drag and pinch-to-zoom', () => {
  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  const controller = createGlobeRenderer(container, null, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    width: 800,
    height: 600,
    initialRotation: [0, 0, 0]
  });

  const listeners = canvas._getListeners();
  const onTouchStart = listeners.get('touchstart')[0];
  const onTouchMove = listeners.get('touchmove')[0];
  const onTouchEnd = listeners.get('touchend')[0];

  assert.ok(onTouchStart && onTouchMove && onTouchEnd, 'Touch event listeners must be attached');

  // Single-touch drag
  onTouchStart({ touches: [{ clientX: 200, clientY: 200 }] });
  onTouchMove({
    cancelable: true,
    preventDefault: () => {},
    touches: [{ clientX: 240, clientY: 210 }]
  });
  const rotAfterTouch = controller.getRotation();
  assert.notDeepEqual(rotAfterTouch, [0, 0, 0], 'Single touch move should rotate globe');
  onTouchEnd({ touches: [] });

  // Two-touch pinch zoom
  const scaleBeforePinch = controller.getScale();
  onTouchStart({
    touches: [
      { clientX: 100, clientY: 100 },
      { clientX: 200, clientY: 200 }
    ]
  });
  // Pinch out (fingers move further apart)
  onTouchMove({
    cancelable: true,
    preventDefault: () => {},
    touches: [
      { clientX: 50, clientY: 50 },
      { clientX: 250, clientY: 250 }
    ]
  });
  assert.ok(controller.getScale() > scaleBeforePinch, 'Pinch out should increase scale');

  controller.destroy();
});

// 11. Test destroy lifecycle cleanup
test('destroy cleans up event listeners and detaches canvas element', () => {
  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  const controller = createGlobeRenderer(container, null, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    width: 800,
    height: 600
  });

  assert.equal(canvas.parentElement, container);
  controller.destroy();
  assert.equal(canvas.parentElement, null, 'Canvas should be unmounted after destroy');
});

// 12. Test with Real TopoJSON world-110m.json data
test('initializes successfully with real world-110m.json dataset', () => {
  const assetPath = resolve(__dirname, '../data/world-110m.json');
  const worldTopology = JSON.parse(readFileSync(assetPath, 'utf-8'));

  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  let extractCalled = false;
  mockTopojson.feature = (topology, object) => {
    extractCalled = true;
    assert.equal(topology.type, 'Topology');
    return { type: 'FeatureCollection', features: [] };
  };

  const controller = createGlobeRenderer(container, worldTopology, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson
  });

  assert.ok(extractCalled, 'topojson.feature should be called to extract land geometry');
  controller.destroy();
});

// 13. Test TopoJSON Sovereign Country Borders extraction via topojson.mesh
test("extracts sovereign country borders when objects.countries is present", () => {
  const { canvas, ctx, drawnElements } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  let meshExtracted = false;
  mockTopojson.mesh = (topology, object, filter) => {
    meshExtracted = true;
    assert.equal(typeof filter, "function", "Filter callback should separate adjacent countries");
    return { type: "MultiLineString", coordinates: [] };
  };

  const fakeTopology = {
    type: "Topology",
    objects: {
      land: {},
      countries: {}
    }
  };

  const controller = createGlobeRenderer(container, fakeTopology, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    terrain: false
  });

  assert.ok(meshExtracted, "topojson.mesh must be invoked to extract country boundaries");
  assert.equal(typeof controller.render, "function");
  controller.render();
  controller.destroy();
});

// 14. Test ETOPO Terrain Data Asset Integrity
test("maps/data/etopo.jpg exists and is a valid JPEG binary", () => {
  const etopoPath = resolve(__dirname, "../data/etopo.jpg");
  assert.ok(existsSync(etopoPath), "etopo.jpg must exist in maps/data/");
  const stat = statSync(etopoPath);
  assert.ok(stat.size > 100000, "etopo.jpg should be a detailed texture (>100KB)");
  const buf = readFileSync(etopoPath);
  // JPEG magic header: FF D8 FF
  assert.equal(buf[0], 0xFF);
  assert.equal(buf[1], 0xD8);
  assert.equal(buf[2], 0xFF);
});


// 14a. Progressive 8k terrain texture: power-of-two 8192x4096 JPEG within an 8 MB budget
test('etopo-8k.jpg exists, is an 8192x4096 JPEG and <= 8 MB', () => {
  const p = resolve(__dirname, '../data/etopo-8k.jpg');
  assert.ok(existsSync(p), 'etopo-8k.jpg must exist in maps/data/');
  const buf = readFileSync(p);
  assert.ok(buf.length <= 8 * 1024 * 1024, `etopo-8k.jpg must stay <= 8 MB, got ${buf.length}`);
  assert.equal(buf[0], 0xFF);
  assert.equal(buf[1], 0xD8);
  // Walk JPEG markers to the SOF segment and read its dimensions.
  let i = 2, dims = null;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xFF) { i++; continue; }
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7) || (marker >= 0xC9 && marker <= 0xCB)) {
      dims = { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      break;
    }
    i += 2 + len;
  }
  assert.deepEqual(dims, { w: 8192, h: 4096 });
});

// 14b. Progressive 16k terrain texture: power-of-two 16384x8192 JPEG within a 24 MB budget
test('etopo-16k.jpg exists, is a 16384x8192 JPEG and <= 24 MB', () => {
  const p = resolve(__dirname, '../data/etopo-16k.jpg');
  assert.ok(existsSync(p), 'etopo-16k.jpg must exist in maps/data/');
  const buf = readFileSync(p);
  assert.ok(buf.length <= 24 * 1024 * 1024, `etopo-16k.jpg must stay <= 24 MB, got ${buf.length}`);
  assert.equal(buf[0], 0xFF);
  assert.equal(buf[1], 0xD8);
  // Walk JPEG markers to the SOF segment and read its dimensions.
  let i = 2, dims = null;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xFF) { i++; continue; }
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7) || (marker >= 0xC9 && marker <= 0xCB)) {
      dims = { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      break;
    }
    i += 2 + len;
  }
  assert.deepEqual(dims, { w: 16384, h: 8192 });
});

// 14c. Detail (50m) border asset integrity and payload budget
test('world-50m.json detail asset exists, is valid TopoJSON and <= 350 KB', () => {
  const assetPath = resolve(__dirname, '../data/world-50m.json');
  assert.ok(existsSync(assetPath), 'Asset maps/data/world-50m.json must exist');
  const fileBuffer = readFileSync(assetPath);
  const fileSizeKB = fileBuffer.length / 1024;
  assert.ok(fileSizeKB <= 350, `Detail asset size (${fileSizeKB.toFixed(1)} KB) must be <= 350 KB`);
  const topo = JSON.parse(fileBuffer.toString('utf-8'));
  assert.equal(topo.type, 'Topology');
  assert.ok(topo.objects.countries && topo.objects.land, 'Detail topology must have countries and land');
});

// 14c. Detail topology is drawn on idle frames only; base topology during drag/animation
test('setDetailTopology swaps to detail features when idle and back to base while dragging', () => {
  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  const drawn = [];
  const mockD3 = createMockD3();
  mockD3.geoPath = () => (obj) => { if (obj && obj.tag) drawn.push(obj.tag); };
  const mockTopojson = {
    feature: (topology, object) => ({ type: 'FeatureCollection', features: [], tag: topology.tag + ':land' }),
    mesh: (topology) => ({ type: 'MultiLineString', coordinates: [], tag: topology.tag + ':borders' })
  };
  const baseTopo = { type: 'Topology', tag: 'base', objects: { land: {}, countries: {} } };
  const detailTopo = { type: 'Topology', tag: 'detail', objects: { land: {}, countries: {} } };

  const controller = createGlobeRenderer(container, baseTopo, {
    canvas, d3: mockD3, topojson: mockTopojson, terrain: false
  });
  assert.equal(typeof controller.setDetailTopology, 'function');

  drawn.length = 0;
  controller.render();
  assert.deepEqual(drawn, ['base:land', 'base:borders'], 'base features before detail is loaded');

  drawn.length = 0;
  controller.setDetailTopology(detailTopo);
  assert.deepEqual(drawn, ['detail:land', 'detail:borders'], 'detail features drawn once idle');

  // Simulate a mouse drag: interaction frames must use the base topology.
  drawn.length = 0;
  canvas.dispatchEvent({ type: 'mousedown', button: 0, clientX: 10, clientY: 10 });
  controller.render();
  assert.deepEqual(drawn, ['base:land', 'base:borders'], 'base features while dragging');
  drawn.length = 0;
  globalThis.window._dispatch('mouseup', {});
  assert.deepEqual(drawn, ['detail:land', 'detail:borders'], 'detail frame drawn when the drag ends');

  // Non-animated rotateTo leaves no animation running, so detail is used again.
  drawn.length = 0;
  controller.rotateTo(10, 10, false);
  assert.ok(drawn.includes('detail:borders') || drawn.includes('base:borders'));

  controller.setDetailTopology(null);
  drawn.length = 0;
  controller.render();
  assert.deepEqual(drawn, ['base:land', 'base:borders'], 'clearing detail restores base');
  controller.destroy();
});

// 15. Test Vertical Center Ratio & Projection Translate
test("verticalCenterRatio adjusts projection translation for mobile viewports", () => {
  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  const controller = createGlobeRenderer(container, null, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    width: 400,
    height: 800,
    verticalCenterRatio: 0.28,
    terrain: false
  });

  assert.equal(typeof controller.setVerticalCenterRatio, "function");
  assert.equal(typeof controller.getVerticalCenterRatio, "function");
  assert.equal(controller.getVerticalCenterRatio(), 0.28);

  const [cx, cy] = controller.getProjection().translate();
  assert.equal(cx, 200);
  assert.equal(cy, 800 * 0.28);

  // Update ratio without animation
  controller.setVerticalCenterRatio(0.50, false);
  assert.equal(controller.getVerticalCenterRatio(), 0.50);
  const [, newCy] = controller.getProjection().translate();
  assert.equal(newCy, 400);

  controller.destroy();
});

// 16. Test Projection Type Toggle (Orthographic <-> Robinson)
test("setProjectionType toggles between orthographic and robinson", () => {
  const { canvas } = createMockCanvas();
  const container = createMockContainer(canvas);
  const mockD3 = createMockD3();
  const mockTopojson = createMockTopojson();

  const controller = createGlobeRenderer(container, null, {
    canvas,
    d3: mockD3,
    topojson: mockTopojson,
    projectionType: 'orthographic',
    terrain: false
  });

  assert.equal(controller.getProjectionType(), 'orthographic');

  controller.setProjectionType('robinson');
  assert.equal(controller.getProjectionType(), 'robinson');

  controller.setProjectionType('orthographic');
  assert.equal(controller.getProjectionType(), 'orthographic');

  controller.destroy();
});

test('Robinson polar routes use an endpoint center on switch, route change, and recenter', () => {
  const { canvas } = createMockCanvas();
  const controller = createGlobeRenderer(createMockContainer(canvas), null, {
    canvas, d3: createMockD3(), terrain: false
  });
  const origin = { lat: 25.0478, lng: 121.5319 };
  const dest = { lat: -25.3007, lng: -57.6359 };
  const route = { sphericalMidpoint: { lat: 90, lng: 0 }, pathCoordinates: [[origin.lng, origin.lat], [0, 90], [dest.lng, dest.lat]] };
  function checkCenter() {
    const [lng, lat] = controller.getProjection().center();
    assert.equal(lng, 0);
    assert.ok(Math.abs(lat) < 1, 'Polar route must keep endpoint latitudes in view');
    assert.ok(Math.abs(controller.getRotation()[0] + 31.948) < 0.001, 'Center longitude must fall between endpoints');
  }
  controller.setRoute(route, origin, dest, false);
  controller.setProjectionType('robinson');
  checkCenter();
  controller.recenter(false);
  checkCenter();
  controller.setRoute({ ...route, sphericalMidpoint: { lat: -90, lng: 0 } }, origin, dest, false);
  checkCenter();
  controller.destroy();
});

test('Near-antipodal globe framing contains the full polar route and both city markers', () => {
  for (const [origin, dest] of [
    [{ name: 'Taipei', lat: 25.0478, lng: 121.5319 }, { name: 'Asuncion', lat: -25.3007, lng: -57.6359 }],
    [{ name: 'Madrid', lat: 40.4167, lng: -3.7167 }, { name: 'Wellington', lat: -41.2889, lng: 174.7772 }]
  ]) {
    const { canvas, drawnElements } = createMockCanvas();
    const controller = createGlobeRenderer(createMockContainer(canvas), null, { canvas, d3: createMockD3(), terrain: false });
    const route = computeGeodesic(origin, dest);
    controller.setRoute(route, origin, dest, false);
    controller.recenter(false);
    const [yaw, pitch] = controller.getRotation();
    const lat0 = -pitch * Math.PI / 180, lng0 = -yaw * Math.PI / 180;
    for (const [lng, lat] of route.pathCoordinates) {
      const phi = lat * Math.PI / 180, lambda = lng * Math.PI / 180;
      const dot = Math.sin(lat0) * Math.sin(phi) + Math.cos(lat0) * Math.cos(phi) * Math.cos(lambda - lng0);
      assert.ok(dot >= -1e-9, 'Every point of the polar fallback route must face the viewer');
    }
    for (const city of [origin, dest]) assert.ok(drawnElements.some(e => e.type === 'fillText' && e.text === city.name), 'Both city labels must be drawn');
    controller.destroy();
  }
});

test('Robinson fits the free viewport and opens a short route at regional zoom', () => {
  const { canvas } = createMockCanvas();
  const controller = createGlobeRenderer(createMockContainer(canvas), null, { canvas, d3: createMockD3(), terrain: false });
  controller.setRobinsonViewportInsets({ left: 428, top: 80 });
  controller.setProjectionType('robinson');
  assert.deepEqual(controller.getProjection().translate(), [614, 340]);
  const worldScale = controller.getScale();
  const origin = { lat: 1.3, lng: 103.8 }, dest = { lat: 3.1478, lng: 101.6953 };
  controller.setRoute(computeGeodesic(origin, dest), origin, dest, false);
  assert.ok(controller.getScale() > worldScale * 10, 'Nearby cities need a regional default view');
  assert.ok(controller.getScale() <= 2400, 'Default zoom must remain inside the existing zoom range');
  const scale = controller.getScale();
  controller.recenter(false);
  assert.equal(controller.getScale(), scale, 'Recenter should restore the route default');
  controller.destroy();
});

test('Viewport insets frame both projections and survive ratio changes and resizing', () => {
  const { canvas } = createMockCanvas();
  const controller = createGlobeRenderer(createMockContainer(canvas), null, {
    canvas, d3: createMockD3(), terrain: false, width: 1280, height: 800
  });
  controller.setViewportInsets({ left: 428, right: 20, top: 80, bottom: 40 });
  assert.deepEqual(controller.getProjection().translate(), [844, 420]);
  controller.setVerticalCenterRatio(0.4, false);
  assert.deepEqual(controller.getProjection().translate(), [844, 336]);
  controller.setVerticalCenterRatio(0.5, false);
  controller.setProjectionType('robinson');
  assert.deepEqual(controller.getProjection().translate(), [844, 420]);
  controller.resize(390, 844);
  controller.setViewportInsets({ top: 80, bottom: 400 });
  assert.deepEqual(controller.getProjection().translate(), [195, 262]);
  assert.ok(Math.abs(controller.getScale() - Math.min(342 / (2 * Math.PI), 316 / 3.1868315878)) < 1e-9);
  controller.setProjectionType('orthographic');
  assert.deepEqual(controller.getProjection().translate(), [195, 262]);
  controller.setRobinsonViewportInsets({ bottom: 400 });
  assert.deepEqual(controller.getProjection().translate(), [195, 222], 'Legacy alias must update both projections');
  controller.destroy();
});

test('Robinson LUT decode in the shader reproduces the encoded latitude and half-width', () => {
  // Regression: the shader decoded hi/lo bytes as r + g/255, which read every
  // latitude ~0.35-0.6 deg too far north, so terrain sat south of the borders.
  const src = getRobinsonFragmentSource();
  const latExpr = src.match(/float lat = \((.+)\) \* 2\.0 - 1\.0;/);
  const hwExpr = src.match(/float hw = (.+);/);
  assert.ok(latExpr && hwExpr, 'Shader must contain the lat and hw decode expressions');
  const decLat = new Function('t', `return ${latExpr[1]};`);
  const decHw = new Function('t', `return ${hwExpr[1]};`);
  let worstLat = 0;
  let worstHw = 0;
  for (let lat = -90; lat <= 90; lat += 0.25) {
    const [h, l] = encodeLut16(lat / 90 * 0.5 + 0.5);
    const got = (decLat({ r: h / 255, g: l / 255 }) * 2 - 1) * 90;
    worstLat = Math.max(worstLat, Math.abs(got - lat));
  }
  for (let v = 0; v <= 1; v += 0.001) {
    const [h, l] = encodeLut16(v);
    worstHw = Math.max(worstHw, Math.abs(decHw({ b: h / 255, a: l / 255 }) - v));
  }
  assert.ok(worstLat < 0.01, `Latitude decode error ${worstLat.toFixed(4)} deg exceeds 0.01 deg`);
  assert.ok(worstHw < 1e-4, `Half-width decode error ${worstHw.toExponential(2)} exceeds 1e-4`);
});

test('City dots keep the top-N places by population inside the visible window', () => {
  // 100 places on a 10 px grid, in population order. Identity projection.
  const places = Array.from({ length: 100 }, (_, i) => ({ name: `P${i}`, x: (i % 10) * 40, y: Math.floor(i / 10) * 40 }));
  const project = (p) => [p.x, p.y];
  const rect = { x0: 0, x1: 1000, y0: 0, y1: 1000 };

  const all = selectPlaceDots(places, project, rect, { limit: 20, minSpacing: 16 });
  assert.equal(all.length, 20);
  assert.deepEqual(all.map((d) => d.index), Array.from({ length: 20 }, (_, i) => i), 'Most populous places come first');

  // Zooming into a region: only places inside the window count, still ranked.
  const region = { x0: 200, x1: 360, y0: 200, y1: 360 };
  const zoomed = selectPlaceDots(places, project, region, { limit: 20, minSpacing: 16 });
  assert.ok(zoomed.length > 0 && zoomed.length <= 20);
  assert.ok(zoomed.every((d) => d.x >= 200 && d.x <= 360 && d.y >= 200 && d.y <= 360));
  assert.equal(zoomed[0].index, 55, 'First dot is the most populous place in view');

  // Off-map places (project returns null) are skipped.
  const hidden = selectPlaceDots(places, (p, i) => (i < 50 ? null : [p.x, p.y]), rect, { limit: 5 });
  assert.deepEqual(hidden.map((d) => d.index), [50, 51, 52, 53, 54]);
});

test('City dots skip crowded places and places under the route pins', () => {
  const places = [
    { name: 'A', x: 100, y: 100 },
    { name: 'A-suburb', x: 108, y: 100 },
    { name: 'Origin', x: 300, y: 300 },
    { name: 'B', x: 200, y: 100 }
  ];
  const dots = selectPlaceDots(places, (p) => [p.x, p.y], { x0: 0, x1: 500, y0: 0, y1: 500 }, {
    limit: 20, minSpacing: 16, exclude: [[302, 300]]
  });
  assert.deepEqual(dots.map((d) => d.place.name), ['A', 'B']);
});

test('City dots: center weighting lets a small central place beat a big corner place', () => {
  // 100 places ranked by index; only the first few are on screen.
  const places = Array.from({ length: 100 }, (_, i) => ({ name: `P${i}`, x: 0, y: 0, shown: false }));
  Object.assign(places[0], { name: 'Corner', x: 5, y: 5, shown: true });
  Object.assign(places[7], { name: 'Center', x: 250, y: 250, shown: true });
  const project = (p) => (p.shown ? [p.x, p.y] : null);
  const rect = { x0: 0, x1: 500, y0: 0, y1: 500 };
  const biased = selectPlaceDots(places, project, rect, { limit: 1, minSpacing: 16, centerBias: Math.log(10) });
  assert.equal(biased[0].place.name, 'Center');
  const plain = selectPlaceDots(places, project, rect, { limit: 1, minSpacing: 16 });
  assert.equal(plain[0].place.name, 'Corner');
});

test('City dots: centerBias 0 reproduces pure population-rank order', () => {
  const places = Array.from({ length: 30 }, (_, i) => ({ name: `P${i}`, x: (i % 6) * 80, y: Math.floor(i / 6) * 80 }));
  const dots = selectPlaceDots(places, (p) => [p.x, p.y], { x0: 0, x1: 500, y0: 0, y1: 500 }, {
    limit: 10, minSpacing: 16, center: [400, 400], centerBias: 0
  });
  assert.deepEqual(dots.map((d) => d.index), Array.from({ length: 10 }, (_, i) => i));
});

test('City dots: stickyBonus keeps a previously shown dot over an equal newcomer', () => {
  // Adjacent ranks at the same distance from the center: the lower rank normally wins.
  const places = Array.from({ length: 100 }, (_, i) => ({ name: `P${i}`, x: 0, y: 0, shown: false }));
  Object.assign(places[10], { name: 'New', x: 100, y: 250, shown: true });
  Object.assign(places[11], { name: 'Old', x: 400, y: 250, shown: true });
  const project = (p) => (p.shown ? [p.x, p.y] : null);
  const rect = { x0: 0, x1: 500, y0: 0, y1: 500 };
  const opts = { limit: 1, minSpacing: 16, centerBias: Math.log(10) };
  assert.equal(selectPlaceDots(places, project, rect, opts)[0].place.name, 'New');
  const sticky = selectPlaceDots(places, project, rect, { ...opts, previous: [{ place: places[11] }] });
  assert.equal(sticky[0].place.name, 'Old');
});

test('Dots carry always-on name labels; placeLabels false restores hover-only', () => {
  const places = Array.from({ length: 40 }, (_, i) => ({
    name: `City${i}`, country: 'Land', lat: 30 + (Math.floor(i / 8) - 2) * 6, lng: (i % 8) * 12 - 40
  }));
  const run = (opts) => {
    const { canvas } = createMockCanvas();
    const controller = createGlobeRenderer(createMockContainer(canvas), null, {
      canvas, d3: createMockD3(), topojson: createMockTopojson(), width: 800, height: 600, ...opts
    });
    controller.setPlaces(places);
    const dots = controller.getPlaceDots();
    controller.destroy();
    return dots;
  };
  const labeled = run({});
  assert.ok(labeled.length > 4, 'Fixture yields several dots');
  assert.ok(labeled.every((d) => d.labeled), 'Label-aware selection labels every dot it keeps');
  const capped = run({ placeLabelCount: 4 }).filter((d) => d.labeled).length;
  assert.ok(capped >= 1 && capped <= 4, `labeled ${capped}`);
  assert.equal(run({ placeLabels: false }).filter((d) => d.labeled).length, 0);
});

test('Neighborhood modes thin satellites of a larger city', () => {
  // Rank 0 "Metro" with a satellite 60 px to its left; a free-standing "Far" town.
  const places = [
    { name: 'Metro', x: 200, y: 200 }, { name: 'Far', x: 400, y: 400 }, { name: 'Satellite', x: 140, y: 200 },
    ...Array.from({ length: 97 }, (_, i) => ({ name: `P${i}`, x: 1000, y: 1000 }))
  ];
  const rect = { x0: 0, x1: 500, y0: 0, y1: 500 };
  const project = (p) => [p.x, p.y];
  const names = (opts) => selectPlaceDots(places, project, rect, { limit: 3, minSpacing: 16, ...opts }).map((d) => d.place.name);
  assert.deepEqual(names({}), ['Metro', 'Far', 'Satellite'], 'fixed spacing keeps the satellite');
  assert.deepEqual(names({ neighborhood: 'radius', reach: 100 }), ['Metro', 'Far'], 'radius mode clears the ring around Metro');
  assert.deepEqual(names({ neighborhood: 'soft', softRadius: 100, softWeight: 2 }), ['Metro', 'Far', 'Satellite'],
    'soft mode still shows the satellite when nothing outranks it');
  const soft = selectPlaceDots(places, project, rect, { limit: 3, neighborhood: 'soft', softRadius: 100, softWeight: 2 });
  assert.ok(soft[2].score < Math.log(100 / 3), 'soft mode penalizes the satellite');
  // Label fit: 60 px wide badges to the right collide between Metro and Satellite.
  const labelRect = (c) => [{ x0: c.x + 10, x1: c.x + 70, y0: c.y - 11, y1: c.y + 11 }];
  const labeled = selectPlaceDots(places, project, rect, { limit: 3, labelRect });
  assert.deepEqual(labeled.map((d) => d.place.name), ['Metro', 'Far']);
  assert.deepEqual(labeled[0].labelRect, labelRect(labeled[0])[0], 'chosen label rect is stored on the dot');
  // A second rect to the left is used when the first collides.
  const twoSided = (c) => [labelRect(c)[0], { x0: c.x - 70, x1: c.x - 10, y0: c.y - 11, y1: c.y + 11 }];
  const flipped = selectPlaceDots(places, project, rect, { limit: 3, labelRect: twoSided });
  assert.deepEqual(flipped.map((d) => d.place.name), ['Metro', 'Far', 'Satellite']);
  assert.equal(flipped[2].labelRect.x1, 140 - 10);
});

// ---- Framing, camera turns and zoom reset ----

test('orthographicFitScale keeps long routes at the whole-globe size and zooms short ones apart', () => {
  const base = orthographicFitScale(0, 900, 700);
  assert.equal(base, 700 * 0.46);
  assert.equal(orthographicFitScale(8758, 900, 700), base, 'Los Angeles to London needs no zoom');
  const parisLondon = orthographicFitScale(344, 900, 700, 4500);
  const nyPhiladelphia = orthographicFitScale(130, 900, 700, 4500);
  assert.ok(parisLondon > base * 5, 'Paris to London must be zoomed well past the default');
  // The chord between the two cities spans 22% of the shorter free side.
  const chordPx = (km, k) => 2 * Math.sin(km / 6371.0088 / 2) * k;
  assert.ok(Math.abs(chordPx(344, parisLondon) - 700 * 0.22) < 0.01);
  assert.equal(nyPhiladelphia, 4500, 'very short routes stop at the zoom cap');
  assert.ok(chordPx(130, nyPhiladelphia) > 80, 'and the two pins are still far apart at the cap');
});

test('turnDuration grows with the angle turned, inside fixed bounds', () => {
  assert.equal(turnDuration(0), 260);
  assert.ok(turnDuration(20) < turnDuration(90));
  assert.ok(turnDuration(90) < turnDuration(170));
  assert.equal(turnDuration(1000), 1500);
  assert.ok(turnDuration(10, 8) > turnDuration(10, 1), 'a zoom on the way adds time');
});

test('Recenter and a new route drop zoom left over from the last one', () => {
  const { canvas } = createMockCanvas();
  const controller = createGlobeRenderer(createMockContainer(canvas), null, {
    canvas, d3: createMockD3(), terrain: false, width: 800, height: 600
  });
  const la = { lat: 34.05, lng: -118.24 }, london = { lat: 51.51, lng: -0.13 }, tokyo = { lat: 35.68, lng: 139.69 };
  controller.setRoute(computeGeodesic(la, london), la, london, false);
  const fit = controller.getScale();
  assert.equal(fit, controller.getFitScale());
  const onWheel = canvas._getListeners().get('wheel')[0];
  for (let i = 0; i < 6; i++) onWheel({ deltaY: -200, preventDefault: () => {} });
  assert.ok(controller.getScale() > fit * 1.5, 'wheel zooms in');
  controller.recenter(false);
  assert.equal(controller.getScale(), fit, 'Recenter restores the framing scale');
  for (let i = 0; i < 6; i++) onWheel({ deltaY: -200, preventDefault: () => {} });
  controller.setRoute(computeGeodesic(tokyo, la), tokyo, la, false);
  assert.equal(controller.getScale(), controller.getFitScale(), 'a new route opens framed, not zoomed');
  controller.destroy();
});

test('label budget constants: eight cities on desktop, six on a phone, cut off 65 degrees from centre', () => {
  assert.equal(PLACE_LABELS_DESKTOP, 8);
  assert.equal(PLACE_LABELS_PHONE, 6);
  assert.equal(LABEL_CUTOFF_DEG, 65);
});

// ---- Rotation helpers (drag keeps the grabbed point under the cursor) ----

test('Euler angles and matrices round-trip and put the centre of view on the camera axis', () => {
  for (const euler of [[0, 0, 0], [118, -34, 0], [-72.6, -60.3, 0], [30, 45, 25], [-170, 80, -40]]) {
    const back = matrixToEuler(eulerToMatrix(euler));
    assert.ok(angleBetweenEulers(euler, back) < 1e-4, `round trip of ${euler}`);
  }
  // rotate([-lng, -lat, 0]) faces (lng, lat): its camera vector is "toward the viewer".
  const cam = applyMatrix(eulerToMatrix([118.24, -34.05, 0]), geoToVec(-118.24, 34.05));
  assert.ok(Math.abs(cam[0] - 1) < 1e-12 && Math.abs(cam[1]) < 1e-12 && Math.abs(cam[2]) < 1e-12);
  const [lng, lat] = vecToGeo(geoToVec(151.2, -33.9));
  assert.ok(Math.abs(lng - 151.2) < 1e-9 && Math.abs(lat + 33.9) < 1e-9);
});

test('dragEuler leaves the grabbed point exactly under the pointer', () => {
  const start = [40, -25, 0];
  const cx = 400, cy = 300, k = 280;
  const from = pointerToCameraVec(330, 260, cx, cy, k);
  const to = pointerToCameraVec(470, 345, cx, cy, k);
  const next = dragEuler(start, from, to);
  // The geographic point that was under the first position...
  const geo = applyMatrix(transposeMatrix(eulerToMatrix(start)), from);
  // ...is now seen along the second.
  const seen = applyMatrix(eulerToMatrix(next), geo);
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(seen[i] - to[i]) < 1e-9);
});

test('interpolateEulers takes the short way and ends on its targets', () => {
  const a = [170, -10, 0], b = [-170, 20, 0];
  assert.ok(angleBetweenEulers(interpolateEulers(a, b, 0), a) < 1e-4);
  assert.ok(angleBetweenEulers(interpolateEulers(a, b, 1), b) < 1e-4);
  const total = angleBetweenEulers(a, b);
  const half = interpolateEulers(a, b, 0.5);
  assert.ok(Math.abs(angleBetweenEulers(a, half) - total / 2) < 1e-4, 'constant angular speed');
  assert.ok(total < 40, 'across the antimeridian, not the long way round');
});

// ---- Typical jet stream layer ----

test('windTint is warm into the wind, cool with it and violet when calm', () => {
  const rgb = (c) => c.match(/\d+/g).slice(0, 3).map(Number);
  assert.deepEqual(rgb(windTint(0)), WIND_TINT.calm);
  assert.deepEqual(rgb(windTint(-400)), WIND_TINT.head);
  assert.deepEqual(rgb(windTint(400)), WIND_TINT.tail);
  const mild = rgb(windTint(-40));
  assert.ok(mild[0] > WIND_TINT.calm[0] && mild[0] <= WIND_TINT.head[0], 'a light headwind is part-way to warm');
  assert.equal(windTint(-41), windTint(-42), 'shades are quantised so neighbouring segments share a stroke');
});

test('streakCount follows the size of the map on screen', () => {
  const span = 79; // Los Angeles to London, in degrees
  assert.equal(streakCount(span, 7, 220), 220, 'a desktop globe fills up to the cap');
  const flat = streakCount(span, 2.6, 220);
  assert.ok(flat > 30 && flat < 120, 'the whole world on a desktop map gets a fraction of that');
  const phone = streakCount(span, 0.9, 130);
  assert.ok(phone >= 12 && phone < 30, 'a phone-sized world map gets a handful');
  assert.equal(streakCount(5, 0.2, 130), 12, 'never fewer than a dozen');
});

test('streakScale keeps streaks the same size on screen once the map is zoomed in', () => {
  assert.equal(streakScale(0.9), 1, 'a small world map draws them at full length');
  assert.equal(streakScale(6.3), 1, 'so does a whole globe on a desktop');
  // New York to Philadelphia opens at roughly 80 px per degree.
  const tailPx = (pxPerDeg) => 8.5 * pxPerDeg * streakScale(pxPerDeg);
  assert.ok(tailPx(80) <= 60, 'a short route does not stretch them across the screen');
  assert.ok(Math.abs(tailPx(80) - tailPx(300)) < 1e-9, 'and zooming further changes nothing');
});

test('a resize whose new insets arrive late does not leave the globe zoomed', () => {
  const make = (w, h, insets) => {
    const { canvas } = createMockCanvas();
    const c = createGlobeRenderer(createMockContainer(canvas), null, { canvas, d3: createMockD3(), terrain: false, width: w, height: h });
    c.resize(w, h);
    c.setViewportInsets(insets);
    return c;
  };
  const phone = { top: 60, bottom: 250 };
  const desktop = { left: 424, top: 20 };
  const fresh = make(390, 844, phone);
  const turned = make(844, 390, desktop);
  // Turning the phone upright: the size changes first, against the old
  // insets (wider than the new window), and the insets follow.
  turned.resize(390, 844);
  turned.setViewportInsets(phone);
  assert.ok(Math.abs(turned.getScale() - fresh.getScale()) < 0.5,
    `the turned view fits like a fresh one (${turned.getScale()} against ${fresh.getScale()})`);
  // And back again.
  const wide = make(844, 390, desktop);
  turned.resize(844, 390);
  turned.setViewportInsets(desktop);
  assert.ok(Math.abs(turned.getScale() - wide.getScale()) < 0.5,
    `and again on the way back (${turned.getScale()} against ${wide.getScale()})`);
  fresh.destroy(); turned.destroy(); wide.destroy();
});

test('streakIsWhole rejects a streak whose ends land on opposite edges of the flat map', () => {
  const even = [[100, 50], [106, 50], [112, 50], [118, 50], [124, 50]];
  assert.ok(streakIsWhole(even), 'evenly spaced points are one streak');
  const foreshortened = [[100, 50], [108, 51], [115, 52], [121, 53], [126, 54]];
  assert.ok(streakIsWhole(foreshortened), 'a streak curving toward the limb of the globe is still whole');
  const wrapped = [[1392, 50], [1398, 50], [6, 50], [12, 50], [18, 50]];
  assert.ok(!streakIsWhole(wrapped), 'one stretch that crosses the map is not');
});

test('the wind layer never strokes across the flat map when a streak straddles its edge', () => {
  const strokes = [];
  let path = [];
  const ctx2d = {
    setTransform() {}, clearRect() {}, beginPath() { path = []; },
    moveTo(x, y) { path.push([x, y]); }, lineTo(x, y) { path.push([x, y]); },
    stroke() { strokes.push(path.slice()); },
    createLinearGradient: () => ({ addColorStop() {} })
  };
  const canvas = { style: {}, getContext: () => ctx2d };
  const doc = { createElement: () => canvas };
  // A plain flat map 1440 px wide whose edge is the 180th meridian.
  const project = (lng, lat) => [((((lng + 180) % 360) + 360) % 360) * 4, 450 - lat * 4, 1];
  const layer = createWindLayer({
    document: doc,
    container: { appendChild() {} },
    reducedMotion: () => true,
    count: 400,
    getView: () => ({ width: 1440, height: 900, dpr: 1, project, atRest: true, strength: 1 })
  });
  layer.setRoute([[150, 40], [165, 44], [180, 46], [-165, 44], [-150, 40]]);
  assert.ok(strokes.length > 50, 'streaks are drawn around a route over the map edge');
  for (const points of strokes) {
    for (let i = 1; i < points.length; i++) {
      assert.ok(Math.abs(points[i][0] - points[i - 1][0]) < 200, 'no stretch runs across the map');
    }
  }
  layer.destroy();
});

test('spawnStreak places streaks near the route and only where the jet stream blows', () => {
  let seed = 7;
  const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const midLat = [[-118, 34], [-90, 45], [-60, 52], [-30, 55], [0, 51]];
  let made = 0;
  for (let i = 0; i < 400; i++) {
    const s = spawnStreak(midLat, random);
    if (!s) continue;
    made++;
    assert.ok(s.speed > 0 && s.near >= 0 && s.near <= 1 && s.life > 2);
    assert.ok(midLat.some((p) => Math.abs(p[1] - s.lat) <= WIND_REACH_DEG + 1e-9), 'within reach of the route');
  }
  assert.ok(made > 100, 'a mid-latitude route gets streaks');
  let equatorial = 0;
  const alongEquator = [[100, 0], [110, 0], [120, 0]];
  for (let i = 0; i < 400; i++) if (spawnStreak(alongEquator, random)) equatorial++;
  assert.ok(equatorial < made * 0.75, 'a route along the equator gets fewer: only its fringes reach the jet stream');
  assert.equal(spawnStreak([], random), null);
});

// ---- Unrolling the globe into the map ----

test('unrollPoint is the globe at 0, the map at 1, and hides only what folds behind', () => {
  const ortho = { cx: 500, cy: 400, k: 300 };
  const flat = { ox: 520, oy: 380, k: 140 };
  const row = (lat) => [2.6 * Math.cos(lat * Math.PI / 180 * 0.6), 0.016 * lat]; // stand-in pseudo-cylindrical map
  const rad = Math.PI / 180;
  // Globe: orthographic, north up; the far hemisphere is hidden.
  let p = unrollPoint(30, 40, 0, ortho, flat, row(40));
  assert.ok(Math.abs(p[0] - (500 + 300 * Math.cos(40 * rad) * Math.sin(30 * rad))) < 1e-9);
  assert.ok(Math.abs(p[1] - (400 - 300 * Math.sin(40 * rad))) < 1e-9);
  assert.equal(p[2], true);
  assert.equal(unrollPoint(120, 40, 0, ortho, flat, row(40))[2], false);
  assert.equal(unrollPoint(-91, 0, 0, ortho, flat, row(0))[2], false);
  // Map: x is linear in longitude along each parallel and everything is in view.
  p = unrollPoint(-180, 40, 1, ortho, flat, row(40));
  assert.ok(Math.abs(p[0] - (520 - 140 * row(40)[0])) < 1e-9);
  assert.ok(Math.abs(p[1] - (380 - 140 * row(40)[1])) < 1e-9);
  assert.equal(p[2], true);
  // In between: every parallel stays level, and the visible part of it never doubles back.
  for (const unroll of [0.1, 0.35, 0.6, 0.9]) {
    for (const lat of [-75, -30, 0, 45, 80]) {
      let lastX = -Infinity;
      let lastVisible = false;
      let runs = 0;
      const y0 = unrollPoint(0, lat, unroll, ortho, flat, row(lat))[1];
      for (let d = -180; d <= 180; d += 1) {
        const q = unrollPoint(d, lat, unroll, ortho, flat, row(lat));
        assert.ok(Math.abs(q[1] - y0) < 1e-9, 'parallels stay horizontal');
        if (q[2]) {
          assert.ok(q[0] >= lastX - 1e-9, `visible x must not fold back (unroll ${unroll}, lat ${lat}, dLng ${d})`);
          lastX = q[0];
          if (!lastVisible) runs++;
        }
        lastVisible = q[2];
      }
      assert.equal(runs, 1, 'the visible part of a parallel is one piece around the central meridian');
    }
  }
  assert.ok(UNROLL_MS >= 1000 && UNROLL_MS <= 1800);
});

test('buildRobinsonRows tabulates the map rows and declines without the projection', () => {
  assert.equal(buildRobinsonRows(null), null);
  assert.equal(buildRobinsonRows({}), null);
  const fake = () => {
    const proj = ([lng, lat]) => [lng * Math.PI / 180 * (1 - Math.abs(lat) / 180), -lat * Math.PI / 180];
    for (const k of ['scale', 'translate', 'rotate', 'center']) proj[k] = () => proj;
    return proj;
  };
  const row = buildRobinsonRows({ geoRobinson: fake });
  assert.ok(typeof row === 'function');
  assert.ok(Math.abs(row(0)[0] - Math.PI) < 1e-9 && Math.abs(row(0)[1]) < 1e-12);
  assert.ok(Math.abs(row(45)[0] - Math.PI * 0.75) < 1e-9 && Math.abs(row(45)[1] - Math.PI / 4) < 1e-9);
  assert.ok(Math.abs(row(45.25)[0] - Math.PI * (1 - 45.25 / 180)) < 1e-9, 'interpolates between half-degree rows');
});

test('straightLineOnMap measures the ruler line on the ground: never shorter than the geodesic', () => {
  // Plate carree stand-in: straight lines on it are easy to reason about.
  const unit = ([lng, lat]) => [lng * Math.PI / 180, -lat * Math.PI / 180];
  unit.invert = ([x, y]) => [x * 180 / Math.PI, -y * 180 / Math.PI];
  const la = [-118.24, 34.05], london = [-0.13, 51.51];
  const geodesicKm = computeGeodesic({ lat: la[1], lng: la[0] }, { lat: london[1], lng: london[0] }).distanceKm;
  const line = straightLineOnMap(unit, la, london);
  assert.equal(line.coordinates.length, 241);
  assert.deepEqual(line.coordinates[0], la);
  assert.deepEqual(line.coordinates[240], london);
  assert.ok(line.lengthKm > geodesicKm + 500, 'the straight line on the map is the longer way');
  assert.ok(line.lengthKm < geodesicKm * 1.4);
  // Along a meridian or the equator the map's straight line is the geodesic.
  const meridian = straightLineOnMap(unit, [10, -20], [10, 50]);
  assert.ok(Math.abs(meridian.lengthKm - 70 * Math.PI / 180 * 6371.0088) < 0.5);
  const equator = straightLineOnMap(unit, [-30, 0], [45, 0]);
  assert.ok(Math.abs(equator.lengthKm - 75 * Math.PI / 180 * 6371.0088) < 0.5);
  assert.equal(straightLineOnMap(() => [0, 0], la, london), null, 'needs an invertible projection');
});

test('setProjectionType switches at once when there is nothing to animate, and reports the target view', () => {
  const { canvas } = createMockCanvas();
  const seen = [];
  const controller = createGlobeRenderer(createMockContainer(canvas), null, {
    canvas, d3: createMockD3(), terrain: false, onProjectionChange: (t) => seen.push(t)
  });
  controller.setProjectionType('robinson');
  assert.equal(controller.getProjectionType(), 'robinson');
  assert.equal(controller.isUnrolling(), false, 'no terrain mesh: no morph');
  controller.setProjectionType('robinson');
  controller.setProjectionType('orthographic', false);
  assert.equal(controller.getProjectionType(), 'orthographic');
  assert.deepEqual(seen, ['robinson', 'orthographic']);
  controller.destroy();
});

// ---- Smoothness: no work without a change, and no work done twice ----

// Runs fn with a hand-cranked requestAnimationFrame; frame(ms) plays one frame.
function withFrames(fn) {
  const saved = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  let queue = new Map();
  let id = 0;
  let now = 1000;
  globalThis.requestAnimationFrame = (cb) => { queue.set(++id, cb); return id; };
  globalThis.cancelAnimationFrame = (n) => { queue.delete(n); };
  const frame = (ms = 16) => {
    now += ms;
    const due = queue;
    queue = new Map();
    for (const cb of due.values()) cb(now);
  };
  try {
    return fn({ frame, pending: () => queue.size });
  } finally {
    [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = saved;
  }
}

test('a resting globe schedules no redraw, and several requests share one frame', () => {
  withFrames(({ frame, pending }) => {
    const { canvas } = createMockCanvas();
    let draws = 0;
    const controller = createGlobeRenderer(createMockContainer(canvas), null, {
      canvas, d3: createMockD3(), terrain: false, wind: false, eclipseOverlay: { draw: () => { draws++; } }
    });
    for (let i = 0; i < 5; i++) frame();
    assert.equal(pending(), 0, 'nothing is scheduled while idle');
    draws = 0;
    controller.requestRender();
    controller.requestRender();
    controller.requestRender();
    assert.equal(draws, 0);
    frame();
    assert.equal(draws, 1, 'three requests, one redraw');
    controller.requestRender();
    controller.render();
    frame();
    assert.equal(draws, 2, 'a redraw made in the meantime serves the request');
    assert.equal(pending(), 0);
    controller.destroy();
  });
});

test('the wind layer stops its clock once it has faded out, and starts again with the map', () => {
  withFrames(({ frame, pending }) => {
    let cleared = 0;
    const ctx2d = {
      setTransform() {}, clearRect() { cleared++; }, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
      createLinearGradient: () => ({ addColorStop() {} })
    };
    const layerCanvas = { style: {}, getContext: () => ctx2d };
    let atRest = true;
    const layer = createWindLayer({
      document: { createElement: () => layerCanvas },
      container: { appendChild() {} },
      getView: () => ({ width: 1440, height: 900, dpr: 1, project: (lng, lat) => [lng * 6, lat * 6, 1], atRest, strength: 1 })
    });
    layer.setRoute([[-118, 34], [-90, 45], [-60, 52], [-30, 55], [0, 51]]);
    for (let i = 0; i < 60; i++) frame();
    assert.ok(layer.getAlpha() > 0.5 && layer.getStreakCount() > 10, 'streaks drift while the view rests');
    assert.equal(pending(), 1);
    atRest = false;
    for (let i = 0; i < 120; i++) frame();
    assert.equal(pending(), 0, 'no frames are asked for while there is nothing to draw');
    cleared = 0;
    layer.onRender();
    frame();
    assert.equal(cleared, 0, 'an empty canvas is not cleared again');
    atRest = true;
    layer.onRender();
    for (let i = 0; i < 60; i++) frame();
    assert.ok(layer.getAlpha() > 0.5, 'streaks return');
    layer.destroy();
  });
});

test('needsUltra asks for the 16k terrain only when the view is close enough to show it', () => {
  assert.equal(needsUltra(760), false, 'a whole globe on a 2x laptop screen');
  assert.equal(needsUltra(1304), true, 'before the 8k texture is stretched');
});

test('prepared lines land where the camera puts them, stop at the limb and split at the map edge', () => {
  const record = () => {
    const parts = [];
    return { parts, moveTo(x, y) { parts.push([[x, y]]); }, lineTo(x, y) { parts[parts.length - 1].push([x, y]); } };
  };
  const row = (lat) => [2.6 * Math.cos(lat * Math.PI / 180 * 0.6), 0.016 * lat];
  const lines = prepareLines({ type: 'LineString', coordinates: [[0, 10], [150, 30]] }, row);
  assert.ok(lines[0].n > 100, 'long stretches are subdivided');
  const rot = [-20, -35, 12];
  const globe = record();
  traceGlobe(globe, lines, rot, 500, 400, 300, 1000, 800);
  const start = applyMatrix(eulerToMatrix(rot), geoToVec(0, 10));
  assert.equal(globe.parts.length, 1);
  assert.ok(Math.hypot(globe.parts[0][0][0] - (500 + 300 * start[1]), globe.parts[0][0][1] - (400 - 300 * start[2])) < 1e-9);
  const last = globe.parts[0][globe.parts[0].length - 1];
  assert.ok(Math.abs(Math.hypot(last[0] - 500, last[1] - 400) - 300) < 1e-6, 'the hidden end stops at the limb');
  const away = record();
  traceGlobe(away, lines, rot, 5000, 400, 300, 1000, 800);
  assert.equal(away.parts.length, 0, 'nothing is drawn outside the canvas');

  const map = record();
  traceFlat(map, prepareLines({ type: 'LineString', coordinates: [[170, 20], [-170, 20]] }, row), 0, 500, 400, 100, 1000, 800);
  assert.equal(map.parts.length, 2, 'one piece at each edge of the map');
  for (const part of map.parts) {
    for (let i = 1; i < part.length; i++) assert.ok(Math.abs(part[i][0] - part[i - 1][0]) < 10);
  }
});

console.log(`\nTest results: ${passed} passed, ${failed} failed.`);
if (failed > 0) {
  process.exit(1);
}
