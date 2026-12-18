"use strict";

const path = require("path");
const employers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
const owners = require("./factionProductionOwners");

// Pirate corporations are generalists. Only their authored all-escort wings
// borrow the escort reserve contract; their police retain the old guard rules.
const pirateReserves = new Map(owners.EMPLOYERS.filter(row => row.pirate).map(row =>
  [row.corporationID, { ...row, specialty: "escort", reserve: true, families: ["convoy", "escort"] }]));
const pirateEscort = flight => ["convoy", "escort"].includes(flight?.family) &&
  (flight.roleSequence?.length ? flight.roleSequence.every(role => role === "escort") :
    flight.coverageRole === "escort" || flight.family === "escort");
const employer = flight => employers.getEmployer(flight?.homeCorporationID) ||
  (pirateEscort(flight) ? pirateReserves.get(Number(flight.homeCorporationID)) : null);
function guards(flight, kind) {
  const owner = employer(flight);
  if (!owner) return flight?.family === "police";
  const specialty = kind === "security_response" ? "defence" : "escort";
  return owner.specialty === specialty && owner.families.includes(flight.family);
}
// A pirate corporation's police wing: no empire employer row, so it keeps the
// old guard rules, but it patrols its faction's space instead of parking.
const pirateGuard = flight => flight?.family === "police" && !employers.getEmployer(flight.homeCorporationID) &&
  Boolean(owners.getEmployer(flight.homeCorporationID)?.pirate);
// The faction a pirate corporation belongs to. Its police corporation and the
// sister Production corporation share it; empire corporations answer null.
const pirateFactionID = corporationID => {
  const row = owners.getEmployer(corporationID);
  return row?.pirate ? Number(row.factionID) : 0;
};
// The faction whose guards protect an LU worker corporation's miners and
// haulers: pirate and empire worker corporations alike. Others answer 0.
const protectedFactionID = corporationID => Number(owners.getEmployer(corporationID)?.factionID) || 0;
function sameFaction(guard, client, actors, compareFaction) {
  const a = owners.getEmployer(guard?.homeCorporationID), b = owners.getEmployer(client?.homeCorporationID);
  return Boolean(a && b && (compareFaction ? compareFaction(a.factionID, b.factionID) : a.factionID === b.factionID) && [guard, client].every(f => {
    const owner = owners.getEmployer(f.homeCorporationID), pilots = actors(f);
    return pilots.length > 0 && pilots.every(p => Number(p.corporationID) === owner.corporationID &&
      Number(p.factionID) === owner.factionID && (f !== guard || !a.pirate || !pirateEscort(guard) || p.role === "escort"));
  }));
}
function work(flight, actors, hasFreightWork) {
  // Pirate expeditions reserve their own escorts before departure.
  if (flight.pirateMining) return false;
  if (!owners.getEmployer(flight.homeCorporationID)) return true;
  // Cargo retains physical custody. An empty shuttle or pooled balance creates
  // no escort demand. Mining cover ends at docking and resumes on the next trip.
  return actors(flight).some(a => a.role === "miner") ? flight.phase !== "docked" :
    Boolean(flight.freightJobID) && (!hasFreightWork || hasFreightWork(flight));
}
module.exports = { employer, guards, sameFaction, work, pirateGuard, pirateFactionID, protectedFactionID };
