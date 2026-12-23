"use strict";

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
const { planTerritories } = require(path.join(__dirname, "livingTerritoryPlan"));
const empirePopulation = require(path.join(__dirname, "livingEmpirePopulation"));
const territories = require(path.join(__dirname, "livingTerritories"));
const empireHosting = require(path.join(__dirname, "livingEmpireHosting"));
const lowsecResponsePermission = require("./livingLowsecResponsePermission");
const basePolicy = require("./livingEmpireBasePolicy");
const pirateSpace = require("./livingPirateSpace");
const factionPlacement = require("./livingFactionPlacementPolicy");
const roleWorkContracts = require("./livingRoleWorkContracts");
const roleTaxonomy = require(path.join(__dirname, "../governance/roleTaxonomy"));
const empireEmployers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
const employerRosterMigration = require("./livingEmployerRosterMigration");
const shuttleHaulers = require("../../../_secondary/shuttleHaulerPopulation");
const { CORPORATIONS } = require("./livingUniverseAffiliations");
const { territoryVersion } = require("./livingUniverseCompatibility.json");
let routeWorld;
let stationCollection;
const requiredIce = require("../../../_secondary/requiredIceRoutes");
const requiredIceWorlds = new WeakMap();
function requiredIceRoutes(world) {
  if (!requiredIceWorlds.has(world)) requiredIceWorlds.set(world, requiredIce.createRequiredIceRoutes({
    empire: territories.authority(world), corridors: require("./livingLowsecCorridors").forWorld(world),
    reach: require("./territoryReach"), revision: () => require("./livingEmpireTerritory").authoredRevision,
  }));
  return requiredIceWorlds.get(world);
}

function createTerritorialPopulation(deps) {
  const { worldData, livingCoverage, livingAffiliations, flightFamilies,
    buildPopulationRoutePool, expandGroupProfiles, chooseBandGroup, chooseFlightTier, mintPlannedFlight,
    buildRouteDefinitions, livingStateStore, applyPopulationSkillTiers,
    applyTierHullLadder, applyWingLogistics, applyPlacedScoutDoctrines, applyFallbackPilotSkills, initializeRoamingConflictState,
    WORLD_GENESIS_SEED, POPULATION_REVISION } = deps;
  // b29 perf M6: phase ends for the start-up timing line (livingGenesisTimeline); a no-op otherwise.
  const mark = typeof deps.genesisMark === "function" ? deps.genesisMark : () => {};
  // L15 (b29 perf): the plan is a generator. It yields after every pack or
  // formation it mints and between the passes after the plan, so a new world's
  // start-up can stop at a slice boundary and go on in the next pass. Yielding
  // changes nothing it computes: every input is read before the first yield (the
  // target, the policy, the routes, `nowMs`) or is the plan's own state, and the
  // order of the work is the order of the one-call plan, which is the wrapper below.
  function* buildTerritorialPopulationSteps(targetCount, nowMs = simNow(), options = {}) {
    // Before `policyFor`, which is the first thing that reads them. It authorizes
    // an employer base at every permitted station in audited faction territory,
    // and on a fresh world the employer corporations do not exist until this call
    // writes them -- so the first plan of a world was built against a map with no
    // employer bases on it and every later plan against one that had them. 127 of
    // 377 pilots changed home station between the first plan and the second, which
    // is what made genesis look time-seeded when it was only ever order-seeded.
    //
    // The legacy question is answered from the saved policy rather than from the
    // planned one, because the planned one does not exist yet: `policyFor` returns
    // a saved pre-restructure policy untouched, and stamps the current registry
    // revision onto every other case. So a policy that arrives without a revision
    // is exactly the one that keeps its original employers.
    const legacy = Boolean(options.territoryPolicy && !options.territoryPolicy.employerRegistryRevision);
    if (!legacy) livingAffiliations.ensureEmpireEmployers?.();
    yield "policy";
    const policy = empirePopulation.policyFor(worldData, livingAffiliations.getRegionalFaction, options.territoryPolicy);
    if (!options.territoryPolicy && policy.empireTerritoryRevision) policy.empireBaseBudget = deps.getEmpireBaseBudget?.() ?? 12;
    yield "routes";
    const routes = buildRouteDefinitions();
    const target = Math.max(1, Math.trunc(Number(targetCount) || 1000));
    // The shipped configuration starts at 1,000. Smaller synthetic runtime
    // fixtures retain the historical family planner: the fixed formation
    // contract starts at the first supported #189 tier, and smaller targets do
    // not have enough combat pilots to give every faction one escort, police,
    // raider and combat formation simultaneously.
    const useFactionAllocation = !legacy && target >= 1_000;
    yield "territories-plan";
    const territoryPlan = planTerritories({
      corporations: livingCoverage.listCoveredCorporations(legacy), routes: [...routes.values()],
      worldData, getRegionalFaction: livingAffiliations.getRegionalFaction,
      registeredHQ: deps.registeredHQ, policy,
    });
    if (process.env.LU_DIAG_GENESIS) {
      console.log("[DIAG] auditSig=", require("crypto").createHash("sha1")
        .update(JSON.stringify((territoryPlan.audit.corporations || []).map((c) =>
          [c.corporationID, c.operationalHQStationID, (c.bases || []).map((b) => b.stationID).sort().join(",")])))
        .digest("hex").slice(0, 12), "patrolRoutes=", territoryPlan.patrolRoutes.length);
    }
    for (const route of territoryPlan.patrolRoutes) {
      if (!deps.registerPatrolRoute(route)) throw new Error(`Invalid territorial patrol: ${route.routeID}`);
    }
    mark("plan.territories");
    const state = livingStateStore.buildDefaultState();
    Object.assign(state, { populationRevision: POPULATION_REVISION, populationSize: target,
      factionAllocationRevision: useFactionAllocation ? factionPlacement.ALLOCATION_POLICY_REVISION : 0,
      coveragePolicyApplied: false,
      createdAtMs: nowMs, updatedAtMs: nowMs,
      corporateTerritories: { ...territoryPlan.audit, rules: empireHosting.compact(territoryPlan.audit.rules, worldData) } });
    if (useFactionAllocation && (options.shuttleHaulersVersion ?? (options.territoryPolicy ? 0 : 1)) === 1) {
      state.shuttleHaulersVersion = 1;
    }
    // Only genuine startup genesis opts in; comparison/legacy plans carry the
    // saved revision explicitly. Absence is deliberately byte-identical legacy.
    if (options.loreFleetRevision === 1) state.loreFleetRevision = 1;
    // Own revision for the placed pirate scouts (scout gap, 31 Oct 2026): written at genesis only, and a
    // comparison plan for a saved world repeats the saved value, so no existing world ever gains scouts.
    if (options.scoutRevision === 1 && options.loreFleetRevision === 1) state.scoutRevision = 1;
    // Solo hauler and miner flights: written at genesis only, and a comparison plan for a saved world
    // repeats the saved value, so no existing world is re-cut into solos. The percent itself is saved so
    // a later config change cannot re-plan a world.
    if (useFactionAllocation && Number(options.soloPilotPercent) > 0) {
      state.soloPilotPercent = Math.min(50, Math.trunc(Number(options.soloPilotPercent)));
    }
    const counters = { actorNumber: 0, flightNumber: 0 };
    const choiceCache = new Map();
    const planningWork = options.planningWork && typeof options.planningWork === "object"
      ? options.planningWork : null;
    const countPlanningWork = key => {
      if (planningWork) planningWork[key] = (planningWork[key] || 0) + 1;
    };
    const combatUse = new Map();
    function usage(key) { return combatUse.get(key) || 0; }
    function record(key) { combatUse.set(key, usage(key) + 1); }
    function combatKeys(choice) {
      const corp = `corp:${choice.corporation.corporationID}`;
      const base = `${corp}:base:${choice.base.stationID}`;
      return { corp, base, route: `${base}:${choice.route.routeID}` };
    }
    // Which region a pirate gang's work is in, counted across the whole pirate faction
    // rather than per corporation. Four Angel corporations balancing separately is four
    // gangs in Derelik, because Derelik is every one of their nearest region.
    function regionKey(choice) {
      return `region:${choice.corporation.factionID}:${choice.route.workRegionID || 0}`;
    }
    const homeGuardKey = c => `home-guard:${c.corporation.corporationID}:${c.route.homeGuardSystemID}`;
    const needsHomeGuard = c => c.route.homeGuard === true && !usage(homeGuardKey(c));
    function selectPatrol(choices) {
      // Divide flights between employers and bases before distributing routes, then
      // between the regions the corridor covers. Region balance sits above system
      // coverage because coverage is dominated by the staging leg, which every route out
      // of one base shares -- so it ranks the nearest region's routes highest forever.
      return [...choices].sort((a, b) => {
        const ak = combatKeys(a), bk = combatKeys(b);
        const uncovered = c => new Set(c.route.systemIDs.filter(id =>
          !usage(`system:${c.corporation.corporationID}:${id}`))).size;
        return usage(ak.corp) - usage(bk.corp) || usage(ak.base) - usage(bk.base) ||
          usage(regionKey(a)) - usage(regionKey(b)) ||
          uncovered(b) - uncovered(a) || usage(ak.route) - usage(bk.route) ||
          (b.route.trafficWeight || 0) - (a.route.trafficWeight || 0) ||
          a.route.routeID.localeCompare(b.route.routeID);
      })[0];
    }
    // How many mining wings already work a system. A belt is a place, not a
    // queue: two wings in one system is two sets of lasers on the same rocks
    // while a neighbouring system sits empty, and the population used to produce
    // exactly that because each hull group drew its route independently.
    const miningLoadBySystem = new Map();
    function miningSystemID(choice) {
      return `${choice.route.resourceFamily || "ore"}:${Number(choice.route.systemID || choice.base.systemID) || 0}`;
    }
    function miningLoad(choice) {
      return miningLoadBySystem.get(miningSystemID(choice)) || 0;
    }
    function emit(family, size, index, total, corporationID = 0, placement = null) {
      const factionFirst = useFactionAllocation;
      // Legacy coverage consumers still identify an escort by its authored
      // coverage role.  The faction-first planner supplies this explicitly;
      // the pre-policy planner gets the equivalent role marker here so its
      // migration/audit view stays truthful without changing its allocation.
      const legacyCoverageRole = !factionFirst ? ({
        shuttle: "shuttle",
        hauler: "hauler",
        convoy: "escort",
        escort: "escort",
        miner: "miner",
        salvage: "salvager",
        police: "police",
        defence: "combat",
        pirate: "highsec_pirate",
      }[family] || null) : null;
      const coverageRole = (factionFirst && placement ? placement.coverageRole : null) ||
        legacyCoverageRole;
      const coverageRoles = placement?.coverageRoles ||
        (legacyCoverageRole ? [legacyCoverageRole] : null);
      const role = coverageRole || (factionFirst
        ? factionPlacement.getShareRole(family)
        : null);
      const outputFamily = !factionFirst && family === "escort" ? "convoy" : family;
      const requestedFactionID = factionFirst
        ? Number(placement?.factionID || factionPlacement.chooseShareFaction(family, index, total))
        : 0;
      const requestedCorporationID = factionFirst && !corporationID
        ? factionPlacement.chooseCorporation(requestedFactionID, role, `${family}:${index}:${total}`)
        : corporationID;
      const corporation = livingCoverage.getCoveredCorporation(requestedCorporationID);
      if (factionFirst && (!corporation || Number(corporation.factionID) !== requestedFactionID)) return false;
      const rolePolicy = factionFirst ? factionPlacement.rolePolicy(requestedFactionID, role) : null;
      const territoryFamily = factionFirst
        ? String(placement?.territoryFamily || rolePolicy?.territoryFamily || family)
        : (Boolean(corporation?.pirateFactionKey) && ["miner", "escort"].includes(family) ? "pirate" : family);
      const pirateMiner = Boolean(corporation?.pirateFactionKey) && family === "miner" &&
        (!placement || placement.pirateMiningWing === true);
      const pirateEscort = Boolean(corporation?.pirateFactionKey) &&
        (family === "escort" || (family === "convoy" && role === "escort")) &&
        placement?.pirateMiningEscort === true;
      const pirateIndex = usage(`pirate-miner:${corporationID}`);
      const coverageGroup = placement && placement.coverageGroup
        ? flightFamilies.LIVING_UNIVERSE_GROUPS[placement.coverageGroup]
        : null;
      let group = coverageGroup || (pirateMiner
        ? flightFamilies.LIVING_UNIVERSE_GROUPS[pirateIndex % 2 ? "minerElite" : "minerExhumer"]
        : chooseBandGroup(family, index, total));
      if (!group) return false;
      // Pirate miners alternate the two upper rungs; other wings retain their
      // normal population weights (or no tier for families without a ladder).
      // A late-minted lore scout (see `mintPlacedPirateScouts`) is a frigate flight: the entry rung.
      const pirateScout = placement?.pirateScout === true;
      const tier = pirateScout ? "entry"
        : pirateMiner ? (pirateIndex % 2 ? "specialist" : "experienced")
          : placement?.soloTier || chooseFlightTier(family, index, total);
      const key = `${family}|${group}|${territoryFamily}|${requestedCorporationID}`;
      let pool = null;
      const getPool = () => {
        if (pool) return pool;
        countPlanningWork("routePoolBuilds");
        pool = ["police", "defence", "escort", "salvage"].includes(family)
          ? [...routes.values()].filter(r => r.kind === "network")
          : buildPopulationRoutePool({ family, familyIndex: index,
              profileRows: expandGroupProfiles(group) });
        return pool;
      };
      if (!choiceCache.has(key)) {
        countPlanningWork("choiceCacheMisses");
        choiceCache.set(key, territoryPlan.choices(
          factionFirst ? territoryFamily : (pirateMiner || pirateEscort ? "pirate" : family),
          getPool(),
          requestedCorporationID,
        ).filter(c => factionFirst || requestedCorporationID || !["miner", "escort"].includes(family) || !c.corporation.pirateFactionKey));
      }
      let hostingTerritoryFamily = territoryFamily;
      let choices = choiceCache.get(key).filter(choice => policy.empireTerritoryRevision || family !== "police" ||
        Object.values(state.flights).some(f => (f.homeCorporationID === choice.corporation.corporationID ||
          (useFactionAllocation && f.homeFactionID === choice.corporation.factionID)) &&
          f.operationalBaseStationID === choice.base.stationID && ["miner", "hauler", "convoy"].includes(f.family)));
      if (!choices.length && factionFirst && corporation?.pirateFactionKey && territoryFamily !== "pirate") {
        // Pirate factions currently have one canonical generalist corporation.
        // Keep its people allocated at a legal same-faction stronghold when no
        // specialist host exists, while retaining the requested role family in
        // policy and withholding a work declaration for unrelated patrols.
        const fallbackKey = `${family}|${group}|pirate|${requestedCorporationID}`;
        if (!choiceCache.has(fallbackKey)) {
          countPlanningWork("choiceCacheMisses");
          choiceCache.set(fallbackKey, territoryPlan.choices("pirate", getPool(), requestedCorporationID));
        }
        choices = choiceCache.get(fallbackKey);
        if (choices.length) hostingTerritoryFamily = "pirate";
      }
      if (!choices.length && useFactionAllocation && family === "miner" && !placement && !corporation?.pirateFactionKey) {
        // A reserved low-security or ice band can be legal for the family but
        // absent from this same-faction corporation's local territory. Keep
        // the miner flight in the current budget by falling back to the first
        // legal high-security mining group, whose route and fit agree.
        for (const fallbackGroup of ["minerStandard", "minerBarge", "minerExhumer", "minerElite"]
          .map(key => flightFamilies.LIVING_UNIVERSE_GROUPS[key]).filter(Boolean)) {
          if (fallbackGroup === group) continue;
          const fallbackKey = `${family}|${fallbackGroup}|${territoryFamily}|${requestedCorporationID}`;
          if (!choiceCache.has(fallbackKey)) {
            countPlanningWork("choiceCacheMisses");
            countPlanningWork("routePoolBuilds");
            const fallbackPool = buildPopulationRoutePool({
              family,
              familyIndex: index,
              profileRows: expandGroupProfiles(fallbackGroup),
            });
            choiceCache.set(fallbackKey, territoryPlan.choices(
              factionFirst ? territoryFamily : (pirateMiner || pirateEscort ? "pirate" : family),
              fallbackPool,
              requestedCorporationID,
            ).filter(c => factionFirst || requestedCorporationID || !["miner", "escort"].includes(family) || !c.corporation.pirateFactionKey));
          }
          const fallbackChoices = choiceCache.get(fallbackKey).filter(choice => policy.empireTerritoryRevision || family !== "police" ||
            Object.values(state.flights).some(f => (f.homeCorporationID === choice.corporation.corporationID ||
              (useFactionAllocation && f.homeFactionID === choice.corporation.factionID)) &&
            f.operationalBaseStationID === choice.base.stationID && ["miner", "hauler", "convoy"].includes(f.family)));
          if (fallbackChoices.length) {
            group = fallbackGroup;
            choices = fallbackChoices;
            break;
          }
        }
      }
      // #329: a home-guard route is never drawn by the rotation (its own region would out-rank every other, and one more entry would
      // re-deal every wing); it is kept apart and used only by the replacement below.
      const guardChoices = choices.filter(c => c.route.homeGuard === true);
      if (guardChoices.length) choices = choices.filter(c => c.route.homeGuard !== true);
      // A placed scout sits beyond the pilot target, like the wing logistics hulls.
      if (!choices.length || (!pirateScout && counters.actorNumber + size > target)) return false;
      // Spread mining before anything else narrows the field, employer balance
      // included. Balancing first would rotate factions evenly and then stack
      // every wing a small faction is owed onto the two systems it can mine.
      let spread = choices;
      if (family === "miner" && !pirateMiner) {
        // Prefer an untouched ore site so a fresh plan spreads across the
        // territory. Once every legal site has a wing, keep the configured
        // family allocation by reusing the least-loaded legal site instead of
        // silently dropping whole miner flights.
        const untouched = choices.filter(c => String(c.route.resourceFamily || "ore") !== "ore" || miningLoad(c) === 0);
        if (!untouched.length && legacy) return false;
        const candidates = untouched.length ? untouched : choices;
        const least = Math.min(...candidates.map(miningLoad));
        spread = candidates.filter(c => miningLoad(c) === least);
      }
      // Employer balance is counted per hull group, not per family.
      //
      // It used to be per family, and that was survivable while one band held
      // nine tenths of a family: the counter advanced in step with the flight
      // index, so the k-th flight of a group saw the same field at any
      // population size. A tier ladder breaks that. The tier blocks move when
      // the family's count changes -- flight 3 of thirteen patrols is
      // `competent`, flight 3 of nineteen is `entry` -- so one flight changing
      // group shifted the family-wide counter for every flight after it, and
      // each of them drew a different route. Measured over a 400 -> 600 grow:
      // 85 of 114 flights kept their pilots, against 96 before the ladder.
      //
      // Counting per group makes each group's sequence its own, so the k-th
      // wing of a group draws what it always drew. The same grow keeps 104 --
      // including every hauler, where the family-wide counter had been costing
      // 14 of 43 for reasons that had nothing to do with tiers.
      const employerKey = c => `family:${family}:${group}:faction:${c.corporation.factionID}`;
      let balanced = spread;
      if (factionFirst && !placement && family !== "pirate") {
        const minimum = Math.min(...spread.map(c => usage(employerKey(c))));
        balanced = spread.filter(c => usage(employerKey(c)) === minimum);
      }
      // Keep each hull group's route sequence stable when resizing changes
      // where that group starts within the family's share of the population.
      const selectionKey = `selection:${family}:${group}:${territoryFamily}:${requestedCorporationID}`;
      const selectionIndex = legacy ? index : usage(selectionKey);
      const natural = family === "pirate" ? selectPatrol(choices) : balanced[(selectionIndex * 997) % balanced.length];
      if (!natural) return false;
      // #329: the corporation's first combat gang flies its home-guard route (a patrol that keeps a wing near a sister corporation's
      // home) INSTEAD of the route it would have drawn. The rotation counters below still record the drawn route, so every other
      // gang keeps exactly the route it had and a saved world re-plans one gang, not the whole corporation.
      // Only a POLICE wing answers help calls (guardIndex: police/defence), so only a police wing is the guard.
      const guard = family === "police" && !pirateScout && natural.corporation.pirateFactionKey
        ? guardChoices.find(c => c.corporation.corporationID === natural.corporation.corporationID && needsHomeGuard(c)) : null;
      const selection = guard || natural;
      if (guard) record(homeGuardKey(guard));
      // Keep the first gang per employer, then alternate combat and scouts.
      // Reserve the original slot budget so cheaper scouts do not buy more gangs.
      const pirateRole = pirateScout ? "scout" : family === "pirate" && !placement && selection.corporation.pirateFactionKey &&
        usage(combatKeys(selection).corp) % 2 === 1 ? "scout" : null;
      record(selectionKey);
      if (family === "miner") miningLoadBySystem.set(miningSystemID(selection), miningLoad(selection) + 1);
      mintPlannedFlight(state, counters, { family, size: pirateRole ? 1 : size, pirateRole, familyIndex: index, tier,
        haulerGroupKey: placement?.haulerGroupKey || null,
        routingSpawnGroupID: group, useLocalGroup: Boolean(coverageGroup),
        coverageRole: coverageRole || role,
        coverageRoles,
        roleSequence: placement?.roleSequence || null,
        chooseRouteSpec: () => selection.route,
        coverage: { key: placement?.coverageKey || null,
          corporationID: selection.corporation.corporationID,
          factionID: selection.corporation.factionID,
          role: coverageRole || role,
          roles: coverageRoles,
          pirateFactionKey: selection.corporation.pirateFactionKey }, territory: selection }, nowMs);
      const flightID = `living_flight_${String(counters.flightNumber).padStart(4, "0")}`;
      if (outputFamily !== family) state.flights[flightID].family = outputFamily;
      const workRoute = routes.get(selection.route.routeID) || selection.route;
      if (placement?.soloTier) {
        for (const actorID of state.flights[flightID].actorIDs) state.actors[actorID].soloTierPinned = true;
      }

      state.flights[flightID].roleWorkContracts = roleWorkContracts.buildFlightDeclarations(
        placement?.roleSequence || coverageRoles || [coverageRole || role],
        workRoute,
        {
          stationID: selection.base.stationID,
          hostingFamily: hostingTerritoryFamily,
          pirateMining: pirateMiner,
        },
      );
      if (pirateMiner) {
        state.flights[flightID].pirateMining = { resource: pirateIndex % 4 === 3 ? "moon" : "ore" };
        state.flights[flightID].rung = pirateIndex % 2 ? 4 : 3;
        record(`pirate-miner:${corporationID}`);
      }
      if (pirateEscort) state.flights[flightID].pirateMiningEscort = true;
      if (selection.route.territorialTransport) {
        // T3d v3: a JSON copy - the store compares with its saved JSON copy, so an undefined key in the route
        // made this flight's row differ on every checkpoint.
        state.flights[flightID].dynamicRouteSpec = JSON.parse(JSON.stringify(selection.route));
      }
      empirePopulation.placeReserve(state, state.flights[flightID], nowMs);
      if (policy.empireTerritoryRevision && selection.corporation.specialty) {
        state.flights[flightID].empireTerritoryRevision = policy.empireTerritoryRevision;
        state.flights[flightID].plannedSystemIDs = [...selection.route.systemIDs];
      }
      record(employerKey(selection));
      const base = selection.base;
      base.deploymentFlightIDs ||= [];
      base.deploymentFlightIDs.push(flightID);
      if (family === "pirate") {
        for (const key of Object.values(combatKeys(natural))) record(key);
        record(regionKey(natural));
        for (const id of new Set(natural.route.systemIDs)) record(`system:${natural.corporation.corporationID}:${id}`);
      }
      return true;
    }
    // The placement path fields pirate gangs as authored 4-pilot formations that fill the role
    // quota exactly, so the "every 2nd gang is a 1-hull scout" rule of the legacy path cannot swap
    // a gang for a scout without breaking the quota. Instead each pirate corporation gains one
    // scout per two of its gangs (the 2nd, 4th, ... gang), minted after everything else so no
    // existing flight or pilot changes. Scouts sit beyond the pilot target (numbered after it).
    function mintPlacedPirateScouts() {
      const gangs = new Map();
      for (const flight of Object.values(state.flights)) {
        if (flight.family !== "pirate" || flight.pirateRole === "scout") continue;
        gangs.set(flight.homeCorporationID, (gangs.get(flight.homeCorporationID) || 0) + 1);
      }
      // Numbered after everything already in the plan, including the wing logistics pilots.
      counters.actorNumber = Object.keys(state.actors).reduce((max, id) => Math.max(max, Number(/(\d+)$/.exec(id)?.[1]) || 0), 0);
      let minted = 0;
      for (const [corporationID, count] of gangs) {
        const corporation = livingCoverage.getCoveredCorporation(corporationID);
        const factionID = Number(corporation?.factionID);
        const policy = corporation?.pirateFactionKey ? factionPlacement.rolePolicy(factionID, "highsec_pirate") : null;
        if (!policy) continue;
        const scouts = Math.floor(count / 2);
        for (let scout = 0; scout < scouts; scout += 1) {
          if (emit("pirate", 1, scout, scouts, corporationID, {
            factionID,
            coverageRole: "highsec_pirate",
            coverageRoles: ["highsec_pirate"],
            roleSequence: ["highsec_pirate"],
            coverageGroup: "rolePack_highsec_pirate_4",
            coverageKey: `allocation:${factionID}:highsec_pirate:scout:${corporationID}:${scout}`,
            territoryFamily: policy.territoryFamily,
            pirateScout: true,
            policyReason: policy.fallbackReason,
          })) minted += 1;
        }
      }
      return minted;
    }
    yield "coverage-flights";
    const coverageFlights = livingCoverage.buildCoverageFlights(legacy);
    yield "allocation";
    if (useFactionAllocation) {
      const historicalAllocation = factionPlacement.populationFactionRoleTargets(target);
      const allocation = shuttleHaulers.allocationForState(historicalAllocation, state);
      let plannedPackNumber = 0;
      const weightedCorporations = (factionID, role, seed) => {
        const policy = factionPlacement.rolePolicy(factionID, role);
        if (!policy) return [];
        const selected = factionPlacement.chooseCorporation(factionID, role, seed);
        return [...new Set([selected, ...policy.weights
          .filter(entry => Number(entry.weight) > 0)
          .map(entry => Number(entry.corporationID))].filter(Boolean))];
      };
      const emitPackedRole = function* (factionID, role, count) {
        if (factionPlacement.COMBAT_ROLES.includes(role)) {
          throw new Error(`Combat role ${role} must use complete formation emission`);
        }
        let remaining = count;
        let packIndex = 0;
        const packSizes = factionPlacement.ROLE_PACK_SIZES[role] || [1];
        const travelPacks = role === "hauler" && state.shuttleHaulersVersion === 1
          ? shuttleHaulers.preservedTravelPacks(historicalAllocation.factions[factionID]) : 0;
        // Solo pilots: a new world saved with a solo percentage flies that share of a faction's
        // haulers and miners alone. Pirate miners keep their wings (moon expeditions need an escort).
        const soloPilots = require("../../../_secondary/soloPilots");
        const soloSplit = state.soloPilotPercent > 0 &&
          (role === "hauler" || (role === "miner" && !factionPlacement.PIRATE_FACTION_IDS.includes(factionID)))
          ? soloPilots.splitPacks(count - travelPacks, Math.max(...packSizes), state.soloPilotPercent) : null;
        const soloPackCount = soloSplit ? soloSplit.wings + soloSplit.solos : 0;
        const haulerPacks = role === "hauler"
          ? travelPacks + (soloSplit ? soloPackCount
            : require("../../../_secondary/factionHaulerMix").countRolePacks(count - travelPacks, packSizes)) : 0;
        while (remaining > 0) {
          const travelPack = travelPacks > 0 && packIndex >= haulerPacks - travelPacks;
          const size = travelPack ? 1 : soloSplit
            ? soloPilots.packSizeAt(packIndex, soloSplit.wings, soloSplit.solos, Math.max(...packSizes))
            : [...packSizes].reverse().find(candidate => candidate <= remaining - travelPacks);
          if (!size) {
            throw new Error(`Role ${role} has no authored pack for ${remaining} remaining pilots`);
          }
          const policy = factionPlacement.rolePolicy(factionID, role);
          const pirateMiningWing = role === "miner" &&
            factionPlacement.PIRATE_FACTION_IDS.includes(factionID);
          const family = policy.operatingFamily;
          const seed = `${target}:${factionID}:${role}:${packIndex}`;
          const placement = {
            factionID,
            coverageRole: role,
            coverageRoles: [role],
            roleSequence: Array(size).fill(role),
            coverageGroup: `rolePack_${role}_${size}`,
            ...(role === "hauler" ? { haulerGroupKey: soloSplit && size === 1
              ? soloPilots.soloHaulerBand(seed)
              : require("../../../_secondary/factionHaulerMix").chooseHaulerBand(
                flightFamilies.getFamily("hauler").bands, packIndex, haulerPacks) } : {}),
            // A solo miner's skill tier (and so its hull) is drawn on the solo odds, not dealt by position.
            ...(soloSplit && role === "miner" && size === 1 ? { soloTier: soloPilots.soloMinerTier(seed) } : {}),
            coverageKey: travelPack
              ? `allocation:${factionID}:shuttle:${packIndex - (haulerPacks - travelPacks)}`
              : `allocation:${factionID}:${role}:${packIndex}`,
            territoryFamily: pirateMiningWing ? "pirate" : policy.territoryFamily,
            pirateMiningWing,
            policyReason: policy.fallbackReason,
          };
          let placed = false;
          for (const corporationID of weightedCorporations(factionID, role, seed)) {
            if (emit(family, size, packIndex, soloSplit ? Math.max(1, soloPackCount) : Math.max(1, Math.ceil(count / 4)),
              corporationID, placement)) {
              placed = true;
              break;
            }
          }
          if (!placed) {
            throw new Error(`No legal ${role} route or corporation for faction ${factionID} (${size} pilots)`);
          }
          remaining -= size;
          packIndex += 1;
          yield "mint";
        }
      };
      const emitFormationRole = function* (factionID, role, count) {
        // An empire's police are three- and four-ship patrols, so the split comes
        // from the policy rather than from dividing the pilot count.
        const formations = allocation.combatQuotas[factionID]?.formations?.[role] || [];
        const formationPilots = formations.reduce((sum, entry) => sum + entry.size * entry.count, 0);
        if (!Number.isInteger(count) || formationPilots !== count ||
            (count > 0 && !formations.length) ||
            (count === 0 && factionPlacement.factionFieldsRole(factionID, role))) {
          throw new Error(`Combat role ${role} has incomplete ${count}-pilot quota for faction ${factionID}`);
        }
        const policy = factionPlacement.rolePolicy(factionID, role);
        // Each formation size climbs its own tier ladder, so the four-ship patrols
        // are not all dealt the top rungs for being emitted last.
        const packs = formations.flatMap(entry => Array.from({ length: entry.count }, (_unused, sizeIndex) => ({
          size: entry.size, sizeIndex, sizeCount: entry.count,
        })));
        for (let packIndex = 0; packIndex < packs.length; packIndex += 1) {
          const { size, sizeIndex, sizeCount } = packs[packIndex];
          const seed = `${target}:${factionID}:${role}:formation:${packIndex}`;
          const placement = {
            factionID,
            coverageRole: role,
            coverageRoles: [role],
            roleSequence: Array(size).fill(role),
            coverageGroup: `rolePack_${role}_${size}`,
            coverageKey: `allocation:${factionID}:${role}:formation:${packIndex}`,
            territoryFamily: policy.territoryFamily,
            pirateMiningEscort: factionPlacement.PIRATE_FACTION_IDS.includes(factionID) &&
              role === "escort" && packIndex === 0,
            policyReason: policy.fallbackReason,
          };
          let placed = false;
          const candidates = weightedCorporations(factionID, role, seed);
          if (placement.pirateMiningEscort) {
            // pirateMining.js pairs an expedition escort with a moon wing only when
            // both are docked at the same employer and system. Faction weights alone
            // can seat the escort at a sibling employer (Angel: Archangels, while the
            // moon wings sit with Guardian Angels), leaving the wings unable to depart.
            // Stable sort: the weighted order still decides among equals and fallbacks.
            const moonHosts = new Set(Object.values(state.flights)
              .filter(f => f.homeFactionID === factionID && f.pirateMining?.resource === "moon")
              .map(f => f.homeCorporationID));
            candidates.sort((a, b) => Number(moonHosts.has(b)) - Number(moonHosts.has(a)));
          }
          for (const corporationID of candidates) {
            if (emit(policy.operatingFamily, size, sizeIndex, sizeCount,
              corporationID, placement)) {
              placed = true;
              break;
            }
          }
          if (!placed) {
            throw new Error(`No legal complete ${role} formation for faction ${factionID}`);
          }
          yield "mint";
        }
      };
      const emitMixedPack = function* (factionID, role, family, size, groupKey, roles, packIndex, extra = {}) {
        const policy = factionPlacement.rolePolicy(factionID, role);
        const pirateMiningWing = role === "miner" &&
          factionPlacement.PIRATE_FACTION_IDS.includes(factionID);
        const seed = `${target}:${factionID}:${role}:mixed:${packIndex}`;
        const placement = {
          factionID,
          coverageRole: role,
          coverageRoles: roles,
          roleSequence: extra.roleSequence || roles,
          coverageGroup: groupKey,
          coverageKey: `allocation:${factionID}:${role}:mixed:${packIndex}`,
          territoryFamily: pirateMiningWing ? "pirate" : policy.territoryFamily,
          policyReason: policy.fallbackReason,
          ...extra,
        };
        for (const corporationID of weightedCorporations(factionID, role, seed)) {
          if (emit(family, size, packIndex, Math.max(1, packIndex + 1), corporationID, placement)) {
            yield "mint";
            return true;
          }
        }
        throw new Error(`No legal ${role} mixed-flight route for faction ${factionID}`);
      };

      for (const factionID of factionPlacement.ACTIVE_FACTION_IDS) {
        const row = { ...allocation.factions[factionID] };
        if (state.shuttleHaulersVersion === 1) {
          yield* emitPackedRole(factionID, "market_operator", row.market_operator);
        } else {
          // Saved populations retain the original mixed travel pack and quota.
          yield* emitMixedPack(factionID, "shuttle", "hauler", 3, "coverageIndustryNetwork",
            ["shuttle", "courier", "market_operator"], 0,
            { roleSequence: ["shuttle", "courier", "market_operator"] });
          row.shuttle -= 1;
          row.courier -= 1;
          row.market_operator -= 1;
          yield* emitPackedRole(factionID, "shuttle", row.shuttle);
        }

        // The #189 manufacturer floor is ten production-capable identities per
        // faction. Research remains a specialization on that same role.
        yield* emitPackedRole(factionID, "manufacturer", row.manufacturer);
        yield* emitPackedRole(factionID, "hauler", row.hauler);

        // Every mining-support pilot works in a three-miner wing. This keeps
        // the support role attached to extraction instead of creating idle
        // support-only flights.
        const pirate = factionPlacement.PIRATE_FACTION_IDS.includes(factionID);
        const miningGroup = pirate ? "coverageMiningPirateWing" : "coverageMiningWing";
        for (let index = 0; index < row.mining_support; index += 1) {
          yield* emitMixedPack(factionID, "miner", "miner", 4, miningGroup,
            ["miner", "mining_support"], index,
            { pirateMiningWing: pirate, pirateMiningIndex: index,
              roleSequence: ["miner", "mining_support", "miner", "miner"] });
          row.miner -= 3;
        }
        if (row.miner < 0) {
          throw new Error(`Mining support wings exceed the miner quota for faction ${factionID}`);
        }
        yield* emitPackedRole(factionID, "miner", row.miner);

        // Salvage wings retain their two escorts as one flight. Those escort
        // actors count toward the faction's combat-role quota below.
        yield* emitMixedPack(factionID, "salvager", "salvage", 3, "coverageSalvageWing",
          ["salvager", "escort"], 0,
          { roleSequence: ["salvager", "escort", "escort"] });
        row.salvager -= 1;
        row.escort -= 2;
        if (row.escort < 0) throw new Error(`No escort budget remains for salvage in faction ${factionID}`);
        yield* emitFormationRole(factionID, "escort", row.escort);
        yield* emitFormationRole(factionID, "police", row.police);
        yield* emitFormationRole(factionID, "highsec_pirate", row.highsec_pirate);
        yield* emitFormationRole(factionID, "combat", row.combat);
      }
      state.coveragePolicyApplied = true;
      const familyCounts = new Map();
      for (const flight of Object.values(state.flights)) {
        const counts = familyCounts.get(flight.family) || { flights: 0, ships: 0 };
        counts.flights += 1;
        counts.ships += flight.actorIDs.length;
        familyCounts.set(flight.family, counts);
      }
      state.familyAllocation = {
        target,
        rows: [...familyCounts].sort(([left], [right]) => left.localeCompare(right)).map(([family, counts]) => ({
          family,
          flights: counts.flights,
          ships: counts.ships,
          shipsPerFlight: Number((counts.ships / counts.flights).toFixed(2)),
        })),
      };
    } else {
      // Preserve the old coverage order while a pre-policy world is being
      // inspected. Its flights are grandfathered by the migration pass.
      for (const row of coverageFlights.filter(r => r.family === "pirate")) {
        emit(row.family, row.size, row.coverageIndex, row.coverageTotal, row.corporationID);
      }
      if (livingCoverage.coverageApplies(target, legacy)) {
      for (const row of coverageFlights.filter(r => r.family !== "pirate").sort((a, b) =>
        Number(a.family === "police") - Number(b.family === "police"))) {
        if (row.pirateFactionKey && row.family === "miner") {
            // Four wings make the moon allocation exact, with one escort wing.
            if (counters.actorNumber + row.size * 4 + 3 <= target) {
            for (let i = 0; i < 4; i++) emit("miner", row.size, i, 4, row.corporationID);
            // The legacy escort is a convoy movement unit.  Keep that family
            // identity so existing journey/protection callers can discover a
            // real same-faction guard without reintroducing a one-ship combat
            // flight into the current faction-first formation policy.
            emit("escort", 3, 2, 4, row.corporationID);
          }
        } else {
          // No police band group has four ships, so an empire's four-ship
          // police keep their own coverage group.
          const placement = row.family === "police" && row.size === 4 ? { coverageGroup: row.coverageGroup } : null;
          emit(row.family, row.size, row.coverageIndex, row.coverageTotal, row.corporationID, placement);
        }
      }
      }
    }
    if (!useFactionAllocation) {
      const templates = empirePopulation.templatesFor(
        flightFamilies.buildPopulationTemplates(target - counters.actorNumber), legacy);
      for (const template of templates) {
        // The old reserve descriptor was named `escort`; its runtime movement
        // contract is the existing three-ship convoy family. Preserve that
        // family identity for journey/protection callers while leaving the
        // pre-policy count grandfathered until a custody-aware migration.
        for (let i = 0; i < Math.floor(template.count); i++) {
          emit(template.family, template.size, i, template.count);
        }
      }
    }
    if (useFactionAllocation && counters.actorNumber !== target) {
      throw new Error(`Faction role plan emitted ${counters.actorNumber} pilots for target ${target}`);
    }
    // The configured population is a ceiling. Unplaceable roles and fractional
    // fleets leave budget unused; they never create purposeless traffic.
    mark("plan.mint");
    yield "tiers";
    applyPopulationSkillTiers(state, WORLD_GENESIS_SEED);
    mark("plan.tiers");
    yield "ladder";
    applyTierHullLadder(state);
    mark("plan.ladder");
    yield "skills-roaming";
    applyFallbackPilotSkills(state);
    initializeRoamingConflictState(state, nowMs);
    mark("plan.skills-roaming");
    yield "territories";
    state.corporateTerritories = inspectTerritories(state);
    yield "allocation-check";
    const allocationBudget = useFactionAllocation
      ? shuttleHaulers.allocationForState(factionPlacement.populationFactionRoleTargets(target), state) : null;
    if (allocationBudget) validateCombatFormationFlights(state, allocationBudget);
    mark("plan.allocation-check");
    // Owner 31 Oct 2026: one remote-repair hull per fighter wing. New lore worlds only; a comparison
    // plan for a saved world passes wingLogistics:false and keeps the wings it has.
    yield "logistics-scouts";
    if (state.loreFleetRevision === 1 && options.wingLogistics !== false && applyWingLogistics) {
      // After the base formations are validated at their authored 3/4 sizes; the added pilot
      // is not part of any role quota, so the coverage audit below still sees the quota wings.
      applyWingLogistics(state);
      applyFallbackPilotSkills(state);
    }
    // Owner 31 Oct 2026 (scout gap): the faction-placement path never minted pirate scouts, so a new
    // world had none. New worlds only (scoutRevision, set at genesis); a saved world keeps the
    // scouts it has, or none.
    if (useFactionAllocation && state.scoutRevision === 1 && mintPlacedPirateScouts() > 0) {
      applyPlacedScoutDoctrines(state);
      applyFallbackPilotSkills(state);
      state.corporateTerritories = inspectTerritories(state);
    }
    mark("plan.logistics-scouts");
    yield "coverage-audit";
    const coverageAudit = auditTerritorialCoverage(state);
    mark("plan.coverage-audit");
    state.populationCoverage = {
      target: target,
      allocationPolicyRevision: state.factionAllocationRevision,
      applied: state.coveragePolicyApplied === true,
      complete: coverageAudit.complete,
      blocks: allocationBudget?.blocks || null,
      roleTargets: allocationBudget?.roles || null,
      factionTargets: allocationBudget?.factions || null,
      ...(state.shuttleHaulersVersion === 1 ? { factionBlocks: allocationBudget.factionBlocks } : {}),
      roleCoverage: coverageAudit.roleCoverage,
      coveragePackCoverage: coverageAudit.coveragePackCoverage,
      roleCells: coverageAudit.roleCells.map(cell => ({
        factionID: cell.factionID,
        factionName: cell.factionName,
        role: cell.role,
        corporationID: cell.corporationID,
        corporationName: cell.corporationName,
        targetActors: cell.target,
        actualActors: cell.actors,
        allocated: cell.allocated,
        legallyBased: cell.legallyBased,
        operational: cell.operational,
        operationalStatus: cell.operationalStatus,
        operationalReason: cell.operationalReason,
        shortfall: cell.shortfall,
        fallbackActors: cell.fallbackActors,
        fallbackReasons: cell.fallbackReasons,
        actualFlights: cell.flights,
        operatingFamily: cell.operatingFamily,
        territoryFamily: cell.territoryFamily,
        policyReason: cell.policyReason,
        filled: cell.filled,
      })),
      missing: coverageAudit.missing,
    };
    // A plan built now already follows the employer roster, so it records that
    // instead of leaving the marker absent. Without it required() reads an absent
    // marker as revision 0, and the first restart of every fresh population
    // re-plans it through the migration. Legacy plans and targets below the
    // roster's 1,000-pilot floor keep no marker: required() ignores them.
    if (useFactionAllocation) {
      state.populationMigration.employerRosterMigration = employerRosterMigration.receipt(state, nowMs);
    }
    return state;
  }
  // The plan in one call: reset, reconcile and every test. The same steps with no pauses.
  function buildTerritorialPopulation(targetCount, nowMs = simNow(), options = {}) {
    const steps = buildTerritorialPopulationSteps(targetCount, nowMs, options);
    for (;;) {
      const next = steps.next();
      if (next.done) return next.value;
    }
  }
  buildTerritorialPopulation.steps = buildTerritorialPopulationSteps;
  return buildTerritorialPopulation;
}

function originForPlacement(selection, route, family, flightID, livingAffiliations, worldData, role = "") {
  if (!selection) throw new Error(`Missing corporate base for ${flightID}`);
  const { corporation, base, homeNodeIndex } = selection;
  // A duty route belongs to its system rather than to the one station the
  // economy anchored it on, so a miner may undock from any base of its own in
  // that system. A network route still has to start at the base itself: freight
  // is loaded at a berth, not at a belt.
  const endpointID = route.kind === "duty" ? base.stationID :
    route.endpointStationIDs[homeNodeIndex === 0 ? 0 : route.endpointStationIDs.length - 1];
  if (Number(endpointID) !== base.stationID || Number(route.systemIDs[homeNodeIndex]) !== base.systemID) {
    throw new Error(`Impossible corporate origin for ${flightID}`);
  }
  const affiliation = livingAffiliations.resolveAffiliation({ family, role,
    station: worldData.getStationByID(base.stationID), system: worldData.getSolarSystemByID(base.systemID),
    seed: flightID, corporationID: corporation.corporationID, pirateFactionKey: corporation.pirateFactionKey });
  return { ...affiliation, homeNodeIndex, homeStationID: base.stationID,
    homeStationName: base.stationName, homeSystemID: base.systemID, homeSystemName: base.systemName,
    homeStationCorporationID: base.ownerCorporationID, corporationID: corporation.corporationID };
}

function validateCombatFormationFlights(state, allocation) {
  const errors = [];
  const combatRoles = new Set(factionPlacement.COMBAT_ROLES);
  const expectedSalvageSequence = ["salvager", "escort", "escort"];
  const roleNames = [...factionPlacement.COMBAT_ROLES, "salvager"];
  const makeCounts = () => Object.fromEntries(factionPlacement.ACTIVE_FACTION_IDS.map(factionID => [
    factionID, Object.fromEntries(roleNames.map(role => [role, 0])),
  ]));
  const expectedCounts = makeCounts();
  const actualCounts = makeCounts();
  for (const factionID of factionPlacement.ACTIVE_FACTION_IDS) {
    for (const role of roleNames) expectedCounts[factionID][role] = Number(
      allocation.factions[factionID]?.[role] || 0,
    );
  }
  for (const flight of Object.values(state.flights || {})) {
    const actors = (flight.actorIDs || []).map(actorID => state.actors[actorID]).filter(Boolean);
    const actualSequence = actors.map(actor => String(actor.role || ""));
    if (!Array.isArray(flight.roleSequence) || flight.roleSequence.length !== actors.length ||
        flight.roleSequence.some((role, index) => String(role) !== actualSequence[index])) {
      errors.push(`${flight.flightID} has an invalid emitted role sequence`);
    }
    if (!actors.length || actors.length !== (flight.actorIDs || []).length) {
      errors.push(`${flight.flightID} has an invalid actual flight size`);
    }
    const sameOwnership = actors.every(actor => Number(actor.factionID) === Number(flight.homeFactionID) &&
      Number(actor.corporationID) === Number(flight.homeCorporationID) &&
      Number(actor.homeStationID) === Number(flight.homeStationID) &&
      Number(actor.homeSystemID) === Number(flight.homeSystemID));
    if (!sameOwnership) errors.push(`${flight.flightID} mixes faction, corporation or base ownership`);
    const role = String(flight.coverageRole || "");
    if (role === "salvager") {
      if (flight.family !== "salvage" || JSON.stringify(actualSequence) !== JSON.stringify(expectedSalvageSequence)) {
        errors.push(`${flight.flightID} is not a one-salvager/two-escort salvage wing`);
      }
    } else if (combatRoles.has(role)) {
      const formationSizes = factionPlacement.combatFormationSizes(flight.homeFactionID, role);
      const expectedFamily = factionPlacement.ROLE_OPERATING_FAMILY[role];
      if (!formationSizes.includes(actors.length) || flight.family !== expectedFamily ||
          actualSequence.some(actorRole => actorRole !== role)) {
        errors.push(`${flight.flightID} is an incomplete or mixed ${role} formation`);
      }
    }
    const factionID = Number(flight.homeFactionID);
    if (actualCounts[factionID]) {
      for (const actorRole of actualSequence) {
        if (actualCounts[factionID][actorRole] !== undefined) actualCounts[factionID][actorRole] += 1;
      }
    }
  }
  for (const factionID of factionPlacement.ACTIVE_FACTION_IDS) {
    for (const role of roleNames) {
      if (actualCounts[factionID][role] !== expectedCounts[factionID][role]) {
        errors.push(`${factionID}/${role} emitted ${actualCounts[factionID][role]} ` +
          `but allocation requires ${expectedCounts[factionID][role]}`);
      }
    }
  }
  if (errors.length) throw new Error(`Combat formation emission is invalid:\n${errors.join("\n")}`);
  return true;
}

function actorHasLegalOperatingBase(state, actor, flight, world = null, plan = null) {
  if (!state || !actor || !flight || String(actor.flightID || "") !== String(flight.flightID || "") ||
      !(flight.actorIDs || []).map(String).includes(String(actor.actorID || ""))) return false;
  plan ||= territories.forState(state);
  if (!plan.present) return null;
  const corporation = plan.corporation(flight.homeCorporationID);
  const legalBase = corporation && (corporation.bases || []).find(base =>
    Number(base.stationID) === Number(flight.homeStationID) &&
    Number(base.systemID) === Number(flight.homeSystemID) &&
    Number(base.stationID) === Number(flight.operationalBaseStationID));
  const actorMatches = row => Boolean(row &&
    Number(row.homeStationID) === Number(flight.homeStationID) &&
    Number(row.homeSystemID) === Number(flight.homeSystemID) &&
    Number(row.corporationID) === Number(flight.homeCorporationID) &&
    Number(row.factionID) === Number(flight.homeFactionID));
  if (!corporation || !legalBase || !actorMatches(actor) ||
      !(flight.actorIDs || []).every(id => actorMatches(state.actors && state.actors[id])) ||
      Number(flight.homeFactionID) !== Number(corporation.factionID)) return false;
  const assignedHomeRoute = (legalBase.routeIDs || []).includes(flight.routeID);
  if (flight.missionJourney) {
    const systems = flight.missionJourney.systemIDs;
    if (!Array.isArray(systems) || !systems.length) return false;
    // Freight and mission assignment rewrites routeID to a runtime route, so the
    // home-route test alone would fail every such flight. It is then judged the way
    // a flight without a mission is, by asking allowsRoute about the route it flies;
    // hosting, faction territory and base reach are all checked there.
    if (!assignedHomeRoute &&
        !(flight.dynamicRouteSpec && allowsRoute(state, flight, flight.dynamicRouteSpec, world, plan))) return false;
    if (!plan.empireCorporation(flight.homeCorporationID)) return true;
    world ||= (routeWorld ||= require("../../worldData"));
    if (require("./livingLowsecExpeditionPermission").permits(flight, systems, world)) return true;
    return allowsRoute(state, flight, flight.missionJourney, world, plan);
  }
  if (flight.dynamicRouteSpec) {
    return allowsRoute(state, flight, flight.dynamicRouteSpec, world, plan);
  }
  if (!assignedHomeRoute) return false;
  if (!plan.empireCorporation(flight.homeCorporationID)) return true;
  const plannedSystemIDs = flight.plannedSystemIDs || [];
  if (Array.isArray(plannedSystemIDs) && plannedSystemIDs.length) {
    return allowsRoute(state, flight, { systemIDs: plannedSystemIDs }, world, plan);
  }
  return false;
}

// Freight and duty assignment replace a flight's routeID with a runtime route
// (living_faction_*, living_dynamic_*) and keep its base, corporation and crew.
// Such a flight has left the planned routes of its base but is not a different
// flight: reconcile must still pair it with its planned counterpart. Patrol
// routes are excluded because they are the plan itself, not an assignment.
function driftedRouteFlightIDs(state) {
  const drifted = new Set();
  const plan = territories.forState(state);
  if (!plan.present) return drifted;
  for (const flight of Object.values(state.flights || {})) {
    const spec = flight && flight.dynamicRouteSpec;
    // Assignment writes the same id to both, so a spec that names another route is not
    // an assignment, and a route the plan does not know is a real mismatch.
    if (!spec || spec.territorialPatrol === true || String(spec.routeID) !== String(flight.routeID)) continue;
    const base = plan.base(flight.homeCorporationID, flight.operationalBaseStationID);
    if (base && !(base.routeIDs || []).includes(flight.routeID)) drifted.add(String(flight.flightID));
  }
  return drifted;
}

function auditTerritorialCoverage(state, options = {}) {
  const cells = [], territorialCells = [], missing = [];
  const work = options && options.work && typeof options.work === "object" ? options.work : null;
  const countWork = key => {
    if (work) work[key] = (work[key] || 0) + 1;
  };
  const plan = territories.forState(state);
  if (!plan.present) {
    return {
      corporations: 0,
      cells: [],
      roleCells: [],
      territorialCells: [],
      coveragePacks: [],
      missing: [{ reason: "Population has no corporate territories" }],
      combat: [],
      roleCoverage: { required: 0, filled: 0 },
      coveragePackCoverage: { required: 0, filled: 0 },
      combatComplete: false,
      complete: false,
      territorial: false,
    };
  }
  const flights = Object.values(state.flights || {});
  const legallyBasedFlightIDs = new Set();
  const actors = Object.values(state.actors || {});
  countWork("flightTableReads");
  const flightsByBase = new Map();
  for (const flight of flights) {
    const key = `${flight.homeCorporationID}:${flight.homeStationID}`;
    if (!flightsByBase.has(key)) flightsByBase.set(key, []);
    flightsByBase.get(key).push(flight);
  }
  for (const corporation of plan.corporations()) {
    for (const base of corporation.bases) {
      const baseFlights = flightsByBase.get(`${corporation.corporationID}:${base.stationID}`) || [];
      for (const family of new Set(baseFlights.map(f => f.family))) territorialCells.push({
        corporationID: corporation.corporationID, corporationName: corporation.corporationName, factionName: corporation.factionName,
        baseStationID: base.stationID,
        family, flights: baseFlights.filter(f => f.family === family).length,
      });
    }
  }
  for (const flight of flights) {
    const flightActors = (flight.actorIDs || []).map(id => state.actors[id]).filter(Boolean);
    if (flightActors.length !== (flight.actorIDs || []).length ||
        flightActors.some(actor =>
          actorHasLegalOperatingBase(state, actor, flight, null, plan) !== true)) {
      missing.push({ flightID: flight.flightID,
        reason: "Flight has no legal operating base/route or actor custody" });
    } else {
      legallyBasedFlightIDs.add(String(flight.flightID));
    }
  }
  const coverageRequired = state.coveragePolicyApplied === true;
  const allocation = coverageRequired
    ? shuttleHaulers.allocationForState(factionPlacement.populationFactionRoleTargets(state.populationSize || actors.length), state)
    : null;
  // Index the world once. The authority is the authorable faction/role cell,
  // not a family pack that happens to contain one pilot of that role.
  const actorsByRoleCell = new Map();
  countWork("roleCellIndexBuilds");
  for (const actor of actors) {
    const flight = state.flights[actor.flightID];
    const key = [actor.factionID, actor.role].join("|");
    if (!actorsByRoleCell.has(key)) actorsByRoleCell.set(key, []);
    actorsByRoleCell.get(key).push({ actor, flight });
  }
  const roleCells = coverageRequired ? factionPlacement.ACTIVE_FACTION_IDS.flatMap(factionID => (
    roleTaxonomy.listAuthorableRoles().filter(role => factionPlacement.factionFieldsRole(factionID, role) &&
      Number(allocation.factions[factionID][role]) > 0).map(role => {
      const policy = factionPlacement.rolePolicy(factionID, role);
      const roleTarget = Number(allocation?.factions?.[factionID]?.[role]) || 0;
      const candidates = actorsByRoleCell.get([factionID, role].join("|")) || [];
      const validActors = candidates.filter(({ actor, flight }) => Boolean(
        flight &&
        legallyBasedFlightIDs.has(String(flight.flightID)) &&
        Number(actor.factionID) === factionID &&
        Number(flight.homeFactionID) === factionID &&
        Number(actor.corporationID) === Number(flight.homeCorporationID) &&
        factionPlacement.isCorporationSuitableForRole(flight.homeCorporationID, factionID, role) &&
        (flight.family === policy?.operatingFamily ||
          (Array.isArray(flight.coverageRoles) && flight.coverageRoles.includes(role))),
      ));
      const flightIDs = [...new Set(validActors.map(({ actor }) => String(actor.flightID || "")).filter(Boolean))];
      const corporation = livingCoverageCorporation(policy?.corporationID);
      const fallbackCounts = {};
      for (const { flight } of validActors) {
        if (Number(flight.homeCorporationID) === Number(policy?.corporationID)) continue;
        const reason = policy?.weights.find(entry => Number(entry.corporationID) === Number(flight.homeCorporationID))?.reason ||
          "same-faction fallback";
        fallbackCounts[reason] = (fallbackCounts[reason] || 0) + 1;
      }
      const cell = {
        factionID,
        factionName: corporation?.factionName || String(factionID),
        role,
        corporationID: policy?.corporationID || 0,
        corporationName: corporation?.corporationName || "",
        operatingFamily: policy?.operatingFamily || "",
        territoryFamily: policy?.territoryFamily || "",
        actors: validActors.length,
        target: roleTarget,
        allocated: candidates.length >= roleTarget && roleTarget > 0,
        legallyBased: validActors.length >= roleTarget && roleTarget > 0,
        // A legal route/base is not proof that the role's real work contract
        // runs. #244 remains unresolved, so the population audit must not turn
        // placement into an operational or combat-participation conclusion.
        operational: false,
        operationalStatus: "pending",
        operationalReason: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244",
        shortfall: Math.max(0, roleTarget - validActors.length),
        flights: flightIDs.length,
        fallbackActors: Object.values(fallbackCounts).reduce((sum, count) => sum + count, 0),
        fallbackReasons: fallbackCounts,
        filled: validActors.length >= roleTarget && roleTarget > 0,
        policyReason: policy?.fallbackReason || "No placement policy",
      };
      if (!cell.filled) missing.push({ ...cell, reason: "Faction/role target is not met by a legal same-faction producer" });
      return cell;
    })
  )) : [];
  const coveragePacks = roleCells.map(cell => ({
    key: `${cell.factionID}:${cell.role}`,
    factionID: cell.factionID,
    corporationID: cell.corporationID,
    family: cell.operatingFamily,
    roles: [cell.role],
    target: cell.target,
    actors: cell.actors,
    valid: cell.filled,
  }));
  cells.push(...roleCells);
  const combat = inspectTerritories(state).corporations.filter(c => c.pirateFactionKey).map(c => ({
    corporationID: c.corporationID, corporationName: c.corporationName, ...c.combatDeployment,
  }));
  return { corporations: plan.corporations().length, cells, roleCells, territorialCells, coveragePacks, missing, combat,
    empirePopulation: plan.employerRevision() ? empirePopulation.summarize(state) : null,
    combatComplete: combat.every(c => c.status === "planned"),
    roleCoverage: { required: roleCells.length, filled: roleCells.filter(cell => cell.filled).length },
    coveragePackCoverage: { required: coveragePacks.length, filled: coveragePacks.filter(pack => pack.valid).length },
    complete: missing.length === 0, territorial: true };
}

function livingCoverageCorporation(corporationID) {
  const numeric = Number(corporationID) || 0;
  return empireEmployers.getEmployer(numeric) || CORPORATIONS[numeric] || null;
}

// One accessor for a caller that is about to ask the same plan many questions in
// a row. Hold it only across reads: the audit is mutated in place, so an accessor
// kept past a write answers from the shape the plan used to have.
function planFor(state) {
  return territories.forState(state);
}

const freightScopes = new WeakMap();
const NO_FREIGHT_SCOPE = Object.freeze({ hauler: () => false, domestic: () => false, allows: () => false, path: () => null });
function freightScope(state, world = null, plan = null) {
  plan ||= territories.forAudit(state?.corporateTerritories, { snapshot: true });
  if (!plan.present) return NO_FREIGHT_SCOPE;
  world ||= (routeWorld ||= require("../../worldData"));
  if (!freightScopes.has(plan)) freightScopes.set(plan,
    require("../../../_secondary/factionFreightTravel").createFactionFreightTravel({
      state, plan, authority: () => territories.authority(world), station: id => world.getStationByID(id),
      stationTransfer: require("./livingStationTransfer").isStationTransferSpec,
      pirateHomeTrip: require("../../../_secondary/shipmentEscort").pirateHomeTrip,
      findPaths: (graph, source, claimed) => {
        const reach = require("./territoryReach");
        return reach.paths(reach.reach(graph, [source], id => claimed.has(id), Infinity));
      },
    }));
  return freightScopes.get(plan);
}

// `plan` is the caller's accessor, passed in when it is already asking a batch of
// questions against one unmutated audit. Building one per call is correct but not
// free: the accessor indexes every corporation and base the first time it is
// asked anything, so a caller that loops rebuilds that index once per iteration.
// Omit it and this behaves exactly as before -- one accessor, one question.
function allowsRoute(state, flight, route, world = null, plan = null) {
  plan ||= territories.forState(state);
  if (!plan.present) return true;
  if (!flight?.operationalBaseStationID) return false;
  const corporation = plan.corporation(flight.homeCorporationID);
  const base = plan.base(flight.homeCorporationID, flight.operationalBaseStationID);
  if (route?.collectionJobID) {
    world ||= (routeWorld ||= require("../../worldData"));
    const station = world.getStationByID(base?.stationID);
    const owner = Number(station?.corporationID || station?.ownerID);
    return Boolean(base && corporation && station &&
      (owner === corporation.corporationID || plan.hosts(corporation.corporationID, base.stationID, owner, world)) &&
      // b27: a marked pirate pick-up route is judged against the corporation's own home claim.
      (stationCollection ||= require("./livingStationCollection")).publicRouteAllowed({ world, flight, route,
        claimed: corporation.pirateTerritory?.claimedSystemIDs || null }));
  }
  const systems = route?.systemIDs || [route?.systemID];
  if (!Array.isArray(systems)) return false;
  const freight = ["hauler", "convoy"].includes(flight?.family) ? freightScope(state, world, plan) : NO_FREIGHT_SCOPE;
  const hauling = freight.hauler(flight);
  if (plan.empireCorporation(flight.homeCorporationID)) {
    // Most routes belong to another base's system. Reject them before the
    // hosting audit and station policy, which otherwise repeat for every miner.
    if (!base || (route.kind === "duty" && Number(route.systemID) !== base.systemID)) return false;
    world ||= (routeWorld ||= require("../../worldData"));
    const authority = territories.authority(world);
    const station = world.getStationByID(base?.stationID);
    const owner = Number(station?.corporationID || station?.ownerID);
    const host = owner === corporation.corporationID || plan.hosts(corporation.corporationID, base?.stationID, owner, world);
    if (!base || !station || (!host && owner !== corporation.corporationID) ||
        !basePolicy.stationPermitted(corporation.factionID, station, world) ||
        Number(station.solarSystemID) !== base.systemID || !authority.permits(corporation.factionID, base.systemID) ||
        (!hauling && !authority.allows(corporation.factionID, route))) return false;
    if (route.endpointStationIDs && (!Array.isArray(route.endpointStationIDs) || route.endpointStationIDs.length !== 2 || route.endpointStationIDs.some((id, i) =>
      Number(world.getStationByID(id)?.solarSystemID) !== Number(systems[i ? systems.length - 1 : 0])))) return false;
  }
  // Haulers retain their authorized home base and real gate/station checks,
  // while escort custody covers travel beyond the faction home boundary.
  if (hauling) return Boolean(base && corporation && freight.allows(flight, route));
  return Boolean(base && systems.length && systems.every(id => base.operatingSystemIDs.includes(Number(id))));
}

// b21 collection stall: the question runFlight asks of a collection hauler on every entry, asked once of a whole
// route BEFORE the buy is reserved. runFlight holds a flight when the route is refused (allowsRoute) or when the
// flight stands in a system its faction does not hold (territories.permits); a collection reserved on such a route
// would hold its hauler for ever with the money in escrow. Same primitives, same order, so the two cannot disagree.
function collectionRouteFlyable(state, flight, route, world) {
  const plan = territories.forState(state);
  const corporation = plan.empireCorporation(flight?.homeCorporationID);
  // b27 Card 2: a pirate market pick-up (escorted mark) must still pass the collection branch of allowsRoute: its base
  // station owned or hosted, and the route judged by its kind against the corporation's own home claim. Refused here,
  // reserve() takes no money (not-hosted = routeUnavailable).
  if (!corporation && marketEscortedRoutes().isEscortedRoute(route)) return allowsRoute(state, flight, route, world, plan);
  if (!corporation) return true;                      // runFlight applies no territory rule to such a flight
  const systems = route?.systemIDs;
  // b26 Card 1: an escorted market pick-up may also stand in low-sec; its high-sec systems must still be its own.
  const escortedRoute = marketEscortedRoutes().isEscortedRoute(route);
  const own = id => territories.permits(world, corporation.factionID, id);
  // b29 #593-B: a cross-faction pick-up (trade mark) may also stand in the named seller empire's own high-sec.
  const tradeRoute = crossFactionTrade().isTradeRoute(route);
  return Array.isArray(systems) && systems.length > 0 &&
    allowsRoute(state, flight, route, world, plan) &&
    (escortedRoute ? marketEscortedRoutes().systemsAllowed(world || (routeWorld ||= require("../../worldData")), systems, own)
      : tradeRoute ? crossFactionTrade().routeAllowed({ systemIDs: systems, buyerFactionID: corporation.factionID,
        sellerFactionID: crossFactionTrade().sellerOf(route.collectionJobID),
        permits: (factionID, id) => territories.permits(world, factionID, id) })
      : systems.every(own));
}

const marketEscortedRoutes = () => require("../../../_secondary/marketEscortedRoutes");
const crossFactionTrade = () => require("../../../_secondary/factionMarkets/crossFactionTrade");

// b26 Card 1: an empire hauler on its own escorted market pick-up route runs where its faction holds no territory
// (low-sec), as long as the job still owns it and the route passes the escorted rule. The mandatory freight escort
// (protection.hold, inside run()) keeps it docked at home until its wing is on station.
// b29 #593-B: the same for a cross-faction pick-up (trade mark) standing in the seller empire's high-sec.
function escortedCollectionRuns(state, flight, route, world) {
  if (!(marketEscortedRoutes().isEscortedRoute(route) || crossFactionTrade().isTradeRoute(route)) ||
      flight?.freightJobID !== route.collectionJobID ||
      !Array.isArray(route.systemIDs) || !route.systemIDs.includes(Number(flight.currentSystemID))) return false;
  return collectionRouteFlyable(state, flight, route, world);
}

function shipmentTravel(state, world) {
  const { createShipmentEscortTravel } = require("../../../_secondary/shipmentEscortTravel");
  return createShipmentEscortTravel({ plan: () => territories.forState(state),
    employer: require("./livingSpecialtyProtection").employer,
    authority: () => territories.authority(world),
    allowsHome: (f, b) => allowsRoute(state, f, { systemIDs: [b.systemID] }, world) });
}

function pathFor(state, flight, source, target, world, fallback, kind = flight?.missionJourney?.kind) {
  if (kind === "security_response") {
    const response = lowsecResponsePermission.route(state, flight, source, target, world, kind);
    if (response) return response;
  }
  if (requiredIce.ownsRequiredIceTrip(flight, kind))
    return requiredIceRoutes(world).path(flight.homeFactionID, source, target);
  if (kind === "shipment_escort") {
    const shipment = shipmentTravel(state, world);
    // C32: a pirate escort is offered the shortest LEGAL road, not the plain shortest one the guard would refuse.
    if (shipment.owns(flight, kind)) return shipment.path(flight, source, target,
      pirateSpace.isPirateFlight(flight) ? () => pirateSpace.piratePath(world, source, target)?.slice() : fallback);
  }
  const mining = flight?.miningSiteJourney || flight?.gasExpedition || flight?.knownSpaceIceExpedition;
  if (mining?.miningSiteRoutes && !["complete", "failed", "lost", "cancelled"].includes(mining.status) &&
      (!flight.missionJourney || flight.missionJourney.ownerID === mining.ownerID))
    return require("../../../_secondary/miningSitePermissions").savedMiningSiteRoute(mining, Number(source), Number(target));
  const expedition = require("./livingLowsecExpeditionPermission");
  if (expedition.owned(flight)) return expedition.route(flight, source, target);
  const plan = territories.forState(state);
  const corporation = plan.empireCorporation(flight?.homeCorporationID);
  const freight = freightScope(state, world, plan);
  if (freight.hauler(flight)) {
    // C32: off its claim a pirate hauler is offered the shortest LEGAL road, not the plain one the guard would refuse.
    const route = freight.path(flight, source, target) || (pirateSpace.isPirateFlight(flight)
      ? pirateSpace.piratePath(world, source, target)?.slice() : fallback());
    return route && allowsRoute(state, flight, { systemIDs: route }, world, plan) ? route : null;
  }
  if (!corporation) {
    // C32: a pirate-faction pilot is offered only the legal low/null road (piratePath alone, not allowsRoute: a legal road
    // off the patrol routes must stay offered). The journey validator (checkedPath) is the safety net for every other kind.
    if (pirateSpace.isPirateFlight(flight)) {
      const road = pirateSpace.piratePath(world, source, target);
      if (road) { const shortest = fallback(); if (!shortest || shortest.length !== road.length || shortest.some((id, i) => id !== road[i])) pirateSpace.note("rerouted", flight, source); }
      return road ? [...road] : null;
    }
    const domestic = freightScope(state, world, plan).path(flight, source, target);
    return domestic && allowsRoute(state, flight, { systemIDs: domestic }, world, plan) ? domestic : fallback();
  }
  const base = plan.baseFor(flight);
  if (!base) return null;
  const allowed = freightScope(state, world, plan).hauler(flight) ? null : new Set(base.operatingSystemIDs);
  const route = territories.authority(world).area(corporation.factionID, source, allowed?.size ?? Infinity, allowed).get(target);
  return route && allowsRoute(state, flight, { systemIDs: route }, world, plan) ? route : null;
}

function allowsMissionRoute(state, flight, systemIDs, world, kind = flight?.missionJourney?.kind) {
  if (kind === "security_response" && lowsecResponsePermission.permits(state, flight, systemIDs, world, kind)) return true;
  if (requiredIce.ownsRequiredIceTrip(flight, kind)) return requiredIceRoutes(world)
    .canMine(flight.homeFactionID, flight.knownSpaceIceExpedition.systemID) &&
    requiredIceRoutes(world).permits(flight.homeFactionID, systemIDs);
  if (kind === "shipment_escort") {
    const shipment = shipmentTravel(state, world);
    if (shipment.owns(flight, kind)) return shipment.permits(flight, systemIDs);
  }
  if (require("./livingLowsecExpeditionPermission").permits(flight, systemIDs, world)) return true;
  const plan = territories.forState(state);
  if (!plan.empireCorporation(flight?.homeCorporationID)) return true;
  return allowsRoute(state, flight, { systemIDs }, world, plan);
}

function researchBase(state, pilot, stationID, route, world) {
  const plan = territories.forState(state);
  if (!plan.empireCorporation(Number(pilot.corporationID))) return {};
  const flight = { homeCorporationID: Number(pilot.corporationID), operationalBaseStationID: Number(stationID) };
  if (!allowsRoute(state, flight, route, world, plan)) return null;
  return { operationalBaseStationID: Number(stationID), empireTerritoryRevision: plan.empireRevision(),
    plannedSystemIDs: [...route.systemIDs] };
}

// Validate before every scheduled entry, including restored journeys and combat
// handoffs. Only the finite route is checked here; geography is indexed once.
// b22 B3 (#390): a flight whose saved route the territory check refuses is held for a few checks (a transient
// refusal such as a revision change may clear) and then sent home onto a legal planned route. It never holds for ever.
const TERRITORY_REFUSAL_LIMIT = 3;
function holdRefusedTerritory(flight, nowMs, hold, recover, failed, detail = null) {
  const checks = (Number(flight.territoryRefusals) || 0) + 1;
  flight.territoryRefusals = checks;
  if (checks === 1 && !flight.territoryRefusedLogged) {
    flight.territoryRefusedLogged = true;
    flight.territoryRefusedSinceMs = nowMs;
    const reason = recover?.log ? (failed?.() || "unknown") : null;
    // b30: detail is text on the line only; the summary still counts by reason.
    recover?.log?.(`[LivingUniverse] flight ${flight.flightID} route ${flight.routeID} refused by the territory check ` +
      `(territory-hold-needs-legal-route; failed: ${reason}${reason && detail ? detail(reason) : ""}, system ${flight.currentSystemID}); ` +
      `re-plan or go home after ${TERRITORY_REFUSAL_LIMIT} checks`, flight, nowMs, reason);
  }
  if (checks >= TERRITORY_REFUSAL_LIMIT && recover?.goHome?.(flight, nowMs)) {
    recover.sentHome?.(flight, { checks, nowMs }); // b29: counted for the minute summary (log only)
    flight.territoryRefusals = 0;
    flight.lastTransitionReason = "territory-refused-sent-home";
    return undefined;
  }
  return hold();
}

// FA-8 (owner rule): a visible ship is never parked until it is out of sight. A ship already flying to its base
// (livingFlightEscape.goHome) keeps running its physical tick; a visible ship refused for an ice trip or a shipment
// escort takes the same way home (journey owner's returnHome, else the visible warp) after the same number of checks,
// else it holds as before.
function holdVisible(flight, nowMs, hold, recover, reason) {
  return flight.materialized === true && typeof recover?.goHome === "function"
    ? holdRefusedTerritory(flight, nowMs, hold, recover, () => reason) : hold();
}

function runFlight(state, flight, route, world, nowMs, run, hold, recover) {
  if (recover?.homing?.(flight) === true) return run();
  if (flight.missionJourney?.kind === "security_response" &&
      lowsecResponsePermission.permits(state, flight, flight.missionJourney.systemIDs, world) &&
      flight.missionJourney.systemIDs.includes(Number(flight.currentSystemID))) return run();
  if (requiredIce.ownsRequiredIceTrip(flight)) {
    if (allowsMissionRoute(state, flight, flight.missionJourney.systemIDs, world) &&
        flight.missionJourney.systemIDs.includes(Number(flight.currentSystemID))) return run();
    flight.lastError = "REQUIRED_ICE_ROUTE_REFUSED";
    flight.nextTransitionAtMs = nowMs + 60_000;
    return holdVisible(flight, nowMs, hold, recover, "required-ice-route");
  }
  if (flight.manufacturerTrip && flight.missionJourney &&
      require("../../../_secondary/manufacturerTransport/routePermission").permits(flight, flight.missionJourney.systemIDs, world) &&
      flight.missionJourney.systemIDs.includes(Number(flight.currentSystemID))) return run();
  if (flight.missionJourney?.kind === "shipment_escort") {
    const shipment = shipmentTravel(state, world);
    if (shipment.owns(flight, flight.missionJourney.kind)) {
      if (shipment.permits(flight, flight.missionJourney.systemIDs) &&
          flight.missionJourney.systemIDs.includes(Number(flight.currentSystemID))) return run();
      flight.lastError = "SHIPMENT_ESCORT_ROUTE_REFUSED";
      flight.lastTransitionReason = "territory-hold-needs-legal-route";
      flight.nextTransitionAtMs = nowMs + 60_000;
      return holdVisible(flight, nowMs, hold, recover, "shipment-escort-route");
    }
  }
  if (flight.lowsecExpedition && flight.missionJourney &&
      require("./livingLowsecExpeditionPermission").permits(flight, flight.missionJourney.systemIDs, world) &&
      flight.missionJourney.systemIDs.includes(Number(flight.currentSystemID))) return run();
  // A belt hop replaces the saved legs while the wing is still parked on the previous hop's road.
  // Let it adopt its diversion (next belt or home) when that road is legal, rather than hold forever.
  if (flight.lowsecExpedition && flight.missionJourney?.pending && flight.missionJourney.stage === "holding") {
    const expedition = require("./livingLowsecExpeditionPermission");
    if (expedition.permits(flight, expedition.route(flight, flight.currentSystemID,
      flight.missionJourney.pending.destination?.systemID), world)) return run();
  }
  // b26 Card 1: an escorted market pick-up on its own route (job ID mark; only reserve creates one).
  if (!flight.missionJourney && escortedCollectionRuns(state, flight, route, world)) {
    if (flight.territoryRefusals) flight.territoryRefusals = 0;
    if (flight.territoryRefusedLogged) flight.territoryRefusedLogged = false;
    return run();
  }
  const plan = territories.forState(state);
  const corporation = plan.empireCorporation(flight.homeCorporationID);
  const currentPath = flight.missionJourney?.systemIDs || route?.systemIDs;
  // b29: a real cargo hauler may stand outside its faction's high-sec on its own legal freight route -- the planner
  // mints such routes when home high-sec does not connect (livingEconomyRoutePlanner fallback) and allowsRoute
  // accepts them for haulers (same `hauling` test as there). Every other test below still applies; every other
  // flight keeps the current-system rule (#390).
  // #605: freight routes only, never a pick-up: the pick-up mark (collectionJobID) on `route` or on the flight's
  // dynamicRouteSpec (the same spec in production; both asked so neither can carry it alone) turns the exception off.
  // reserve() books a plain pick-up only inside own high-sec (collectionRouteFlyable) and escorted / trade pick-ups
  // run above (escortedCollectionRuns), so reserve and runFlight stay in step. Also decides failed()'s label below.
  const hauling = corporation && ["hauler", "convoy"].includes(flight.family) &&
    !route?.collectionJobID && !flight.dynamicRouteSpec?.collectionJobID && freightScope(state, world, plan).hauler(flight);
  if (corporation && (!allowsRoute(state, flight, route, world, plan) ||
      (!hauling && !territories.permits(world, corporation.factionID, flight.currentSystemID)) ||
      !Array.isArray(currentPath) || !currentPath.includes(Number(flight.currentSystemID)) ||
      (flight.dynamicRouteSpec && !allowsRoute(state, flight, flight.dynamicRouteSpec, world, plan)) ||
      (flight.missionJourney && !allowsRoute(state, flight, flight.missionJourney, world, plan)))) {
    flight.lastError = "EMPIRE_TERRITORY_ROUTE_REFUSED";
    flight.lastTransitionReason = "territory-hold-needs-legal-route";
    flight.nextTransitionAtMs = nowMs + 60_000;
    // b29: which test failed, for the log line only (asked again once per refusal episode; the check above decides).
    const failed = () => !allowsRoute(state, flight, route, world, plan) ? "route"
      : !hauling && !territories.permits(world, corporation.factionID, flight.currentSystemID) ? "current-system-outside-faction"
      : !Array.isArray(currentPath) || !currentPath.includes(Number(flight.currentSystemID)) ? "off-path"
      : flight.dynamicRouteSpec && !allowsRoute(state, flight, flight.dynamicRouteSpec, world, plan) ? "dynamic-route"
      : "mission-journey";
    // b30: a refused collection route names its job and whether this flight still holds it (a job closed under the
    // flight leaves freightJobID cleared, and publicRouteAllowed refuses the route); log only.
    const detail = reason => reason === "route" && route?.collectionJobID
      ? ` job=${route.collectionJobID} job_owned=${flight.freightJobID === route.collectionJobID ? "y" : "n"} ` +
        `freight_job=${flight.freightJobID || "none"}`
      : "";
    return holdRefusedTerritory(flight, nowMs, hold, recover, failed, detail);
  }
  if (flight.territoryRefusals) flight.territoryRefusals = 0;
  if (flight.territoryRefusedLogged) flight.territoryRefusedLogged = false;
  return run();
}

function inspectTerritories(state) {
  const current = territories.forState(state).audit();
  if (!current) return { version: 0, legacyPopulation: true, corporations: [] };
  const audit = JSON.parse(JSON.stringify(current));
  // One pass over the population, grouped by owner in population order. Every
  // question below is asked of one corporation's flights, and asking it of the
  // whole population per base made this read bases x flights.
  const flightsByCorporation = new Map();
  for (const f of Object.values(state.flights)) {
    const own = flightsByCorporation.get(f.homeCorporationID);
    if (own) own.push(f); else flightsByCorporation.set(f.homeCorporationID, [f]);
  }
  const flightsOf = corporation => flightsByCorporation.get(corporation.corporationID) || [];
  for (const corporation of audit.corporations.filter(c => c.pirateFactionKey)) {
    const flights = flightsOf(corporation).filter(f => f.family === "pirate" && f.pirateRole !== "scout");
    const routeIDs = [...new Set(flights.map(f => f.routeID))].sort();
    const systems = [...new Set(flights.flatMap(f => f.dynamicRouteSpec?.systemIDs || []))].sort((a, b) => a - b);
    const eligibleRouteIDs = [...new Set(corporation.bases.flatMap(b =>
      b.routeIDs.filter(id => id.startsWith("territorial_patrol_"))))].sort();
    corporation.combatDeployment = { minimumFlights: 1, plannedFlights: flights.length,
      status: flights.length ? "planned" : "undeployed",
      reason: flights.length ? "Patrols assigned; hulls and departure still require finite supplies" :
        eligibleRouteIDs.length ? "Insufficient remaining pilot budget for the minimum combat flight" :
          "No legal base with a traversable low-security patrol route; older populations require an operator-authorized rebuild",
      selectedRouteIDs: routeIDs, coveredSystemIDs: systems,
      eligibleRouteIDs,
      unassignedRouteIDs: eligibleRouteIDs.filter(id => !routeIDs.includes(id)),
    };
  }
  for (const corporation of audit.corporations) {
    const byBase = new Map();
    for (const f of flightsOf(corporation)) {
      const at = byBase.get(f.operationalBaseStationID);
      if (at) at.push(f.flightID); else byBase.set(f.operationalBaseStationID, [f.flightID]);
    }
    for (const base of corporation.bases) base.deploymentFlightIDs = byBase.get(base.stationID) || [];
  }
  for (const corporation of audit.corporations.filter(c => c.geography)) {
    const flights = flightsOf(corporation);
    const occupied = new Set(flights.flatMap(f => ["defence", "escort"].includes(f.employerSpecialty)
      ? [f.homeSystemID] : f.dynamicRouteSpec?.systemIDs || f.plannedSystemIDs || [f.homeSystemID]));
    corporation.geography.servedSystemIDs = [...occupied].sort((a, b) => a - b);
    corporation.geography.unservedSystemIDs = corporation.geography.claimedSystemIDs.filter(id => !occupied.has(id));
    corporation.geography.unstaffedBaseStationIDs = corporation.bases.filter(b => !b.deploymentFlightIDs.length).map(b => b.stationID);
  }
  return audit;
}

function finalizeState(state) {
  if (state.corporateTerritories) state.corporateTerritories = inspectTerritories(state);
  return state;
}

function prepareStartupPopulation(persisted, revision) {
  if ((Object.keys(persisted.actors || {}).length || Object.keys(persisted.flights || {}).length) &&
      (persisted.populationRevision !== revision || persisted.corporateTerritories?.version !== territoryVersion)) {
    throw new Error("Saved NPC population requires an operator-authorized migration or rebuild; automatic reset refused");
  }
  return persisted;
}

module.exports = { TERRITORY_REFUSAL_LIMIT, createTerritorialPopulation, prepareStartupPopulation, originForPlacement,
  actorHasLegalOperatingBase, auditTerritorialCoverage, driftedRouteFlightIDs, validateCombatFormationFlights,
  allowsRoute, allowsMissionRoute, collectionRouteFlyable,
  researchBase, pathFor, runFlight, inspectTerritories, finalizeState, planFor, freightScope, requiredIceRoutes };
