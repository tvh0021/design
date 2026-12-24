/**
 * Test suite for maps/src/hud.js and maps/src/style.css
 *
 * Verifies:
 * 1. Helper formatting functions: formatDistance, formatDuration, describeWind, describeAntipodal.
 * 2. HUD Component instantiation and DOM element hierarchy.
 * 3. Combobox search, autocomplete rendering, and keyboard navigation (ArrowDown, ArrowUp, Enter, Escape).
 * 4. 1-click Swap Cities button functionality and visual feedback.
 * 5. Recenter Globe button callback.
 * 6. Telemetry HUD card updates (distance, duration, wind delay, coordinates).
 * 7. Antipodal educational warning badge toggling and text verification.
 * 8. Programmatic API: setOrigin, setDest, getOrigin, getDest, destroy.
 */

import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  formatDistance,
  formatDuration,
  formatWindPenalty,
  describeWind,
  describeAntipodal,
  FlightHUD,
  createFlightHUD,
  positionLabel,
  LEGEND_TEXT,
  ANTIPODAL_CALLOUT_TEXT
} from '../src/hud.js';

import { CityDirectory } from '../src/directory.js';
import { computeGeodesic } from '../src/geodesic.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Lightweight DOM Mock for Node.js environment
class MockClassList {
  constructor(element) {
    this.element = element;
    this._classes = new Set();
  }
  _syncFromClassName(className = '') {
    this._classes = new Set(className.split(/\s+/).filter(Boolean));
  }
  _syncToClassName() {
    this.element._className = Array.from(this._classes).join(' ');
  }
  add(...names) {
    names.forEach((n) => this._classes.add(n));
    this._syncToClassName();
  }
  remove(...names) {
    names.forEach((n) => this._classes.delete(n));
    this._syncToClassName();
  }
  contains(name) {
    return this._classes.has(name);
  }
  toggle(name, force) {
    if (force === true) {
      this.add(name);
      return true;
    } else if (force === false) {
      this.remove(name);
      return false;
    }
    if (this._classes.has(name)) {
      this.remove(name);
      return false;
    } else {
      this.add(name);
      return true;
    }
  }
}

class MockElement {
  constructor(tagName, doc) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    this._className = '';
    this.classList = new MockClassList(this);
    this.id = '';
    this.type = '';
    this.value = '';
    this.placeholder = '';
    this.htmlFor = '';
    this.style = {};
    this.attributes = new Map();
    this.children = [];
    this.parentElement = null;
    this.eventListeners = new Map();
    this._textContent = '';
  }

  get className() {
    return this._className;
  }

  set className(val) {
    this._className = val || '';
    this.classList._syncFromClassName(this._className);
  }

  get firstChild() {
    return this.children[0] || null;
  }

  get textContent() {
    if (this.children.length === 0) {
      return this._textContent;
    }
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(val) {
    this.children = [];
    this._textContent = String(val);
  }

  get innerHTML() {
    return this.textContent;
  }

  set innerHTML(htmlString) {
    this.children = [];
    this._textContent = '';
    if (!htmlString || typeof htmlString !== 'string') return;

    // Fast mock parser for innerHTML structure
    const tagRegex = /<([a-zA-Z0-9]+)([^>]*)>([\s\S]*?)<\/\1>|<([a-zA-Z0-9]+)([^>]*)\/?>/g;
    let match;

    while ((match = tagRegex.exec(htmlString)) !== null) {
      const tagName = match[1] || match[4];
      const attrsStr = match[2] || match[5] || '';
      const innerContent = match[3] || '';

      const child = this.ownerDocument.createElement(tagName);

      // Parse common attributes
      const classMatch = attrsStr.match(/class="([^"]*)"/);
      if (classMatch) child.className = classMatch[1];

      const idMatch = attrsStr.match(/id="([^"]*)"/);
      if (idMatch) child.id = idMatch[1];

      const dataTelemetryMatch = attrsStr.match(/data-telemetry="([^"]*)"/);
      if (dataTelemetryMatch) child.setAttribute('data-telemetry', dataTelemetryMatch[1]);

      const roleMatch = attrsStr.match(/role="([^"]*)"/);
      if (roleMatch) child.setAttribute('role', roleMatch[1]);

      const titleMatch = attrsStr.match(/title="([^"]*)"/);
      if (titleMatch) child.setAttribute('title', titleMatch[1]);

      const ariaLabelMatch = attrsStr.match(/aria-label="([^"]*)"/);
      if (ariaLabelMatch) child.setAttribute('aria-label', ariaLabelMatch[1]);

      if (innerContent.trim()) {
        if (/<[a-z]/i.test(innerContent)) {
          child.innerHTML = innerContent;
        } else {
          child.textContent = innerContent.trim();
        }
      }

      this.appendChild(child);
    }
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'class') this.className = value;
    if (name === 'id') this.id = value;
  }

  getAttribute(name) {
    if (name === 'class') return this.className;
    if (name === 'id') return this.id;
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  appendChild(child) {
    if (child.parentElement) {
      child.parentElement.removeChild(child);
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  addEventListener(event, handler) {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, []);
    }
    this.eventListeners.get(event).push(handler);
  }

  removeEventListener(event, handler) {
    if (this.eventListeners.has(event)) {
      const list = this.eventListeners.get(event).filter((h) => h !== handler);
      this.eventListeners.set(event, list);
    }
  }

  dispatchEvent(event) {
    const handlers = this.eventListeners.get(event.type) || [];
    event.target = this;
    handlers.forEach((h) => h(event));
    return !event.defaultPrevented;
  }

  focus() {
    if (this.ownerDocument.activeElement === this) return;
    this.ownerDocument.activeElement?.blur();
    this.ownerDocument.activeElement = this;
    this.dispatchEvent({ type: 'focus', target: this });
  }

  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    this.dispatchEvent({ type: 'blur', target: this });
  }

  scrollIntoView() {}

  querySelector(selector) {
    const results = this.querySelectorAll(selector);
    return results[0] || null;
  }

  querySelectorAll(selector) {
    const matches = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) {
          matches.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return matches;
  }
}

function matchesSelector(el, selector) {
  if (selector.startsWith('.')) {
    return el.classList.contains(selector.slice(1));
  }
  if (selector.startsWith('#')) {
    return el.id === selector.slice(1);
  }
  if (selector.startsWith('[') && selector.endsWith(']')) {
    const attrMatch = selector.slice(1, -1).match(/^([a-zA-Z0-9_-]+)(?:="([^"]*)")?$/);
    if (attrMatch) {
      const attrName = attrMatch[1];
      const attrVal = attrMatch[2];
      if (attrVal !== undefined) {
        return el.getAttribute(attrName) === attrVal;
      }
      return el.hasAttribute(attrName);
    }
  }
  return el.tagName.toLowerCase() === selector.toLowerCase();
}

class MockDocument {
  activeElement = null;

  createElement(tagName) {
    return new MockElement(tagName, this);
  }
}

function createTestEnvironment() {
  const doc = new MockDocument();
  const container = doc.createElement('div');
  container.className = 'test-container';
  return { doc, container };
}

// Test runner tracking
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

console.log('Running HUD & Frontend Styling Test Suite...\n');

// 1. Verify CSS Asset File
test('style.css carries the shared site tokens, the app accents and the responsive rules', () => {
  const cssPath = resolve(__dirname, '../src/style.css');
  assert.ok(existsSync(cssPath), 'maps/src/style.css must exist');

  const css = readFileSync(cssPath, 'utf-8');
  for (const token of ['#0d1922', '#152532', '#294052', '#47637a', '#eef3f6', '#90a8ba', '#58b9d6']) {
    assert.ok(css.includes(token), `Must contain the shared site token ${token}`);
  }
  assert.ok(css.includes('#f59e0b'), 'Must contain the amber origin accent');
  assert.ok(css.includes('#fb4a5c'), 'Must contain the rose destination accent');
  assert.ok(css.includes('"Instrument Serif"') && css.includes('"Plus Jakarta Sans"'), 'Must name both typefaces');
  assert.ok(css.includes('@media (max-width: 639px)'), 'Must contain mobile responsive breakpoint');
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'), 'Must respect reduced motion');
  assert.ok(css.includes('tabular-nums'), 'Must utilize tabular numerals for metrics');
  assert.ok(!/border-radius:\s*(?!0|50%)[0-9]/.test(css), 'Controls are square: no rounded corners');
});

// 2. Unit Tests for Formatting Functions
test('formatDistance produces formatted km and miles with thousands separators', () => {
  const d1 = formatDistance(5570.4, 3461.2);
  assert.equal(d1.km, '5,570 km');
  assert.equal(d1.miles, '3,461 mi');

  const d2 = formatDistance(19825.8);
  assert.equal(d2.km, '19,826 km');
  assert.ok(d2.miles.endsWith('mi'));

  const dZero = formatDistance(0);
  assert.equal(dZero.km, '0 km');
  assert.equal(dZero.miles, '0 mi');
});

test('formatDuration converts decimal hours to "Xh Ym"', () => {
  assert.equal(formatDuration(8.5), '8h 30m');
  assert.equal(formatDuration(1.05), '1h 03m');
  assert.equal(formatDuration(0), '0h 00m');
  assert.equal(formatDuration(-2), '0h 00m');
  assert.equal(formatDuration(12.99), '12h 59m');
  assert.equal(formatDuration(13.0), '13h 00m');
});

test('describeWind words the jet stream effect by its sign and calls it typical', () => {
  const head = describeWind(0.55, 7.5);
  assert.equal(head.type, 'headwind');
  assert.equal(head.text, '33 min slower into the typical jet stream');

  const tail = describeWind(-29 / 60, 10);
  assert.equal(tail.type, 'tailwind');
  assert.equal(tail.text, '29 min faster with the typical jet stream');
  assert.equal(describeWind(-66 / 60, 21).text, '1 h 06 min faster with the typical jet stream');

  // A small headwind is still a headwind (it used to be labelled "Optimal Tailwind").
  const paris = { name: 'Paris', lat: 48.8567, lng: 2.3522 };
  const london = { name: 'London', lat: 51.5072, lng: -0.1275 };
  const short = computeGeodesic(paris, london);
  assert.ok(short.prevailingWindAdjustmentHours > 0 && short.prevailingWindAdjustmentHours < 0.05);
  const small = describeWind(short.prevailingWindAdjustmentHours, short.nominalFlightTimeHours);
  assert.equal(small.type, 'headwind');
  assert.equal(small.text, '1 min slower into the typical jet stream');

  // Only an effect that rounds to zero minutes is called none; never a tailwind.
  const none = describeWind(0.004, 6.2);
  assert.equal(none.type, 'neutral');
  assert.ok(!/tailwind|faster|slower/i.test(none.text));
  assert.equal(describeWind(0, 0).text, '');
  for (const w of [head, tail, small, none]) assert.ok(!/live|current|today/i.test(w.text), 'never implies live wind');
});

test('formatWindPenalty keeps its shape and follows describeWind', () => {
  const headwind = formatWindPenalty(0.85, 7.5);
  assert.equal(headwind.type, 'headwind');
  assert.equal(headwind.penaltyMinutes, 51);
  assert.ok(headwind.penaltyPercent > 11 && headwind.penaltyPercent < 12);
  assert.equal(formatWindPenalty(-0.5, 10).penaltyMinutes, -30);
  assert.equal(formatWindPenalty(0.02, 1).type, 'headwind', 'a 1.2 min headwind is not a tailwind');
  assert.equal(formatWindPenalty(0, 6.2).type, 'neutral');
  assert.equal(formatWindPenalty(0, 0).type, 'neutral');
});

// 3. HUD Component Initialization & DOM Element Generation
test('FlightHUD builds complete accessible DOM structure', () => {
  const { doc, container } = createTestEnvironment();
  const hud = createFlightHUD(container, { document: doc });

  const elements = hud.getElements();
  assert.ok(elements.hud, 'HUD root element must be created');
  assert.ok(elements.originInput, 'Origin input must be created');
  assert.ok(elements.originDropdown, 'Origin dropdown listbox must be created');
  assert.ok(elements.destInput, 'Destination input must be created');
  assert.ok(elements.destDropdown, 'Destination dropdown listbox must be created');
  assert.ok(elements.swapBtn, '1-click swap button must be created');
  assert.ok(elements.recenterBtn, 'Recenter button must be created');
  assert.ok(elements.antipodalBadge, 'Antipodal warning badge must be created');
  assert.ok(elements.telemetryCard, 'Telemetry card must be created');

  assert.equal(elements.hud.parentElement, container);
  assert.equal(elements.antipodalBadge.style.display, 'none');

  hud.destroy();
});

// 4. Initial Values & Pre-population
test('FlightHUD initializes with initialOrigin and initialDest', () => {
  const { doc, container } = createTestEnvironment();
  const initialOrigin = { id: 1, name: 'Paris', country: 'France', lat: 48.8566, lng: 2.3522 };
  const initialDest = ['Tokyo', 'Japan', 35.6895, 139.6917];

  const hud = createFlightHUD(container, {
    document: doc,
    initialOrigin,
    initialDest
  });

  const elements = hud.getElements();
  assert.equal(elements.originInput.value, 'Paris, France');
  assert.equal(elements.destInput.value, 'Tokyo, Japan');
  assert.equal(hud.getOrigin().name, 'Paris');
  assert.equal(hud.getDest().name, 'Tokyo');

  hud.destroy();
});

// 5. Combobox Search & Autocomplete
await runAsyncTest('Combobox search queries directory and renders dropdown options', async () => {
  const { doc, container } = createTestEnvironment();
  const directory = new CityDirectory();
  directory.load([
    ['Paris', 'France', 48.8566, 2.3522],
    ...Array.from({ length: 60 }, (_, i) => [`Par City ${i + 1}`, 'Testland', 0, i / 100])
  ]);
  const originalSearch = directory.search.bind(directory);
  const searchCalls = [];
  directory.search = (query, limit) => {
    searchCalls.push({ query, limit });
    return originalSearch(query, limit);
  };

  let selectedOrigin = null;
  const hud = createFlightHUD(container, {
    document: doc,
    directory,
    onOriginSelect: (c) => { selectedOrigin = c; }
  });

  const { originInput, originDropdown } = hud.getElements();

  // One character does not search. Two or more characters wait for the 100 ms debounce.
  originInput.value = 'P';
  originInput.dispatchEvent({ type: 'input' });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(originDropdown.style.display, 'block', 'One character should show a hint');
  assert.equal(originDropdown.children.length, 1);
  assert.equal(originDropdown.children[0].className, 'combobox-empty');
  assert.equal(originDropdown.children[0].textContent, 'Type one more letter…');
  assert.equal(searchCalls.length, 0, 'One character should not query the directory');

  originInput.value = 'Par';
  originInput.dispatchEvent({ type: 'input' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(originDropdown.style.display, 'none', 'Dropdown should wait for the debounce');
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(originDropdown.style.display, 'block', 'Dropdown should open on search results');
  assert.equal(originDropdown.children.length, 10, 'Dropdown should show up to 10 results');
  assert.equal(searchCalls.at(-1).limit, 10, 'Search should request 10 results');

  const firstOption = originDropdown.children[0];
  assert.ok(firstOption.textContent.includes('Paris'), 'First suggestion should be Paris');
  assert.equal(firstOption.children.length, 1);
  assert.equal(firstOption.children[0].className, 'option-text-row');
  assert.equal(firstOption.children[0].children.length, 2);
  assert.equal(firstOption.querySelector('.option-coord-hint'), null);

  // Click on first option
  firstOption.dispatchEvent({ type: 'click' });

  assert.equal(originInput.value, 'Paris, France');
  assert.equal(originDropdown.style.display, 'none', 'Dropdown should close on selection');
  assert.equal(selectedOrigin?.name, 'Paris');

  hud.destroy();
});

await runAsyncTest('Combobox preserves selections through edits, clearing and blur, and only searches changed text on focus', async () => {
  const { doc, container } = createTestEnvironment();
  const directory = new CityDirectory();
  directory.load([['Singapore', 'Singapore', 1.3, 103.8], ['London', 'United Kingdom', 51.5, -0.12]]);
  const calls = [];
  const hud = createFlightHUD(container, {
    document: doc, directory, initialOrigin: directory.getById(0),
    onOriginSelect: city => calls.push(city)
  });
  const box = hud.originCombobox;
  box.input.focus();
  await new Promise(r => setTimeout(r, 120));
  assert.equal(box.isOpen(), false, 'Focusing the initial selected label must keep results closed');
  assert.equal(box.getSelectedCity().name, 'Singapore');
  assert.ok(hud.hudElement.classList.contains('is-searching'));

  box.input.value = 'Lo';
  box.input.dispatchEvent({ type: 'input' });
  box.input.blur();
  await new Promise(r => setTimeout(r, 120));
  assert.equal(box.input.value, 'Singapore, Singapore');
  assert.equal(box.isOpen(), false, 'Blur must cancel pending searches');
  assert.equal(hud.hudElement.classList.contains('is-searching'), false);

  box.clearBtn.dispatchEvent({ type: 'click' });
  assert.equal(box.input.value, '');
  assert.equal(box.getSelectedCity().name, 'Singapore');
  assert.equal(calls.length, 0, 'Clear must retain the route');
  box.input.dispatchEvent({ type: 'input' });
  assert.equal(calls.length, 0, 'Empty input must retain the route');
  box.input.blur();
  assert.equal(box.input.value, 'Singapore, Singapore');

  box.input.value = 'Lo';
  box.input.focus();
  await new Promise(r => setTimeout(r, 120));
  box.dropdown.children[0].dispatchEvent({ type: 'click' });
  box.input.blur();
  assert.equal(box.input.value, 'London, United Kingdom');
  assert.equal(box.getSelectedCity().name, 'London');
  assert.equal(calls.length, 1, 'Only a real selection changes the route');
  box.input.focus();
  await new Promise(r => setTimeout(r, 120));
  assert.equal(box.isOpen(), false, 'Focusing a newly selected label must keep results closed');
  hud.destroy();
});

await runAsyncTest('Mouse and Enter selections blur the input and return the HUD from searching', async () => {
  for (const selection of ['mouse', 'keyboard']) {
    const { doc, container } = createTestEnvironment();
    const directory = new CityDirectory();
    directory.load([['Singapore', 'Singapore', 1.3, 103.8], ['London', 'United Kingdom', 51.5, -0.12]]);
    const hud = createFlightHUD(container, { document: doc, directory, initialOrigin: directory.getById(0) });
    const box = hud.originCombobox;
    box.input.focus();
    box.input.value = 'Lo';
    box.input.dispatchEvent({ type: 'input' });
    await new Promise(r => setTimeout(r, 120));
    assert.equal(doc.activeElement, box.input);
    assert.ok(hud.hudElement.classList.contains('is-searching'));

    if (selection === 'mouse') {
      box.dropdown.children[0].dispatchEvent({ type: 'mousedown', preventDefault() {} });
      box.dropdown.children[0].dispatchEvent({ type: 'click' });
    } else {
      box.input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault() {} });
      box.input.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} });
    }

    assert.equal(hud.hudElement.classList.contains('is-searching'), false, selection);
    assert.notEqual(doc.activeElement, box.input, selection);
    assert.equal(box.input.value, 'London, United Kingdom', 'Blur must preserve the new selected label');
    assert.equal(hud.getOrigin().name, 'London');
    assert.equal(box.isOpen(), false);
    hud.destroy();
  }
});

await runAsyncTest('Combobox shows non-selectable hints and marks curated places', async () => {
  const { doc, container } = createTestEnvironment();
  const directory = new CityDirectory();
  directory.load([['Louvre', 'France', 48.86, 2.34, 'place']]);
  let selected = null;
  const hud = createFlightHUD(container, { document: doc, directory, onOriginSelect: city => { selected = city; } });
  const box = hud.originCombobox;
  box.input.value = ' L ';
  box.input.dispatchEvent({ type: 'input' });
  assert.equal(box.dropdown.children[0].textContent, 'Type one more letter…');
  box.input.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  box.input.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(selected, null);
  box.input.value = 'zz';
  box.input.dispatchEvent({ type: 'input' });
  await new Promise(r => setTimeout(r, 120));
  assert.equal(box.dropdown.children[0].textContent, 'No matches');
  assert.equal(box.dropdown.children[0].className, 'combobox-empty');
  box.input.value = 'Lo';
  box.input.dispatchEvent({ type: 'input' });
  await new Promise(r => setTimeout(r, 120));
  assert.equal(box.dropdown.querySelector('.option-place-chip').textContent, 'place');
  box.dropdown.children[0].dispatchEvent({ type: 'click' });
  assert.equal(hud.getOrigin().kind, 'place');
  box.input.blur();
  assert.equal(box.input.value, 'Louvre, France');
  hud.setOrigin(null);
  box.input.value = 'unfinished';
  box.input.dispatchEvent({ type: 'input' });
  box.input.blur();
  assert.equal(box.input.value, '', 'Unselected fields revert to empty on blur');
  hud.destroy();
});

await runAsyncTest('Results that share a name and a country show where each one is', async () => {
  const { doc, container } = createTestEnvironment();
  const directory = new CityDirectory();
  directory.load([
    ['Springfield', 'United States', 37.1943, -93.2916],
    ['Springfield', 'United States', 42.1155, -72.5395],
    ['Springvale', 'Australia', -37.95, 145.15]
  ]);
  const hud = createFlightHUD(container, { document: doc, directory });
  const box = hud.originCombobox;
  box.input.value = 'Spring';
  box.input.dispatchEvent({ type: 'input' });
  await new Promise(r => setTimeout(r, 120));
  const tags = box.dropdown.querySelectorAll('.option-country-tag').map(tag => tag.textContent);
  assert.deepEqual(tags, [
    'United States · 37.2°N 93.3°W',
    'United States · 42.1°N 72.5°W',
    'Australia'
  ]);
  assert.equal(positionLabel({ lat: -33.87, lng: 151.21 }), '33.9°S 151.2°E');
  hud.destroy();
});

// 6. Keyboard Navigation in Combobox
await runAsyncTest('Combobox handles ArrowDown, ArrowUp, Enter, and Escape', async () => {
  const { doc, container } = createTestEnvironment();
  const directory = new CityDirectory();
  directory.load([
    ['Madrid', 'Spain', 40.4168, -3.7038],
    ['Manila', 'Philippines', 14.5995, 120.9842],
    ['Melbourne', 'Australia', -37.8136, 144.9631]
  ]);

  let selectedCity = null;
  const hud = createFlightHUD(container, {
    document: doc,
    directory,
    onDestSelect: (c) => { selectedCity = c; }
  });

  const { destInput, destDropdown } = hud.getElements();

  destInput.value = 'Ma';
  destInput.dispatchEvent({ type: 'input' });
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(destDropdown.style.display, 'block');
  assert.equal(destDropdown.children.length, 2);

  // ArrowDown to highlight Madrid (index 0)
  destInput.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault: () => {} });
  assert.ok(destDropdown.children[0].classList.contains('active'));

  // ArrowDown to highlight Manila (index 1)
  destInput.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault: () => {} });
  assert.ok(destDropdown.children[1].classList.contains('active'));
  assert.ok(!destDropdown.children[0].classList.contains('active'));

  // ArrowUp back to Madrid (index 0)
  destInput.dispatchEvent({ type: 'keydown', key: 'ArrowUp', preventDefault: () => {} });
  assert.ok(destDropdown.children[0].classList.contains('active'));

  // Enter to select Madrid
  destInput.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault: () => {} });
  assert.equal(destInput.value, 'Madrid, Spain');
  assert.equal(destDropdown.style.display, 'none');
  assert.equal(selectedCity?.name, 'Madrid');

  // Re-trigger dropdown and test Escape key
  destInput.value = 'Mel';
  destInput.dispatchEvent({ type: 'input' });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(destDropdown.style.display, 'block');

  destInput.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault: () => {} });
  assert.equal(destDropdown.style.display, 'none', 'Escape should close dropdown');

  hud.destroy();
});

// 7. 1-Click Swap Cities Button
test('Swap button reverses origin and destination and triggers callback', () => {
  const { doc, container } = createTestEnvironment();
  let swappedOrigin = null;
  let swappedDest = null;

  const hud = createFlightHUD(container, {
    document: doc,
    initialOrigin: { name: 'London', country: 'United Kingdom', lat: 51.5074, lng: -0.1278 },
    initialDest: { name: 'New York', country: 'United States', lat: 40.7128, lng: -74.0060 },
    onSwap: (orig, dest) => {
      swappedOrigin = orig;
      swappedDest = dest;
    }
  });

  const { swapBtn, originInput, destInput } = hud.getElements();

  assert.equal(originInput.value, 'London, United Kingdom');
  assert.equal(destInput.value, 'New York, United States');

  // Trigger swap
  swapBtn.dispatchEvent({ type: 'click' });

  assert.equal(originInput.value, 'New York, United States');
  assert.equal(destInput.value, 'London, United Kingdom');
  assert.equal(hud.getOrigin().name, 'New York');
  assert.equal(hud.getDest().name, 'London');
  assert.equal(swappedOrigin?.name, 'New York');
  assert.equal(swappedDest?.name, 'London');
  assert.ok(swapBtn.classList.contains('swapping'), 'Swap button should have animated class');

  hud.destroy();
});

// 8. Recenter Globe Button
test('Recenter button calls onRecenter callback', () => {
  const { doc, container } = createTestEnvironment();
  let recenterCalled = false;

  const hud = createFlightHUD(container, {
    document: doc,
    onRecenter: () => {
      recenterCalled = true;
    }
  });

  const { recenterBtn } = hud.getElements();
  recenterBtn.dispatchEvent({ type: 'click' });

  assert.ok(recenterCalled, 'Recenter callback must be fired on button click');
  hud.destroy();
});

// 9. Caption text
test('updateTelemetry writes the caption: names, distance, time and one wind line', () => {
  const { doc, container } = createTestEnvironment();
  const origin = { name: 'London', country: 'United Kingdom', lat: 51.5074, lng: -0.1278 };
  const dest = { name: 'New York', country: 'United States', lat: 40.7128, lng: -74.0060 };

  const geodesic = computeGeodesic(origin, dest);
  const hud = createFlightHUD(container, { document: doc, initialOrigin: origin, initialDest: dest });

  hud.updateTelemetry(geodesic, origin, dest);
  const el = hud.getElements();

  assert.equal(el.originBtn.textContent, 'London');
  assert.equal(el.destBtn.textContent, 'New York');
  assert.ok(el.distanceKm.textContent === '5,570 km' || el.distanceKm.textContent === '5,571 km');
  assert.ok(/\(3,46[12] mi\)/.test(el.distanceMiles.textContent));
  assert.ok(/^, \dh \d\dm in the\u00a0air$/.test(el.durationEffective.textContent), el.durationEffective.textContent);
  assert.ok(/^\d+ min slower into the typical jet stream$/.test(el.windLine.textContent), el.windLine.textContent);
  assert.equal(el.antipodalBadge.style.display, 'none');

  // Removed from the caption: coordinates, the nominal time, the wind card.
  const all = el.hud.textContent;
  assert.ok(!/°|Nominal|Tailwind|Headwind|km\/h/.test(all), all);
  for (const gone of ['windBadge', 'windDesc', 'originCoord', 'midpointCoord', 'destCoord', 'durationNominal']) {
    assert.equal(el[gone], undefined, `${gone} is no longer part of the HUD`);
  }

  // The key names only the shade the route is drawn in.
  const key = hud.getElements().windKey;
  const shown = () => key.children.filter(part => part.style.display !== 'none').map(part => part.textContent);
  hud.updateTelemetry({ ...geodesic, alongTrackWindKmh: [-40, -12, 0] }, origin, dest);
  assert.deepEqual(shown(), ['route into the wind']);
  hud.updateTelemetry({ ...geodesic, alongTrackWindKmh: [3, 30] }, origin, dest);
  assert.deepEqual(shown(), ['route with the wind']);
  hud.updateTelemetry({ ...geodesic, alongTrackWindKmh: [-30, 30] }, origin, dest);
  assert.equal(shown().length, 2);
  hud.updateTelemetry({ ...geodesic, alongTrackWindKmh: [2, -3] }, origin, dest);
  assert.equal(key.style.display, 'none');

  // The same place at both ends gets a prompt, not "0 km".
  hud.updateTelemetry(computeGeodesic(origin, origin), origin, origin);
  assert.ok(el.distanceKm.textContent.includes('same place'), el.distanceKm.textContent);
  assert.equal(el.distanceMiles.textContent, '');
  assert.equal(el.windLine.textContent, '');

  hud.updateTelemetry(null);
  assert.equal(el.windLine.textContent, '');
  assert.ok(el.distanceKm.textContent.includes('Choose two places'));
  hud.destroy();
});

test('Each city in the caption opens its own search box', () => {
  const { doc, container } = createTestEnvironment();
  const hud = createFlightHUD(container, {
    document: doc,
    initialOrigin: { name: 'Los Angeles', country: 'United States', lat: 34.11, lng: -118.41 },
    initialDest: { name: 'London', country: 'United Kingdom', lat: 51.51, lng: -0.13 }
  });
  const el = hud.getElements();
  assert.equal(el.originBtn.textContent, 'Los Angeles');
  assert.equal(el.destBtn.textContent, 'London');
  assert.equal(hud.originCombobox.container.style.display, 'none', 'search boxes start closed');
  assert.equal(hud.destCombobox.container.style.display, 'none');

  el.destBtn.dispatchEvent({ type: 'click' });
  assert.equal(hud.destCombobox.container.style.display, '');
  assert.equal(el.destBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(doc.activeElement, el.destInput, 'the search box takes focus');

  el.originBtn.dispatchEvent({ type: 'click' });
  assert.equal(hud.destCombobox.container.style.display, 'none', 'only one search box is open at a time');
  assert.equal(hud.originCombobox.container.style.display, '');

  el.originInput.blur();
  assert.equal(hud.originCombobox.container.style.display, 'none', 'leaving the box closes it');
  assert.equal(el.originBtn.getAttribute('aria-expanded'), 'false');

  hud.swapCities();
  assert.equal(el.originBtn.textContent, 'London');
  assert.equal(el.destBtn.textContent, 'Los Angeles');
  hud.destroy();
});

// 10. Antipodal note
test('The antipodal note agrees with the route that is drawn', () => {
  const { doc, container } = createTestEnvironment();
  const madrid = { name: 'Madrid', country: 'Spain', lat: 40.4168, lng: -3.7038 };
  const wellington = { name: 'Wellington', country: 'New Zealand', lat: -41.2865, lng: 174.7762 };

  // 1.4 degrees short of antipodal: one shortest path exists and is drawn.
  const near = computeGeodesic(madrid, wellington);
  assert.equal(near.isAntipodal, false);
  const hud = createFlightHUD(container, { document: doc });
  hud.updateTelemetry(near, madrid, wellington);
  const { antipodalBadge } = hud.getElements();
  assert.equal(antipodalBadge.style.display, 'block');
  assert.ok(antipodalBadge.textContent.includes('178.6°'));
  assert.ok(antipodalBadge.textContent.includes('one shortest path'));
  assert.ok(!/several|multiple|North Pole/i.test(antipodalBadge.textContent), 'must not claim several shortest paths');
  const extra = Number(antipodalBadge.textContent.match(/only ([\d,]+) km longer/)[1].replace(',', ''));
  assert.ok(Math.abs(extra - (40030.2 - 2 * near.distanceKm)) < 2, `other way round is ${extra} km longer`);

  // Exactly opposite: every great circle is equally short; the polar route is shown.
  const a = { name: 'A', lat: 10, lng: 20 };
  const b = { name: 'B', lat: -10, lng: -160 };
  const exact = computeGeodesic(a, b);
  assert.equal(exact.isAntipodal, true);
  hud.updateTelemetry(exact, a, b);
  assert.equal(antipodalBadge.textContent, ANTIPODAL_CALLOUT_TEXT);
  assert.equal(describeAntipodal(exact), ANTIPODAL_CALLOUT_TEXT);
  assert.ok(/North Pole/.test(ANTIPODAL_CALLOUT_TEXT));

  // An ordinary route has no note; clearing the route hides it.
  assert.equal(describeAntipodal(computeGeodesic(madrid, a)), '');
  hud.updateTelemetry(null);
  assert.equal(antipodalBadge.style.display, 'none');

  hud.destroy();
});

// 11. Programmatic API: setOrigin, setDest, destroy
test('Programmatic setters update values and clean up on destroy', () => {
  const { doc, container } = createTestEnvironment();
  const hud = createFlightHUD(container, { document: doc });

  hud.setOrigin({ name: 'Berlin', country: 'Germany', lat: 52.52, lng: 13.405 });
  hud.setDest({ name: 'Rome', country: 'Italy', lat: 41.9028, lng: 12.4964 });

  assert.equal(hud.getOrigin().name, 'Berlin');
  assert.equal(hud.getDest().name, 'Rome');
  assert.equal(hud.getElements().originInput.value, 'Berlin, Germany');
  assert.equal(hud.getElements().destInput.value, 'Rome, Italy');

  hud.destroy();
  assert.equal(container.children.length, 0, 'Container should be empty after destroy()');
});


test('Projection toggle switches between Globe and Robinson and triggers callback', () => {
  const { doc, container } = createTestEnvironment();
  let changedProj = null;
  const hud = createFlightHUD(container, {
    document: doc,
    initialProjection: 'orthographic',
    onProjectionChange: (type) => { changedProj = type; }
  });

  const elements = hud.getElements();
  assert.ok(elements.projToggle, 'Projection toggle group must exist');
  assert.ok(elements.projToggle.parentElement === container, 'Projection switch must live outside the console');
  assert.ok(elements.orthoBtn, 'Ortho button must exist');
  assert.ok(elements.robinsonBtn, 'Robinson button must exist');

  assert.equal(hud.getProjection(), 'orthographic');
  assert.equal(elements.orthoBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(elements.robinsonBtn.getAttribute('aria-pressed'), 'false');

  // Click Robinson button
  elements.robinsonBtn.dispatchEvent({ type: 'click' });
  assert.equal(hud.getProjection(), 'robinson');
  assert.equal(changedProj, 'robinson');
  assert.equal(elements.robinsonBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(elements.orthoBtn.getAttribute('aria-pressed'), 'false');

  // Click Ortho button
  elements.orthoBtn.dispatchEvent({ type: 'click' });
  assert.equal(hud.getProjection(), 'orthographic');
  assert.equal(changedProj, 'orthographic');

  hud.destroy();
  assert.equal(container.children.length, 0, 'Destroy must remove the independent projection switch');
});

// [eclipse-overlay]
test('Eclipse switch is only built on request, toggles, and is torn down', () => {
  const { doc, container } = createTestEnvironment();
  const plain = createFlightHUD(container, { document: doc });
  assert.equal(plain.getElements().eclipseToggle, null, 'No eclipse switch unless eclipseToggle option is given');
  assert.equal(plain.getEclipseVisible(), false);
  plain.setEclipseVisible(true);
  assert.equal(plain.getEclipseVisible(), false, 'Without the option the switch is inert');
  plain.destroy();

  const seen = [];
  const hud = createFlightHUD(container, {
    document: doc,
    eclipseToggle: { visible: true, onToggle: (v) => seen.push(v) }
  });
  const elements = hud.getElements();
  assert.ok(elements.eclipseToggle, 'Eclipse switch group must exist');
  assert.ok(elements.eclipseToggle.parentElement === container, 'Eclipse switch lives beside the projection switch');
  assert.ok(elements.eclipseBtn.classList.contains('is-active'));
  assert.equal(elements.eclipseBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(hud.getEclipseVisible(), true);

  elements.eclipseBtn.dispatchEvent({ type: 'click' });
  assert.equal(hud.getEclipseVisible(), false);
  assert.ok(!elements.eclipseBtn.classList.contains('is-active'));
  assert.equal(elements.eclipseBtn.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(seen, [false]);

  hud.setEclipseVisible(true);
  hud.setEclipseVisible(true);
  assert.deepEqual(seen, [false, true], 'Repeated same-state calls do not re-notify');

  hud.destroy();
  assert.equal(container.children.length, 0, 'Destroy must remove the eclipse switch');
});

// [eclipse-overlay]
test('Clicking the eclipse switch on shows a description card; off or dismiss hides it', () => {
  const { doc, container } = createTestEnvironment();
  let calls = 0;
  const hud = createFlightHUD(container, {
    document: doc,
    eclipseToggle: {
      visible: false,
      onToggle: () => {},
      getDescription: () => { calls++; return { title: 'Total solar eclipse · 2 August 2027', lines: ['Line one.', 'Line two.'] }; }
    }
  });
  const { eclipseBtn, eclipseCard } = hud.getElements();
  assert.ok(eclipseCard, 'card element exists');
  assert.equal(hud.isEclipseCardVisible(), false, 'card hidden until the switch is clicked on');

  eclipseBtn.dispatchEvent({ type: 'click' });
  assert.equal(hud.getEclipseVisible(), true);
  assert.equal(hud.isEclipseCardVisible(), true, 'switching on shows the card');
  assert.equal(calls, 1, 'description is fetched when shown');
  const title = eclipseCard.querySelector('.hud-eclipse-card-title');
  assert.equal(title.textContent, 'Total solar eclipse · 2 August 2027');
  assert.equal(eclipseCard.querySelectorAll('.hud-eclipse-card-line').length, 2);

  eclipseCard.querySelector('.hud-eclipse-card-close').dispatchEvent({ type: 'click' });
  assert.equal(hud.isEclipseCardVisible(), false, 'dismiss hides the card');
  assert.equal(hud.getEclipseVisible(), true, 'dismissing the card keeps the overlay on');

  eclipseBtn.dispatchEvent({ type: 'click' });
  assert.equal(hud.getEclipseVisible(), false);
  assert.equal(hud.isEclipseCardVisible(), false, 'switching off never shows the card');
  eclipseBtn.dispatchEvent({ type: 'click' });
  assert.equal(hud.isEclipseCardVisible(), true);
  hud.setEclipseVisible(false);
  assert.equal(hud.isEclipseCardVisible(), false, 'programmatic off hides the card');

  hud.destroy();
  assert.equal(container.children.length, 0, 'Destroy must remove the card');
});

test('With a scrubber the eclipse card is one line: name, readout, play and a time slider', () => {
  const { doc, container } = createTestEnvironment();
  const seen = { input: [], play: [] };
  const hud = createFlightHUD(container, {
    document: doc,
    eclipseToggle: {
      visible: false,
      onToggle: () => {},
      getDescription: () => ({ title: 'unused', lines: ['unused'] }),
      scrubber: {
        title: 'Total solar eclipse, 2 August 2027',
        min: 30300, max: 42480, step: 20, value: 36420,
        startLabel: '08:25', endLabel: '11:48',
        format: (v) => `${v} s`,
        onInput: (v) => seen.input.push(v),
        onPlay: (on) => seen.play.push(on)
      }
    }
  });
  hud.getElements().eclipseBtn.dispatchEvent({ type: 'click' });
  const { eclipseCard, eclipseRange, eclipseReadout, eclipsePlayBtn } = hud.getElements();
  assert.equal(eclipseCard.querySelectorAll('.hud-eclipse-card-line').length, 0, 'no paragraphs in the event card');
  assert.equal(eclipseRange.min, '30300');
  assert.equal(eclipseRange.max, '42480');
  assert.equal(eclipseReadout.textContent, '36420 s');
  eclipseRange.value = '31000';
  eclipseRange.dispatchEvent({ type: 'input' });
  assert.deepEqual(seen.input, [31000]);
  assert.equal(eclipseReadout.textContent, '31000 s');
  assert.equal(eclipseRange.getAttribute('aria-valuetext'), '31000 s');
  eclipsePlayBtn.dispatchEvent({ type: 'click' });
  assert.equal(seen.play.length, 1);
  assert.equal(eclipsePlayBtn.getAttribute('aria-pressed'), String(seen.play[0]));
  hud.setEclipseTime(40000);
  assert.equal(eclipseRange.value, '40000');
  hud.destroy();
});

test('The legend is one line about the jet stream streaks', () => {
  const { doc, container } = createTestEnvironment();
  const hud = createFlightHUD(container, { document: doc });
  const { legend } = hud.getElements();
  assert.ok(legend, 'the legend is built');
  assert.equal(legend.className, 'map-legend');
  assert.equal(legend.children.length, 2, 'a mark and its text');
  assert.ok(legend.children[0].className.includes('legend-mark'));
  assert.equal(legend.children[1].textContent, LEGEND_TEXT);
  assert.match(LEGEND_TEXT, /^Jet stream/);
  assert.ok(container.children.indexOf(legend) < container.children.indexOf(hud.getElements().hud),
    'the legend comes before the caption, so the caption is drawn over it');
  hud.destroy();
  assert.equal(container.children.length, 0, 'destroy() removes the legend too');
});

test('The compass shows only while the globe is rolled, points north and asks to realign', () => {
  const { doc, container } = createTestEnvironment();
  let aligned = 0;
  const hud = createFlightHUD(container, { document: doc, onAlignNorth: () => { aligned += 1; } });
  const { compassBtn, compassNeedle } = hud.getElements();
  assert.ok(compassBtn, 'the compass is built');
  assert.equal(compassBtn.style.display, 'none', 'put away on a north-up globe');

  hud.setCompass(30);
  assert.equal(compassBtn.style.display, '', 'shown once the globe is rolled');
  assert.equal(compassNeedle.style.transform, 'rotate(-30.0deg)', 'the needle turns against the roll');

  hud.setCompass(-120.26);
  assert.equal(compassNeedle.style.transform, 'rotate(120.3deg)');

  compassBtn.dispatchEvent({ type: 'click' });
  assert.equal(aligned, 1, 'pressing it asks for north up');

  hud.setCompass(0.2);
  assert.equal(compassBtn.style.display, 'none', 'a roll too small to see puts it away');
  hud.setCompass(NaN);
  assert.equal(compassBtn.style.display, 'none');
  hud.destroy();
});

test('The caption links back to the Projects page; the pointer-only search buttons leave the Tab order', () => {
  const { doc, container } = createTestEnvironment();
  const hud = createFlightHUD(container, { document: doc });
  const { backLink, originClearBtn, destClearBtn } = hud.getElements();
  assert.ok(backLink, 'the link is built');
  assert.equal(backLink.getAttribute('href'), '../', 'one folder up, from /map/ and from /maps/');
  assert.equal(backLink.textContent, 'Back to Projects');
  assert.equal(originClearBtn.getAttribute('tabindex'), '-1');
  assert.equal(destClearBtn.getAttribute('tabindex'), '-1');
  hud.destroy();
});

console.log(`\nTest results: ${passed} passed, ${failed} failed.`);
if (failed > 0) {
  process.exit(1);
}
