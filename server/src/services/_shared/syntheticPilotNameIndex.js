"use strict";

// The people search's index of synthetic pilots' names.
//
// The client's character search (search.Query / QuickQuery, and the older
// lookupSvc.LookupCharacters) reads the stock characters table, and synthetic
// pilots are not in it: they live in the directory behind
// syntheticPilotAuthority. A Living Universe runs thousands of them and the
// client searches on every keystroke, so this keeps their names indexed
// rather than reading every pilot per search: by word (the client's own
// partial and exact matching is by word, searchUtil.IsMatch), by three-letter
// piece of the run-together name (lookupSvc's partial matching is any part of
// the name), and by whole name.
//
// The index is rebuilt only when the directory's names revision moves, which
// is on an add, a removal or a rename -- never on a pilot moving or docking.
// A directory that keeps no revision (a small test stand-in) is re-read on
// every search. Each caller still checks every candidate with its own
// matching rule; the index only narrows who is checked.
//
// On a stock server nothing is registered, the authority lists no pilots, and
// every search here returns nothing.

const path = require("path");

const authority = require(path.join(__dirname, "syntheticPilotAuthority"));
const { normalizeText } = require(path.join(__dirname, "serviceHelpers"));

const PIECE_LENGTH = 3;

let cache = null;
const stats = { builds: 0, candidatesChecked: 0 };

function normalizeName(value) {
  return normalizeText(value, "").trim().toLowerCase();
}

function collapseName(value) {
  return normalizeName(value).replace(/[^a-z0-9]+/g, "");
}

function appendTo(map, key, value) {
  const existing = map.get(key);
  if (existing) {
    existing.push(value);
  } else {
    map.set(key, [value]);
  }
}

function buildIndex(revision) {
  const entries = [];
  const words = [];
  const byRawName = new Map();
  const byCollapsedName = new Map();
  const byPiece = new Map();
  for (const pilot of authority.listPilotNames()) {
    const id = Math.trunc(Number(pilot && pilot.characterID) || 0);
    const name = String(pilot && pilot.characterName || "");
    if (id <= 0 || !name.trim()) {
      continue;
    }
    const place = entries.length;
    const raw = normalizeName(name);
    const collapsed = collapseName(name);
    entries.push({ id, name });
    for (const word of new Set(raw.split(/\s+/).filter(Boolean))) {
      words.push({ word, place });
    }
    appendTo(byRawName, raw, place);
    appendTo(byCollapsedName, collapsed, place);
    const pieces = new Set();
    for (let start = 0; start + PIECE_LENGTH <= collapsed.length; start += 1) {
      pieces.add(collapsed.slice(start, start + PIECE_LENGTH));
    }
    for (const piece of pieces) {
      appendTo(byPiece, piece, place);
    }
  }
  words.sort((left, right) => (left.word < right.word ? -1 : left.word > right.word ? 1 : 0));
  stats.builds += 1;
  return { revision, entries, words, byRawName, byCollapsedName, byPiece };
}

function getIndex() {
  const revision = authority.getPilotNamesRevision();
  if (cache && revision !== null && cache.revision === revision) {
    return cache;
  }
  cache = buildIndex(revision);
  return cache;
}

// The first word at or after `term` in the sorted words.
function lowerBound(words, term) {
  let low = 0;
  let high = words.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (words[middle].word < term) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

function placesByWord(index, term, prefix) {
  const places = new Set();
  for (let at = lowerBound(index.words, term); at < index.words.length; at += 1) {
    const { word, place } = index.words[at];
    if (prefix ? !word.startsWith(term) : word !== term) {
      break;
    }
    places.add(place);
  }
  return places;
}

function placesByPart(index, term) {
  if (term.length < PIECE_LENGTH) {
    // Shorter than a piece: every pilot is a candidate. The client sends no
    // partial search under three letters (search const min_wildcard_length).
    return null;
  }
  let smallest = null;
  for (let start = 0; start + PIECE_LENGTH <= term.length; start += 1) {
    const holders = index.byPiece.get(term.slice(start, start + PIECE_LENGTH)) || [];
    if (!smallest || holders.length < smallest.length) {
      smallest = holders;
    }
  }
  return new Set(smallest);
}

function longest(terms) {
  return terms.reduce((best, term) => (term.length > best.length ? term : best), "");
}

/**
 * The synthetic pilots whose names pass `matches`, as { id, name }, in ID
 * order. `find` says which pilots can possibly pass, and so are checked:
 *   { words: [...], prefix: true }  some word of the name starts with the
 *                                   longest of the typed words;
 *   { words: [...], prefix: false } some word of the name is it;
 *   { parts: [...] }                the run-together name holds the longest
 *                                   part (lower case, letters and digits);
 *   { name: "...", collapsed: "..." } the whole name, as typed or run
 *                                   together.
 */
function findPilots(find, matches) {
  const index = getIndex();
  let places = null;
  if (find && Array.isArray(find.words)) {
    const term = longest(find.words.map(normalizeName).filter(Boolean));
    places = term ? placesByWord(index, term, find.prefix === true) : new Set();
  } else if (find && Array.isArray(find.parts)) {
    const term = longest(find.parts.filter(Boolean));
    places = term ? placesByPart(index, term) : new Set();
  } else if (find && (find.name !== undefined || find.collapsed !== undefined)) {
    places = new Set([
      ...(index.byRawName.get(normalizeName(find.name)) || []),
      ...(index.byCollapsedName.get(String(find.collapsed || "")) || []),
    ]);
  }
  const candidates = places === null
    ? index.entries
    : [...places].map((place) => index.entries[place]);
  stats.candidatesChecked += candidates.length;
  return candidates
    .filter((entry) => matches(entry.name))
    .sort((left, right) => left.id - right.id)
    .map((entry) => ({ ...entry }));
}

module.exports = {
  findPilots,
  _testing: {
    getStats: () => ({ ...stats }),
    reset() {
      cache = null;
      stats.builds = 0;
      stats.candidatesChecked = 0;
    },
  },
};
