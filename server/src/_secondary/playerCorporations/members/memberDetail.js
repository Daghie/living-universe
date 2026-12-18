"use strict";

// The LU Corp window's member detail, Fits & ships tab (build plan step 12):
// the corp fits a member can fly, read with the GetMemberDetail call. Built
// from the corp's ladders (lib/careers/corpLadders) and the member's own
// trained skills; the fit check is corpLadders' fitOnlines (eve.js's own
// CPU, power grid and calibration sums). No fit maths here.
//
// createMemberDetail({ getMember, ladders, training, typeName, now })
//   getMember(characterID) -> the member record (store) or null
// describe(corporationID, characterID, { all }) ->
//   { fits: [fit], all } | null when the member is not in that corp ({} with fits: false)
//   fit: { rungID, label, step, hull, fit, branch?, other?, state, seconds?, missing: [text], detail?, modules: [text],
//     setsCap? (the rung of the member's saved wallet cap, playerCorpWalletCap) }
//   state: "flying" | "ready" | "training" (seconds left) | "too_heavy" | "not_yet" | "no_fit"
// With pi ({ colonies, pickups, planetName }) a PI pilot (or any member with a colony record) also gets
// pi = { ship, trip, waiting, planets: [planet] } for the Work tab's Planets card (PI phase 7), read from the
// mod's colony records and pickup log:
//   ship: the name of a PI hull in the member's hangar, or null; trip: "on a PI pickup at X" while one flies
//   waiting: how many colonies are due (built ones past their next pickup, unbuilt ones waiting for their first trip),
//     not counting one whose pickup is under way
//   planet: { planetID, name, systemID, kind, product, perWeek, built, nextPickupAt, full, flying, last }
//   nextPickupAt: two days after the last pickup, sooner once storage is full (colonies nextPickupAt)
//   full: the colony's storage is full and it makes nothing until a pickup (lib/pi/colonies stock)
//   last: { at, carried (units), tax (ISK), real } of the most recent finished pickup there, else null
//   real: true for a pickup flown on grid while a player was in the system (phase 6), else false
// A step's own career first (and its second-ship branches), then, with all,
// the other careers' steps (other: true).

const { ownShipsSubOf } = require("../careers/occupations");
const scheduleView = require("./memberScheduleView");
const { savedWalletCap } = require("../playerCorpWalletCap");

const MAX_MISSING = 8;
// Owner 8 Dec: a PI pickup every two days (lib/pi/colonies nextPickupAt); the
// fallback only when the colonies reader is not wired.
const PICKUP_EVERY_MS = 2 * 24 * 60 * 60 * 1000;

function createMemberDetail({ getMember, ladders, training, typeName = () => null, now = Date.now, log = null, pi = null, schedule = null, isShownOnline = null } = {}) {
  if (typeof getMember !== "function" || !ladders || !training) throw new TypeError("createMemberDetail requires getMember, ladders and training");

  // The corp skill plan the member trains along, as training's planFor, or null.
  function planOf(member, corporationID) {
    return typeof ladders.trainingPlan === "function"
      ? (current) => ladders.trainingPlan({ ...member, corporationID }, current) : null;
  }

  function settled(member, corporationID, nowMs) {
    try {
      const ladder = ladders.getLadder(member.careerRole, corporationID);
      return training.settle(member.skills || {}, member.trainedThroughMs, ladder, nowMs, planOf(member, corporationID)).skills;
    } catch (_) {
      return member.skills || {};
    }
  }

  function activeHull(member) {
    const hangar = Array.isArray(member.hangar) ? member.hangar : [];
    return hangar.find((hull) => hull && hull.hullID && hull.hullID === member.activeHullID) || null;
  }

  // The skills a step needs that the member lacks, as "Mining IV".
  function missingOf(skills, rung) {
    const missing = [];
    for (const [typeID, level] of training.expandTargets(rung.requirements || [])) {
      if (training.levelOf(skills, typeID) < level) missing.push(`${training.skillName(typeID) || `skill ${typeID}`} ${"I II III IV V".split(" ")[level - 1] || level}`);
    }
    return missing.sort();
  }

  // The member's skills plus a step's own: what it has once the step is trained.
  function plannedSkills(skills, rung) {
    const out = { ...skills };
    for (const [typeID, points] of Object.entries(training.seedSkills([rung.requirements || []]))) {
      out[typeID] = Math.max(Number(out[typeID]) || 0, Number(points) || 0);
    }
    return out;
  }

  function modulesOf(rung) {
    return (rung.modules || []).map((entry) => {
      const name = typeName(entry.typeID) || `type ${entry.typeID}`;
      return entry.quantity > 1 ? `${entry.quantity}x ${name}` : name;
    });
  }

  function describeRung(member, skills, rung, { firstUnmet, flyingRungID, seconds }) {
    const out = {
      rungID: rung.rungID,
      label: rung.label,
      step: rung.step,
      hull: rung.hullName || null,
      fit: rung.fit ? rung.fit.name : null,
      modules: modulesOf(rung),
      missing: [],
    };
    if (rung.branchID) out.branch = String(rung.branchID);
    if (rung.closed || !rung.fit) {
      out.state = "no_fit";
      if (rung.closed && rung.closed.detail) out.detail = String(rung.closed.detail);
      return out;
    }
    const met = training.requirementsMet(skills, rung.requirements || []);
    if (met && rung.rungID === flyingRungID) {
      out.state = "flying";
      return out;
    }
    if (met) {
      const check = ladders.fitOnlines(member, rung, skills, { explain: true });
      out.state = check && check.ok === false ? "too_heavy" : "ready";
      if (out.state === "too_heavy" && check.detail) out.detail = String(check.detail);
      return out;
    }
    const missing = missingOf(skills, rung);
    out.missing = missing.slice(0, MAX_MISSING);
    if (missing.length > MAX_MISSING) out.more = missing.length - MAX_MISSING;
    // Does the fit online once the step is trained? (the member's skills and the step's)
    const planned = ladders.fitOnlines(member, rung, plannedSkills(skills, rung), { explain: true });
    if (planned && planned.ok === false) {
      out.state = "too_heavy";
      if (planned.detail) out.detail = String(planned.detail);
      return out;
    }
    if (rung === firstUnmet) {
      out.state = "training";
      out.seconds = seconds;
    } else {
      out.state = "not_yet";
    }
    return out;
  }

  // The rung the member's active hull flies: a branch hull's own rung, else
  // the highest met, open step on that hull whose fit onlines (trained for a
  // step it can't online, it stays on the step below, as careerWarnings).
  function flyingOf(member, skills, rungs, hull) {
    if (!hull) return null;
    if (hull.branchID && hull.rungID && rungs.some((rung) => rung.rungID === hull.rungID)) return hull.rungID;
    // a hull fitted for one of a step's several fits (Miner variants).
    if (!hull.branchID && /_f\d+$/.test(String(hull.rungID || "")) && rungs.some((rung) => rung.rungID === hull.rungID && !rung.branchID)) return hull.rungID;
    const flown = rungs.filter((rung) => rung.hullTypeID && Number(rung.hullTypeID) === Number(hull.typeID)
      && String(rung.branchID || "") === String(hull.branchID || "") && !rung.closed && rung.fit
      && training.requirementsMet(skills, rung.requirements || []) && ladders.fitOnlines(member, rung, skills).ok !== false);
    return flown.length ? flown[flown.length - 1].rungID : null;
  }

  // planFor: the member's own plan, null for another career's ladder. Not
  // trains: no step is in training, the unmet ones are not_yet.
  function ladderOf(member, corporationID, careerRole, branchID, skills, { hull = null, planFor = null, trains = true, extra = {} } = {}) {
    const rungs = branchID ? ladders.getBranchLadder(branchID, corporationID) : ladders.getLadder(careerRole, corporationID);
    const firstUnmet = trains ? rungs.find((rung) => !training.requirementsMet(skills, rung.requirements || [])) || null : null;
    const flyingRungID = flyingOf(member, skills, rungs, hull);
    // The time to the first unmet step along the member's plan, as the roster
    // shows it; null when the plan never reaches that step.
    const next = firstUnmet ? training.describe(skills, rungs, planFor).nextRung : null;
    const seconds = next ? next.remainingSeconds : null;
    return rungs.map((rung) => ({ ...describeRung(member, skills, rung, { firstUnmet, flyingRungID, seconds }), ...extra }));
  }

  // The last pickup from the colony record, once its line left the corp's
  // 30-line pickup log: the saved lastPickup, else (a record from before it
  // was kept) lastPickupAt alone, when it moved past the setup, no change put
  // it there, and no trip can have moved it (none in flight, no lost or failed
  // line for the planet in the log). carried and tax are null when not known.
  function lastOnRecord(record, unsure) {
    const saved = record.lastPickup;
    if (saved && Number(saved.at) > 0) {
      return { at: Number(saved.at), carried: Number(saved.carried) || 0, tax: Number(saved.tax) || 0, real: saved.real === true };
    }
    const at = Number(record.lastPickupAt) || 0;
    if (unsure || !record.setupPaid || !(at > (Number(record.setupPaidAt) || 0)) || (record.carry || []).length) return null;
    if (record.lastChange && Number(record.lastChange.at) === at) return null;
    return { at, carried: null, tax: null, real: false };
  }

  function piOf(member, corporationID, skills) {
    if (!pi || !pi.colonies) return null;
    const at = now();
    const records = pi.colonies.list(corporationID, member.characterID);
    const pilot = typeof ladders.isPiPilot === "function" && ladders.isPiPilot({ ...member, corporationID }, skills);
    if (!records.length && !pilot) return null;
    const lastBy = new Map();
    const logged = new Set();
    for (const line of (pi.pickups ? pi.pickups.recent(corporationID, member.characterID) : [])) {
      if (!line.setup) logged.add(line.planetID);
      if (line.stage === "done" && !line.setup && !lastBy.has(line.planetID)) lastBy.set(line.planetID, line);
    }
    const flying = Boolean(pi.pickups && typeof pi.pickups.isBusy === "function" && pi.pickups.isBusy(corporationID, member.characterID));
    const planets = records.map((record) => {
      const since = Number(record.lastPickupAt || record.setupPaidAt || 0);
      const retry = Number(record.pickupRetryAt) || 0;
      const next = typeof pi.colonies.nextPickupAt === "function" ? pi.colonies.nextPickupAt(record) : since + PICKUP_EVERY_MS;
      const nextPickupAt = record.setupPaid && since > 0 && next ? Math.max(next, retry) : (retry || null);
      const full = Boolean(record.setupPaid && typeof pi.colonies.stock === "function" && pi.colonies.stock(record, at).full);
      const tripOn = Boolean(flying && typeof pi.pickups.isPlanetFlying === "function" && pi.pickups.isPlanetFlying(corporationID, member.characterID, record.planetID));
      const line = lastBy.get(record.planetID);
      return {
        planetID: record.planetID,
        name: (pi.planetName && pi.planetName(record.planetID)) || `planet ${record.planetID}`,
        systemID: record.solarSystemID,
        kind: record.kind,
        product: record.product,
        perWeek: Math.round((Number(record.perHour) || 0) * 168),
        built: record.setupPaid === true,
        nextPickupAt,
        full,
        flying: tripOn,
        last: line ? {
          at: line.atMs,
          carried: (line.goods || []).reduce((sum, good) => sum + (Number(good.quantity) || 0), 0),
          tax: line.tax ? (Number(line.tax.import) || 0) + (Number(line.tax.export) || 0) : 0,
          real: line.real === true,
        } : lastOnRecord(record, flying || logged.has(record.planetID)),
      };
    });
    const types = typeof ladders.piHullTypeIDs === "function" ? ladders.piHullTypeIDs(corporationID) : new Set();
    const hull = (Array.isArray(member.hangar) ? member.hangar : []).find((entry) => entry && types.has(Number(entry.typeID)));
    return {
      ship: hull ? typeName(hull.typeID) || `type ${hull.typeID}` : null,
      trip: pi.pickups ? pi.pickups.describeMember(corporationID, member.characterID) : null,
      waiting: planets.filter((planet) => !planet.flying && (!planet.built || (planet.nextPickupAt || 0) <= at)).length,
      planets,
    };
  }

  // fits: false skips the fits (a history page read only checks the member is in the corp).
  function describe(corporationID, characterID, { all = false, fits: wantFits = true } = {}) {
    const member = getMember(Math.trunc(Number(characterID) || 0));
    if (!member || Number(member.corporationID) !== Number(corporationID)) return null;
    const skills = settled(member, corporationID, now());
    let piView = null;
    try {
      piView = piOf(member, corporationID, skills);
    } catch (error) {
      if (log) log.warn(`[memberDetail] pi: ${error.message}`);
    }
    const extra = piView ? { pi: piView } : {};
    // Online hours (member schedules S-6): left out when schedules are off.
    const atMs = now();
    const hours = scheduleView.detailEntry(schedule, member.characterID, atMs,
      typeof isShownOnline === "function" ? isShownOnline(member.characterID, atMs) !== false : true);
    if (hours) extra.schedule = hours;
    if (!wantFits) return extra;
    const hull = activeHull(member);
    const planFor = planOf(member, corporationID);
    // A sub that owns its ships (Hauler) never flies or trains toward the main
    // ladder (careerWarnings skips its ship checks): no flying or training there.
    const ownShips = Boolean(ownShipsSubOf(member.careerRole, member.subOccupation));
    const fits = ladderOf(member, corporationID, member.careerRole, null, skills, ownShips ? { trains: false } : { hull, planFor });
    const branches = typeof ladders.branchesFor === "function" ? ladders.branchesFor(member, skills) : [];
    for (const branchID of branches) fits.push(...ladderOf(member, corporationID, null, branchID, skills, { hull, planFor }));
    if (all) {
      for (const career of ladders.listCareers()) {
        if (career === member.careerRole) continue;
        try {
          fits.push(...ladderOf(member, corporationID, career, null, skills, { extra: { other: true } }));
        } catch (error) {
          if (log) log.warn(`[memberDetail] ${career} ladder: ${error.message}`);
        }
      }
    }
    // The rung that sets the member's wallet cap, as saved on its row.
    const cap = savedWalletCap(member);
    const marked = cap ? fits.map((fit) => (fit.rungID === cap.rungKey ? { ...fit, setsCap: true } : fit)) : fits;
    return { fits: marked, all: Boolean(all), ...extra };
  }

  // The Ladders page's PI row (owner playtest 15 Dec, item 3): the corp's PI
  // pickups in one read, from the same per-member view the Planets card shows
  // (no new saves). characterIDs = the PI pilots; owners of a colony record
  // are added. -> { planets: [{ pilot, name, built, nextPickupAt, full, flying, last }], trips: [text], notes: [text] }
  function piSummary(corporationID, characterIDs = []) {
    const out = { planets: [], trips: [], notes: [] };
    if (!pi || !pi.colonies) return out;
    const ids = new Set((characterIDs || []).map((id) => Math.trunc(Number(id) || 0)).filter((id) => id > 0));
    for (const record of pi.colonies.list(corporationID)) ids.add(record.characterID);
    for (const characterID of ids) {
      const member = getMember(characterID);
      if (!member || Number(member.corporationID) !== Number(corporationID)) continue;
      let view = null;
      try {
        view = piOf(member, corporationID, settled(member, corporationID, now()));
      } catch (error) {
        if (log) log.warn(`[memberDetail] pi row: ${error.message}`);
      }
      if (!view) continue;
      const pilotName = String((member.pilot && member.pilot.characterName) || member.name || characterID);
      if (view.trip) out.trips.push(`${pilotName}: ${view.trip}`);
      for (const planet of view.planets) out.planets.push({ pilot: pilotName, ...planet });
    }
    if (pi.pickups && typeof pi.pickups.describe === "function") {
      try {
        out.notes = (pi.pickups.describe(corporationID).info || []).slice(0, 3);
      } catch (_) { /* the notes are a courtesy */ }
    }
    return out;
  }

  return Object.freeze({ describe, piSummary });
}

let active = null;
function setActiveMemberDetail(value) { active = value || null; }
function getActiveMemberDetail() { return active; }

module.exports = { createMemberDetail, getActiveMemberDetail, setActiveMemberDetail };
