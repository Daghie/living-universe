"use strict";

// LU missions framework (b26 P2). Design: internal-docs/reviewers/missions/DESIGN-b26-missions-P2-P3-20261117.md.
//
// LU agents' missions are generated from live LU state, not read from static packs. The stock
// mission runtime still does all the work (offer record, accept, objective, hand-in, reward saga,
// standings). This framework only:
//   - registers each generator's content shells (plain-text LU missions in the LU ID range) with
//     missionAuthority, once, under its own source;
//   - answers the stock offer seam: the first generator that claims the agent and has something
//     to offer returns a mission object (a shell with its cargo and rewards filled in);
//   - hears the stock lifecycle seam and hands every event to every generator, which keep their
//     own rows (O(1) per event, no world scan);
//   - runs each generator's sweep on a timer, over the generator's own rows only.
// Nothing runs per tick. Off (no install), stock behaviour is untouched.

const SHELL_SOURCE = "luMissions";

// registerShells (default true, b26 behaviour): install() registers the generators' shells and uninstall()
// drops them. The service passes false since mission builder v1: the always-on content step
// (_secondary/luMissionsContent) owns every LU shell, so stopping the framework never un-registers a
// mission a pilot already holds (design DESIGN-mission-builder-v1-20261118.md section 12 B).
// bootCounts (optional): () => { combat, combatGlobal, mining, stationCourier, retired }, the content registered at boot
// (content.js), shown on the Monitor as luMissions.boot.
function createLuMissionFramework({ missionRuntime, missionAuthority, log = null, now = () => Date.now(),
  registerShells = true, bootCounts = null } = {}) {
  if (!missionRuntime || typeof missionRuntime.setExternalMissionHooks !== "function") {
    throw new Error("luMissions: missionRuntime.setExternalMissionHooks is required");
  }
  if (!missionAuthority || typeof missionAuthority.registerExternalMissions !== "function") {
    throw new Error("luMissions: missionAuthority.registerExternalMissions is required");
  }
  const generators = [];
  const counters = { offers: 0, offerFaults: 0, unavailable: 0, events: 0, eventFaults: 0, sweeps: 0, sweepFaults: 0 };
  const perKind = new Map(); // kind -> { offerFaults, unavailable } (Monitor rows, per generator)
  let installed = false;

  function kindCounters(kind) {
    if (!perKind.has(kind)) perKind.set(kind, { offerFaults: 0, unavailable: 0 });
    return perKind.get(kind);
  }

  function addGenerator(generator) {
    if (!generator || typeof generator.kind !== "string" || typeof generator.claims !== "function" ||
        typeof generator.offer !== "function") {
      throw new Error("luMissions: a generator needs kind, claims(agent) and offer(agent, characterID, nowMs)");
    }
    generators.push(generator);
    return generator;
  }

  // `past.offeredLately(missionID)` (stockSeam.offer): a mission this agent gave the pilot lately comes back only when
  // no generator has another one.
  function offerProvider(agentRecord, characterID, past) {
    let repeated = null;
    for (const generator of generators) {
      let claimed = false;
      try {
        claimed = generator.claims(agentRecord) === true;
        if (!claimed) continue;
        const offer = generator.offer(agentRecord, characterID, now(), past);
        if (offer === "unavailable") {
          counters.unavailable += 1;
          kindCounters(generator.kind).unavailable += 1;
          return "unavailable";
        }
        if (offer && typeof offer === "object") {
          if (past?.offeredLately?.(offer.missionID)) {
            repeated ||= offer;
            continue;
          }
          counters.offers += 1;
          return offer;
        }
      } catch (error) {
        counters.offerFaults += 1;
        kindCounters(generator.kind).offerFaults += 1;
        if (log) log.warn(`[LuMissions] offer failed kind=${generator.kind} agent=${agentRecord && agentRecord.agentID}: ${error.message}`);
      }
    }
    return repeated;
  }

  function listener(characterID, eventName, agentID) {
    counters.events += 1;
    const event = { characterID, agentID, event: eventName, nowMs: now() };
    for (const generator of generators) {
      if (typeof generator.onEvent !== "function") continue;
      try {
        generator.onEvent(event);
      } catch (error) {
        counters.eventFaults += 1;
        if (log) log.warn(`[LuMissions] event failed kind=${generator.kind} event=${eventName} char=${characterID} agent=${agentID}: ${error.message}`);
      }
    }
  }

  async function sweep() {
    counters.sweeps += 1;
    for (const generator of generators) {
      if (typeof generator.sweep !== "function") continue;
      try {
        await generator.sweep(now());
      } catch (error) {
        counters.sweepFaults += 1;
        if (log) log.warn(`[LuMissions] sweep failed kind=${generator.kind}: ${error.message}`);
      }
    }
  }

  function install() {
    const shells = generators.flatMap((generator) => (Array.isArray(generator.shells) ? generator.shells : []));
    const registered = registerShells
      ? missionAuthority.registerExternalMissions(shells, {}, SHELL_SOURCE)
      : { accepted: shells.map((shell) => shell.missionID), refused: [] };
    missionRuntime.setExternalMissionHooks({ offerProvider, listener });
    installed = true;
    return { shells: registered.accepted, refused: registered.refused, generators: generators.map((g) => g.kind) };
  }

  function uninstall() {
    if (!installed) return;
    missionRuntime.setExternalMissionHooks({});
    if (registerShells) missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
    installed = false;
  }

  function stats() {
    const byKind = {};
    for (const generator of generators) {
      byKind[generator.kind] = { ...(typeof generator.stats === "function" ? generator.stats() : {}),
        ...kindCounters(generator.kind) };
    }
    let boot = null;
    try {
      boot = typeof bootCounts === "function" ? bootCounts() : null;
    } catch (_error) {
      boot = null;
    }
    return { installed, ...counters, generators: byKind, ...(boot ? { boot } : {}) };
  }

  return { addGenerator, install, uninstall, offerProvider, listener, sweep, stats };
}

module.exports = { SHELL_SOURCE, createLuMissionFramework };
