"use strict";

const { createMiningSiteContinuation, releaseMiningSiteWork } = require("./miningSiteContinuation");
const { createMiningSiteSearch } = require("./miningSiteSearch");
const { activeMiningOperation } = require("./miningOperation");

function createMiningSiteRuntime(d) {
  const operation = activeMiningOperation;
  const used = actor => d.hold(actor).reduce((sum, row) => sum + row.quantity * row.volume, 0);
  const family = route => String(route.resourceFamily || "ore");
  function fieldSite(field, resourceFamily) {
    return { ...field, systemID: Number(field.systemID || field.solarSystemID),
      resourceFamily, kind: "duty", generatedResourceSite: true,
      anchorID: field.siteID, dutyAnchorID: field.siteID,
      entityIDs: field.members.map(member => Number(member.entityID)) };
  }
  function current(flight, site, nowMs) {
    if (family(site) === "gas" || family(site) === "ice" && site.instanceID) {
      const fields = family(site) === "gas" ? d.gasFields(site.systemID, nowMs) : d.iceFields(site.systemID);
      const field = fields.find(row => Number(row.instanceID) === Number(site.instanceID) &&
        Number(row.rotationIndex) === Number(site.rotationIndex));
      return field?.members || [];
    }
    if (site.instanceID && !d.anomalies.list(site.systemID, 0, { includeOre: true })
      .some(row => Number(row.instanceID) === Number(site.instanceID))) return [];
    return d.offGrid().listOffGridMineables({ systemID: site.systemID,
      beltID: site.dutyAnchorID, resourceFamily: family(site), seedBaselines: false, nowMs })
      .filter(rock => !site.entityIDs || site.entityIDs.includes(Number(rock.entityID)));
  }
  function candidates(flight, previous, nowMs, pass) {
    const systemID = Number(previous.systemID), resourceFamily = family(previous);
    if (resourceFamily !== "ore") {
      return pass.catalog(`${systemID}:${resourceFamily}-fields`, () =>
        (resourceFamily === "gas" ? d.gasFields(systemID, nowMs) : d.iceFields(systemID))
          .filter(field => !field.defendersPresent &&
            !(Number(field.expiresAtMs) > 0 && Number(field.expiresAtMs) <= nowMs))
          .map(field => fieldSite(field, resourceFamily)));
    }
    const belts = pass.catalog(`${systemID}:native-belts`, () => d.belts(systemID).map(belt => ({
      systemID, kind: "duty", resourceFamily: "ore", dutyAnchorID: Number(belt.itemID),
      anchorID: Number(belt.itemID), position: { ...belt.position }, dutyAnchor: belt,
    })));
    // Ordinary empire ore duty still discovers only ordinary belts. Expedition
    // site access is unchanged: typed or generic finite ore/legacy moon sites.
    if (!operation(flight) || operation(flight) !== flight.lowsecExpedition) return belts;
    const typeID = Number(flight.lowsecExpedition.typeID) || 0;
    const anomalies = pass.catalog(`${systemID}:anomalies:${typeID}`, () =>
      d.anomalies.list(systemID, typeID, { includeOre: true }).map(site => ({
        systemID, kind: "duty", resourceFamily: "ore", instanceID: site.instanceID,
        dutyAnchorID: Number(site.anchor.itemID), anchorID: Number(site.anchor.itemID),
        position: { ...site.anchor.position }, entityIDs: site.rocks.map(rock => Number(rock.itemID)),
        definition: site,
      })));
    return [...belts, ...anomalies];
  }
  function survey(site, nowMs, pass) {
    if (pass.isBelt(site)) return pass.survey(site.systemID, nowMs).get(Number(site.dutyAnchorID)) || [];
    if (site.members) return site.members.map(rock => ({ ...rock, yieldKind: family(site) }));
    if (site.definition) {
      const saved = d.resources(site.systemID);
      return site.definition.rocks.map(rock => {
        const prior = saved[rock.itemID];
        const same = !prior?.siteInstanceID || Number(prior.siteInstanceID) === Number(site.instanceID);
        return { entityID: Number(rock.itemID), yieldTypeID: Number(rock.miningYieldTypeID),
          yieldKind: "ore", unitVolume: rock.miningUnitVolume,
          remainingQuantity: Number((same ? prior?.remainingQuantity : undefined) ?? rock.miningRemainingQuantity) };
      });
    }
    return current(null, site, nowMs);
  }
  const work = flight => new Map(d.miners(flight).map(actor =>
    [actor.actorID, d.capacity(actor) - used(actor)]));
  function hasRoom(flight, route, pass, rooms = work(flight)) {
    const typeID = Number(flight.missionTypeID || operation(flight)?.typeID) || 0;
    const yields = typeID ? [typeID] : route.yieldTypeIDs ||
      pass.catalog(`mining-unit-types:${family(route)}`, () => d.resourceTypes?.(family(route)) || []);
    // Match the native cycle's whole-unit floor without rounding up free room.
    // A tolerance here can restart duty forever with no native yield or unload.
    if (!yields.length) return [...rooms.values()].some(room => room > 1e-9);
    return yields.some(id => {
      const volume = Number(d.volume(id));
      return volume > 0 && pass.snapshots(flight, family(route)).some(snapshot =>
        rooms.has(snapshot.actorID) && rooms.get(snapshot.actorID) >= volume &&
        d.compatible(snapshot, { yieldTypeID: Number(id), yieldKind: family(route) }));
    });
  }
  function canWork(flight, rocks, route, pass, rooms) {
    const op = operation(flight), typeID = Number(flight.missionTypeID || op?.typeID) || 0;
    const yields = typeID ? [typeID] : route.yieldTypeIDs;
    rooms ||= work(flight);
    const snapshots = pass.snapshots(flight, family(route));
    return rocks.some(rock => Number(rock.remainingQuantity) > 0 &&
      (!yields || yields.includes(Number(rock.yieldTypeID))) && snapshots.some(snapshot => {
        return rooms.has(snapshot.actorID) && rooms.get(snapshot.actorID) >=
          Number(rock.unitVolume || d.volume(rock.yieldTypeID)) && d.compatible(snapshot, {
            ...rock, yieldKind: rock.yieldKind || family(route),
          });
      }));
  }
  function stop(flight, previous) {
    const scene = d.scene(flight), IDs = new Set((previous.entityIDs || []).map(Number));
    const saved = scene ? d.resources(previous.systemID) : {};
    releaseMiningSiteWork({ scene, entities: d.entities(flight), port: scene && d.combatPort(scene),
      isMiningEffect: d.isMiningEffect,
      isOldRock: id => IDs.has(id) || Number((scene?.getEntityByID(id) || saved[id])?.beltID) === Number(previous.dutyAnchorID) });
    d.stop(flight);
  }
  function prepare(flight, next, previous, nowMs, moving) {
    const op = operation(flight);
    if (!op) { d.prepareOrdinary(flight, next, previous, nowMs, moving); return; }
    if (moving) {
      op.site = { ...next }; delete op.site.definition;
      delete op.site.miningSiteRoutes;
      op.status = "outbound";
      if (next.miningSiteRoutes) {
        op.miningSiteRoutes = structuredClone(next.miningSiteRoutes);
        if (flight.lowsecExpedition) op.systemIDs = [...op.miningSiteRoutes.homeSystemIDs];
      }
      if (op.resourceFamily) {
        op.systemID = Number(next.systemID);
        op.instanceID = Number(next.instanceID);
        op.rotationIndex = Number(next.rotationIndex);
        op.generationKey = `${op.instanceID}:${op.rotationIndex}`;
        if (op.claim) Object.assign(op.claim, { status: "active", systemID: op.systemID,
          siteID: next.siteID, instanceID: op.instanceID, rotationIndex: op.rotationIndex,
          generationKey: op.generationKey });
      }
      if (flight.gasExpedition) {
        op.gasMiningCursor = {}; op.gasMiningCycleOrigin = {}; op.gasMiningElapsedBaseMs = 0;
      }
      const escort = d.flight(op.escortFlightID);
      if (escort?.lowsecExpedition?.ownerID === op.ownerID) {
        escort.lowsecExpedition.site = { ...op.site };
        escort.lowsecExpedition.status = "outbound";
        if (op.miningSiteRoutes) {
          escort.lowsecExpedition.miningSiteRoutes = structuredClone(op.miningSiteRoutes);
          escort.lowsecExpedition.systemIDs = [...op.systemIDs];
        }
        d.mark(escort);
      }
    } else {
      if (flight.gasExpedition) op.gasMiningElapsedBaseMs = Math.max(Number(op.gasMiningElapsedBaseMs) || 0,
        ...Object.values(op.gasMiningCursor || {}).map(Number));
      op.miningStartedAtMs = nowMs;
      if (op === flight.lowsecExpedition) op.workDurationMs = d.workDuration(flight);
      d.rearm(flight);
    }
  }
  const search = d.permissions && createMiningSiteSearch({ permissions: d.permissions, candidates });
  const continuation = createMiningSiteContinuation({ dispatch: d.dispatch, current, candidates, survey, canWork, work, stop, prepare,
    search, profile: d.profile, expired: (flight, nowMs) => {
      const op = operation(flight);
      return Boolean(op && nowMs - op.startedAtMs > (op === flight.lowsecExpedition ? 3 : 6) * 3600000);
    },
    locate(site, pass) {
      const belt = pass.isBelt(site) && d.belts(site.systemID)
        .find(row => Number(row.itemID) === Number(site.dutyAnchorID));
      return belt ? { ...site, position: { ...belt.position }, dutyAnchor: belt } : site;
    },
    hasRoom,
    seed(site, nowMs) {
      if (site.definition) { d.anomalies.seed(site.systemID, site.definition); return true; }
      return !d.dispatch.use(pass => pass.isBelt(site)) || d.seed(site.systemID, site.dutyAnchorID, nowMs) !== false;
    },
    checkpoint: d.checkpoint, mark: d.mark,
    travel(flight, pending, nowMs) {
      const op = operation(flight);
      if (!op) return d.travelOrdinary(flight, pending, nowMs);
      if (op.miningSiteRoutes && d.permissions &&
          !d.dispatch.use(pass => {
            const policy = d.permissions(flight, pending.site, pass);
            return policy && policy.valid(op.miningSiteRoutes.systemIDs) && policy.valid(op.miningSiteRoutes.homeSystemIDs) &&
              (!op.miningSiteRoutes.deliverySystemIDs || policy.valid(op.miningSiteRoutes.deliverySystemIDs));
          })) return false;
      const destination = { systemID: Number(pending.site.systemID), anchorID: Number(pending.site.anchorID || pending.site.dutyAnchorID) };
      if (!d.journeys.divert(flight.flightID, op.ownerID, destination, nowMs, false)?.success) return false;
      const escort = d.flight(op.escortFlightID);
      return !escort?.missionJourney || d.journeys.divert(escort.flightID, op.ownerID, destination, nowMs, false)?.success === true;
    },
  });
  return { ...continuation, clearSearch: flight => search?.clear(flight),
    nativeReady: flight => flight.materialized && d.nativeReady?.(flight) === true,
    holdFull(flight) {
    const typeID = Number(operation(flight)?.typeID || flight.missionTypeID);
    const volume = d.volume(typeID) || 0.000001;
    return d.miners(flight).every(actor => d.capacity(actor) - used(actor) + 1e-9 < volume);
  } };
}

module.exports = { createMiningSiteRuntime };
