"use strict";

const HAUL_FILL_FRACTION = 0.9;
const finite = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;

// One existing station/item offer, one carrying hull. Source protection and
// inbound demand have already been netted by the offer's owning planner.
function createSingleTaskFreightLoad({ cargoCapacityM3, isPriorityHull, bayPlan }) {
  return function size(offer, profile) {
    const capacityM3 = Math.max(0, finite(bayPlan ? bayPlan.capacityM3(profile, offer.good) : cargoCapacityM3(profile)));
    const volume = Math.max(0.000001, finite(offer.good.volume, 1));
    const byVolume = bayPlan ? bayPlan.maximumUnits(profile, offer.good)
      : Math.floor(capacityM3 * HAUL_FILL_FRACTION / volume);
    let byValue = Math.max(0, Math.floor(finite(profile.maximumCargoValueISK, Infinity) /
      Math.max(0.01, finite(offer.sourceUnitPrice, 1))));
    // Preserve the existing exception: an explicitly needed replacement hull
    // may travel alone even when its unit price exceeds the class value cap.
    if (byValue < 1 && isPriorityHull(offer)) byValue = 1;
    const quantity = Math.max(0, Math.floor(Math.min(byVolume, byValue,
      finite(offer.sourceAvailable), finite(offer.destinationNeeded))));
    return { quantity, capacityM3, ...(bayPlan ? { cargoBays: bayPlan.cargoBays(profile, offer.good, quantity) } : {}),
      cargoVolume: quantity * volume,
      capacityUtilization: capacityM3 > 0 ? quantity * volume / capacityM3 : 0 };
  };
}

// The lead carrier's current hull/fit/skills may differ from its spawn group
// after replacement. Read that one actor, never the world's actor table.
function createFactionFreightProfile({ baseProfile, getNpcProfile, getNpcLoadout, resolveFittedProfile,
  isPirateFlight = () => false }) {
  return function profileForFlight(flight, livingState) {
    const base = baseProfile(flight, livingState);
    const actor = livingState.actors?.[flight.actorIDs?.[0]];
    const authored = actor?.role === "hauler" && getNpcProfile(actor.profileID);
    const loadout = authored && getNpcLoadout(authored.loadoutID);
    const resolved = loadout && Number(authored.shipTypeID) === Number(actor.shipTypeID)
      ? resolveFittedProfile({ shipTypeID: actor.shipTypeID, modules: loadout.modules || [],
        pilotSkills: actor.pilotSkills || loadout.governance?.pilotSkills || [] }) : null;
    const fitted = resolved?.source === "fitted" ? resolved : null;
    const policy = loadout?.governance?.logisticsProfile;
    // An unresolved real carrier cannot borrow the old spawn group's capacity.
    return { ...base, ...(policy ? { logisticsClass: policy.logisticsClass,
      maximumCargoValueISK: policy.maximumCargoValueISK,
      lowSecurityAccess: isPirateFlight(flight) || policy.lowSecurityAccess === true } : {}),
      wingHulls: 1, fittedProfile: fitted,
      capacityM3: fitted ? Math.max(0, finite(fitted.cargoCapacityM3)) : 0 };
  };
}

const cargoCapacityM3 = profile => profile.fittedProfile
  ? profile.fittedProfile.cargoCapacityM3 : profile.capacityM3;

module.exports = { HAUL_FILL_FRACTION, createSingleTaskFreightLoad, createFactionFreightProfile, cargoCapacityM3 };
