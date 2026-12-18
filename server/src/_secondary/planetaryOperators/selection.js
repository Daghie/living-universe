"use strict";

// Planet and lane selection. Runs when a faction's assignment is (re)planned,
// never per tick, over at most `maxCandidates` planets the caller supplies.
//
// Candidates arrive already filtered to planets with a pickup berth (a station
// in the planet's system, the freight endpoint) and a legal route from that
// berth to the faction hub. Territory planets come first; P6 lets nearby
// planets outside territory fill planet types the territory lacks.

// Home and base systems first, then (pirates) corridor systems, then nearby
// planets outside territory.
const planetRank = row => row.outsideTerritory ? 2 : row.corridor ? 1 : 0;

function speciesNames(catalog, species) {
  return species.map(typeID => catalog.product(typeID)?.name || String(typeID));
}

function selectPlanets({ catalog, candidates, needs, maxPlanets, lanesPerPlanet = 2, existing = [] }) {
  const typed = candidates.filter(row => catalog.planetType(row.typeID));
  const blockedTypes = candidates.length - typed.length;
  const required = new Set();
  for (const typeID of needs.keys()) for (const species of catalog.product(typeID)?.species || []) required.add(species);
  const territorySpecies = new Set(typed.filter(row => !row.outsideTerritory).flatMap(row => catalog.planetType(row.typeID).species));
  const usable = row => !row.outsideTerritory || catalog.planetType(row.typeID).species
    .some(species => required.has(species) && !territorySpecies.has(species));
  const order = (a, b) => planetRank(a) - planetRank(b) || (a.jumps || 0) - (b.jumps || 0) || a.planetID - b.planetID;
  const byID = new Map(typed.map(row => [Number(row.planetID), row]));
  const chosen = [];
  // Preserve still-valid assignments first; a stable world keeps its planets.
  for (const planetID of existing) {
    const row = byID.get(Number(planetID));
    if (row && usable(row) && chosen.length < maxPlanets && !chosen.includes(row)) chosen.push(row);
  }
  const covered = new Set(chosen.flatMap(row => catalog.planetType(row.typeID).species));
  const remaining = typed.filter(row => usable(row) && !chosen.includes(row)).sort(order);
  while (chosen.length < maxPlanets) {
    let best = null, bestGain = 0;
    for (const row of remaining) {
      // Nearby planets fill missing territory resources. A larger resource
      // overlap outside the territory never outranks usable territory planets.
      if (row.outsideTerritory && best && !best.outsideTerritory) break;
      const gain = catalog.planetType(row.typeID).species.filter(species => required.has(species) && !covered.has(species)).length;
      if (gain > bestGain) { best = row; bestGain = gain; }
    }
    if (!best) break;
    chosen.push(best);
    remaining.splice(remaining.indexOf(best), 1);
    for (const species of catalog.planetType(best.typeID).species) covered.add(species);
  }
  // Covering all raw resources is not enough: each needed product also needs
  // one of the two lanes. Add usable planets until those products fit, still
  // within the operator limit. This is bounded by maxPlanets and candidates.
  while (chosen.length < maxPlanets && assignLanes({ catalog, planets: chosen, needs, lanesPerPlanet })
    .blocked.some(row => row.blocker === "PI_LANES_EXHAUSTED")) {
    const index = remaining.findIndex(row => catalog.planetType(row.typeID).species.some(species => required.has(species)));
    if (index < 0) break;
    const [row] = remaining.splice(index, 1);
    chosen.push(row);
    for (const species of catalog.planetType(row.typeID).species) covered.add(species);
  }
  const missing = [...required].filter(species => !covered.has(species)).sort((a, b) => a - b);
  return { planets: chosen, covered, missingSpecies: missing, missingNames: speciesNames(catalog, missing), blockedTypes };
}

// Lanes per product: a product needs every species covered by the faction's
// planets, and a lane on a planet that supplies at least one of them. One lane
// per product first (largest P0 work first), then spare lanes double up.
function assignLanes({ catalog, planets, needs, lanesPerPlanet }) {
  const covered = new Set(planets.flatMap(row => catalog.planetType(row.typeID).species));
  const products = [...needs.entries()]
    .map(([typeID, need]) => ({ product: catalog.product(typeID), need }))
    .filter(row => row.product && row.need > 0)
    .sort((a, b) => b.need * b.product.p0Cost - a.need * a.product.p0Cost || a.product.typeID - b.product.typeID);
  const blocked = [], ready = [];
  for (const row of products) {
    const missing = row.product.species.filter(species => !covered.has(species));
    if (missing.length) blocked.push({ typeID: row.product.typeID, name: row.product.name,
      blocker: "PI_PLANET_TYPE_MISSING", missingSpecies: speciesNames(catalog, missing) });
    else ready.push(row);
  }
  const slots = planets.flatMap(planet => Array.from({ length: lanesPerPlanet }, (_, lane) => ({ planet, lane })));
  const lanes = [];
  const take = product => {
    const index = slots.findIndex(slot => catalog.planetType(slot.planet.typeID).species.some(s => product.species.includes(s)));
    if (index < 0) return false;
    const [slot] = slots.splice(index, 1);
    lanes.push({ planet: slot.planet, lane: slot.lane, typeID: product.typeID });
    return true;
  };
  for (const row of ready) if (!take(row.product)) blocked.push({ typeID: row.product.typeID, name: row.product.name, blocker: "PI_LANES_EXHAUSTED" });
  for (let progress = true; slots.length && ready.length && progress;) {
    progress = false;
    for (const row of ready) if (slots.length && take(row.product)) progress = true;
  }
  return { lanes, blocked, idleLanes: slots.length };
}

module.exports = { selectPlanets, assignLanes, planetRank };
