"use strict";

// Owner, 6 Oct 2026 (#275): the largest-hold frigate of the faction's empire
// heritage, Expanded Cargohold I in every low slot, three cargo rigs. These
// purpose-built fits must not be replaced by the general real-fit library.
const HULLS = Object.freeze([
  Object.freeze({ hull: "Heron", lows: 2, factions: [500001, 500010] }),
  Object.freeze({ hull: "Probe", lows: 3, factions: [500002, 500011] }),
  Object.freeze({ hull: "Imicus", lows: 3, factions: [500004, 500020] }),
  Object.freeze({ hull: "Magnate", lows: 4, factions: [500003, 500012, 500019] }),
]);
const MODULE = "Expanded Cargohold I";
const RIG = "Small Cargohold Optimization I";
const doctrineID = hull => `manufacturer_research_${hull.toLowerCase()}_v1`;

function buildDoctrines(define) {
  return HULLS.map(({ hull, lows }) => define({
    doctrineID: doctrineID(hull), role: "manufacturer", subprofile: "manufacturer",
    equipmentBand: "standard", hull,
    modules: [`${MODULE} x${lows}`, `${RIG} x3`],
  }));
}
function hullForFaction(factionID) {
  return HULLS.find(row => row.factions.includes(Number(factionID)))?.hull || null;
}
function createManufacturerFitPolicy({ getDoctrine, profileID, assignDoctrine, factionOf = actor => actor.factionID }) {
  function selected(actor) {
    if (actor?.role !== "manufacturer") return null;
    const hull = hullForFaction(factionOf(actor));
    const doctrine = hull && getDoctrine(doctrineID(hull));
    const profile = doctrine && profileID(doctrine.doctrineID);
    if (!doctrine || !profile) return null;
    const next = { ...actor };
    assignDoctrine(next, doctrine, { profileID: profile, fallbackDoctrineID: "" });
    // Industrial/research skills belong to the workforce, not this ship's fit.
    return { next, doctrine };
  }
  function configureNew(actor) {
    if (actor?.stockDrawn !== undefined || actor?.stockReservationID) return false;
    const result = selected(actor);
    if (!result || result.next.doctrineID === actor.doctrineID) return false;
    assignDoctrine(actor, result.doctrine, { profileID: result.next.profileID, fallbackDoctrineID: "" });
    return true;
  }
  return { selected, configureNew };
}

// T1 faction recipes use permanent design authority, not consumable native BPO
// items. Freeze a receipt of these rights for each faction, for old/new worlds.
// The catalog registration is the existing economy's permanent T1 authority;
// no hull, module, salvage or money is produced by this receipt.
function createBuildRights({ resolveName, hasPermanentRight }) {
  function grant(state, nowMs) {
    const receipts = state.manufacturerTransportBuildRights ||= {};
    let added = 0;
    for (const row of HULLS) for (const factionID of row.factions) {
      if (receipts[factionID]) continue;
      const products = [row.hull, MODULE, RIG].map(name => ({ name, typeID: resolveName(name) }));
      if (products.some(product => !product.typeID || !hasPermanentRight(factionID, product.typeID))) {
        throw Error("MANUFACTURER_TRANSPORT_BUILD_RIGHTS_MISSING");
      }
      receipts[factionID] = { revision: 1, factionID, atMs: nowMs,
        authority: "registered-permanent-t1", products };
      added++;
    }
    return added;
  }
  return { grant, complete: state => HULLS.every(row => row.factions.every(id =>
    state.manufacturerTransportBuildRights?.[id]?.revision === 1)) };
}

module.exports = { HULLS, MODULE, RIG, doctrineID, hullForFaction, buildDoctrines,
  createManufacturerFitPolicy, createBuildRights };
