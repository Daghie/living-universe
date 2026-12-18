"use strict";

// Employment owns allegiance. Saved faction labels, names and the system a
// flight works in cannot authorize an attack on its employer's faction.
const { areFriendly } = require("../governance/factionFriendship");
const affiliation = id => require("./livingUniverseAffiliations").getCorporationAffiliation(id);
const positive = value => Math.max(0, Math.trunc(Number(value) || 0));

function createFactionReader(state, authority = affiliation) {
  // One synchronous admission/pass owns this small employer map. A later pass
  // reads employment again, including an in-place employer change.
  const employers = new Map();
  function faction(record) {
    const actor = record?.actorIDs && state?.actors?.[record.actorIDs[0]];
    const corporationID = positive(record?.homeCorporationID || record?.corporationID ||
      actor?.corporationID || actor?.pilot?.corporationID);
    if (!corporationID) return 0;
    if (!employers.has(corporationID)) employers.set(corporationID, positive(authority(corporationID)?.factionID));
    return employers.get(corporationID);
  }
  // Owner rule of 02 Nov 2026, read from the one friendship table: friends (and equals) are never opponents.
  const friendly = (left, right) => {
    const a = faction(left), b = faction(right);
    return a > 0 && b > 0 && areFriendly(a, b);
  };
  const opponents = (left, right) => {
    const a = faction(left), b = faction(right);
    return a > 0 && b > 0 && !areFriendly(a, b);
  };
  // A known faction ID against a record: the same question as opponents().
  const opposed = (factionID, record) => {
    const a = positive(factionID), b = faction(record);
    return a > 0 && b > 0 && !areFriendly(a, b);
  };
  return { faction, opponents, friendly, opposed };
}

function sideFlightIDs(encounter, side) {
  return [...new Set([encounter?.[`${side}FlightID`], ...(encounter?.[`${side}FlightIDs`] || [])]
    .filter(Boolean).map(String))];
}

// A defender equal to, or friendly with, any attacker faction. { detail: true } answers "same" (equal
// outranks friendly), "friendly" or false; the default call answers a boolean.
function encounterSharesFaction(state, encounter, reader = createFactionReader(state), options = {}) {
  const attackers = [...new Set(sideFlightIDs(encounter, "attacker")
    .map(id => reader.faction(state.flights?.[id])).filter(Boolean))];
  const defenders = sideFlightIDs(encounter, "defender");
  if (["enroute", "arrived"].includes(encounter.response?.status) && encounter.response.flightID)
    defenders.push(encounter.response.flightID);
  const defenderFactions = defenders.map(id => reader.faction(state.flights?.[id])).filter(Boolean);
  const result = defenderFactions.some(b => attackers.includes(b)) ? "same" :
    defenderFactions.some(b => attackers.some(a => areFriendly(a, b))) ? "friendly" : false;
  return options.detail === true ? result : Boolean(result);
}

function canHuntReport(state, flight, report, reader = createFactionReader(state), entity = null) {
  if (!report) return false;
  if (report.targetFlightID) return reader.opponents(flight, state.flights?.[report.targetFlightID]);
  const actor = report.targetActorID && state.actors?.[report.targetActorID];
  if (actor) return reader.opponents(flight, actor);
  // Hired crews reuse actor IDs without belonging to this population. Prefer
  // their visible employment, then the corporation recorded by the sensor.
  if (entity?.livingUniverseActorID || entity?.livingUniverseFlightID || entity?.npcProfileID ||
      entity?.npcEntityType === "npc") return reader.opponents(flight, entity);
  if (report.targetNpcCorporationID) return reader.opponents(flight, {
    corporationID: report.targetNpcCorporationID,
  });
  if (report.targetActorID) return false;
  // Player reports retain their existing standings, aggression and sensor rules.
  return true;
}

module.exports = { createFactionReader, sideFlightIDs, encounterSharesFaction, canHuntReport };
