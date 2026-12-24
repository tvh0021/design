/**
 * Geodesic Map - Route caption and controls
 *
 * A caption, not a dashboard:
 * - one line naming the route ("Los Angeles to London"); each city is a button
 *   that opens its search box (10k cities plus curated places)
 * - distance and time in the air
 * - one line for the typical jet stream's effect
 * - a note when the two places are (nearly) antipodal
 * - Swap and Recenter
 * Outside the caption: the Globe / Map switch, the optional eclipse switch, a
 * compass that appears while the globe is turned away from north-up, and a
 * one-line legend at the bottom left for the drifting streaks.
 */

import { EARTH_RADIUS_KM } from './geodesic.js';

/**
 * Formats distance in km and miles with thousands separators.
 *
 * @param {number} km
 * @param {number} [miles]
 * @returns {{ km: string, miles: string }}
 */
export function formatDistance(km, miles) {
  if (typeof km !== 'number' || isNaN(km) || km < 0) {
    return { km: '— km', miles: '— mi' };
  }
  const mi = typeof miles === 'number' && !isNaN(miles) ? miles : km * 0.621371;
  const kmFormatted = Math.round(km).toLocaleString('en-US');
  const miFormatted = Math.round(mi).toLocaleString('en-US');
  return {
    km: `${kmFormatted} km`,
    miles: `${miFormatted} mi`
  };
}

/**
 * Formats duration in decimal hours to "Xh Ym" string.
 *
 * @param {number} hours
 * @returns {string}
 */
export function formatDuration(hours) {
  if (typeof hours !== 'number' || isNaN(hours) || hours <= 0) {
    return '0h 00m';
  }
  const totalMinutes = Math.round(hours * 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${h}h ${m < 10 ? '0' : ''}${m}m`;
}

/** "33 min", "1 h 05 min" */
function formatMinutes(minutes) {
  if (minutes < 60) return `${minutes} min`;
  const m = minutes % 60;
  return `${Math.floor(minutes / 60)} h ${m < 10 ? '0' : ''}${m} min`;
}

/**
 * One line for what the jet stream does to this route. The model is a fixed
 * climatological band that depends on latitude only, so the wording says
 * "typical" and never implies live wind.
 *
 * The sign of the adjustment decides the wording: slower is a headwind, faster
 * a tailwind. Only an effect that rounds to zero minutes is called none.
 *
 * @param {number} prevailingWindAdjustmentHours  positive = slower
 * @param {number} nominalFlightTimeHours
 * @returns {{ text: string, type: 'headwind' | 'tailwind' | 'neutral', minutes: number }}
 */
export function describeWind(prevailingWindAdjustmentHours, nominalFlightTimeHours) {
  const adj = prevailingWindAdjustmentHours;
  if (typeof adj !== 'number' || isNaN(adj) || !(nominalFlightTimeHours > 0)) {
    return { text: '', type: 'neutral', minutes: 0 };
  }
  const minutes = Math.round(Math.abs(adj) * 60);
  if (minutes < 1) {
    return { text: 'The typical jet stream makes no difference here', type: 'neutral', minutes: 0 };
  }
  return adj > 0
    ? { text: `${formatMinutes(minutes)} slower into the typical jet stream`, type: 'headwind', minutes }
    : { text: `${formatMinutes(minutes)} faster with the typical jet stream`, type: 'tailwind', minutes: -minutes };
}

/**
 * Older shape of describeWind, kept for callers that want the percentage.
 *
 * @returns {{ text: string, type: 'headwind' | 'tailwind' | 'neutral', penaltyPercent: number, penaltyMinutes: number }}
 */
export function formatWindPenalty(prevailingWindAdjustmentHours, nominalFlightTimeHours) {
  const wind = describeWind(prevailingWindAdjustmentHours, nominalFlightTimeHours);
  const percent = wind.minutes && nominalFlightTimeHours > 0
    ? Math.round((Math.abs(prevailingWindAdjustmentHours) / nominalFlightTimeHours) * 1000) / 10
    : 0;
  return {
    text: wind.text || 'No route',
    type: wind.type,
    penaltyPercent: wind.type === 'tailwind' ? -percent : percent,
    penaltyMinutes: wind.minutes
  };
}

/** The legend's one line: what the drifting streaks are. */
export const LEGEND_TEXT = 'Jet stream: speeds up flights heading east, slows down flights heading west';

const COMPASS_SVG = '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path class="compass-north" d="M12 1L16 12H8Z"/><path class="compass-south" d="M12 23L8 12H16Z"/></svg>';

export const ANTIPODAL_CALLOUT_TEXT = 'These two places are exactly opposite each other, so every great circle through them is equally short. The route over the North Pole is shown.';

/**
 * Note for a pair that is, or is nearly, antipodal; '' otherwise. Short of
 * exactly opposite there is one shortest path and it is the one drawn, so the
 * note says so and gives how little longer the other way round would be.
 */
export function describeAntipodal(geodesic) {
  if (!geodesic) return '';
  if (geodesic.isAntipodal) return ANTIPODAL_CALLOUT_TEXT;
  if (!geodesic.isNearAntipodal || typeof geodesic.angularDistanceDeg !== 'number') return '';
  const shortBy = 180 - geodesic.angularDistanceDeg;
  const extraKm = Math.round((2 * shortBy * Math.PI / 180) * EARTH_RADIUS_KM);
  // One decimal, unless that would round an almost opposite pair up to 180.0
  const apart = geodesic.angularDistanceDeg.toFixed(geodesic.angularDistanceDeg >= 179.95 ? 3 : 1);
  return `Almost opposite each other: ${apart}° apart. The route shown is the one shortest path; the other way round the same circle is only ${extraKm.toLocaleString('en-US')} km longer.`;
}

/**
 * Helper to normalize city data into a consistent object structure.
 */
function normalizeCityRecord(city) {
  if (!city) return null;
  if (typeof city === 'object' && !Array.isArray(city)) {
    return {
      id: city.id ?? null,
      kind: city.kind || 'city',
      name: city.name || '',
      country: city.country || '',
      lat: typeof city.lat === 'number' ? city.lat : 0,
      lng: typeof city.lng === 'number' ? city.lng : (typeof city.lon === 'number' ? city.lon : 0)
    };
  }
  if (Array.isArray(city) && city.length >= 4) {
    return {
      id: null,
      kind: city[4] || 'city',
      name: city[0] || '',
      country: city[1] || '',
      lat: typeof city[2] === 'number' ? city[2] : 0,
      lng: typeof city[3] === 'number' ? city[3] : 0
    };
  }
  return null;
}

/**
 * FlightHUD Component Class
 */
/** A place's position to one decimal, as in "39.8°N 89.6°W". */
export function positionLabel({ lat, lng }) {
  const part = (value, positive, negative) =>
    `${Math.abs(value).toFixed(1)}°${value < 0 ? negative : positive}`;
  return `${part(lat, 'N', 'S')} ${part(lng, 'E', 'W')}`;
}

export class FlightHUD {
  /**
   * @param {HTMLElement} container - Container to mount the HUD into
   * @param {object} options - Configuration options
   */
  constructor(container, options = {}) {
    if (!container) {
      throw new Error('FlightHUD requires a valid container DOM element');
    }

    this.container = container;
    this.options = options;
    this.directory = options.directory || null;
    this.doc = options.document || container.ownerDocument || (typeof document !== 'undefined' ? document : null);

    if (!this.doc) {
      throw new Error('FlightHUD requires a DOM document');
    }

    // Callbacks
    this.onOriginSelect = options.onOriginSelect || (() => {});
    this.onDestSelect = options.onDestSelect || (() => {});
    this.onSwap = options.onSwap || (() => {});
    this.onRecenter = options.onRecenter || (() => {});
    this.onProjectionChange = options.onProjectionChange || (() => {});
    this.onAlignNorth = options.onAlignNorth || (() => {});
    this.compassBtn = null;
    this.compassNeedle = null;
    // Called when something outside the caption changes the free map area.
    this.onLayoutChange = options.onLayoutChange || null;
    // [eclipse-overlay] Optional layer switch: { visible, onToggle(visible) }.
    // The control is only built when this option is supplied.
    this.eclipseOptions = options.eclipseToggle || null;
    this.eclipseVisible = this.eclipseOptions ? this.eclipseOptions.visible !== false : false;
    this.eclipseToggle = null;
    this.eclipseBtn = null;
    this.eclipseCard = null;
    this.eclipseCardBody = null;
    this.legendElement = null;

    // State
    this.originCity = normalizeCityRecord(options.initialOrigin);
    this.destCity = normalizeCityRecord(options.initialDest);
    this.projectionType = options.initialProjection || 'orthographic';
    this.geodesicResult = null;

    // Elements
    this.projToggle = null;
    this.orthoBtn = null;
    this.robinsonBtn = null;

    // Combobox controllers
    this.originCombobox = null;
    this.destCombobox = null;

    // Build DOM structure
    this._buildHUD();

    // Set initial values if provided
    if (this.originCity) {
      this.originCombobox.setSelectedCity(this.originCity);
    }
    if (this.destCity) {
      this.destCombobox.setSelectedCity(this.destCity);
    }
  }

  /**
   * Builds the caption and the controls beside it.
   */
  _buildHUD() {
    const doc = this.doc;
    const el = (tag, className, text) => {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };

    const hud = el('aside', 'geodesic-hud');
    hud.setAttribute('role', 'region');
    hud.setAttribute('aria-label', 'Route');
    this.hudElement = hud;

    // "Los Angeles to London": each city is a button that opens its search box.
    const routeLine = el('h1', 'caption-route');
    const cityButton = (which) => {
      const btn = el('button', `caption-city caption-city-${which}`, 'Choose a city');
      btn.type = 'button';
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('title', which === 'origin' ? 'Change the departure city' : 'Change the arrival city');
      // Pressing a city while the other one is being searched must not take
      // focus from that search box first: on a phone the search sheet would
      // close and the press would land on nothing.
      btn.addEventListener('mousedown', (e) => { if (e.preventDefault) e.preventDefault(); });
      btn.addEventListener('click', () => this.openSearch(which));
      return btn;
    };
    this.originBtn = cityButton('origin');
    this.destBtn = cityButton('dest');
    routeLine.appendChild(this.originBtn);
    routeLine.appendChild(el('span', 'caption-to', ' to '));
    routeLine.appendChild(this.destBtn);
    hud.appendChild(routeLine);

    // Search boxes, one per city, shown only while that city is being changed.
    const routeSection = el('div', 'caption-search');
    const searchBox = (which, label, placeholder) => {
      const container = el('div', `combobox-container combobox-${which}`);
      container.style.display = 'none';
      const labelEl = el('label', 'combobox-label', label);
      labelEl.htmlFor = `hud-${which}-input`;
      const box = this._createCombobox({
        id: `hud-${which}-input`,
        placeholder,
        ariaLabel: which === 'origin' ? 'Search origin city' : 'Search destination city',
        onSelect: (city) => {
          if (which === 'origin') {
            this.originCity = city;
            this._syncCityButtons();
            this.onOriginSelect(city);
          } else {
            this.destCity = city;
            this._syncCityButtons();
            this.onDestSelect(city);
          }
        },
        onClose: () => this.closeSearch(which),
        onKeyboardDone: () => {
          const btn = which === 'origin' ? this.originBtn : this.destBtn;
          if (btn && typeof btn.focus === 'function') btn.focus();
        }
      });
      // Shown only on the phone's full-screen search sheet.
      const cancel = el('button', 'combobox-cancel', 'Cancel');
      cancel.type = 'button';
      cancel.setAttribute('tabindex', '-1');   // for touch; Escape does this from the keyboard
      cancel.addEventListener('click', () => box.input.blur());
      const head = el('div', 'combobox-head');
      head.appendChild(labelEl);
      head.appendChild(cancel);
      container.appendChild(head);
      container.appendChild(box.inputWrapper);
      routeSection.appendChild(container);
      box.container = container;
      return box;
    };
    this.originCombobox = searchBox('origin', 'Leaving from', 'City or place');
    this.destCombobox = searchBox('dest', 'Arriving at', 'City or place');
    hud.appendChild(routeSection);

    // Distance and time
    const facts = el('p', 'caption-facts');
    this.distanceKmEl = el('span', 'caption-km', '—');
    this.distanceKmEl.setAttribute('data-telemetry', 'distance-km');
    this.distanceMilesEl = el('span', 'caption-mi', '');
    this.distanceMilesEl.setAttribute('data-telemetry', 'distance-mi');
    this.durationEffectiveEl = el('span', 'caption-time', '');
    this.durationEffectiveEl.setAttribute('data-telemetry', 'duration-effective');
    facts.appendChild(this.distanceKmEl);
    facts.appendChild(this.distanceMilesEl);
    facts.appendChild(this.durationEffectiveEl);
    hud.appendChild(facts);
    this.telemetryCard = facts;

    // Typical jet stream, one line
    this.windLineEl = el('p', 'caption-wind', '');
    this.windLineEl.setAttribute('data-telemetry', 'wind-line');
    hud.appendChild(this.windLineEl);

    // Key to the route's shading, shown only when the route is shaded
    this.windKeyEl = el('p', 'caption-key');
    this.windKeyEl.style.display = 'none';
    const keyPart = (cls, text) => {
      const part = el('span', 'caption-key-part');
      part.appendChild(el('i', `caption-swatch ${cls}`));
      part.appendChild(el('span', '', text));
      return part;
    };
    this.windKeyHeadEl = keyPart('swatch-head', 'route into the wind');
    this.windKeyTailEl = keyPart('swatch-tail', 'route with the wind');
    this.windKeyEl.appendChild(this.windKeyHeadEl);
    this.windKeyEl.appendChild(this.windKeyTailEl);
    hud.appendChild(this.windKeyEl);

    // (Nearly) antipodal note
    const antipodalBadge = el('p', 'caption-note hud-antipodal-badge', '');
    antipodalBadge.setAttribute('role', 'status');
    antipodalBadge.style.display = 'none';
    hud.appendChild(antipodalBadge);
    this.antipodalBadge = antipodalBadge;

    // Swap and Recenter
    const actions = el('div', 'caption-actions');
    const swapBtn = el('button', 'hud-btn hud-btn-swap', 'Swap');
    swapBtn.type = 'button';
    swapBtn.setAttribute('aria-label', 'Swap the two cities');
    swapBtn.addEventListener('click', () => this.swapCities());
    const recenterBtn = el('button', 'hud-btn hud-btn-recenter', 'Recenter');
    recenterBtn.type = 'button';
    recenterBtn.setAttribute('aria-label', 'Recenter the view on the route');
    recenterBtn.addEventListener('click', () => this.onRecenter());
    actions.appendChild(swapBtn);
    actions.appendChild(recenterBtn);
    hud.appendChild(actions);

    // The way back to the Projects page, beside the two buttons
    const backLink = el('a', 'caption-back', 'Back to Projects');
    backLink.setAttribute('href', '../');
    hud.appendChild(backLink);
    this.backLink = backLink;
    this.swapBtn = swapBtn;
    this.recenterBtn = recenterBtn;

    // [eclipse-overlay] Eclipse layer switch, beside the view switch.
    if (this.eclipseOptions) {
      const eclipseToggle = el('div', 'hud-eclipse-toggle');
      eclipseToggle.setAttribute('role', 'group');
      eclipseToggle.setAttribute('aria-label', 'Map overlays');

      const eclipseBtn = el('button', `hud-proj-btn hud-eclipse-btn ${this.eclipseVisible ? 'is-active' : ''}`, this.eclipseOptions.label || 'Eclipse 2027');
      eclipseBtn.type = 'button';
      eclipseBtn.setAttribute('title', 'Show or hide the 2 August 2027 total solar eclipse');
      eclipseBtn.setAttribute('aria-pressed', String(this.eclipseVisible));
      eclipseBtn.addEventListener('click', () => {
        const next = !this.eclipseVisible;
        this.setEclipseVisible(next);
        if (next) this.showEclipseCard();
      });

      eclipseToggle.appendChild(eclipseBtn);
      this.container.appendChild(eclipseToggle);
      this.eclipseToggle = eclipseToggle;
      this.eclipseBtn = eclipseBtn;

      // Description card, shown when the overlay is switched on by click.
      const card = el('div', 'hud-eclipse-card');
      card.setAttribute('role', 'note');
      card.setAttribute('aria-label', 'About the 2 August 2027 eclipse');
      card.style.display = 'none';
      const closeBtn = el('button', 'hud-eclipse-card-close', '×');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', 'Dismiss eclipse description');
      // With the time slider the card is the eclipse's only control, so
      // closing it switches the eclipse off, also while the slider's data is
      // still on its way; otherwise it only hides the text.
      closeBtn.addEventListener('click', () => {
        if (this.eclipseOptions.scrubber || this.eclipseOptions.closeSwitchesOff) this.setEclipseVisible(false);
        else this.hideEclipseCard();
        // The button that was pressed is gone: focus goes back to the switch
        if (typeof eclipseBtn.focus === 'function') eclipseBtn.focus();
      });
      const body = el('div', 'hud-eclipse-card-body');
      card.appendChild(closeBtn);
      card.appendChild(body);
      this.container.appendChild(card);
      this.eclipseCard = card;
      this.eclipseCardBody = body;
    }

    // View switch (Globe / Map), outside the caption
    const projToggle = el('div', 'hud-proj-toggle segmented');
    projToggle.setAttribute('role', 'group');
    projToggle.setAttribute('aria-label', 'View');
    const viewButton = (type, label, title) => {
      const btn = el('button', `hud-proj-btn hud-proj-${type === 'orthographic' ? 'ortho' : 'robinson'}`, label);
      btn.type = 'button';
      btn.setAttribute('title', title);
      btn.setAttribute('aria-pressed', String(this.projectionType === type));
      if (this.projectionType === type) btn.classList.add('is-active');
      btn.addEventListener('click', () => this.setProjection(type));
      return btn;
    };
    const orthoBtn = viewButton('orthographic', 'Globe', 'Globe (orthographic projection)');
    const robinsonBtn = viewButton('robinson', 'Map', 'Flat map (Robinson projection)');
    projToggle.appendChild(orthoBtn);
    projToggle.appendChild(robinsonBtn);
    this.container.appendChild(projToggle);
    this.projToggle = projToggle;
    this.orthoBtn = orthoBtn;
    this.robinsonBtn = robinsonBtn;

    // Compass, under the view switch. It is shown only while the globe is
    // turned away from north-up; pressing it turns north back to the top.
    const compassBtn = el('button', 'hud-compass');
    compassBtn.type = 'button';
    compassBtn.setAttribute('aria-label', 'Turn the globe north up');
    compassBtn.setAttribute('title', 'North up');
    compassBtn.style.display = 'none';
    const compassNeedle = el('span', 'compass-needle');
    compassNeedle.innerHTML = COMPASS_SVG;
    compassBtn.appendChild(compassNeedle);
    compassBtn.addEventListener('click', () => this.onAlignNorth());
    this.container.appendChild(compassBtn);
    this.compassBtn = compassBtn;
    this.compassNeedle = compassNeedle;

    // Legend, bottom left: one line for the streaks. Attached before the
    // caption, so the caption and its search list are drawn over it where the
    // two meet on a short screen.
    const legend = el('p', 'map-legend');
    const legendMark = el('i', 'legend-mark mark-wind');
    legendMark.setAttribute('aria-hidden', 'true');
    legend.appendChild(legendMark);
    legend.appendChild(el('span', 'legend-text', LEGEND_TEXT));
    this.container.appendChild(legend);
    this.legendElement = legend;

    this.container.appendChild(hud);
    this._syncCityButtons();
  }

  /**
   * Points the compass. `rollDeg` is how far the globe is rolled from north-up
   * (the third of d3's rotation angles); at 0 the compass is put away.
   */
  setCompass(rollDeg) {
    if (!this.compassBtn) return;
    const roll = typeof rollDeg === 'number' && isFinite(rollDeg) ? rollDeg : 0;
    const shown = Math.abs(roll) >= 0.5;
    // Put away while it holds the keyboard focus, it hands the focus to the Globe button above it.
    if (!shown && this.doc && this.doc.activeElement === this.compassBtn && this.orthoBtn && typeof this.orthoBtn.focus === 'function') this.orthoBtn.focus();
    this.compassBtn.style.display = shown ? '' : 'none';
    // The red tip points at north on the screen.
    this.compassNeedle.style.transform = `rotate(${(-roll).toFixed(1)}deg)`;
  }

  /** Writes the two city names into the caption line. */
  _syncCityButtons() {
    if (this.originBtn) this.originBtn.textContent = this.originCity ? this.originCity.name : 'Choose a city';
    if (this.destBtn) this.destBtn.textContent = this.destCity ? this.destCity.name : 'Choose a city';
    // The spoken name keeps the city, so the heading still reads as the route.
    if (this.originBtn) this.originBtn.setAttribute('aria-label', `${this.originBtn.textContent}, change the departure city`);
    if (this.destBtn) this.destBtn.setAttribute('aria-label', `${this.destBtn.textContent}, change the arrival city`);
  }

  /** Opens the search box for 'origin' or 'dest' and focuses it. */
  openSearch(which) {
    const box = which === 'origin' ? this.originCombobox : this.destCombobox;
    const other = which === 'origin' ? this.destCombobox : this.originCombobox;
    if (!box) return;
    if (other && other.container) other.container.style.display = 'none';
    box.container.style.display = '';
    (which === 'origin' ? this.originBtn : this.destBtn).setAttribute('aria-expanded', 'true');
    (which === 'origin' ? this.destBtn : this.originBtn).setAttribute('aria-expanded', 'false');
    box.input.focus();
    if (typeof box.input.select === 'function') box.input.select();
  }

  /** Hides the search box for 'origin' or 'dest'. */
  closeSearch(which) {
    const box = which === 'origin' ? this.originCombobox : this.destCombobox;
    if (!box || !box.container) return;
    box.container.style.display = 'none';
    (which === 'origin' ? this.originBtn : this.destBtn).setAttribute('aria-expanded', 'false');
  }

  /**
   * Helper to create an accessible combobox input with autocomplete dropdown.
   */
  _createCombobox(config) {
    const doc = this.doc;
    const directory = this.directory;

    const inputWrapper = doc.createElement('div');
    inputWrapper.className = 'combobox-wrapper';

    const input = doc.createElement('input');
    input.type = 'text';
    input.id = config.id;
    input.className = 'combobox-input';
    input.placeholder = config.placeholder;
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-label', config.ariaLabel);
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');

    const clearBtn = doc.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'combobox-clear-btn';
    clearBtn.setAttribute('tabindex', '-1');   // for the pointer; the keyboard clears the box by typing
    clearBtn.setAttribute('title', 'Clear selection');
    clearBtn.setAttribute('aria-label', 'Clear selection');
    clearBtn.innerHTML = `
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <line x1="18" y1="6" x2="6" y2="18"></line>
        <line x1="6" y1="6" x2="18" y2="18"></line>
      </svg>
    `;
    clearBtn.style.display = 'none';

    const dropdown = doc.createElement('ul');
    dropdown.className = 'combobox-dropdown';
    dropdown.setAttribute('role', 'listbox');
    dropdown.setAttribute('aria-label', `${config.ariaLabel} results`);
    dropdown.id = `${config.id}-list`;
    input.setAttribute('aria-controls', dropdown.id);
    dropdown.style.display = 'none';

    inputWrapper.appendChild(input);
    inputWrapper.appendChild(clearBtn);
    inputWrapper.appendChild(dropdown);

    let activeIndex = -1;
    let results = [];
    let isOpen = false;
    let selectedCity = null;
    let debounceTimer = null;
    const minQueryLength = 2;
    const searchResultLimit = 10;
    const searchDebounceMs = 100;

    const openDropdown = () => {
      isOpen = true;
      dropdown.style.display = 'block';
      input.setAttribute('aria-expanded', 'true');
    };

    const closeDropdown = () => {
      isOpen = false;
      dropdown.style.display = 'none';
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      activeIndex = -1;
    };

    const updateActiveItem = (newIndex) => {
      const items = dropdown.querySelectorAll('.combobox-option');
      if (activeIndex >= 0 && items[activeIndex]) {
        items[activeIndex].classList.remove('active', 'is-active');
        items[activeIndex].setAttribute('aria-selected', 'false');
      }
      activeIndex = newIndex;
      if (activeIndex >= 0 && items[activeIndex]) {
        items[activeIndex].classList.add('active', 'is-active');
        items[activeIndex].setAttribute('aria-selected', 'true');
        input.setAttribute('aria-activedescendant', items[activeIndex].id);
        if (typeof items[activeIndex].scrollIntoView === 'function') {
          items[activeIndex].scrollIntoView({ block: 'nearest' });
        }
      } else {
        input.removeAttribute('aria-activedescendant');
      }
    };

    const renderResults = () => {
      dropdown.innerHTML = '';
      if (results.length === 0) {
        const hint = doc.createElement('li');
        hint.className = 'combobox-empty';
        hint.setAttribute('role', 'presentation');
        hint.textContent = input.value.trim().length === 1 ? 'Type one more letter…' : 'No matches';
        dropdown.appendChild(hint);
        activeIndex = -1;
        openDropdown();
        return;
      }

      // Several towns share a name and a country (five Springfields in the
      // United States), and the data has no state or region to tell them
      // apart, so those rows carry their position.
      const shown = new Map();
      for (const city of results) {
        const key = `${city.name}\n${city.country}`;
        shown.set(key, (shown.get(key) || 0) + 1);
      }
      const isRepeated = (city) => shown.get(`${city.name}\n${city.country}`) > 1;

      results.forEach((city, index) => {
        const li = doc.createElement('li');
        li.className = 'combobox-option';
        li.setAttribute('role', 'option');
        li.setAttribute('id', `${config.id}-opt-${index}`);
        li.setAttribute('aria-selected', 'false');

        const nameSpan = doc.createElement('span');
        nameSpan.className = 'option-city-name';
        nameSpan.textContent = city.name;

        const countrySpan = doc.createElement('span');
        countrySpan.className = 'option-country-tag';
        countrySpan.textContent = isRepeated(city)
          ? `${city.country} · ${positionLabel(city)}`
          : city.country;

        const textRow = doc.createElement('div');
        textRow.className = 'option-text-row';
        textRow.appendChild(nameSpan);
        if (city.kind === 'place') {
          const chip = doc.createElement('span');
          chip.className = 'option-place-chip';
          chip.textContent = 'place';
          textRow.appendChild(chip);
        }
        textRow.appendChild(countrySpan);
        li.appendChild(textRow);

        li.addEventListener('mousedown', (e) => {
          if (e.preventDefault) e.preventDefault();
        });
        li.addEventListener('click', () => {
          selectCity(city);
        });

        dropdown.appendChild(li);
      });

      activeIndex = -1;
      openDropdown();
    };

    const executeSearch = (query) => {
      const q = (query || '').trim();
      if (q.length < minQueryLength) {
        results = [];
        closeDropdown();
        return;
      }

      if (directory && typeof directory.search === 'function') {
        results = directory.search(q, searchResultLimit);
      } else {
        results = [];
      }

      renderResults();
    };

    const scheduleSearch = (query) => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      results = [];
      closeDropdown();

      const q = (query || '').trim();
      if (q.length < minQueryLength) {
        dropdown.innerHTML = '';
        if (q.length === 1) renderResults();
        return;
      }

      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        executeSearch(input.value);
      }, searchDebounceMs);
    };

    const selectCity = (city, byKeyboard = false) => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      selectedCity = city;
      input.value = `${city.name}, ${city.country}`;
      clearBtn.style.display = 'block';
      closeDropdown();
      config.onSelect(city);
      input.blur();
      // A keyboard user is put back on the city they just changed.
      if (byKeyboard && typeof config.onKeyboardDone === 'function') config.onKeyboardDone();
    };

    // Input handlers
    input.addEventListener('input', () => {
      const val = input.value;
      if (val.length > 0) {
        clearBtn.style.display = 'block';
      } else {
        clearBtn.style.display = 'none';
      }

      scheduleSearch(val);
    });

    const selectedLabel = () => selectedCity ? `${selectedCity.name}, ${selectedCity.country}` : '';
    input.addEventListener('focus', () => {
      this.hudElement.classList.add('is-searching');
      if (input.value !== selectedLabel()) scheduleSearch(input.value);
    });

    input.addEventListener('blur', () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      results = [];
      closeDropdown();
      input.value = selectedLabel();
      clearBtn.style.display = input.value ? 'block' : 'none';
      this.hudElement.classList.remove('is-searching');
      if (typeof config.onClose === 'function') config.onClose();
    });

    // Keyboard Navigation
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        if (!isOpen) {
          scheduleSearch(input.value);
        } else if (results.length > 0) {
          if (e.preventDefault) e.preventDefault();
          const nextIndex = activeIndex < results.length - 1 ? activeIndex + 1 : 0;
          updateActiveItem(nextIndex);
        }
      } else if (e.key === 'ArrowUp') {
        if (isOpen && results.length > 0) {
          if (e.preventDefault) e.preventDefault();
          const prevIndex = activeIndex > 0 ? activeIndex - 1 : results.length - 1;
          updateActiveItem(prevIndex);
        }
      } else if (e.key === 'Enter') {
        // A search still waiting on its delay runs now, so Enter straight
        // after typing works. With nothing highlighted, the top result is taken.
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
          executeSearch(input.value);
        }
        const pick = results[activeIndex >= 0 ? activeIndex : 0];
        if (isOpen && pick) {
          if (e.preventDefault) e.preventDefault();
          selectCity(pick, true);
        }
      } else if (e.key === 'Escape') {
        if (e.preventDefault) e.preventDefault();
        if (isOpen) closeDropdown();
        else {
          input.blur();
          if (typeof config.onKeyboardDone === 'function') config.onKeyboardDone();
        }
      } else if (e.key === 'Tab') {
        // Leaving the box closes the search. Focus lands on the city that was
        // being changed, not on the page behind it.
        if (e.preventDefault) e.preventDefault();
        input.blur();
        if (typeof config.onKeyboardDone === 'function') config.onKeyboardDone();
      }
    });

    // Clear Button Handler
    clearBtn.addEventListener('mousedown', (e) => {
      if (e.preventDefault) e.preventDefault();
    });
    clearBtn.addEventListener('click', () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      input.value = '';
      clearBtn.style.display = 'none';
      results = [];
      closeDropdown();
      input.focus();
    });

    return {
      inputWrapper,
      input,
      dropdown,
      clearBtn,
      setValue: (text) => {
        input.value = text || '';
        clearBtn.style.display = input.value ? 'block' : 'none';
      },
      getValue: () => input.value,
      setSelectedCity: (city) => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = null;
        results = [];
        closeDropdown();
        selectedCity = city;
        if (city) {
          input.value = `${city.name}, ${city.country}`;
          clearBtn.style.display = 'block';
        } else {
          input.value = '';
          clearBtn.style.display = 'none';
        }
      },
      getSelectedCity: () => selectedCity,
      search: (q) => scheduleSearch(q),
      getResults: () => results,
      isOpen: () => isOpen,
      getActiveIndex: () => activeIndex,
      close: () => closeDropdown(),
      destroy: () => {
        if (debounceTimer) clearTimeout(debounceTimer);
      }
    };
  }

  /**
   * 1-Click Swap: Reverses Origin and Destination cities with animation and state updates.
   */
  swapCities() {
    const tempOrigin = this.originCity;
    const tempDest = this.destCity;

    this.originCity = tempDest;
    this.destCity = tempOrigin;

    this._syncCityButtons();
    this.swapBtn.classList.add('swapping');
    setTimeout(() => {
      this.swapBtn.classList.remove('swapping');
    }, 350);

    // Update combobox inputs
    if (this.originCombobox) {
      this.originCombobox.setSelectedCity(this.originCity);
    }
    if (this.destCombobox) {
      this.destCombobox.setSelectedCity(this.destCity);
    }

    // Fire callbacks
    this.onSwap(this.originCity, this.destCity);
    this.onOriginSelect(this.originCity);
    this.onDestSelect(this.destCity);
  }

  /**
   * Updates the caption from a geodesic result and the two endpoints.
   */
  updateTelemetry(geodesicResult, origin = null, dest = null) {
    this.geodesicResult = geodesicResult || null;
    if (origin) this.originCity = normalizeCityRecord(origin);
    if (dest) this.destCity = normalizeCityRecord(dest);
    this._syncCityButtons();

    if (!geodesicResult) {
      this.distanceKmEl.textContent = 'Choose two places to draw a route';
      this.distanceMilesEl.textContent = '';
      this.durationEffectiveEl.textContent = '';
      this.windLineEl.textContent = '';
      this.windKeyEl.style.display = 'none';
      this.antipodalBadge.textContent = '';
      this.antipodalBadge.style.display = 'none';
      return;
    }

    const {
      distanceKm,
      distanceMiles,
      nominalFlightTimeHours,
      effectiveFlightTimeHours,
      prevailingWindAdjustmentHours
    } = geodesicResult;

    const dist = formatDistance(distanceKm, distanceMiles);
    const effHours = typeof effectiveFlightTimeHours === 'number'
      ? effectiveFlightTimeHours
      : nominalFlightTimeHours + (prevailingWindAdjustmentHours || 0);

    // The same place at both ends is not a route; say so, not "0 km".
    if (!(distanceKm > 0)) {
      this.distanceKmEl.textContent = 'Both ends are the same place. Change one to draw a route';
      this.distanceMilesEl.textContent = '';
      this.durationEffectiveEl.textContent = '';
      this.windLineEl.textContent = '';
      this.windKeyEl.style.display = 'none';
      this.antipodalBadge.textContent = '';
      this.antipodalBadge.style.display = 'none';
      return;
    }

    this.distanceKmEl.textContent = dist.km;
    this.distanceMilesEl.textContent = ` (${dist.miles})`;
    // A no-break space keeps "air" from dropping to a line of its own.
    this.durationEffectiveEl.textContent = effHours > 0 ? `, ${formatDuration(effHours)} in the\u00a0air` : '';
    this.windLineEl.textContent = describeWind(prevailingWindAdjustmentHours, nominalFlightTimeHours).text;
    // The key names only the shades this route is drawn in.
    const wind = Array.isArray(geodesicResult.alongTrackWindKmh) ? geodesicResult.alongTrackWindKmh : [];
    const into = wind.some((w) => w <= -6);
    const along = wind.some((w) => w >= 6);
    this.windKeyHeadEl.style.display = into ? '' : 'none';
    this.windKeyTailEl.style.display = along ? '' : 'none';
    this.windKeyEl.style.display = into || along ? '' : 'none';

    const note = describeAntipodal(geodesicResult);
    this.antipodalBadge.textContent = note;
    this.antipodalBadge.style.display = note ? 'block' : 'none';
  }

  /**
   * Switches the active projection between 'orthographic' and 'robinson'.
   */
  setProjection(type) {
    if (type !== 'orthographic' && type !== 'robinson') return;
    this.projectionType = type;
    if (this.orthoBtn && this.robinsonBtn) {
      if (type === 'orthographic') {
        this.orthoBtn.classList.add('is-active');
        this.orthoBtn.setAttribute('aria-pressed', 'true');
        this.robinsonBtn.classList.remove('is-active');
        this.robinsonBtn.setAttribute('aria-pressed', 'false');
      } else {
        this.robinsonBtn.classList.add('is-active');
        this.robinsonBtn.setAttribute('aria-pressed', 'true');
        this.orthoBtn.classList.remove('is-active');
        this.orthoBtn.setAttribute('aria-pressed', 'false');
      }
    }
    if (typeof this.onProjectionChange === 'function') {
      this.onProjectionChange(this.projectionType);
    }
  }

  /**
   * Returns current active projection name ('orthographic' | 'robinson').
   */
  getProjection() {
    return this.projectionType;
  }

  /**
   * [eclipse-overlay] Shows or hides the eclipse overlay and notifies the owner.
   */
  setEclipseVisible(visible) {
    if (!this.eclipseOptions) return;
    const next = !!visible;
    if (next === this.eclipseVisible) return;
    this.eclipseVisible = next;
    if (this.eclipseBtn) {
      this.eclipseBtn.classList.toggle('is-active', next);
      this.eclipseBtn.setAttribute('aria-pressed', String(next));
    }
    if (!next) this.hideEclipseCard();
    if (typeof this.eclipseOptions.onToggle === 'function') {
      this.eclipseOptions.onToggle(next);
    }
  }

  /** [eclipse-overlay] */
  getEclipseVisible() {
    return this.eclipseVisible;
  }

  /**
   * [eclipse-overlay] Fills and shows the eclipse card.
   *
   * With eclipseToggle.scrubber (the event trial) the card is one line, name
   * and readout, over a play button and a time slider:
   *   scrubber = { title, min, max, step, value, startLabel, endLabel,
   *                format(value) -> string, onInput(value), onPlay(playing) }
   * Without it the card shows eclipseToggle.getDescription(): { title, lines }.
   */
  showEclipseCard() {
    if (!this.eclipseCard || !this.eclipseOptions) return;
    const doc = this.doc;
    const body = this.eclipseCardBody;
    while (body.firstChild) body.removeChild(body.firstChild);
    const scrubber = this.eclipseOptions.scrubber;
    this.eclipseRange = null;
    this.eclipseReadout = null;
    this.eclipsePlayBtn = null;

    if (scrubber) {
      const line = doc.createElement('p');
      line.className = 'eclipse-line';
      const name = doc.createElement('span');
      name.className = 'eclipse-name';
      name.textContent = scrubber.title || 'Total solar eclipse';
      const readout = doc.createElement('span');
      readout.className = 'eclipse-readout';
      readout.setAttribute('aria-live', 'off');
      line.appendChild(name);
      line.appendChild(readout);
      body.appendChild(line);

      const row = doc.createElement('div');
      row.className = 'eclipse-scrub';
      const play = doc.createElement('button');
      play.type = 'button';
      play.className = 'eclipse-play';
      // The sweep may already be running when the card opens.
      play.setAttribute('aria-label', scrubber.playing ? 'Pause the shadow' : 'Play the shadow along its track');
      play.setAttribute('aria-pressed', String(!!scrubber.playing));
      play.addEventListener('click', () => {
        const next = play.getAttribute('aria-pressed') !== 'true';
        this.setEclipsePlaying(next);
        if (typeof scrubber.onPlay === 'function') scrubber.onPlay(next);
      });
      const range = doc.createElement('input');
      range.type = 'range';
      range.className = 'eclipse-range';
      range.min = String(scrubber.min);
      range.max = String(scrubber.max);
      range.step = String(scrubber.step || 1);
      range.value = String(scrubber.value);
      range.setAttribute('aria-label', 'Time, Universal Time');
      range.addEventListener('input', () => {
        const value = Number(range.value);
        this.setEclipseTime(value);
        if (typeof scrubber.onInput === 'function') scrubber.onInput(value);
      });
      const end = (text) => {
        const span = doc.createElement('span');
        span.className = 'eclipse-end';
        span.textContent = text || '';
        return span;
      };
      row.appendChild(play);
      row.appendChild(end(scrubber.startLabel));
      row.appendChild(range);
      row.appendChild(end(scrubber.endLabel));
      body.appendChild(row);

      this.eclipseRange = range;
      this.eclipseReadout = readout;
      this.eclipsePlayBtn = play;
      this.setEclipseTime(Number(scrubber.value));
    } else {
      const getter = this.eclipseOptions.getDescription;
      const desc = (typeof getter === 'function' ? getter() : null) || { title: 'Total solar eclipse', lines: [] };
      const title = doc.createElement('div');
      title.className = 'hud-eclipse-card-title';
      title.textContent = desc.title || '';
      body.appendChild(title);
      for (const text of desc.lines || []) {
        const p = doc.createElement('p');
        p.className = 'hud-eclipse-card-line';
        p.textContent = text;
        body.appendChild(p);
      }
    }
    this.eclipseCard.style.display = '';
    if (typeof this.onLayoutChange === 'function') this.onLayoutChange();
  }

  /** [eclipse-overlay] Moves the slider and rewrites the readout. */
  setEclipseTime(value) {
    const scrubber = this.eclipseOptions && this.eclipseOptions.scrubber;
    if (!scrubber || !this.eclipseRange) return;
    this.eclipseRange.value = String(value);
    const text = typeof scrubber.format === 'function' ? scrubber.format(value) : '';
    this.eclipseReadout.textContent = text;
    this.eclipseRange.setAttribute('aria-valuetext', text);
  }

  /** [eclipse-overlay] Reflects whether the sweep is playing. */
  setEclipsePlaying(playing) {
    if (!this.eclipsePlayBtn) return;
    this.eclipsePlayBtn.setAttribute('aria-pressed', String(!!playing));
    this.eclipsePlayBtn.setAttribute('aria-label', playing ? 'Pause the shadow' : 'Play the shadow along its track');
  }

  /** [eclipse-overlay] Height the card takes from the bottom of the view, in px. */
  getBottomInset() {
    return this.isEclipseCardVisible() ? (this.eclipseCard.offsetHeight || 0) + 16 : 0;
  }

  /** [eclipse-overlay] */
  hideEclipseCard() {
    if (this.eclipseCard) this.eclipseCard.style.display = 'none';
    if (typeof this.onLayoutChange === 'function') this.onLayoutChange();
  }

  /** [eclipse-overlay] */
  isEclipseCardVisible() {
    return !!this.eclipseCard && this.eclipseCard.style.display !== 'none';
  }

  /**
   * Set Origin city programmatically.
   */
  setOrigin(city, triggerCallback = false) {
    this.originCity = normalizeCityRecord(city);
    if (this.originCombobox) {
      this.originCombobox.setSelectedCity(this.originCity);
    }
    this._syncCityButtons();
    if (triggerCallback) {
      this.onOriginSelect(this.originCity);
    }
  }

  /**
   * Set Destination city programmatically.
   */
  setDest(city, triggerCallback = false) {
    this.destCity = normalizeCityRecord(city);
    if (this.destCombobox) {
      this.destCombobox.setSelectedCity(this.destCity);
    }
    this._syncCityButtons();
    if (triggerCallback) {
      this.onDestSelect(this.destCity);
    }
  }

  getOrigin() {
    return this.originCity;
  }

  getDest() {
    return this.destCity;
  }

  /**
   * Returns a map of key DOM elements for automated test assertions.
   */
  getElements() {
    return {
      hud: this.hudElement,
      originInput: this.originCombobox?.input,
      originDropdown: this.originCombobox?.dropdown,
      originClearBtn: this.originCombobox?.clearBtn,
      destInput: this.destCombobox?.input,
      destDropdown: this.destCombobox?.dropdown,
      destClearBtn: this.destCombobox?.clearBtn,
      originBtn: this.originBtn,
      destBtn: this.destBtn,
      swapBtn: this.swapBtn,
      recenterBtn: this.recenterBtn,
      projToggle: this.projToggle,
      projectionToggle: this.projToggle,
      orthoBtn: this.orthoBtn,
      robinsonBtn: this.robinsonBtn,
      eclipseToggle: this.eclipseToggle, // [eclipse-overlay]
      eclipseBtn: this.eclipseBtn, // [eclipse-overlay]
      eclipseCard: this.eclipseCard, // [eclipse-overlay]
      eclipseRange: this.eclipseRange, // [eclipse-overlay]
      eclipseReadout: this.eclipseReadout, // [eclipse-overlay]
      eclipsePlayBtn: this.eclipsePlayBtn, // [eclipse-overlay]
      compassBtn: this.compassBtn,
      compassNeedle: this.compassNeedle,
      legend: this.legendElement,
      backLink: this.backLink,
      antipodalBadge: this.antipodalBadge,
      telemetryCard: this.telemetryCard,
      distanceKm: this.distanceKmEl,
      distanceMiles: this.distanceMilesEl,
      durationEffective: this.durationEffectiveEl,
      windLine: this.windLineEl,
      windKey: this.windKeyEl
    };
  }

  /**
   * Teardown and cleanup routine.
   */
  destroy() {
    if (this.originCombobox) this.originCombobox.destroy();
    if (this.destCombobox) this.destCombobox.destroy();
    if (this.hudElement && this.hudElement.parentElement) {
      this.hudElement.parentElement.removeChild(this.hudElement);
    }
    if (this.projToggle && this.projToggle.parentElement) {
      this.projToggle.parentElement.removeChild(this.projToggle);
    }
    if (this.compassBtn && this.compassBtn.parentElement) {
      this.compassBtn.parentElement.removeChild(this.compassBtn);
    }
    if (this.legendElement && this.legendElement.parentElement) {
      this.legendElement.parentElement.removeChild(this.legendElement);
    }
    if (this.eclipseToggle && this.eclipseToggle.parentElement) { // [eclipse-overlay]
      this.eclipseToggle.parentElement.removeChild(this.eclipseToggle);
    }
    if (this.eclipseCard && this.eclipseCard.parentElement) { // [eclipse-overlay]
      this.eclipseCard.parentElement.removeChild(this.eclipseCard);
    }
  }
}

/**
 * Factory function to create and mount FlightHUD.
 *
 * @param {HTMLElement} container
 * @param {object} options
 * @returns {FlightHUD}
 */
export function createFlightHUD(container, options = {}) {
  return new FlightHUD(container, options);
}
