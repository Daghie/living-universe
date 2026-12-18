"use strict";

const closed = op => !op || ["complete", "lost", "failed", "cancelled"].includes(op.status);
const oreFlight = flight => flight?.family === "miner" &&
  String(flight.miningManifest?.resourceFamily || flight.resourceFamily || "ore") === "ore";
const owner = flight => flight.flightID || flight;
// Ore anomalies: solo pilots that may share one anomaly (a wing needs it to itself).
const MAX_ANOMALY_SOLOS = 5;

// Hired mining crews (services/industrialHirelings) share ore anomalies under the same rule. A crew
// counts as a wing (two actor slots: never a solo). Its claim and its question use these shapes, so
// both sides key the anomaly as the picker does: `${systemID}:site:${siteID}`.
const hiredCrewRow = contractID => ({ flightID: `hireling:${contractID}`, family: "miner", actorIDs: [0, 0] });
const hiredCrewClaim = (systemID, siteID, instanceID = 0) => ({ systemID: Number(systemID), kind: "duty",
  resourceFamily: "ore", oreAnomaly: true, instanceID: Number(instanceID) || 0,
  anchorID: Number(siteID), dutyAnchorID: Number(siteID) });

// Pure fitted channels can be shared only inside this synchronous pass. Include
// the complete inputs, so a refit, drone change or skill mutation changes the key.
function snapshotsForFit(fit, cache, build) {
  if (!cache) return build(fit);
  const key = JSON.stringify([fit.shipTypeID, fit.modules, fit.charges, fit.droneBay,
    fit.resourceFamily, [...fit.skillMap].sort((a, b) => Number(a[0]) - Number(b[0]))]);
  if (!cache.has(key)) cache.set(key, build(fit));
  return cache.get(key);
}

// Reservations are derived from saved trips, never a second durable ledger.
// One synchronous dispatch owns this snapshot, its ore surveys and fit checks.
function createMiningBeltDispatch(d) {
  let currentPass = null;
  // L13 (19 Nov 2026): how often the occupancy index is built and over how many rows, so a
  // tick profile (EVEJS_TICK_PROFILE=1) and the status can name its cost. d.profile is
  // tickProfiler.section in the runtime; untimed (one call) everywhere else.
  const metrics = { builds: 0, rows: 0 };
  function createPass(rows) {
    metrics.builds += 1; metrics.rows += rows.length;
    return d.profile ? d.profile("livingUniverse.beltIndex.build", () => buildPass(rows)) : buildPass(rows);
  }
  function buildPass(rows) {
    const belts = new Map(), resources = new Map(), fits = new Map(), channels = new Map();
    const taken = new Map(), catalogs = new Map(), plain = new Set();
    function add(map, key, flight) {
      if (!map.has(key)) map.set(key, new Set());
      map.get(key).add(owner(flight));
    }
    const byID = new Map(rows.map(row => [owner(row), row]));
    // Ore anomalies: an anomaly holds one wing and up to MAX_ANOMALY_SOLOS solo pilots, counted
    // separately. Only a site the anomaly picker chose (`oreAnomaly`) shares; belts, ice, gas and
    // other instanced sites keep one owner, and so do pirate, expedition and unknown owners.
    const ordinary = row => Boolean(row && row.family === "miner" && !row.pirateMining && !row.pirateMiningEscort &&
      !row.lowsecExpedition && !row.knownSpaceIceExpedition && !row.gasExpedition);
    const solo = row => Array.isArray(row.actorIDs) && row.actorIDs.length === 1;
    const oreAnomaly = site => site?.oreAnomaly === true && Number(site.instanceID) > 0 &&
      String(site.resourceFamily || "ore") === "ore";
    function other(map, key, flight, site = null) {
      const owners = map.get(key);
      if (!owners) return false;
      const rivals = [...owners].filter(id => id !== owner(flight)).map(id => byID.get(id));
      if (!rivals.length) return false;
      if (map === taken && oreAnomaly(site) && !plain.has(key) && key.includes(":site:") && ordinary(flight) &&
          rivals.every(ordinary)) {
        const same = rivals.filter(row => solo(row) === solo(flight)).length;
        return solo(flight) ? same >= MAX_ANOMALY_SOLOS : same >= 1;
      }
      return true;
    }
    function beltsForSystem(systemID) {
      const id = Number(systemID);
      if (!belts.has(id)) belts.set(id, new Map((d.belts?.(id) || [])
        .map(belt => [Number(belt.itemID), belt])));
      return belts.get(id);
    }
    function isBelt(site, flight) {
      // Native moon rocks are members of their ordinary belt, including a
      // typed/pinned moon trip. A saved artificial anomaly has its own anchor.
      if (!site || String(site.resourceFamily || "ore") !== "ore" ||
          site.kind && site.kind !== "duty" || site.generatedResourceSite || site.instanceID) return false;
      return beltsForSystem(site.systemID).has(Number(site.dutyAnchorID || site.anchorID || site.beltID));
    }
    function key(site, flight) {
      const anchor = site.siteID || site.dutyAnchorID || site.anchorID || site.beltID || site.instanceID;
      return `${Number(site.systemID)}:${isBelt(site, flight) ? "belt" : "site"}:${anchor}`;
    }
    function claim(flight, site, departing = false) {
      // Any claim that is not an ore-anomaly trip keeps that site to one owner for this pass.
      if (site?.oreAnomaly !== true) plain.add(key(site, flight));
      add(taken, key(site, flight), flight);
    }
    function transfer(flight, previous, next) {
      if (!canUse(next, flight)) return false;
      taken.get(key(previous, flight))?.delete(owner(flight));
      claim(flight, next);
      return true;
    }
    for (const flight of rows) {
      if (flight.family !== "miner") continue;
      const op = !closed(flight.gasExpedition) ? flight.gasExpedition :
        !closed(flight.knownSpaceIceExpedition) ? flight.knownSpaceIceExpedition : flight.lowsecExpedition;
      if (!closed(op)) {
        // Outbound/rendezvous owns the destination even while still at home.
        // A return releases a belt once it has left the destination system.
        const returned = flight.missionJourney?.status === "returned" ||
          !flight.missionJourney && flight.lastMissionJourney?.ownerID === op.ownerID &&
          flight.lastMissionJourney?.status === "returned";
        let site = { ...(op.site || d.route?.(flight)), typeID: op.typeID,
          resourceFamily: op.resourceFamily || op.site?.resourceFamily ||
            (op === flight.gasExpedition ? "gas" : op === flight.knownSpaceIceExpedition ? "ice" : "ore") };
        const current = flight.miningManifest;
        if (current?.currentSite && !current.depositedAtMs &&
            !["delivered", "credited", "empty", "lost"].includes(current.depositStatus)) site = current.currentSite;
        if (isBelt(site, flight)) {
          const manifest = flight.miningManifest;
          // Older generic pirate trips could spread away from the saved site
          // at arrival. Reserve the belt the current manifest actually works.
          if (manifest && Number(manifest.systemID) === Number(site.systemID) &&
              String(manifest.resourceFamily || "ore") === "ore" && !manifest.depositedAtMs &&
              !["delivered", "credited", "empty", "lost"].includes(manifest.depositStatus) &&
              beltsForSystem(site.systemID).has(Number(manifest.beltID))) {
            site = { ...site, anchorID: manifest.beltID, dutyAnchorID: manifest.beltID };
          }
        }
        if (returned || ["returning", "delivering", "settling"].includes(op.status) &&
            Number(flight.currentSystemID) !== Number(site.systemID)) continue;
        claim(flight, site);
      } else if (!["docked", "lost"].includes(flight.phase)) {
        const route = d.route?.(flight);
        const manifest = flight.miningManifest;
        const reservation = flight.miningBeltReservation;
        if (flight.miningSiteJourney?.status === "returning" &&
            Number(flight.currentSystemID) !== Number(manifest?.currentSite?.systemID)) continue;
        claim(flight, manifest?.currentSite || reservation?.site || { ...route, systemID: flight.currentSystemID,
          dutyAnchorID: reservation?.beltID || manifest?.beltID || route?.dutyAnchorID,
          resourceFamily: reservation ? "ore" : manifest?.resourceFamily || flight.resourceFamily || route?.resourceFamily || "ore" });
      }
    }
    // Hired crews' site claims, every system at once: one read per pass, and only once an anomaly
    // is weighed (d.hiredClaims; absent = none). A failed read keeps every anomaly closed this pass.
    let hiredLoaded = null;
    function hiredReady() {
      if (!d.hiredClaims) return true;
      if (hiredLoaded === null) {
        let rows = null;
        try { rows = d.hiredClaims() || []; } catch (_error) { rows = null; }
        hiredLoaded = rows !== null;
        for (const row of rows || []) {
          const systemID = Number(row.systemID);
          // A crew on a belt keeps the belt rules it always had; only its anomaly is shared here.
          if (beltsForSystem(systemID).has(Number(row.siteID))) continue;
          const crew = hiredCrewRow(row.contractID);
          byID.set(owner(crew), crew);
          claim(crew, hiredCrewClaim(systemID, row.siteID));
        }
      }
      return hiredLoaded;
    }
    function canUse(site, flight, pirate = false) {
      if (oreAnomaly(site) && !hiredReady()) return false;
      return !other(taken, key(site, flight), flight, site);
    }
    // MINING-REACH r2: how many trips of this faction already hold an anomaly outside their
    // own route system in this pass. Only saved reservations count, never a second ledger.
    // The comparison is against the row's own route system, not the asking flight's base:
    // a wing at another base working an anomaly in its own system is not a far trip for
    // anyone (Opus FINAL-75c finding 1). Once per pass a faction: the rows are a fixed
    // snapshot for the pass's lifetime, so the scan is not repeated per departure.
    function farTripsName(faction) {
      return `ore-anomaly-far-trips:${faction}`;
    }
    function countFarTrips(faction) {
      let count = 0;
      for (const row of byID.values()) {
        const reservation = row.miningBeltReservation;
        const site = reservation?.site;
        if (!site || Number(site.systemID) === Number(reservation.systemID)) continue;
        if (faction && Number(row.homeFactionID) && Number(row.homeFactionID) !== faction) continue;
        count += 1;
      }
      return count;
    }
    function crossSystemTrips(factionID, _baseSystemID) {
      const faction = Number(factionID) || 0;
      const name = farTripsName(faction);
      if (catalogs.has(name)) return catalogs.get(name);
      const count = countFarTrips(faction);
      catalogs.set(name, count);
      return count;
    }
    // A far pick made later in the same pass reserves a site outside its route system after
    // the pass snapshot was taken; the cached count must carry it or every later departure
    // in this pass reads the pre-pass count (Opus FINAL-75c P4). The scan stays once per
    // pass: if the count was never read yet it is taken now, before the pick is reserved.
    function noteFarTrip(factionID) {
      const faction = Number(factionID) || 0;
      const name = farTripsName(faction);
      const base = catalogs.has(name) ? Number(catalogs.get(name)) : countFarTrips(faction);
      catalogs.set(name, base + 1);
    }
    function survey(systemID, nowMs) {
      systemID = Number(systemID);
      if (!resources.has(systemID)) {
        const byBelt = new Map(), candidates = beltsForSystem(systemID);
        for (const rock of d.mineables({ systemID, resourceFamily: "ore", nowMs })) {
          const beltID = Number(rock.beltID);
          if (!(Number(rock.remainingQuantity) > 0) || !candidates.has(beltID)) continue;
          if (!byBelt.has(beltID)) byBelt.set(beltID, []);
          byBelt.get(beltID).push(rock);
        }
        resources.set(systemID, byBelt);
      }
      return resources.get(systemID);
    }
    function snapshots(flight, family = "ore") {
      if (!fits.has(flight)) fits.set(flight, new Map());
      const cache = fits.get(flight);
      if (!cache.has(family)) cache.set(family, d.snapshots(flight, channels, family));
      return cache.get(family);
    }
    function select(flight, route, nowMs, options = {}) {
      const systemID = Number(route.systemID), candidates = beltsForSystem(systemID);
      if (!candidates.size) return { belt: null, reason: "empty" };
      if (![...candidates.values()].some(belt =>
        canUse({ ...route, dutyAnchorID: belt.itemID }, flight, options.pirate))) {
        return { belt: null, reason: "occupied" };
      }
      const byBelt = survey(systemID, nowMs);
      const fitted = snapshots(flight), yields = flight.missionTypeID ? [Number(flight.missionTypeID)] : route.yieldTypeIDs;
      const eligible = [...candidates.values()].filter(belt =>
        (byBelt.get(Number(belt.itemID)) || []).some(rock =>
          (!yields || yields.includes(Number(rock.yieldTypeID))) &&
          fitted.some(snapshot => d.compatible(snapshot, rock))));
      if (!eligible.length) return { belt: null, reason: "empty" };
      let preferred = options.preferredID;
      if (!preferred) {
        let hash = 0;
        const key = `${flight.flightID || ""}:${options.cycleNumber ?? flight.miningCycleNumber ?? 0}`;
        for (const character of key) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
        preferred = eligible[options.first ? 0 : hash % eligible.length].itemID;
      }
      const free = eligible.filter(belt => canUse({ ...route, dutyAnchorID: belt.itemID }, flight, options.pirate));
      const belt = free.find(row => Number(row.itemID) === Number(preferred)) ||
        free.sort((a, b) => Number(a.itemID) - Number(b.itemID))[0] || null;
      // Surveying other belts must not construct or persist their full fields.
      // Only this choice enters the native quantity ledger, before departure.
      if (belt && d.seed && d.seed(systemID, Number(belt.itemID), nowMs)?.success !== true)
        return { belt: null, reason: "empty" };
      return { belt, reason: belt ? null : "occupied" };
    }
    return { isBelt, key, claim, transfer, canUse, crossSystemTrips, noteFarTrip, select, survey, snapshots,
      catalog(name, build) {
        if (!catalogs.has(name)) catalogs.set(name, build());
        return catalogs.get(name);
      },
      invalidate(systemID) {
        resources.delete(Number(systemID));
        for (const name of catalogs.keys()) if (name.startsWith(`${Number(systemID)}:`)) catalogs.delete(name);
      },
    };
  }
  function withPass(callback) {
    if (currentPass) return callback();
    // Lazy: an idle scheduler pass must not enumerate the population.
    currentPass = { get value() {
      const value = createPass(Object.values(d.flights() || {}));
      Object.defineProperty(this, "value", { value });
      return value;
    } };
    try { return callback(); } finally { currentPass = null; }
  }
  function choose(flight, route, nowMs) {
    return withPass(() => currentPass.value.select(flight, route, nowMs).belt?.itemID || 0);
  }
  function use(callback) { return withPass(() => callback(currentPass.value)); }
  function prepareDeparture(flight, route, nowMs) {
    if (route?.kind !== "duty" || flight.family !== "miner" || flight.pirateMining) return false;
    return withPass(() => {
      const pass = currentPass.value;
      // Ore anomalies: a saved anomaly reservation departs as it is while still good. Otherwise it
      // is dropped and this trip is planned again from the authored belt route.
      const reserved = flight.miningBeltReservation?.site;
      if (reserved) {
        if (flight.miningBeltReservation.routeID === route.routeID &&
            d.anomaly?.valid(flight, route, reserved, pass)) return false;
        delete flight.miningBeltReservation;
        d.dirty?.(flight);
        route = d.route?.(flight) || route;
      }
      const regular = pass.isBelt(route, flight);
      if (!regular && pass.canUse(route, flight)) return false;
      const current = flight.miningManifest;
      // Pending delivery belongs to the existing settlement hold, not a new trip.
      if (current?.depositID && !["delivered", "credited", "empty", "lost"].includes(current.depositStatus)) return false;
      const fixedBelt = current && !current.completedAtMs && !current.depositedAtMs ? current.beltID : 0;
      const selected = regular ? pass.select(flight, route, nowMs, {
        preferredID: fixedBelt || flight.miningBeltReservation?.beltID,
        cycleNumber: (Number(flight.miningCycleNumber) || 0) + 1,
      }) : { belt: null };
      if (!selected.belt || fixedBelt && Number(selected.belt.itemID) !== Number(fixedBelt)) {
        flight.nextTransitionAtMs = nowMs + 15_000;
        flight.lastTransitionReason = "waiting-for-ore-system";
        return true;
      }
      // Selection is durable before undock without starting a manifest clock.
      // The existing duty owner still decides when that manifest is needed.
      if (!fixedBelt) {
        // A share of ordinary trips work a free ore anomaly instead of the chosen belt. Expedition
        // flights keep their own sites. An ore-order flight (missionTypeID) may go to an anomaly
        // that holds its ore type; the picker checks the type.
        const anomaly = !flight.lowsecExpedition && !flight.knownSpaceIceExpedition && !flight.gasExpedition
          ? d.anomaly?.pick(flight, route, (Number(flight.miningCycleNumber) || 0) + 1, pass, nowMs) : null;
        if (anomaly) d.reserve(flight, route, anomaly.dutyAnchorID, anomaly);
        else d.reserve(flight, route, selected.belt.itemID);
      }
      return false;
    });
  }
  function claimDeparture(flight, route) {
    if (currentPass && flight.family === "miner") currentPass.value.claim(flight,
      flight.miningBeltReservation?.site ||
      { ...route, dutyAnchorID: flight.miningBeltReservation?.beltID || flight.miningManifest?.beltID || route.dutyAnchorID }, true);
  }
  function holdNonBeltDeparture(flight, route, nowMs) {
    if (route?.kind !== "duty" || !oreFlight(flight) || flight.pirateMining) return false;
    return withPass(() => !currentPass.value.isBelt(route, flight) &&
      prepareDeparture(flight, route, nowMs));
  }
  return { createPass, withPass, use, choose, prepareDeparture, claimDeparture, holdNonBeltDeparture,
    metrics: () => ({ ...metrics }) };
}

module.exports = { createMiningBeltDispatch, snapshotsForFit, hiredCrewRow, hiredCrewClaim };
