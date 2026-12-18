"use strict";

// Synthetic NPC members of player corporations. A member is a row in the member
// table and a pilot in the shared pilot directory under its own source; the
// corporation read projection shows it in the stock Members list, and the chat
// runtime puts it in corp chat. Nothing here runs per tick: skills train
// lazily (playerCorpTraining.js) and are settled when a member changes.

// the hauler career is merged into the industrialist's
// (MERGED_CAREERS); a stored "hauler" reads as "industrialist".
const CAREER_ROLES = Object.freeze([
  "miner",
  "combat",
  "logistics",
  "explorer",
  "industrialist",
]);
const MEMBER_TIERS = Object.freeze(["rookie", "veteran"]);
// The rungs a new member's skills already meet: a rookie flies the first hull
// of its ladder, a veteran the second.
const TIER_SEEDED_RUNGS = Object.freeze({ rookie: 1, veteran: 2 });
const MERGED_CAREERS = Object.freeze({ hauler: "industrialist" });
const CAREER_TITLES = Object.freeze({
  miner: "Miner",
  combat: "Combat Pilot",
  logistics: "Logistics Pilot",
  explorer: "Explorer",
  industrialist: "Industrialist",
});
const MEMBER_STATE_ACTIVE = "active";
const MEMBER_STATE_DEPARTED = "departed";

const {
  MEMBER_STATE_DOCKED,
  createMemberShips,
} = require("./playerCorpMemberShips");
const { debtView } = require("./playerCorpPurchases");
const { atWalletCap, savedWalletCap } = require("./playerCorpWalletCap");
const { getActiveMemberDetail } = require("./members/memberDetail");
// sub occupations (lib/careers/occupations): each industrial
// pilot is given one of Hauler, Trader, Scientist (subOccupation on the row).
const { SUB_OCCUPATIONS, pickSubOccupation } = require("./careers/occupations");
const { rungsUpToStep } = require("./careers/corpLadders");
const scheduleView = require("./members/memberScheduleView");
const { pace: sharedPace } = require("./pace");

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A stored member of a merged career that is now a sub of the career it
// merged into (an old "hauler") keeps that work as its sub, rather than being
// handed Trader or Scientist by head count (#485 review H2).
function withMergedSub(row) {
  const merged = MERGED_CAREERS[row.careerRole];
  const sub = merged && !row.subOccupation ? SUB_OCCUPATIONS[row.careerRole] : null;
  return sub && sub.pickOne && sub.of === merged ? { ...row, subOccupation: row.careerRole } : row;
}

function normalizeCareerRole(value) {
  const typed = String(value || "").trim().toLowerCase();
  const role = MERGED_CAREERS[typed] || typed;
  return CAREER_ROLES.includes(role) ? role : null;
}

function normalizeTier(value) {
  const tier = String(value || "").trim().toLowerCase();
  if (!tier) return MEMBER_TIERS[0];
  return MEMBER_TIERS.includes(tier) ? tier : null;
}

function buildActorID(actorNumber) {
  return `player_corp_member_actor_${actorNumber}`;
}

function createPlayerCorpMemberService(deps = {}) {
  const {
    store,
    pilotDirectory,
    chatRuntime,
    getCorporationRecord,
    getStationByID,
    notifyMemberChanged,
    sourceID,
    ladders,
    training,
    wallets,
  } = deps;
  const log = deps.log || null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  // Yields the thread when the slice ran long (pace.js); tests inject one.
  const pace = typeof deps.pace === "function" ? deps.pace : sharedPace;
  for (const [name, value] of Object.entries({
    store,
    pilotDirectory,
    chatRuntime,
    getCorporationRecord,
    ladders,
    training,
    wallets,
  })) {
    if (!value) throw new TypeError(`createPlayerCorpMemberService requires ${name}`);
  }
  if (!sourceID) throw new TypeError("createPlayerCorpMemberService requires sourceID");
  // The station guest list the member presence also feeds, next to Local (the
  // same synthetic seams LU pilots use). Optional: an interim core without it,
  // and tests that only read corp chat, still build.
  const guests = deps.guests && typeof deps.guests === "object" ? deps.guests : null;
  // Runs a synchronous sweep with shared stock reads (default: just runs it).
  const stockPass = typeof deps.stockPass === "function" ? deps.stockPass : (fn) => fn();
  const home = deps.home || createOfficelessHome(getCorporationRecord, getStationByID);
  // Operation centers (step 4a, lib/centers/basePlacement): where miners and
  // combat pilots live. Without it everyone lives at the HQ.
  const placement = deps.placement || null;
  // Item 87 (F7a presence order: op > relocation/pod > flight > home): the
  // member's corp mover (createCorpFlights). A docked flight puts the member
  // at the flight's station; a flying one puts it in space at the flight's
  // system. Optional; without it presence is the home/op/relocation one.
  const flightOf = typeof deps.flightOf === "function" ? deps.flightOf : null;
  // Runs fn once the current call has finished (a member row is not changed
  // under the code that is still saving it).
  const defer = typeof deps.defer === "function" ? deps.defer : (fn) => {
    const handle = setTimeout(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpMemberService", fn), 0);
    if (handle && typeof handle.unref === "function") handle.unref();
  };
  // Listeners the background simulation and treasury hang off: a member
  // joined, lost its ship, or left. A failing listener never undoes the change.
  function notifyListener(name, ...args) {
    const listener = deps[name];
    if (typeof listener !== "function") return;
    try {
      listener(...args);
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] ${name} listener failed: ${error.message}`);
    }
  }

  // The presence the directory just produced goes to Local and the station
  // guest list too, so a corp member is a capsuleer there and not only in
  // corp chat. The first (full) publish replaces this source's list; a change
  // publishes only the records it touched, as the LU pilot sync does.
  function publishSyntheticPresence(pilots, options = {}) {
    const list = Array.isArray(pilots) ? pilots : [];
    if (list.length === 0) return;
    const full = options.full === true;
    try {
      if (full && typeof chatRuntime.syncSyntheticLocalMembers === "function") {
        chatRuntime.syncSyntheticLocalMembers(list, { sourceID });
      } else if (typeof chatRuntime.upsertSyntheticLocalMembers === "function") {
        chatRuntime.upsertSyntheticLocalMembers(list, { sourceID });
      }
      if (guests) {
        if (full && typeof guests.syncSyntheticStationGuests === "function") {
          guests.syncSyntheticStationGuests(list, { sourceID });
        } else if (typeof guests.upsertSyntheticStationGuests === "function") {
          guests.upsertSyntheticStationGuests(list, { sourceID });
        }
      }
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] presence publish failed: ${error.message}`);
    }
  }
  const ships = createMemberShips({
    store,
    ladders,
    training,
    wallets,
    home,
    baseOf: placement ? (member) => placement.baseOf(member) : undefined,
    hubOf: deps.hubOf,
    typeName: deps.typeName,
    // ship orders: the planner's verdict on a member's order, and
    // raw eve.js's take-and-fit (lib/ships/kitTaker).
    orderStatus: deps.shipOrderStatus,
    takeKit: deps.takeKit,
    rearmStatus: deps.rearmStatus,
    rearmIssuedHull: deps.rearmIssuedHull,
    returnShip: deps.returnShip,
    returnDismissalItem: deps.returnDismissalItem,
    dismissalOffice: deps.dismissalOffice,
    // Corp economy step 3a: members buy their kits (playerCorpPurchases, or () -> it).
    purchases: deps.purchases,
    hullBusy: deps.hullBusy,
    ledger: deps.ledger, // the member ledger (a pickup trip holds its member)
    canTakeKits: deps.canTakeKits,
    kitAvailable: deps.kitAvailable, // true/false from the kit taker, null before it exists
    // (P2-3): the work queue (or () -> it): kits are taken and
    // pickup trips started only through it while there is one; so are
    // relocations (P2-4): followHome then only retargets members travelling.
    queue: deps.queue,
    // (P2-4): a station's name for the relocate order's words.
    stationName: (stationID) => {
      const station = typeof getStationByID === "function" ? getStationByID(stationID) : null;
      return (station && (station.stationName || station.itemName)) || null;
    },
    projectSkills: (member, nowMs) => projectMember(member, nowMs).skills,
    publish: (member) => publishMember(member),
    // the money-flow switch does not stop ship orders (a member
    // that cannot pay for its kit takes it on loan).
    onDocked: (characterID) => {
      reviewShip(characterID);
    },
    DeadlineQueue: deps.DeadlineQueue || require("../../modApi").deadlineQueue.DeadlineQueue,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    now,
    log,
  });

  function resolveHome(corporation) {
    const resolved = home.resolve(corporation);
    return {
      stationID: resolved ? resolved.stationID : 0,
      solarSystemID: resolved ? resolved.solarSystemID : 0,
    };
  }

  // Where the member is based: its own home station once it has one, which
  // trails the corp HQ while it relocates.
  function memberBase(member, corporation) {
    const stationID = toPositiveInt(member.homeStationID, 0);
    if (stationID) return { stationID, solarSystemID: toPositiveInt(member.homeSystemID, 0) };
    return resolveHome(corporation);
  }

  // the member's training queue from its corp's skill plans,
  // or null (train toward the next rung's skills).
  function planFor(member) {
    return typeof ladders.trainingPlan === "function"
      ? (skills) => ladders.trainingPlan(member, skills)
      : null;
  }

  // The member with its training settled to nowMs, without writing it.
  function projectMember(member, nowMs) {
    const settled = training.settle(
      member.skills || {},
      member.trainedThroughMs,
      ladders.getLadder(member.careerRole, member.corporationID),
      nowMs,
      planFor(member),
    );
    return { ...member, skills: settled.skills, trainedThroughMs: settled.trainedThroughMs };
  }

  // Where an op holds the member (playerCorpOps presenceOf), or null.
  function opPresence(characterID) {
    return typeof deps.opPresence === "function" ? deps.opPresence(characterID) : null;
  }

  function buildActor(member, corporation, nowMs = now()) {
    const base = memberBase(member, corporation);
    const projected = projectMember(member, nowMs);
    // A member waiting docked at home for its op's orders is still docked.
    const presence = opPresence(member.characterID);
    const onOp = presence && presence.state !== "docked" ? presence : null;
    const travelling = ships.stateOf(member) !== MEMBER_STATE_DOCKED;
    // Item 87: the flight's state comes after an op or a relocation/pod and
    // before "docked at home". A flight that is docked berths the member at
    // its station; one in flight puts it in space at its system.
    const flight = !onOp && !travelling && flightOf ? flightOf(member.characterID) : null;
    const flying = Boolean(flight && flight.phase && String(flight.phase) !== "docked");
    const flightStationID = flight && !flying ? toPositiveInt(flight.stationID, 0) : 0;
    const hull = ships.activeHull(member);
    return {
      actorID: buildActorID(member.actorNumber),
      role: member.careerRole,
      capabilities: [member.careerRole],
      corporationID: member.corporationID,
      allianceID: toPositiveInt(corporation && corporation.allianceID, 0),
      homeStationID: base.stationID,
      // The berth of a docked flight (the design's flight/berth stationID);
      // resolvePresence prefers it over the home station.
      ...(flightStationID ? { flightStationID } : {}),
      currentSystemID: onOp
        ? toPositiveInt(onOp.solarSystemID, 0) || base.solarSystemID
        : travelling
          ? toPositiveInt(member.movement.fromSystemID, 0) || base.solarSystemID
          : flying
            ? toPositiveInt(flight.currentSystemID, 0) || base.solarSystemID
            : base.solarSystemID,
      memberState: onOp ? "on_op" : travelling ? ships.stateOf(member) : flying ? "in_space" : MEMBER_STATE_DOCKED,
      shipTypeID: hull ? hull.typeID : null,
      currentAssignment: "idle",
      // fittedShipProfile.resolveActorSkillMap reads this, so a member's hull
      // performs on its trained skills whether materialized or not.
      pilotSkills: training.toPilotSkills(projected.skills),
      pilot: member.pilot && typeof member.pilot === "object"
        ? cloneValue(member.pilot)
        : { title: CAREER_TITLES[member.careerRole] || "Corporation Member" },
    };
  }

  // A member at home is docked there; one on an op or relocating is in space.
  // Both are in its Local, as an LU pilot is (the 28 Oct 2026 rule), and a
  // docked one is also on its station's guest list. A member whose schedule
  // has it offline (and that is not busy past its session end,
  // lib/members/memberPresence) is in neither Local nor corp chat and shows
  // offline in the Members list.
  function resolvePresence(actor) {
    const stationID = toPositiveInt(actor && actor.flightStationID, 0) || toPositiveInt(actor && actor.homeStationID, 0);
    const solarSystemID = toPositiveInt(actor && actor.currentSystemID, 0);
    const docked = !actor || !actor.memberState || actor.memberState === MEMBER_STATE_DOCKED;
    const online = typeof deps.presenceVisible !== "function" ||
      deps.presenceVisible(toPositiveInt(actor && actor.pilot && actor.pilot.characterID, 0), now()) !== false;
    return {
      solarSystemID,
      stationID: docked ? stationID || null : null,
      localVisible: online && solarSystemID > 0,
      corporationChatVisible: online,
      state: !online ? "offline" : docked ? "docked_online" : "in_space",
      assignment: "idle",
    };
  }

  // Republishes a member's directory record after its base, state or ship
  // changed, so the Members list, corp chat and Local follow.
  // The active hull type each member was last published with, so a change
  // (a new ship taken, an upgrade, a loss) places the corp again.
  const publishedHullTypes = new Map();
  const pendingPlacement = new Set();

  // The member's active hull type, remembered; returns the one seen before.
  function rememberHullType(member) {
    const hull = ships.activeHull(member);
    const typeID = hull ? toPositiveInt(hull.typeID, 0) : 0;
    const seen = publishedHullTypes.get(member.characterID);
    publishedHullTypes.set(member.characterID, typeID);
    return { seen, typeID };
  }

  function notePlacementChange(member) {
    if (!placement) return;
    const { seen, typeID } = rememberHullType(member);
    if (seen === undefined || seen === typeID) return;
    const corporationID = toPositiveInt(member.corporationID, 0);
    if (!corporationID || pendingPlacement.has(corporationID)) return;
    pendingPlacement.add(corporationID);
    defer(() => {
      pendingPlacement.delete(corporationID);
      relocateCorp(corporationID);
    });
  }

  function publishMember(member) {
    if (!member || member.state !== MEMBER_STATE_ACTIVE) return;
    const corporation = getCorporationRecord(toPositiveInt(member.corporationID, 0));
    if (!corporation) return;
    notePlacementChange(member);
    try {
      const synced = pilotDirectory.syncActorChanges(
        [buildActor(member, corporation)],
        { sourceID, resolvePresence },
      );
      if (synced && Array.isArray(synced.pilots) && synced.pilots.length > 0) {
        chatRuntime.upsertSyntheticCorporationMembers(synced.pilots, { sourceID });
        publishSyntheticPresence(synced.pilots);
      }
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] publish failed char=${member.characterID}: ${error.message}`);
    }
  }

  // one batched republish for a set of members whose presence
  // changed (a logon, a logoff, a hold ended past the session end): one
  // directory pass and one chat upsert however many members there are.
  function publishPresence(characterIDs) {
    const actors = [];
    const nowMs = now();
    const corporations = new Map();
    for (const value of Array.isArray(characterIDs) ? characterIDs : []) {
      const member = store.getMember(toPositiveInt(value, 0));
      if (!member || member.state !== MEMBER_STATE_ACTIVE) continue;
      const corporationID = toPositiveInt(member.corporationID, 0);
      if (!corporations.has(corporationID)) corporations.set(corporationID, getCorporationRecord(corporationID));
      const corporation = corporations.get(corporationID);
      if (corporation) actors.push(buildActor(member, corporation, nowMs));
    }
    if (actors.length === 0) return { published: 0 };
    try {
      const synced = pilotDirectory.syncActorChanges(actors, { sourceID, resolvePresence });
      if (synced && Array.isArray(synced.pilots) && synced.pilots.length > 0) {
        chatRuntime.upsertSyntheticCorporationMembers(synced.pilots, { sourceID });
        publishSyntheticPresence(synced.pilots);
      }
      return { published: actors.length, changed: synced && synced.pilots ? synced.pilots.length : 0 };
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] presence publish failed: ${error.message}`);
      return { published: 0 };
    }
  }

  // The directory fills in a full identity on first sync. Saving it on the row
  // keeps the name and portrait fixed across restarts and pool changes.
  function persistIdentity(member, actor, stored) {
    if (
      stored === member &&
      JSON.stringify(member.pilot || null) === JSON.stringify(actor.pilot || null)
    ) {
      return { success: true };
    }
    return store.saveMember({
      ...member,
      pilot: cloneValue(actor.pilot),
      updatedAtMs: now(),
    });
  }

  // The boot pass's save of one member. A row that changed in the store since
  // the pass read it (written during a yield) keeps that write: only the
  // published identity is added to it, and the pass's own changes (training,
  // sub, merged career, an HQ move followed) are worked out again when the
  // member is next settled or the HQ listener runs.
  function persistBooted(member, actor, stored, readRow) {
    const fresh = store.getMember(toPositiveInt(member.characterID, 0));
    if (!fresh) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_READ_UNAVAILABLE" };
    if (JSON.stringify(fresh) === JSON.stringify(readRow)) return persistIdentity(member, actor, stored);
    if (fresh.state !== MEMBER_STATE_ACTIVE) return { success: true };
    if (JSON.stringify(fresh.pilot || null) === JSON.stringify(actor.pilot || null)) return { success: true };
    return store.saveMember({ ...fresh, pilot: cloneValue(actor.pilot), updatedAtMs: now() });
  }

  function emitMemberChange(corporationID, characterID, joined) {
    if (typeof notifyMemberChanged !== "function") return;
    const snapshot = { characterID, corporationID };
    try {
      notifyMemberChanged(
        corporationID,
        characterID,
        joined ? null : snapshot,
        { nextSnapshot: joined ? snapshot : null, refreshSession: false },
      );
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] member change notify failed char=${characterID}: ${error.message}`);
    }
  }

  function listMembers(corporationID) {
    return store.listMembers({ corporationID })
      .filter((member) => member.state === MEMBER_STATE_ACTIVE);
  }

  function getActiveMember(corporationID, characterID) {
    const member = store.getMember(toPositiveInt(characterID, 0));
    if (
      !member ||
      member.state !== MEMBER_STATE_ACTIVE ||
      toPositiveInt(member.corporationID, 0) !== toPositiveInt(corporationID, 0)
    ) {
      return null;
    }
    return member;
  }

  // A row from before skills existed is seeded for its tier and starts
  // training now. persistIdentity's write saves it with the identity.
  function withTraining(member, nowMs) {
    if (member.skills && Number.isFinite(Number(member.trainedThroughMs))) return member;
    return {
      ...member,
      skills: member.skills || seedSkills(member.careerRole, member.tier, member.corporationID),
      trainedThroughMs: nowMs,
    };
  }

  // { subKey: n } over a corp's active members, leaving one out.
  function subCounts(corporationID, exceptCharacterID = 0) {
    const counts = {};
    for (const member of listMembers(corporationID)) {
      if (toPositiveInt(member.characterID, 0) === toPositiveInt(exceptCharacterID, 0)) continue;
      if (member.subOccupation) counts[member.subOccupation] = (counts[member.subOccupation] || 0) + 1;
    }
    return counts;
  }

  // The member with the sub its career gives it: kept while valid, else the
  // one fewest of the corp's pilots have; none for a career without subs.
  function withSubOccupation(member, counts) {
    const sub = pickSubOccupation(member.careerRole, member.subOccupation || null, counts);
    if (sub === (member.subOccupation || null)) return member;
    const next = { ...member };
    if (sub) next.subOccupation = sub;
    else delete next.subOccupation;
    return next;
  }

  // The boot pass: every active member is published, saved and reviews its
  // ships. Resolves { success, data }. It yields the thread between members
  // (pace.js): building a member's actor and reviewing its ships cost a few
  // milliseconds each, and a large corp held the server for a second. The
  // kick hook and the HQ listener keep what arrives meanwhile until the pass
  // is over (wiring startMemberService), but after a yield a member's row and
  // its corp record are read again.
  async function start() {
    // The rows as the store has them; withMergedSub is applied to each as it
    // is used, so the row a save compares against is the stored one.
    const allMembers = store.listMembers();
    const listedRows = allMembers.filter((member) => member.state === MEMBER_STATE_ACTIVE);
    const members = listedRows.map(withMergedSub);
    // subs already given, per corp, before new ones are picked.
    const subsByCorp = new Map();
    for (const row of members) {
      const corpKey = toPositiveInt(row.corporationID, 0);
      if (!subsByCorp.has(corpKey)) subsByCorp.set(corpKey, {});
      const career = MERGED_CAREERS[row.careerRole] || row.careerRole;
      const sub = SUB_OCCUPATIONS[row.subOccupation];
      if (sub && sub.pickOne && sub.of === career) {
        const counts = subsByCorp.get(corpKey);
        counts[row.subOccupation] = (counts[row.subOccupation] || 0) + 1;
      }
    }
    const corporations = new Map();
    const actors = [];
    const publishedMembers = [];
    const storedMembers = [];
    // Each published member's row as the store had it when it was read.
    const readRows = [];
    const reviews = [];
    const nowMs = now();
    // Once the thread was given back, every row and corp is read again: the
    // list above is from before the first yield.
    let anyYield = false;
    for (let at = 0; at < members.length; at += 1) {
      if (await pace()) {
        anyYield = true;
        corporations.clear();
      }
      const raw = anyYield ? store.getMember(members[at].characterID) : listedRows[at];
      if (!raw || raw.state !== MEMBER_STATE_ACTIVE) continue;
      const row = anyYield ? withMergedSub(raw) : members[at];
      // a member of a merged career moves to the career it
      // merged into; persistIdentity saves the change.
      const merged = MERGED_CAREERS[row.careerRole];
      const careerMember = merged
        ? { ...row, careerRole: merged, pilot: row.pilot && typeof row.pilot === "object"
          ? { ...row.pilot, title: CAREER_TITLES[merged] } : row.pilot }
        : row;
      // a pilot without its sub is given one now.
      const corpCounts = subsByCorp.get(toPositiveInt(careerMember.corporationID, 0)) || {};
      const member = withSubOccupation(careerMember, corpCounts);
      if (member !== careerMember && member.subOccupation) {
        corpCounts[member.subOccupation] = (corpCounts[member.subOccupation] || 0) + 1;
      }
      const corporationID = toPositiveInt(member.corporationID, 0);
      if (!corporations.has(corporationID)) {
        corporations.set(corporationID, getCorporationRecord(corporationID));
      }
      const corporation = corporations.get(corporationID);
      if (!corporation || corporation.isNPC) continue;
      // An HQ that moved while the server was down sets members relocating.
      const current = ships.followHome(withTraining(member, nowMs), corporation, nowMs);
      actors.push(buildActor(current, corporation, nowMs));
      publishedMembers.push(current);
      storedMembers.push(row);
      readRows.push(raw);
      reviews.push(current.characterID);
      // The hull it is published with now, so its first ship change after a
      // restart (a loss, an upgrade) places the corp again.
      if (placement) rememberHullType(current);
    }
    const synced = pilotDirectory.syncActors(actors, { sourceID, resolvePresence });
    let identityWriteFailures = 0;
    for (let index = 0; index < actors.length; index += 1) {
      await pace();
      const saved = persistBooted(publishedMembers[index], actors[index], storedMembers[index], readRows[index]);
      if (!saved || saved.success !== true) identityWriteFailures += 1;
    }
    // Arrivals are tracked only once every row is saved: an arrival timer
    // armed earlier could land a member during a yield above, and the save
    // would then put the row back as it was before the arrival.
    for (const { characterID } of publishedMembers) {
      const current = store.getMember(characterID);
      if (current && (current.state === MEMBER_STATE_ACTIVE || current.pendingDismissalReturns)) ships.track(current);
    }
    for (const row of allMembers) {
      if (row.state !== MEMBER_STATE_DEPARTED || !row.pendingDismissalReturns) continue;
      const current = store.getMember(row.characterID);
      if (current?.state === MEMBER_STATE_DEPARTED && current.pendingDismissalReturns) ships.track(current);
    }
    chatRuntime.syncSyntheticCorporationMembers(synced.pilots, { sourceID });
    // The same records are the corp's Local and station guest presence: the
    // boot pass publishes the whole source once, and later changes only
    // the records they touch.
    publishSyntheticPresence(synced.pilots, { full: true });
    // Arrivals that fell due while the server was down land now; then every
    // member looks at its ships (dynamicCorp: places its ship order, refunds a
    // market purchase left half done).
    const landed = ships.processDue(nowMs);
    for (const characterID of reviews) {
      await pace();
      reviewShip(characterID);
    }
    return {
      success: true,
      data: {
        landedCount: landed.length,
        reviewedShips: reviews.length,
        publishedCount: actors.length,
        skippedCount: members.length - actors.length,
        identityWriteFailures,
        laddersAvailable: ladders.isAvailable(),
      },
    };
  }

  function seedSkills(careerRole, tier, corporationID) {
    // the first steps, every fit of each (Miner variants).
    const rungs = rungsUpToStep(ladders.getLadder(careerRole, corporationID), TIER_SEEDED_RUNGS[tier] || 1);
    return training.seedSkills(rungs.map((rung) => rung.requirements));
  }

  // An applicant's identity: its actor number and the name and portrait it
  // keeps if it joins. Nothing is published; a rejected applicant's number
  // stays retired like a kicked member's.
  function prepareRecruit(request = {}) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const careerRole = normalizeCareerRole(request.careerRole);
    const tier = normalizeTier(request.tier);
    if (!careerRole) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_ROLE_INVALID" };
    if (!tier) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_TIER_INVALID" };
    if (typeof pilotDirectory.prepareActorIdentities !== "function") {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_IDENTITY_FAILED" };
    }
    const allocated = store.allocateActorNumber();
    if (!allocated || allocated.success !== true) return allocated;
    const actorNumber = allocated.data.actorNumber;
    const actor = {
      actorID: buildActorID(actorNumber),
      role: careerRole,
      corporationID,
      pilot: { title: CAREER_TITLES[careerRole] },
    };
    pilotDirectory.prepareActorIdentities([actor]);
    const characterID = toPositiveInt(actor.pilot && actor.pilot.characterID, 0);
    if (!characterID) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_IDENTITY_FAILED" };
    return {
      success: true,
      data: {
        actorNumber,
        characterID,
        pilot: cloneValue(actor.pilot),
        skillPoints: Math.floor(training.totalPoints(seedSkills(careerRole, tier, corporationID))),
      },
    };
  }

  // request: { corporationID, careerRole, tier }, plus for an accepted
  // applicant its prepared { actorNumber, pilot } and any starting hulls.
  function addMember(request = {}) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const careerRole = normalizeCareerRole(request.careerRole);
    const tier = normalizeTier(request.tier);
    if (!careerRole) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_ROLE_INVALID" };
    if (!tier) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_TIER_INVALID" };
    const corporation = corporationID ? getCorporationRecord(corporationID) : null;
    if (!corporation || corporation.isNPC) {
      return { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
    }
    const prepared = request.pilot && typeof request.pilot === "object" && toPositiveInt(request.actorNumber, 0)
      ? { actorNumber: toPositiveInt(request.actorNumber, 0), pilot: cloneValue(request.pilot) }
      : null;
    if (prepared) {
      const existing = store.getMember(toPositiveInt(prepared.pilot.characterID, 0));
      if (existing) {
        return { success: false, errorMsg: "PLAYER_CORP_MEMBER_EXISTS", data: { member: cloneValue(existing) } };
      }
    }
    const allocated = prepared
      ? { success: true, data: { actorNumber: prepared.actorNumber } }
      : store.allocateActorNumber();
    if (!allocated || allocated.success !== true) return allocated;
    const nowMs = now();
    const base = resolveHome(corporation);
    const draft = withSubOccupation({
      homeStationID: base.stationID || null,
      homeSystemID: base.solarSystemID || null,
      hangar: [],
      activeHullID: null,
      nextHullSerial: 1,
      actorNumber: allocated.data.actorNumber,
      corporationID,
      careerRole,
      tier,
      state: MEMBER_STATE_ACTIVE,
      joinedAtMs: nowMs,
      updatedAtMs: nowMs,
      skills: seedSkills(careerRole, tier, corporationID),
      trainedThroughMs: nowMs,
      pilot: prepared
        ? { ...prepared.pilot, corporationID, title: CAREER_TITLES[careerRole] }
        : null,
    }, subCounts(corporationID));
    const actor = buildActor(draft, corporation, nowMs);
    pilotDirectory.syncActorChanges([actor], { sourceID, resolvePresence });
    const characterID = toPositiveInt(actor.pilot && actor.pilot.characterID, 0);
    const record = characterID ? pilotDirectory.getPilotRecord(characterID) : null;
    if (!record) {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_IDENTITY_FAILED" };
    }
    const member = ships.withStartingHulls(
      { ...draft, characterID, pilot: cloneValue(actor.pilot) },
      request.hulls,
      nowMs,
    );
    const saved = store.saveMember(member);
    if (!saved || saved.success !== true) {
      pilotDirectory.removePilots([characterID], { sourceID });
      return saved || { success: false, errorMsg: "PLAYER_CORP_MEMBER_WRITE_FAILED" };
    }
    chatRuntime.upsertSyntheticCorporationMembers([record], { sourceID });
    publishSyntheticPresence([record]);
    if (member.activeHullID) publishMember(member);
    emitMemberChange(corporationID, characterID, true);
    notifyListener("onMemberJoined", cloneValue(member));
    if (placement) relocateCorp(corporationID);
    return { success: true, data: { member: cloneValue(member), pilot: record } };
  }

  // Writes a member's training through nowMs. Settling is exact at any
  // cadence, so callers settle when something about the member changes.
  function settleMember(characterID, nowMs = now()) {
    const member = store.getMember(toPositiveInt(characterID, 0));
    if (!member || member.state !== MEMBER_STATE_ACTIVE) {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" };
    }
    const projected = projectMember(member, nowMs);
    const saved = store.saveMember({ ...projected, updatedAtMs: nowMs });
    if (!saved || saved.success !== true) {
      return saved || { success: false, errorMsg: "PLAYER_CORP_MEMBER_WRITE_FAILED" };
    }
    return { success: true, data: { member: projected } };
  }

  // Explicit owner Apply only: one inventory, no actor/ship/wallet publication.
  // Native training owns config publication; this owner stages, fences and can
  // restore its own rows before that publication is accepted.
  function prepareTrainingSpeedChange({ atMs, oldMultiplier, newMultiplier }) {
    const rows = [];
    let attempted = 0;
    for (const member of store.listMembers()) {
      if (member.state !== MEMBER_STATE_ACTIVE || !member.skills ||
          !Number.isFinite(Number(member.trainedThroughMs)) || member.trainedThroughMs >= atMs) continue;
      const ladder = ladders.getLadder(member.careerRole, member.corporationID);
      const steps = training.stepsFor(member.skills, ladder, planFor(member));
      if (!steps.length) continue;
      const settled = projectMember(member, atMs);
      let creditMs = 0;
      if (training.stepsFor(settled.skills, ladder, planFor(member)).length > 0) {
        // Members' default attributes give every trainable skill the same
        // rate. Recover credit in SP relative to the original anchor: adding
        // a duration to an absolute JS timestamp can round a fraction upward.
        const rate = steps[0].spPerMinute;
        const earned = (atMs - member.trainedThroughMs) * rate / 60000;
        const spent = training.totalPoints(settled.skills) - training.totalPoints(member.skills);
        const nextRate = rate * newMultiplier / oldMultiplier / 60000;
        // Round credit down to milliseconds: never add SP, lose <0.5 SP at
        // the panel's maximum1000x; ordinary integer-second presets are exact.
        creditMs = Math.floor(Math.max(0, earned - spent) / nextRate);
      }
      rows.push({ original: member, next: { ...settled,
        trainedThroughMs: atMs - creditMs, updatedAtMs: atMs } });
    }
    function requireSaved(result) {
      if (!result || result.success !== true) throw new Error(
        "Hired member training: " + (result && result.errorMsg || "owner write refused"),
      );
    }
    return {
      commit() {
        for (const row of rows) {
          attempted++; // A failed write may already have mutated its row.
          requireSaved(store.saveMember(row.next));
        }
        if (attempted) requireSaved(store.flushTrainingRows("corp.members.trainingCutover"));
        return { success: true };
      },
      rollback() {
        const errors = [];
        for (let index = 0; index < attempted; index++) {
          try { requireSaved(store.saveMember(rows[index].original)); }
          catch (error) { errors.push(error); }
        }
        if (attempted) {
          try { requireSaved(store.flushTrainingRows("corp.members.trainingCutover")); }
          catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join("; "));
        return { success: true };
      },
      release() { rows.length = 0; },
    };
  }

  // The player changes a member's career. Training up to now counts toward the
  // old ladder; from now on the plan follows the new one. Only the CEO may.
  function setCareerRole(request = {}) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const characterID = toPositiveInt(request.characterID, 0);
    const careerRole = normalizeCareerRole(request.careerRole);
    if (!careerRole) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_ROLE_INVALID" };
    const corporation = corporationID ? getCorporationRecord(corporationID) : null;
    if (!corporation || corporation.isNPC) return { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
    if (toPositiveInt(corporation.ceoID, 0) !== toPositiveInt(request.requestedByCharacterID, 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_CEO_REQUIRED" };
    }
    const member = getActiveMember(corporationID, characterID);
    if (!member) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" };
    if (member.careerRole === careerRole) {
      return { success: true, data: { member: cloneValue(member), changed: false } };
    }
    const nowMs = now();
    const projected = projectMember(member, nowMs);
    const next = withSubOccupation({
      ...projected,
      careerRole,
      careerRoleChangedAtMs: nowMs,
      updatedAtMs: nowMs,
      pilot: projected.pilot && typeof projected.pilot === "object"
        ? { ...projected.pilot, title: CAREER_TITLES[careerRole] }
        : projected.pilot,
    }, subCounts(corporationID, characterID));
    const saved = store.saveMember(next);
    if (!saved || saved.success !== true) {
      return saved || { success: false, errorMsg: "PLAYER_CORP_MEMBER_WRITE_FAILED" };
    }
    // The directory record carries the title the Members list shows.
    const synced = pilotDirectory.syncActorChanges(
      [buildActor(next, corporation, nowMs)],
      { sourceID, resolvePresence },
    );
    if (synced && Array.isArray(synced.pilots) && synced.pilots.length > 0) {
      chatRuntime.upsertSyntheticCorporationMembers(synced.pilots, { sourceID });
      publishSyntheticPresence(synced.pilots);
    }
    // The new career's wallet cap (its ladder sets it), once this call is done.
    if (typeof ships.refreshWalletCap === "function") defer(() => ships.refreshWalletCap(characterID));
    return { success: true, data: { member: cloneValue(next), changed: true } };
  }

  // Display only: presenceShown reads without recording what the directory shows (presenceVisible records it).
  function shownOnline(characterID, atMs) {
    const read = typeof deps.presenceShown === "function" ? deps.presenceShown : deps.presenceVisible;
    return typeof read !== "function" || read(toPositiveInt(characterID, 0), atMs) !== false;
  }

  // The PI row's colony and pickup read (memberDetail.piSummary); null when the
  // member detail is not wired (a bare service).
  function piSummaryOf(corporationID, characterIDs) {
    const detail = getActiveMemberDetail();
    if (!detail || typeof detail.piSummary !== "function") return null;
    try {
      return detail.piSummary(corporationID, characterIDs);
    } catch (_) {
      return null;
    }
  }

  function describeMember(member, nowMs) {
    const projected = projectMember(member, nowMs);
    const ladder = ladders.getLadder(member.careerRole, member.corporationID);
    const skills = training.describe(projected.skills, ladder, planFor(member));
    // The PI step (above 0 for a PI pilot) from the trained skills; the
    // Ladders page names the PI pilots and their step (owner 8 Dec).
    const piStep = typeof ladders.piStep === "function"
      ? toPositiveInt(ladders.piStep({ ...member, corporationID: member.corporationID }, projected.skills), 0) : 0;
    // how the next step is reached (a new hull, a refit or only
    // a move up on the ship it has); ships and ladders meet here.
    if (skills.nextRung) {
      const target = ladder.find((rung) => rung.rungID === skills.nextRung.rungID);
      skills.nextRung.way = target ? ships.wayTo(member, target) : null;
    }
    const walletBalance = wallets.getBalance(member.characterID);
    // The member wallet cap as saved on the row (playerCorpWalletCap): no view
    // works one out, and the balance read above is the one compared.
    const walletCap = savedWalletCap(member);
    return {
      characterID: member.characterID,
      name: String(member.pilot && member.pilot.characterName || member.characterID),
      ...(piStep > 0 ? { piStep } : {}),
      careerRole: member.careerRole,
      careerTitle: CAREER_TITLES[member.careerRole] || member.careerRole,
      // the pilot's sub (Hauler, Trader, Scientist), or null.
      subOccupation: member.subOccupation || null,
      subTitle: member.subOccupation && SUB_OCCUPATIONS[member.subOccupation]
        ? SUB_OCCUPATIONS[member.subOccupation].title : null,
      tier: member.tier,
      walletBalance,
      walletCap,
      atWalletCap: atWalletCap(walletBalance, walletCap),
      // Corp economy step 3a: what it owes the corp for its kits.
      debt: typeof wallets.debtOf === "function" ? debtView(wallets.debtOf(member.characterID), member.corporationID) : null,
      joinedAtMs: member.joinedAtMs || null,
      skills,
      // what the CEO must fix for this member (missing fit,
      // missing plan, a fit skill no plan lists).
      warnings: typeof ladders.careerWarnings === "function" ? ladders.careerWarnings(member, projected.skills) : [],
      ...ships.describe(member, nowMs),
      op: opPresence(member.characterID),
      // Where the member lives and why (operation centers, step 4a).
      base: placement ? baseDetail(member) : null,
      // The background simulation's last and next window, when it runs.
      idle: typeof deps.describeIdle === "function" ? deps.describeIdle(member.characterID, nowMs) : null,
      // Online hours (member schedules S-6): null when schedules are off.
      schedule: scheduleView.listEntry(deps.schedule, member.characterID, nowMs,
        deps.schedule ? shownOnline(member.characterID, nowMs) : true),
    };
  }

  // The base and why; a member on its way to fetch a ship says so (step 6).
  function baseDetail(member) {
    const detail = placement.detailOf(member);
    const pick = ships.pickupOf(member);
    if (!pick) return detail;
    return { ...detail, reason: `Fetching its ship from ${pick.hubName || "the hub"}`, fetching: true };
  }

  function describeHome(corporation) {
    const resolved = home.resolve(corporation);
    if (!resolved) return null;
    return {
      stationID: resolved.stationID,
      solarSystemID: resolved.solarSystemID,
      stationName: resolved.stationName,
      hasOffice: Boolean(resolved.office),
    };
  }

  // The Roster tab: every active member of the requester's corporation.
  function describeCorporation(request = {}) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const corporation = corporationID ? getCorporationRecord(corporationID) : null;
    if (!corporation || corporation.isNPC) return { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
    const nowMs = now();
    const members = listMembers(corporationID).map((member) => describeMember(member, nowMs));
    return {
      success: true,
      data: {
        corporationID,
        name: String(corporation.corporationName || corporationID),
        ticker: String(corporation.tickerName || ""),
        isCEO: toPositiveInt(corporation.ceoID, 0) === toPositiveInt(request.characterID, 0),
        // The stock corp tax rate, set in the native corp window.
        taxRate: Math.max(0, Math.min(1, Number(corporation.taxRate) || 0)),
        home: describeHome(corporation),
        // The hulls in the home office's divisions that can be issued.
        corpHangar: home.listHangarHulls(corporationID),
        laddersAvailable: ladders.isAvailable(),
        careers: typeof ladders.describeCareers === "function"
          ? ladders.describeCareers(corporationID)
          : CAREER_ROLES.map((role) => ({
            role,
            title: CAREER_TITLES[role],
            rungs: ladders.getLadder(role, corporationID).map((rung) => rung.label),
          })),
        // the Ladders page (setup warnings, All plans, Help words, PI pilots).
        ladderSetup: typeof ladders.describeLadderSetup === "function"
          ? ladders.describeLadderSetup(corporationID, {
            piPilots: members.filter((member) => member.piStep > 0).map((member) => ({ name: member.name, step: member.piStep })),
            piSummary: piSummaryOf(corporationID, members.filter((member) => member.piStep > 0).map((member) => member.characterID)),
            now: nowMs,
          })
          : null,
        members,
      },
    };
  }

  // The actor a materialized member flies with, skills settled to now.
  function getMemberActor(characterID) {
    const member = store.getMember(toPositiveInt(characterID, 0));
    if (!member || member.state !== MEMBER_STATE_ACTIVE) return null;
    return buildActor(member, getCorporationRecord(toPositiveInt(member.corporationID, 0)));
  }

  // The kick path from the native Members list. The row is kept, marked
  // departed, so the pilot's history survives; its character ID is not reused.
  function removeMember(corporationID, characterID) {
    const numericCorporationID = toPositiveInt(corporationID, 0);
    const numericCharacterID = toPositiveInt(characterID, 0);
    const member = getActiveMember(numericCorporationID, numericCharacterID);
    if (!member) {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" };
    }
    const nowMs = now();
    // Accepted fleet ownership includes docked, rallying and returning pilots.
    // Refuse before membership or inventory changes; the same owner releases it.
    const operation = opPresence(numericCharacterID);
    if (operation) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_ON_OPERATION",
      data: { opID: operation.opID, state: operation.state } };
    const nativeHulls = (member.hangar || []).filter(hull =>
      ["issued", "corp"].includes(hull.source) && hull.itemID);
    let hulls, departed;
    if (nativeHulls.length > 0) {
      if (typeof deps.prepareDismissalReturns !== "function" || typeof deps.returnDismissalItem !== "function" ||
          store.supportsDismissalReturns?.() !== true) {
        return { success: false, errorMsg: "PLAYER_CORP_RETURN_OWNER_UNAVAILABLE" };
      }
      const key = "pcdismiss:" + numericCorporationID + ":" + numericCharacterID + ":" + nowMs;
      const prepared = deps.prepareDismissalReturns(member, key);
      if (prepared?.success !== true) return prepared || { success: false, errorMsg: "PLAYER_CORP_RETURN_MANIFEST_UNAVAILABLE" };
      if (prepared.data?.schema !== 1 || !Array.isArray(prepared.data.entries) || !prepared.data.entries.length) {
        return { success: false, errorMsg: "PLAYER_CORP_RETURN_MANIFEST_INVALID" };
      }
      hulls = { returned: [], failed: [], returning: prepared.data.hulls };
      // Keep every original hull reference until its exact native items are ACKed.
      departed = { ...projectMember(member, nowMs), state: MEMBER_STATE_DEPARTED,
        departedAtMs: nowMs, updatedAtMs: nowMs, pendingDismissalReturns: prepared.data };
    } else {
      // Old factories without native-gear ports can still dismiss ordinary pilots.
      hulls = ships.returnAllIssuedHulls(member);
      departed = { ...projectMember(hulls.member, nowMs), state: MEMBER_STATE_DEPARTED,
        departedAtMs: nowMs, updatedAtMs: nowMs };
    }
    const saved = store.saveMember(departed);
    if (!saved?.success) return saved || { success: false, errorMsg: "PLAYER_CORP_MEMBER_WRITE_FAILED" };
    ships.track(departed);
    // Chat leaves first: XMPP reads the directory record to serialize them.
    chatRuntime.removeSyntheticPilotMembers([numericCharacterID], { sourceID });
    // A docked member is also a station guest: the record with no station
    // takes it out of the guest index (a leave notice to whoever is docked).
    if (guests && typeof guests.upsertSyntheticStationGuests === "function") {
      try {
        guests.upsertSyntheticStationGuests([{ characterID: numericCharacterID, stationID: 0 }], { sourceID });
      } catch (error) {
        if (log) log.warn(`[PlayerCorpMembers] guest leave failed char=${numericCharacterID}: ${error.message}`);
      }
    }
    pilotDirectory.removePilots([numericCharacterID], { sourceID });
    emitMemberChange(numericCorporationID, numericCharacterID, false);
    notifyListener("onMemberDeparted", cloneValue(departed));
    publishedHullTypes.delete(numericCharacterID);
    if (placement) relocateCorp(numericCorporationID);
    return {
      success: true,
      data: {
        characterID: numericCharacterID,
        returnedHulls: hulls.returned,
        returningShips: hulls.returning.map((hull) => hull.itemID),
        keptHulls: hulls.failed,
      },
    };
  }

  // The member looks at its ships (dynamicCorp ship orders): places,
  // replaces or drops its order and takes the kit once the corp has it.
  // Settlement windows call this; so does a member docking at home.
  function reviewShip(characterID) {
    // Each review places the member's corp again, at most once a minute.
    if (placement) {
      try {
        const member = store.getMember(toPositiveInt(characterID, 0));
        const corporationID = member ? toPositiveInt(member.corporationID, 0) : 0;
        if (corporationID && placement.refreshIfStale(corporationID)) relocateCorp(corporationID, { refresh: false });
      } catch (error) {
        if (log) log.warn(`[PlayerCorpMembers] placement before review failed char=${characterID}: ${error.message}`);
      }
    }
    return ships.reviewShip(characterID).catch((error) => {
      if (log) log.warn(`[PlayerCorpMembers] ship review failed char=${characterID}: ${error.message}`);
      return { success: false, errorMsg: "PLAYER_CORP_SHIP_REVIEW_FAILED" };
    });
  }

  // A member's active ship is destroyed; its pod flies home.
  function recordLoss(request = {}) {
    const member = store.getMember(toPositiveInt(request.characterID, 0));
    if (!member || member.state !== MEMBER_STATE_ACTIVE) {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" };
    }
    if (request.corporationID && toPositiveInt(member.corporationID, 0) !== toPositiveInt(request.corporationID, 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" };
    }
    const lost = ships.recordLoss(member, { solarSystemID: request.solarSystemID, key: request.key,
      hullItemID: request.hullItemID, issuedLoss: request.issuedLoss });
    if (lost?.success && !lost.replayed) notifyListener("onMemberLost", cloneValue(lost.data.member), cloneValue(lost.data.hull));
    return lost;
  }

  // Places the corp's pilots again (unless options.refresh is false) and sets
  // every member whose base changed off for it. dynamicCorp (P2-4): with a work
  // queue it only retargets members already travelling (a relocation, a pod);
  // a docked member waits for its relocate order. The HQ moving, the CEO changing
  // centers or floors, a pilot's ship changing and members joining or leaving
  // all come here.
  function relocateCorp(corporationID, options = {}) {
    const id = toPositiveInt(corporationID, 0);
    const corporation = id ? getCorporationRecord(id) : null;
    if (!corporation || corporation.isNPC) return { success: true, data: { moving: 0 } };
    if (placement && options.refresh !== false) {
      try {
        placement.refresh(id);
      } catch (error) {
        if (log) log.warn(`[PlayerCorpMembers] placement failed corp=${id}: ${error.message}`);
      }
    }
    const nowMs = now();
    let moving = 0;
    stockPass(() => {
      for (const member of listMembers(id)) {
        const next = ships.followHome(member, corporation, nowMs);
        if (next === member) continue;
        const saved = store.saveMember(next);
        if (!saved || saved.success !== true) {
          if (log) log.warn(`[PlayerCorpMembers] relocation not saved char=${member.characterID}`);
          continue;
        }
        ships.track(next);
        publishMember(next);
        moving += 1;
      }
    });
    return { success: true, data: { moving } };
  }

  // The HQ moved: every member sets off for its base.
  function onHeadquartersMoved(event = {}) {
    return relocateCorp(event.corporationID);
  }

  function getHome(corporationID) {
    const corporation = getCorporationRecord(toPositiveInt(corporationID, 0));
    return corporation && !corporation.isNPC ? describeHome(corporation) : null;
  }

  function isMember(corporationID, characterID) {
    return Boolean(getActiveMember(corporationID, characterID));
  }

  return Object.freeze({
    addMember,
    describeCorporation,
    getHome,
    getMemberActor,
    isMember,
    listMembers,
    onHeadquartersMoved,
    postToWallet: wallets.post,
    prepareRecruit,
    prepareTrainingSpeedChange,
    processArrivals: ships.processDue,
    // Republishes a member whose presence changed outside this service (an op).
    publishPresence,
    publishMember: (characterID) => publishMember(store.getMember(toPositiveInt(characterID, 0))),
    relocateCorp,
    recordLoss,
    // a Hauler that flew a center delivery now lives at its destination, with its ships.
    relocateMember: (characterID, stationID, solarSystemID, options) => ships.relocate(characterID, stationID, solarSystemID, options),
    removeMember,
    reviewShip,
    // The member wallet cap: walletCap works one out (heavy, unsaved); walletCapOf is the saved figure or null.
    walletCap: (member, corporationID, nowMs) => ships.walletCap(member, corporationID, nowMs),
    walletCapOf: (characterID) => savedWalletCap(store.getMember(toPositiveInt(characterID, 0))),
    // whether a member's hangar holds a hull it can fly (the planner's grounded flag).
    hasFlyableHull: (member) => ships.hasFlyableHull(member),
    // moves a member's active ship (couriers board the ship that carries the package).
    setActiveHull: (characterID, hullID, expectedHullID) => ships.setActiveHull(characterID, hullID, expectedHullID),
    setCareerRole,
    settleMember,
    start,
    // (P2-3): ship kits on the work queue (registerKitWork).
    kitOrders: (corporationID) => ships.kitOrders(corporationID),
    kitFit: (corporationID, order, member) => ships.kitFit(corporationID, order, member),
    kitHold: (corporationID, order, member, data) => ships.kitHold(corporationID, order, member, data),
    kitStart: (corporationID, order, member, data) => ships.kitStart(corporationID, order, member, data),
    kitFinished: (corporationID, order) => ships.kitFinished(corporationID, order),
    // (P2-4): relocations on the work queue (registerRelocationWork).
    relocationOrders: (corporationID) => ships.relocationOrders(corporationID),
    relocationFit: (corporationID, order, member) => ships.relocationFit(corporationID, order, member),
    relocationHold: (corporationID, order, member, data) => ships.relocationHold(corporationID, order, member, data),
    relocationStart: (corporationID, order, member, data) => ships.relocationStart(corporationID, order, member, data),
    relocationFinished: (corporationID, order) => ships.relocationFinished(corporationID, order),
    // a work trip's way out or home (lib/members/workTrips), or a plain move.
    startMove: (characterID, target, options) => ships.startMove(characterID, target, options),
    stop: ships.stop,
  });
}

// Home without office data: the HQ station, never an office, so nothing that
// needs the corp hangar runs. The server passes the real one (playerCorpHome).
function createOfficelessHome(getCorporationRecord, getStationByID) {
  function resolve(corporationOrID) {
    const corporation = typeof corporationOrID === "object" && corporationOrID
      ? corporationOrID
      : getCorporationRecord(toPositiveInt(corporationOrID, 0));
    const stationID = toPositiveInt(corporation && corporation.stationID, 0);
    const station = stationID && typeof getStationByID === "function" ? getStationByID(stationID) : null;
    if (!station) return null;
    return {
      corporationID: toPositiveInt(corporation.corporationID, 0),
      stationID,
      solarSystemID: toPositiveInt(station.solarSystemID, 0),
      stationName: String(station.stationName || stationID),
      office: null,
    };
  }
  const refuse = () => ({ success: false, errorMsg: "PLAYER_CORP_OFFICE_REQUIRED" });
  return Object.freeze({
    resolve,
    officeFor: () => null,
    dropToHangar: refuse,
    releaseReceipt: () => {},
    listHangarHulls: () => [],
    takeHull: refuse,
    returnHull: refuse,
    moveIssuedHull: refuse,
    destroyIssuedHull: refuse,
  });
}

module.exports = {
  CAREER_ROLES,
  CAREER_TITLES,
  MEMBER_STATE_ACTIVE,
  MEMBER_STATE_DEPARTED,
  MEMBER_TIERS,
  TIER_SEEDED_RUNGS,
  createPlayerCorpMemberService,
  withMergedSub,
};
