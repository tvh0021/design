/**
 * CityDirectory - High-performance search and retrieval for curated city records.
 *
 * Implements sub-millisecond search autocomplete across top global cities,
 * prioritizing prefix matches before substring matches, preserving population
 * ranking.
 */

function normalizeText(text) {
  if (typeof text !== 'string') return '';
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    // "Xi'an" and "xian" are the same search, and so are "D.C." and "DC".
    .replace(/['\u2018\u2019\u02bb.]/g, '')
    // Commas, full stops, hyphens and runs of spaces all separate words.
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Other names people type for a city. Each points at the name in the data.
const CITY_ALIASES = {
  nyc: 'new york',
  'new york city': 'new york',
  dc: 'washington',
  'washington dc': 'washington',
  la: 'los angeles',
  sf: 'san francisco',
  koln: 'cologne',
  koeln: 'cologne',
  munchen: 'munich',
  muenchen: 'munich',
  wien: 'vienna',
  roma: 'rome',
  firenze: 'florence',
  venezia: 'venice',
  napoli: 'naples',
  milano: 'milan',
  torino: 'turin',
  lisboa: 'lisbon',
  praha: 'prague',
  moskva: 'moscow',
  warszawa: 'warsaw',
  kobenhavn: 'copenhagen',
  kiev: 'kyiv',
  bombay: 'mumbai',
  calcutta: 'kolkata',
  madras: 'chennai',
  bengaluru: 'bangalore',
  peking: 'beijing',
  saigon: 'ho chi minh city'
};

// Short forms of a country, used after a city name: "London UK".
const COUNTRY_ALIASES = {
  us: 'united states',
  usa: 'united states',
  uk: 'united kingdom',
  uae: 'united arab emirates'
};

// Words that are written both ways in place names.
const WORD_PAIRS = [['saint', 'st'], ['mount', 'mt'], ['fort', 'ft']];

/**
 * The spellings of one query worth trying: as typed, with "Saint" and "St"
 * swapped, and with a short country name written out.
 */
function queryForms(q) {
  const forms = [q];
  const words = q.split(' ');
  for (const [long, short] of WORD_PAIRS) {
    const at = words.findIndex((word) => word === long || word === short);
    if (at < 0) continue;
    const swapped = words.slice();
    swapped[at] = words[at] === long ? short : long;
    forms.push(swapped.join(' '));
  }
  const country = words.length > 1 ? COUNTRY_ALIASES[words[words.length - 1]] : undefined;
  if (country) forms.push(words.slice(0, -1).concat(country).join(' '));
  return forms;
}

const PREFIX = 0;
const WORD_START = 1;
const SUBSTRING = 2;
const FALLBACK = 3;
const NO_MATCH = 4;

function matchRank(entry, q) {
  if (entry.nameNorm.startsWith(q)) return PREFIX;
  if (entry.nameWords.some((word) => word.startsWith(q))) return WORD_START;
  if (entry.nameNorm.includes(q)) return SUBSTRING;
  if (entry.fullNameNorm.includes(q) || entry.countryNorm.startsWith(q)) return FALLBACK;
  return NO_MATCH;
}

export class CityDirectory {
  constructor() {
    this.cities = [];
    this.records = [];
  }

  /**
   * Loads an array of city tuples: [name, country, lat, lng]
   * or city objects: { name, country, lat, lng }
   * A fifth tuple element or object kind can mark a curated 'place'. Otherwise
   * records at curatedStartIndex (default 10,000) and beyond are places.
   * The input is expected to be pre-sorted in descending population order.
   *
   * @param {Array<Array|Object>} data
   * @param {{curatedStartIndex?: number}} [options]
   */
  load(data, { curatedStartIndex = 10000 } = {}) {
    if (!Array.isArray(data)) {
      this.cities = [];
      this.records = [];
      return;
    }

    const n = data.length;
    this.records = new Array(n);
    this.cities = new Array(n);

    for (let id = 0; id < n; id++) {
      const item = data[id];
      let name, country, lat, lng;
      const kind = (Array.isArray(item) ? item[4] : item?.kind) || (id >= curatedStartIndex ? 'place' : 'city');

      if (Array.isArray(item)) {
        name = item[0] ?? '';
        country = item[1] ?? '';
        lat = item[2] ?? 0;
        lng = item[3] ?? 0;
      } else if (item && typeof item === 'object') {
        name = item.name ?? '';
        country = item.country ?? '';
        lat = item.lat ?? 0;
        lng = item.lng ?? 0;
      } else {
        name = '';
        country = '';
        lat = 0;
        lng = 0;
      }

      // Public immutable representation
      const publicCity = Object.freeze({
        id,
        name,
        country,
        lat,
        lng,
        kind
      });
      this.records[id] = publicCity;

      // Internal optimized search record
      const nameNorm = normalizeText(name);
      const countryNorm = normalizeText(country);
      const fullNameNorm = `${nameNorm} ${countryNorm}`;

      this.cities[id] = {
        city: publicCity,
        nameNorm,
        nameWords: nameNorm.split(/\s+/),
        countryNorm,
        fullNameNorm
      };
    }
  }

  /**
   * Retrieves a city by its sequential ID (0 to N-1).
   *
   * @param {number} id
   * @returns {Object|null} {id, name, country, lat, lng} or null
   */
  getById(id) {
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id >= this.records.length) {
      return null;
    }
    return this.records[id] ?? null;
  }

  /**
   * Returns all loaded city records.
   *
   * @returns {Array<Object>}
   */
  getAll() {
    return this.records.slice();
  }

  /**
   * Searches names (or countries), ranking city prefixes in population order,
   * then curated place prefixes, word starts (cities before places), substrings,
   * and country matches. Punctuation and spacing are ignored, "Saint" and "St"
   * are interchangeable, a country may follow the name, and a few common
   * other names (NYC, Köln) lead to their city.
   *
   * @param {string} query
   * @param {number} [limit=10]
   * @returns {Array<Object>} Array of {id, name, country, lat, lng}
   */
  search(query, limit = 10) {
    if (typeof query !== 'string' || !query.trim() || limit <= 0) {
      return [];
    }

    const q = normalizeText(query);
    if (!q) {
      return [];
    }

    const forms = queryForms(q);
    const prefixMatches = [];
    const placePrefixMatches = [];
    const wordStartMatches = [];
    const placeWordStartMatches = [];
    const substringMatches = [];
    const fallbackMatches = [];

    const total = this.cities.length;
    for (let i = 0; i < total; i++) {
      const entry = this.cities[i];
      const { city } = entry;
      let rank = NO_MATCH;
      for (const form of forms) rank = Math.min(rank, matchRank(entry, form));

      if (rank === PREFIX) {
        if (city.kind === 'place') placePrefixMatches.push(city);
        else prefixMatches.push(city);
        if (prefixMatches.length >= limit) break;
      } else if (rank === WORD_START) {
        const matches = city.kind === 'place' ? placeWordStartMatches : wordStartMatches;
        if (matches.length < limit) matches.push(city);
      } else if (rank === SUBSTRING) {
        if (prefixMatches.length + substringMatches.length < limit * 2) {
          substringMatches.push(city);
        }
      } else if (rank === FALLBACK) {
        if (prefixMatches.length + substringMatches.length + fallbackMatches.length < limit * 2) {
          fallbackMatches.push(city);
        }
      }
    }

    // "NYC" is nobody's name in the data, so the city it stands for leads.
    const aliasOf = CITY_ALIASES[q];
    const aliased = aliasOf ? this.cities.find((entry) => entry.nameNorm === aliasOf)?.city : undefined;
    if (prefixMatches.length >= limit && !aliased) return prefixMatches;

    const combined = prefixMatches.concat(
      placePrefixMatches, wordStartMatches, placeWordStartMatches, substringMatches, fallbackMatches
    );
    if (aliased) {
      const at = combined.indexOf(aliased);
      if (at >= 0) combined.splice(at, 1);
      combined.unshift(aliased);
    }
    return combined.slice(0, limit);
  }
}
