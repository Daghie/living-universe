"use strict";

// Native hold eligibility and fitted capacities belong to the supplied fitting
// service. Keep its physical allocation with the job, through custody and reload.
function createFreightBayPlan(fitting, fillFraction = 0.9) {
  const fitted = () => typeof fitting === "function" ? fitting() : fitting;
  const fallbackCapacity = profile => Math.max(0, Number(profile.capacityM3) || 0);
  function capacityM3(profile, good) {
    return profile.fittedProfile
      ? fitted().haulCapacityForTypeM3(profile.fittedProfile, good.typeID)
      : fallbackCapacity(profile);
  }
  function maximumUnits(profile, good) {
    return profile.fittedProfile
      ? fitted().maximumUnitsForTypeM3(profile.fittedProfile, good.typeID, good.volume, { fillFraction })
      : Math.floor(fallbackCapacity(profile) * fillFraction / Math.max(0.000001, Number(good.volume) || 1));
  }
  function cargoBays(profile, good, quantity) {
    if (!quantity) return [];
    if (!profile.fittedProfile) return [{ typeID: good.typeID, quantity, flagID: 5, hold: "cargo" }];
    const plan = fitted().planManifest(profile.fittedProfile,
      [{ typeID: good.typeID, quantity, unitVolumeM3: good.volume }], { fillFraction, maximumTrips: 1 });
    if (!plan.complete) throw Error("FREIGHT_LOAD_EXCEEDS_PHYSICAL_BAYS");
    return plan.trips[0].assignments.map(row => {
      const bay = plan.holds.find(hold => hold.key === row.hold);
      return { typeID: row.typeID, quantity: row.quantity,
        flagID: bay.definition?.flagID || (row.hold === "fleetHangar" ? 155 : 5), hold: row.hold };
    });
  }
  function byHull(profile, good, quantity, hulls) {
    return Array.from({ length: hulls }, (_, index) => cargoBays(profile, good,
      Math.floor(quantity / hulls) + (index < quantity % hulls ? 1 : 0)));
  }
  return { capacityM3, maximumUnits, cargoBays, byHull };
}

module.exports = { createFreightBayPlan };
