"use strict";

// LU exception, 23 Dec: EveJS's own gas sites stand in only 1 of 4 systems, known space and wormholes
// each by its own number (percent of the systems, 100 = EveJS as it is). LU's own gas sites: knownSpaceGasSites.js.
// Which systems is EveJS's own rule for rare sites (dungeonUniverseRuntime.js systemHostsFamily: a fixed hash of
// family and system), so they are the same after every start and in every world; a higher number only adds systems.
// An emptied site comes back in its own system, EveJS's way. No other family is asked for here.

const api = require("../modApi");
const { hashText } = require("../services/dungeon/dungeonTemplateContentHash");

const SETTING = Object.freeze({
  gas_nebula: "livingUniverseEvejsGasSystemsPercent",
  wormhole_gas: "livingUniverseEvejsWormholeGasSystemsPercent",
});

// A gas site of a 1.0.2 world that did not become LU's own: all in wormholes, a few in known space.
const isOldSite = row => row.runtimeFlags?.luOwnedSite !== true && require("./knownSpaceGasSites").isOldLivingGas(row);

const defaults = {
  percent: key => require("../config")[key],
  sites: systemID => api.dungeonRuntime.listInstancesBySystem(systemID), // open and ended
};

// EveJS plans no gas site here. A 1.0.2 site has the number of EveJS's own, so with both there the two would share
// one entry point and one set of clouds: EveJS's comes when the old one is gone. Ended is not enough: 1.0.2's has
// another key, so EveJS would open its own at a visit and then follow up the ended one too: two, for ever.
function leavesOut(family, systemID, d = defaults) {
  if (!Object.hasOwn(SETTING, family)) return false;
  return hashText(`spawn-chance:${family}:${Number(systemID)}`) / 4294967296 >= Number(d.percent(SETTING[family])) / 100 ||
    d.sites(Number(systemID)).some(isOldSite);
}

// Open gas sites that a visit would take away because none is planned there (any more): an old one, or EveJS's
// after the number was lowered. They stay until they are empty or their time is up.
const runningOut = (rows, d) => rows.filter(row => row.runtimeFlags?.luOwnedSite !== true &&
  leavesOut(row.metadata?.spawnFamilyKey, row.solarSystemID, d));

module.exports = { SETTING, leavesOut, runningOut };
