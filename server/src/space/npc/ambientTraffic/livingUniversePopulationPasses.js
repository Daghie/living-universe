"use strict";

// The passes that run over a finished population, once every actor exists.
//
// Three of them, in this order, and the order is the whole design:
//
//   1. `applyPopulationSkillTiers` deals every pilot a `skillTier`.
//   2. `applyTierHullLadder` moves each pilot into the hull that tier earned.
//   3. `applyFallbackPilotSkills` widens the pilot's skills to cover both fits.
//
// Each is a question about the *population* rather than about one actor, which
// is why none of them can run inside the minting loop: an actor minted halfway
// through cannot know how many others share its role, and the doctrine its spawn
// group handed it was chosen before anybody knew how good its pilot was. The
// spawn group picks the doctrine and therefore the hull; the tier is dealt
// afterwards; the ladder is what reconciles the two.
//
// EXTRACTED FROM THE RUNTIME ON PURPOSE
//
// `livingUniverseRuntime.js` is the ~8,900-line tick authority, and these three
// passes need none of it. `pilotTierDistribution.js` was pulled out for the same
// reason and its header says it: a test of the distribution should not have to
// load the world to run. So should a test of the ladder. The only thing here
// that the runtime genuinely owns is "which profile row flies this doctrine",
// and that arrives as an injected resolver rather than as a require.

const path = require("path");

const defaultLog = require(path.join(__dirname, "../../../utils/logger"));
const pilotTierDistribution = require(path.join(
  __dirname,
  "../governance/pilotTierDistribution",
));
const skillTierHullLadder = require(path.join(
  __dirname,
  "../governance/skillTierHullLadder",
));
const doctrineFallbacks = require(path.join(
  __dirname,
  "../governance/doctrineFallbacks",
));
const actorLoadout = require(path.join(
  __dirname,
  "../governance/actorLoadout",
));
const roleTaxonomy = require(path.join(__dirname, "../governance/roleTaxonomy"));
const premiumStarters = require(path.join(
  __dirname,
  "../../../_secondary/exoticMaterials/premiumStarters",
));
// `resolveDoctrineEquipmentBand` and a local `toPositiveInt` used to sit here.
// Both were only ever used by the ladder's hand-written field list, and that
// list is `actorLoadout.assignDoctrine` now.

// The four weights, read from the `xeve` domain rather than frozen in code,
// because 20/40/30/10 is the imported authority's balance call and not
// obviously ours. The reader moved to `pilotTierDistribution` when the flight
// families started dealing a fleet a tier off the same numbers; re-exported
// here so the call sites that already name this module keep working.
const { readSkillTierWeights } = pilotTierDistribution;

// `resolveProfileID(doctrineID)` is the one thing the runtime owns: the map from
// a doctrine to the profile row that flies it, built off `npcData`. A test hands
// in a two-line stub and never touches the tick authority.
//
// `log` and `readWeights` default to the real ones, so the runtime's call site
// is `createPopulationPasses({ resolveProfileID: profileIDForDoctrineID })` and
// nothing more.
function createPopulationPasses({
  resolveProfileID,
  log = defaultLog,
  readWeights = readSkillTierWeights,
  // The authored package doctrines premium starters may fly. Injected so a
  // test can hand in a few rows without the 416-fit reference-data build.
  getPackageDoctrines = () => require(path.join(__dirname, "../governance/packageDoctrineCatalog"))
    .getPackageDoctrines(),
} = {}) {
  if (typeof resolveProfileID !== "function") {
    throw new Error("createPopulationPasses needs a resolveProfileID(doctrineID) function.");
  }

  // Spread the population across the skill tiers.
  //
  // Runs over a finished state rather than inside the minting loop, because the
  // tier allocation is per role and faction across every actor at once.
  //
  // Called by `buildPopulationPlan`, including the comparison plan built by
  // `reconcilePopulationPlan`. Any actors already tiered keep their tiers;
  // `assignSkillTiers` fills deficits from untiered actors only. Runtime
  // reconciliation separately keeps saved actors rather than re-dealing them.
  function applyPopulationSkillTiers(state, seed) {
    const actors = Object.values((state && state.actors) || {});
    const lore = state?.loreFleetRevision === 1;
    if (lore) prepareLoreDuties(state);
    // Pilots that already carry a lore tier keep it through the fair-mix deal below.
    // A solo miner's tier is drawn on the solo odds at planning (soloPilots.js) and pinned here, so the
    // fair mix below deals the remaining miners around it instead of overwriting it.
    const heldTier = new Set(lore ? actors.filter(actor => (actor.loreFleetRevision === 1 || actor.soloTierPinned === true) && actor.skillTier).map(actor => actor.actorID) : []);
    const result = pilotTierDistribution.assignSkillTiers({
      members: actors.map((actor) => ({
        id: actor.actorID,
        role: lore && ["police", "miner"].includes(actor.role)
          ? actor.role + ":" + actor.subprofile : actor.role,
        // Minting copies the canonical affiliation from the actor's origin.
        factionID: actor.factionID,
        skillTier: actor.skillTier,
      })),
      weights: readWeights(),
      seed,
    });
    for (const actor of actors) {
      actor.skillTier = result.skillTierByID.get(actor.actorID) || "";
    }
    if (lore) {
      // Owner #308: miners and mining support get the fair per-faction mix too.
      // Legacy worlds keep the inherited tier dealing (OFF bytes unchanged).
      const policy = require("./livingFactionPlacementPolicy"), groups = new Map();
      for (const actor of actors) {
        if (!["miner", "mining_support"].includes(actor.role) || !require("../governance/loreFleetLadder").FACTIONS[actor.factionID]) continue;
        const key = actor.factionID + "|" + actor.role;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(actor);
      }
      for (const group of groups.values()) {
        const dealt = policy.loreRoleTierDeal(group, heldTier);
        for (const actor of group) actor.skillTier = dealt.get(actor.actorID);
      }
    }
    // A shrink can leave a role holding more experienced pilots than the smaller
    // population's share allows. That is the operator's resize rather than a
    // defect, and keeping the pilots is the point -- but it is worth one line
    // saying the mix drifted, because otherwise the only evidence is a census
    // nobody runs.
    if (result.overAllocated.length > 0) {
      log.info(
        "[LivingUniverse] Skill tier mix retained above target in " +
          `${result.overAllocated.length} role/tier cell(s) after reconcile: ` +
          result.overAllocated
            .map((entry) => `${entry.role}/${entry.tier} ${entry.held}>${entry.target}`)
            .join(", "),
      );
    }
    return result;
  }

  // Owner, 28 Oct 2026 (fights-tackle): one pilot per police or pirate wing
  // flies its rung's tackler fit -- the same hull with the disruptor swapped for
  // a Warp Scrambler I and a web where one fits -- and the rest of the wing keep
  // the rung's own fit. The tackler is the pilot whose rung is the smallest
  // hull (owner rule: smallest/fastest), the wing's first such pilot on a tie.
  // Pilots this pass may not move (issued stock, flying a fallback) cannot be it.
  function hullMass(doctrine) {
    const type = require("../../../services/inventory/itemTypeRegistry")
      .resolveItemByTypeID(Number(doctrine && doctrine.shipTypeID) || 0);
    return Number(type && type.mass) || Number.MAX_SAFE_INTEGER;
  }
  let tacklerByFlight = null;
  function tacklerPilotID(state, actor) {
    tacklerByFlight ||= new Map();
    if (tacklerByFlight.has(actor.flightID)) return tacklerByFlight.get(actor.flightID);
    const flight = state.flights && state.flights[actor.flightID];
    let best = null;
    for (const id of flight && Array.isArray(flight.actorIDs) ? flight.actorIDs : []) {
      const pilot = state.actors[id];
      if (!pilot || pilot.primaryDoctrineID || pilot.stockDrawn === true ||
          !skillTierHullLadder.isLadderRole(pilot.role)) continue;
      const rung = skillTierHullLadder.resolveLadderDoctrineForActor(pilot, pilot.skillTier);
      if (!rung || !tacklerVariantFor(rung)) continue;
      const mass = hullMass(rung);
      if (!best || mass < best.mass) best = { id, mass };
    }
    const chosen = best ? best.id : null;
    tacklerByFlight.set(actor.flightID, chosen);
    return chosen;
  }
  let tacklerVariantByRung = null;
  function tacklerVariantFor(doctrine) {
    tacklerVariantByRung ||= new Map(require("../governance/packageDoctrineCatalog")
      .getPackageTacklerVariants().map((entry) => [entry.tacklerOf, entry]));
    return tacklerVariantByRung.get(String(doctrine && doctrine.doctrineID)) || null;
  }

  // Put the pilot in the hull its skill tier has earned.
  //
  // This is where the 2026-09-01 rule becomes a ship. The tier was dealt by the
  // pass above, and the doctrine the spawn group handed this actor was chosen
  // before anybody knew how good its pilot was -- so the hull is corrected here
  // rather than at minting, for the same reason the tier is dealt here: how
  // green a pilot is is a fact about the population, not about the group it came
  // out of.
  //
  // Only the hull and the fit move. The pilot keeps its corporation, its
  // faction, its home station, its route and its flight, because those came from
  // the origin and not from the profile row -- which is what makes re-pointing an
  // actor at another catalog's profile safe. `applyReplacementFallback` has done
  // exactly this since the fallback fits landed; this is the same swap made for a
  // better reason than a loss.
  //
  // Issued hulls cannot change without a new stock reservation. Also skipped
  // for a pilot currently flying its fallback. Its `primaryDoctrineID` is
  // the ladder hull it will be restored to, and re-pointing it now would strand
  // the restore on a doctrine it never had.
  function applyTierHullLadder(state) {
    if (state?.loreFleetRevision === 1) return applyLoreTierHullLadder(state);
    const moved = [];
    tacklerByFlight = null;
    for (const actor of Object.values((state && state.actors) || {})) {
      if (!actor || actor.primaryDoctrineID || actor.stockDrawn === true ||
          state.flights?.[actor.flightID]?.pirateRole === "scout") {
        continue;
      }
      if (actor.role === "miner" || actor.role === "mining_support") {
        // Historical grounded/S1 pilots keep their original manifest until
        // finite custody supplies the tier change. Only a newly minted row has
        // no stock projection yet; a loss or refusal has explicit stockDrawn.
        miningMetadata().configure(actor, { newPilot: actor.stockDrawn === undefined });
      }
      if (actor.role === "manufacturer") {
        const from = actor.doctrineID;
        if (manufacturerFits().configureNew(actor)) moved.push({ actorID: actor.actorID, from, to: actor.doctrineID });
        continue;
      }
      const rung = skillTierHullLadder.resolveLadderDoctrineForActor(actor, actor.skillTier);
      const variant = rung && tacklerPilotID(state, actor) === actor.actorID ? tacklerVariantFor(rung) : null;
      const doctrine = variant && resolveProfileID(variant.doctrineID) ? variant : rung;
      if (!doctrine || String(doctrine.doctrineID) === String(actor.doctrineID)) {
        continue;
      }
      // A doctrine with no profile row cannot be flown, and leaving the pilot in
      // the hull it already has beats pointing it at a profile the spawner will
      // fail to resolve.
      const profileID = resolveProfileID(doctrine.doctrineID);
      if (!profileID) {
        continue;
      }
      moved.push({ actorID: actor.actorID, from: actor.doctrineID, to: doctrine.doctrineID });
      // The nine fields live in `governance/actorLoadout.js` now. They were
      // written out here, and differently at the two sites in
      // `livingUniverseRuntime.js`, which is what let the fallback swap quietly
      // move five of them.
      //
      // `fallbackDoctrineID` is re-read rather than kept, because the old
      // doctrine's fallback is not this one's. The imported Pirate primaries
      // declare one and the authored 240 do not, so this is the line that finally
      // makes a census report a non-zero fallback count.
      actorLoadout.assignDoctrine(actor, doctrine, {
        profileID,
        fallbackDoctrineID: doctrineFallbacks.resolveFallbackDoctrineID(doctrine.doctrineID),
      });
    }
    // Not logged here. This runs on every plan the runtime builds, including the
    // comparison plan a reconcile throws away, so a count from here said "moved"
    // about pilots that were never changed. The runtime reports what it adopts.
    return moved;
  }

  // Plan-scoped duties and tackler selection: one pass/index over actors and
  // one pass over each wing. The immutable cell index never retains this state.
  function prepareLoreDuties(state) {
    const police = new Map();
    const lore = require("../governance/loreFleetLadder");
    for (const actor of Object.values(state.actors || {})) {
      if (!lore.FACTIONS[actor.factionID]) continue;
      if (["salvager", "market_operator"].includes(actor.role)) actor.skillTier = "competent";
      if (actor.role === "miner") actor.subprofile = lore.subprofileFor("miner", actor.loreFleetSubprofile ?? actor.subprofile);
      if (actor.role === "police") {
        if (!police.has(actor.factionID)) police.set(actor.factionID, []);
        police.get(actor.factionID).push(actor);
      }
    }
    const policy = require("./livingFactionPlacementPolicy");
    for (const actors of police.values()) {
      const duties = policy.lorePoliceDuties(actors);
      for (const actor of actors) actor.subprofile = duties.get(actor.actorID);
    }
  }
  function applyLoreTierHullLadder(state) {
    const lore = require("../governance/loreFleetLadder");
    const choices = new Map(), tacklers = new Set(), moved = [];
    for (const actor of Object.values(state.actors || {})) {
      if (!actor || actor.primaryDoctrineID || actor.stockDrawn === true ||
          state.flights?.[actor.flightID]?.pirateRole === "scout") continue;
      const candidate = { ...actor, loreFleetRole: actor.role };
      if (["salvager", "market_operator"].includes(actor.role)) candidate.skillTier = "competent";
      const doctrine = lore.resolveDoctrineForActor(candidate);
      if (doctrine) choices.set(actor.actorID, doctrine);
    }
    for (const flight of Object.values(state.flights || {})) {
      const crew = (flight.actorIDs || []).map(id => state.actors[id]).filter(Boolean);
      if (flight.pirateRole === "scout" || crew.some(actor => actor.loreFleetRole === "tackler" &&
          (actor.stockDrawn === true || actor.primaryDoctrineID))) continue;
      let best = null;
      for (const actor of crew) {
        const doctrine = choices.get(actor.actorID);
        if (!doctrine || !["escort", "combat", "police", "highsec_pirate"].includes(actor.role)) continue;
        const mass = hullMass(doctrine);
        const speed = Number(require("../../../services/fitting/liveFittingState")
          .getTypeAttributeValue(doctrine.shipTypeID, "maxVelocity")) || 0;
        const candidate = { actor, mass, speed };
        if (require("./livingFactionPlacementPolicy").preferLoreTackler(candidate, best)) best = candidate;
      }
      if (best) tacklers.add(best.actor.actorID);
    }
    for (const [actorID, primary] of choices) {
      const actor = state.actors[actorID];
      const dutySubprofile = lore.subprofileFor(actor.role, actor.loreFleetSubprofile ?? actor.subprofile);
      const tackler = tacklers.has(actorID);
      const doctrine = tackler ? lore.resolveDoctrineForActor({ ...actor,
        loreFleetRole: "tackler" }, actor.skillTier) : primary;
      const canonical = doctrine && require("./ambientTrafficNpcCatalog").getLoreProfileID(doctrine.doctrineID);
      const profileID = doctrine && (canonical === doctrine.doctrineID ? canonical : resolveProfileID(doctrine.doctrineID));
      if (!profileID) throw new Error("LORE_PROFILE_MISSING: " + doctrine?.doctrineID);
      const from = actor.doctrineID;
      if (["salvager", "market_operator"].includes(actor.role)) actor.skillTier = "competent";
      actor.loreFleetRevision = 1;
      actor.loreFleetRole = tackler ? "tackler" : actor.role;
      actor.loreFleetSubprofile = dutySubprofile;
      actorLoadout.assignDoctrine(actor, doctrine, { profileID });
      // A police tackler still serves its assigned police duty.
      if (actor.role === "police") actor.subprofile = dutySubprofile;
      actor.fallbackDoctrineID = lore.lowerDoctrineForActor(actor)?.doctrineID || null;
      if (actor.role === "miner") actor.miningProfile = doctrine.miningProfile;
      if (actor.role === "mining_support") actor.miningSupportProfile = doctrine.miningSupportProfile;
      if (["miner", "mining_support"].includes(actor.role)) miningMetadata().configure(actor);
      if (from !== actor.doctrineID) moved.push({ actorID, from, to: actor.doctrineID });
    }
    return moved;
  }

  let mining = null;
  let manufacturer = null;
  function manufacturerFits() {
    return manufacturer ||= require("../../../_secondary/manufacturerTransport/policy").createManufacturerFitPolicy({
      getDoctrine: id => require("../governance/trafficDoctrineCatalog").getTrafficDoctrines()
        .find(doctrine => doctrine.doctrineID === id),
      profileID: resolveProfileID, assignDoctrine: actorLoadout.assignDoctrine,
    });
  }
  function miningMetadata() {
    return mining ||= require("../../../_secondary/multiRoleMiningFits").createMiningFitMetadata({
      getFits: (tier, actor) => actor?.loreFleetRevision === 1
        ? require("../governance/loreFleetLadder").getMiningFits(actor, tier)
        : require("../governance/multiRoleMiningDoctrineCatalog").getMiningFits(tier, actor),
      getSupportFits: (id, actor) => actor?.loreFleetRevision === 1
        ? require("../governance/loreFleetLadder").getMiningSupportFits(actor)
        : require("../governance/multiRoleMiningDoctrineCatalog").getMiningSupportFits(id),
      profileID: resolveProfileID, assignDoctrine: actorLoadout.assignDoctrine,
      mergeSkills: doctrineFallbacks.mergePilotSkillLists,
    });
  }

  // A pilot whose doctrine has a fallback needs the skills for both fits, or it
  // cannot legally undock in the one it falls to. Cheap to skip when nothing
  // declares a fallback, which is the common case today.
  function applyFallbackPilotSkills(state) {
    let widened = 0;
    for (const actor of Object.values((state && state.actors) || {})) {
      if (!actor.fallbackDoctrineID) {
        continue;
      }
      const fallback = actor.loreFleetRevision === 1
        ? require("../governance/loreFleetLadder").lowerDoctrineForActor(actor)
        : doctrineFallbacks.resolveFallbackDoctrine(actor.doctrineID);
      if (!fallback) {
        continue;
      }
      const merged = doctrineFallbacks.mergePilotSkillLists(actor.pilotSkills, fallback.pilotSkills);
      if (merged.length !== (actor.pilotSkills || []).length) {
        widened += 1;
      }
      actor.pilotSkills = merged;
    }
    return widened;
  }

  // New worlds only (#262 X8, owner decision 4 Oct 2026): some elite pilots
  // start in a premium hull, inside each faction's 10% cap. The runtime calls
  // this once, on a population built from an empty store and ledger; a saved
  // world never reaches it, so existing pilots keep their ships.
  //
  // An elite is a pilot of the top skill tier. It is offered the premium hull
  // of an existing authored package doctrine for its own role and heritage, at
  // a tier it has earned (the highest such, its own subprofile first). Only the
  // tier-ladder roles have packages matched that way; other pilots keep theirs.
  function applyPremiumStarters(state, { premiumIDs, factionOf, seed = "" } = {}) {
    if (state?.loreFleetRevision === 1) return { moves: [], factions: [] };
    const actors = Object.values((state && state.actors) || {});
    const top = roleTaxonomy.listSkillTiers().length - 1;
    const options = new Map();
    const optionsFor = (actor) => {
      const role = roleTaxonomy.normalizeRole(actor.role);
      const heritage = skillTierHullLadder.resolveActorHeritage(actor);
      if (!skillTierHullLadder.isLadderRole(role) || !heritage) return null;
      const rank = roleTaxonomy.skillTierRank(actor.skillTier);
      const subprofile = skillTierHullLadder.resolveActorSubprofile(actor);
      const key = `${role}|${heritage}|${rank}|${subprofile}`;
      if (!options.has(key)) {
        const offered = getPackageDoctrines().filter((doctrine) => (
          !skillTierHullLadder.EXCLUDED_PACKAGE_ROLES.has(String(doctrine.packageRole || "").trim()) &&
          roleTaxonomy.normalizeRole(doctrine.role) === role &&
          String(doctrine.heritage || "").trim().toLowerCase() === heritage &&
          roleTaxonomy.skillTierRank(doctrine.skillTier) >= 0 &&
          roleTaxonomy.skillTierRank(doctrine.skillTier) <= rank &&
          premiumIDs.has(Number(doctrine.shipTypeID)) &&
          Boolean(resolveProfileID(doctrine.doctrineID))
        )).sort((left, right) => (
          roleTaxonomy.skillTierRank(right.skillTier) - roleTaxonomy.skillTierRank(left.skillTier) ||
          Number(String(right.subprofile || "").toLowerCase() === subprofile) -
            Number(String(left.subprofile || "").toLowerCase() === subprofile) ||
          String(left.doctrineID).localeCompare(String(right.doctrineID))
        ));
        options.set(key, offered[0] || null);
      }
      return options.get(key);
    };
    const plan = premiumStarters.planPremiumStarters({
      actors,
      premiumIDs,
      factionOf,
      seed,
      isElite: (actor) => roleTaxonomy.skillTierRank(actor.skillTier) === top,
      // The ladder's own exclusions: issued hulls, fallbacks and scouts stay put.
      eligible: (actor) => !actor.primaryDoctrineID && actor.stockDrawn !== true &&
        state.flights?.[actor.flightID]?.pirateRole !== "scout",
      optionsFor,
    });
    for (const move of plan.moves) {
      const actor = state.actors[move.actorID] ||
        actors.find((candidate) => candidate.actorID === move.actorID);
      actorLoadout.assignDoctrine(actor, move.doctrine, {
        profileID: resolveProfileID(move.doctrine.doctrineID),
        fallbackDoctrineID: doctrineFallbacks.resolveFallbackDoctrineID(move.doctrine.doctrineID),
      });
      actor.premiumStarter = true;
    }
    if (plan.moves.length > 0) applyFallbackPilotSkills(state);
    return plan;
  }

  // Owner 31 Oct 2026: every police / escort / combat wing flies exactly one remote-repair hull.
  // The lore matrix hands out its police "escort (logistics)" duty after the wings exist, so some
  // wings already hold one (they get nothing). Every other fighter wing gains one actor, cloned
  // from the wing's ownership, flying the faction's entry (frigate/destroyer wing) or competent
  // (cruiser and larger wing) lore logistics doctrine. Pirate gangs, scouts and salvage wings are
  // not fighter wings here. New-world plans only; one pass over the plan, no per-tick work.
  // Owner question open (31 Oct): do pirate-faction ESCORT wings (escorts of their own haulers/mining) get a logistics hull?
  // Pirate-faction police always do (pick C). One place to flip: 683 pilots with, 535 without.
  const INCLUDE_PIRATE_FACTION_ESCORTS = true;
  const WING_LOGI_FAMILIES = new Set(["police", "defence", "escort", "convoy"]);
  const PIRATE_FACTIONS = new Set([500010, 500011, 500012, 500019, 500020]);
  const WING_LOGI_ROLES = new Set(["police", "escort", "combat"]);
  const WING_LOGI_COPIED = Object.freeze([
    "flightID", "currentAssignment", "roleAssignment", "coverageRoles", "homeStationID", "homeStationName",
    "homeSystemID", "homeSystemName", "homeStationCorporationID", "corporationID", "corporationName",
    "factionID", "factionName", "raceID", "pirateFactionKey", "profession", "currentSystemID", "employerSpecialty",
  ]);
  // How many post-target pilots a lore plan holds beyond its population target: the wing logistics pilots plus the
  // placed pirate scouts. Counted, not estimated: they are the lore logistics-duty pilots in fighter wings and the
  // pilots of scout flights numbered after the plan pilots (1..target); the post-passes are the only things that
  // number a pilot past the target, so no marker field is saved.
  function wingLogisticsAllowance(state, target = state?.populationSize) {
    if (state?.loreFleetRevision !== 1) return 0;
    const limit = wingLogisticsLimit(state, target);
    let count = 0;
    for (const actor of Object.values(state.actors || {})) {
      if ((Number(/(\d+)$/.exec(String(actor.actorID))?.[1]) || 0) <= limit) continue;
      // Placed pirate scouts (scout-gap fix) are the other post-target pilots: one hull per scout flight.
      if (state.flights?.[actor.flightID]?.pirateRole === "scout") { count += 1; continue; }
      if (isWingLogisticsPilot(state, actor, limit)) count += 1;
    }
    return count;
  }
  // The number the post-target pilots were numbered after: the plan size at lore genesis, saved as wingLogisticsBase
  // (#405, CPL 10 Nov 2026). A later resize changes populationSize but not this, so a resize up does not hide the logistics
  // pilots and a resize down does not read ordinary plan escorts numbered past the new size as logistics pilots.
  // Saved worlds from before the field fall back to their own size, then to the caller's target. wingLogisticsTop is the
  // last number applyWingLogistics gave out: a pilot a later reconcile mints (a resize up) is numbered past it and is
  // never a logistics pilot, even when it flies the police "escort" duty.
  function wingLogisticsLimit(state, target) {
    return Number(state?.wingLogisticsBase) || Number(state?.populationSize) || Number(target) || 0;
  }
  function wingLogisticsTop(state) {
    return Number(state?.wingLogisticsTop) || Infinity;
  }
  // One wing-logistics pilot of a lore plan: numbered past the base, the police "escort" subprofile applyWingLogistics
  // gives it, in a WING_LOGI family flight. The allowance above and the reconcile size compare (#405) share this test.
  // The shape alone, without the number range: what restoreWorldRevisions scans for to find a saved world's range.
  function isWingLogisticsShape(state, actor) {
    return Boolean(actor) && actor.loreFleetRevision === 1 && actor.loreFleetSubprofile === "escort" &&
      actor.role === "police" && WING_LOGI_FAMILIES.has(state?.flights?.[actor.flightID]?.family);
  }
  function isWingLogisticsPilot(state, actor, target = state?.populationSize) {
    if (state?.loreFleetRevision !== 1 || !actor) return false;
    // Resize at restart (owner Q3, 19 Nov 2026): a grow gives its new wings a logistics pilot numbered among the other
    // new pilots, past wingLogisticsTop, so those few carry a marker instead of a number range.
    if (actor.wingLogisticsGrown === true) return isWingLogisticsShape(state, actor);
    const number = Number(/(\d+)$/.exec(String(actor.actorID))?.[1]) || 0;
    if (number <= wingLogisticsLimit(state, target) || number > wingLogisticsTop(state)) return false;
    return isWingLogisticsShape(state, actor);
  }
  function applyWingLogistics(state) {
    let next = Object.keys(state.actors || {}).reduce((max, id) => Math.max(max, Number(/(\d+)$/.exec(id)?.[1]) || 0), 0);
    state.wingLogisticsBase = next; // #405: every pilot numbered past this is post-target (see wingLogisticsLimit)
    const added = addWingLogisticsPilots(state, Object.values(state.flights || {}), () => {
      next += 1;
      return `living_actor_${String(next).padStart(4, "0")}`;
    });
    state.wingLogisticsTop = next;
    return added;
  }
  // Resize at restart (owner Q3, 19 Nov 2026): the wings a grow mints get their logistics pilot as at genesis. The base
  // and top of the genesis range stay as saved; the caller hands out the numbers (never a used or retired one) and
  // the pilots carry `wingLogisticsGrown` so the allowance and the reconcile size compare still find them.
  function applyGrownWingLogistics(state, flights, nextActorID) {
    if (state?.loreFleetRevision !== 1) return [];
    const added = addWingLogisticsPilots(state, flights, nextActorID);
    for (const actorID of added) state.actors[actorID].wingLogisticsGrown = true;
    // Genesis widens the skills of every pilot after this pass; here only the new pilots need it.
    applyFallbackPilotSkills({ actors: Object.fromEntries(added.map(actorID => [actorID, state.actors[actorID]])) });
    return added;
  }
  function addWingLogisticsPilots(state, flights, nextActorID) {
    const lore = require("../governance/loreFleetLadder");
    const hullClass = require("./livingHullClass");
    const fitting = require("../../../services/fitting/liveFittingState");
    const assistance = require("../../modules/assistanceModuleRuntime");
    const repairType = new Map();
    const isRepairType = typeID => {
      if (!repairType.has(typeID)) {
        repairType.set(typeID, fitting.getTypeEffectRecords(typeID).some(effect => {
          const family = assistance.resolveAssistanceDefinition(effect)?.family;
          return family === "remoteArmor" || family === "remoteShield";
        }));
      }
      return repairType.get(typeID);
    };
    const repairDoctrine = new Map();
    const hasRepairer = actor => {
      const id = String(actor.doctrineID || "");
      if (!repairDoctrine.has(id)) {
        const doctrine = lore.getDoctrine(id);
        repairDoctrine.set(id, doctrine?.fleetRole === "logi" ||
          (doctrine?.modules || []).some(module => isRepairType(module.typeID)));
      }
      return repairDoctrine.get(id);
    };
    const added = [];
    for (const flight of flights) {
      if (!WING_LOGI_FAMILIES.has(flight.family) || flight.pirateRole === "scout") continue;
      if (!INCLUDE_PIRATE_FACTION_ESCORTS && flight.family === "convoy" && PIRATE_FACTIONS.has(Number(flight.homeFactionID))) continue;
      const crew = (flight.actorIDs || []).map(id => state.actors[id]).filter(Boolean);
      if (!crew.length || crew.some(actor => !WING_LOGI_ROLES.has(actor.role) || actor.loreFleetRevision !== 1)) continue;
      if (crew.some(hasRepairer)) continue;
      const rank = Math.max(...crew.map(actor => hullClass.classOf(actor.shipTypeID)?.rank ?? 0));
      const tier = rank <= 1 ? "entry" : "competent";
      const lead = crew[0];
      const doctrine = lore.resolveDoctrineForActor({ factionID: lead.factionID, role: "police",
        loreFleetRole: "police", loreFleetSubprofile: "escort" }, tier);
      if (!doctrine) throw new Error(`WING_LOGISTICS_DOCTRINE_MISSING: ${lead.factionID}/${tier}`);
      const canonical = require("./ambientTrafficNpcCatalog").getLoreProfileID(doctrine.doctrineID);
      const profileID = canonical === doctrine.doctrineID ? canonical : resolveProfileID(doctrine.doctrineID);
      if (!profileID) throw new Error("LORE_PROFILE_MISSING: " + doctrine.doctrineID);
      const actorID = nextActorID();
      const actor = { actorID };
      for (const field of WING_LOGI_COPIED) if (lead[field] !== undefined) actor[field] = lead[field];
      Object.assign(actor, {
        role: "police", capabilities: lead.capabilities, state: "virtual", liveEntityID: 0,
        tripsCompleted: 0, losses: 0, replacementCount: 0, fallbackTripsRemaining: 0,
        skillTier: tier, loreFleetRevision: 1, loreFleetRole: "police", loreFleetSubprofile: "escort",
      });
      actorLoadout.assignDoctrine(actor, doctrine, { profileID });
      actor.fallbackDoctrineID = lore.lowerDoctrineForActor(actor)?.doctrineID || null;
      state.actors[actorID] = actor;
      flight.actorIDs.push(actorID);
      if (Array.isArray(flight.roleSequence)) flight.roleSequence.push(actor.role);
      added.push(actorID);
    }
    return added;
  }

  // Placed pirate scouts (scout gap fix) are lore pilots: each flies its own faction's entry-tier lore tackler hull
  // (Condor, Slasher, Executioner, Atron: MWD, point, web), so corporation stock gives it a fit and spares like any
  // lore pilot. The regional scout doctrine they were minted with only chose the 1-hull flight shape.
  function applyPlacedScoutDoctrines(state) {
    const lore = require("../governance/loreFleetLadder");
    const catalog = require("./ambientTrafficNpcCatalog");
    const moved = [];
    for (const flight of Object.values((state && state.flights) || {})) {
      if (flight.pirateRole !== "scout") continue;
      for (const actorID of flight.actorIDs || []) {
        const actor = state.actors[actorID];
        if (!actor || actor.loreFleetRevision === 1) continue;
        const doctrine = lore.resolveDoctrineForActor({ factionID: actor.factionID, role: actor.role,
          loreFleetRole: "tackler" }, "entry");
        if (!doctrine) throw new Error(`LORE_SCOUT_DOCTRINE_MISSING: ${actor.factionID}`);
        const canonical = catalog.getLoreProfileID(doctrine.doctrineID);
        const profileID = canonical === doctrine.doctrineID ? canonical : resolveProfileID(doctrine.doctrineID);
        if (!profileID) throw new Error("LORE_PROFILE_MISSING: " + doctrine.doctrineID);
        moved.push({ actorID, from: actor.doctrineID, to: doctrine.doctrineID });
        actor.skillTier = "entry";
        actor.loreFleetRevision = 1;
        actor.loreFleetRole = "tackler";
        actor.loreFleetSubprofile = "one per wing";
        actorLoadout.assignDoctrine(actor, doctrine, { profileID });
        actor.fallbackDoctrineID = lore.lowerDoctrineForActor(actor)?.doctrineID || null;
      }
    }
    return moved;
  }

  return {
    applyFallbackPilotSkills,
    applyPlacedScoutDoctrines,
    applyPopulationSkillTiers,
    applyPremiumStarters,
    applyTierHullLadder,
    applyWingLogistics,
    applyGrownWingLogistics,
    wingLogisticsAllowance,
    isWingLogisticsPilot,
    isWingLogisticsShape,
  };
}

module.exports = {
  createPopulationPasses,
  readSkillTierWeights,
};
