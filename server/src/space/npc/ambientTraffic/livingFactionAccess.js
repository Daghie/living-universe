"use strict";

const path = require("path");
const employers = require(path.join(__dirname, "./factionProductionOwners"));
const basePolicy = require(path.join(__dirname, "livingEmpireBasePolicy"));
const territories = require(path.join(__dirname, "livingTerritories"));
const empireHosting = require(path.join(__dirname, "livingEmpireHosting"));
const pirateStations = require("./livingPirateIndustryStations");
const selectedStationIDs = new Set(pirateStations.policy.factions.flatMap(faction =>
  [...faction.extraFactories, ...faction.reserveDocks].map(station => station.stationID)));

// `readPlan` hands back a territory accessor, not a blob: either one built from a
// state the runtime configured, or one read out of storage. Either way the
// questions below are asked of the seam, so nothing here knows the nesting.
function createFactionAccess({ getWorld, readPlan, readAudit, selectedStations = null, isSelectedStation = null }) {
  let configured = null;
  const selectedAddress = isSelectedStation || (selectedStations
    ? () => true : stationID => selectedStationIDs.has(Number(stationID)));
  // Owned by this access service and shared with its synchronous snapshots.
  // Retains only the seven reviewed addresses, not station/permission tables.
  const selected = () => selectedStations ||= pirateStations.createPirateIndustryStations({ world: getWorld() });
  function plan() {
    if (configured?.corporateTerritories) return territories.forState(configured);
    return readPlan ? readPlan() : territories.forAudit(readAudit());
  }
  // Listing every station amortizes a hosting index across the whole map.
  // Single-station checks use the accessor's direct lookup: rebuilding this Set
  // for each stock lookup allocates every permission during industry planning.
  // The listing is synchronous; discard its index so revocations stay visible.
  function stationListingPlan() {
    const territory = plan();
    let hosting = null;
    const key = (corporationID, stationID, ownerID) =>
      [corporationID, stationID, ownerID].map(Number).join(":");
    return {
      ...territory,
      hosts(corporationID, stationID, ownerID, world = getWorld()) {
        if (!hosting) {
          hosting = new Set((territory.rules().hosting || [])
            .filter(row => [row.corporationID, row.stationID, row.ownerCorporationID]
              .every(id => Number.isFinite(Number(id))) && String(row.reason || "").trim())
            .map(row => key(row.corporationID, row.stationID, row.ownerCorporationID)));
        }
        return hosting.has(key(corporationID, stationID, ownerID)) ||
          empireHosting.hosts(territory.rules(), world, corporationID, stationID, ownerID);
      },
    };
  }
  function authorize(employer, stationID, territory = plan()) {
    if (!territory.empireRevision()) return false;
    if (employer.pirate) {
      const world=getWorld(),station=world.getStationByID(stationID);
      const base = territory.base(employer.corporationID, stationID);
      const extra = selected().at(stationID);
      return Boolean(station && Number(station.corporationID || station.ownerID) === employer.corporationID &&
        ((base && Number(base.systemID) === Number(station.solarSystemID)) ||
          extra?.corporationID === employer.corporationID));
    }
    const world = getWorld(), station = world.getStationByID(stationID);
    if (!basePolicy.stationPermitted(employer.factionID, station, world)) return false;
    const owner = Number(station.corporationID || station.ownerID);
    return territory.corporations().some(corporation => {
      const host = employers.getEmployer(corporation.corporationID);
      if (!host || host.factionID !== employer.factionID) return false;
      const base = territory.base(corporation.corporationID, stationID);
      if (!base || Number(base.systemID) !== Number(station.solarSystemID) ||
        !basePolicy.supports(base, host, employer.specialty)) return false;
      return owner === host.corporationID || territory.hosts(host.corporationID, stationID, owner, world);
    });
  }
  // PIRATE PRODUCTION FACILITIES.
  //
  // A pirate corporation's owned headquarters and its reviewed extra factory
  // have the same planning profile an empire industry base runs on. Industry
  // accepts only those two kinds of facility; a selected reserve-only dock has
  // material shelves without a queue. Every address must be owned by the named
  // employer. Nothing is hosted or borrowed: a
  // headquarters the employer does not own is refused and reported in `denied`
  // rather than quietly used. Pirates are not "industry" employers, so they stay
  // out of stations("industry"), and with it out of the starting salvage and
  // planetary grants that list drives; a facility is a place to work, not stock.
  function pirateFacilities(territory = plan()) {
    const granted = [];
    const denied = [];
    if (!territory.empireRevision()) return { granted, denied };
    const rows = new Map(territory.corporations().map(row => [Number(row.corporationID), row]));
    for (const employer of employers.EMPLOYERS) {
      if (!employer.pirate) continue;
      const row = rows.get(Number(employer.corporationID));
      for (const base of (row && row.bases) || []) {
        if (base.kind !== "headquarters") continue;
        if (authorize(employer, Number(base.stationID), territory)) {
          granted.push({ ...base, ...employer, pirateFacility: true });
        } else {
          denied.push({ corporationID: employer.corporationID, factionID: employer.factionID,
            stationID: Number(base.stationID), reason: "STATION_NOT_OWNED_BY_EMPLOYER" });
        }
      }
    }
    for (const base of selected().list()) {
      if (base.pirateFacility && !granted.some(row => row.stationID === base.stationID)) {
        granted.push({ ...base, ...employers.getEmployer(base.corporationID) });
      }
    }
    denied.push(...selected().denied);
    return { granted, denied };
  }
  // Direct lookup for one station, so stock reads at a facility do not list them all.
  function pirateFacilityEmployerAt(stationID, territory) {
    const extra = selected().at(stationID);
    if (extra) return territory.empireRevision() && extra.pirateFacility
      ? employers.getEmployer(extra.corporationID) : null;
    return employers.EMPLOYERS.find(employer => employer.pirate &&
      territory.base(employer.corporationID, Number(stationID))?.kind === "headquarters" &&
      authorize(employer, Number(stationID), territory)) || null;
  }
  function authorizeTransport(employer, stationID) {
    const territory = plan();
    return employers.EMPLOYERS.some(host => host.factionID === employer.factionID && authorize(host, stationID, territory));
  }
  return { authorize, authorizeTransport, active: () => Boolean(plan().empireRevision()),
    // Read-only planning only. Never carry this view across an await or use it
    // to authorize writes; the ordinary access object observes mutations.
    planningSnapshot() {
      const territory = territories.forAudit(plan().audit(), { snapshot: true });
      const scoped = createFactionAccess({ getWorld, readPlan: () => territory, isSelectedStation: selectedAddress, selectedStations: {
        at: stationID => selected().at(stationID),
        list: () => selected().list(),
        get denied() { return selected().denied; },
      } });
      for (const method of ["authorize", "authorizeTransport", "atStation"]) {
        const read = scoped[method], answers = new Map();
        scoped[method] = (...args) => {
          const key = method === "atStation" ? `${args[0]}:${args[1]}` : `${args[0].corporationID}:${args[1]}`;
          if (!answers.has(key)) answers.set(key, read(...args));
          return answers.get(key);
        };
      }
      return scoped;
    },
    // A configured state only overrides storage when it actually carries a plan;
    // a state without one falls back to the persisted copy, as it always has.
    configure: state => { configured = state || null; },
    atStation(stationID, specialty) {
      const territory = plan();
      // Known selected addresses keep their direct ownership check; ordinary
      // empire planning does not initialize the pirate registry at all.
      const extra = specialty === "industry" && selectedAddress(stationID) && selected().at(stationID);
      if (extra) return territory.empireRevision() && extra.pirateFacility ? employers.getEmployer(extra.corporationID) : null;
      const employer = employers.EMPLOYERS.find(e => (!specialty || (e.specialty === specialty || e.specialties?.includes(specialty))) && authorize(e, Number(stationID), territory)) || null;
      if (employer || specialty !== "industry") return employer;
      return pirateFacilityEmployerAt(stationID, territory);
    },
    // Where a faction may plan production: its industry bases, plus the pirate
    // facilities above. stations("industry") keeps its old meaning for callers
    // that grant stock.
    productionStations() {
      const territory = stationListingPlan();
      return [...this.stations("industry"), ...pirateFacilities(territory).granted];
    },
    pirateFacilities() { return pirateFacilities(stationListingPlan()); },
    materialStations() {
      const result = new Map(this.productionStations().map(base => [Number(base.stationID), base]));
      if (plan().empireRevision()) for (const base of selected().list()) {
        if (!result.has(base.stationID)) result.set(base.stationID, { ...base, ...employers.getEmployer(base.corporationID) });
      }
      return [...result.values()];
    },
    // Monitor-only inventory. Enumerate the physical map once per projection,
    // never during per-pilot or single-station permission queries.
    inspectPirateStations() {
      const territory = stationListingPlan();
      return (getWorld().getStations?.() || []).flatMap(station => {
        const employer = employers.getEmployer(station.corporationID || station.ownerID);
        if (!employer?.pirate) return [];
        const allowed = authorize(employer, station.stationID, territory);
        const extra = selected().at(station.stationID);
        const hq = territory.base(employer.corporationID, station.stationID)?.kind === "headquarters";
        const facility = allowed && (hq || extra?.pirateFacility === true);
        const reserveDock = allowed && (hq || extra?.pirateReserveDock === true);
        return [{ ...employer, stationID: Number(station.stationID), systemID: Number(station.solarSystemID),
          pirateFacility: facility, pirateReserveDock: reserveDock,
          industryEligibilityReason: facility || reserveDock
            ? (hq ? "OWNED_HEADQUARTERS" : extra.reason) : "NOT_SELECTED_FOR_INDUSTRY" }];
      });
    },
    stations(specialty) {
      const territory = stationListingPlan();
      const bases = new Map(territory.bases().map(b => [Number(b.stationID), b]));
      if (territory.empireRevision()) for (const base of selected().list()) bases.set(base.stationID, base);
      return employers.EMPLOYERS.filter(e => !specialty || (e.specialty === specialty || e.specialties?.includes(specialty))).flatMap(employer =>
        [...bases.values()].filter(b => authorize(employer, Number(b.stationID), territory)).map(b => ({ ...b, ...employer })));
    },
  };
}
module.exports = { createFactionAccess };
