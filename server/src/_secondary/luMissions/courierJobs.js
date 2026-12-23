"use strict";

// Courier jobs (12 Dec 2026): courier missions that are more than "haul box, hand in box".
//
//   hot   Hot Cargo   two pirate frigates wait at the destination for your cargo (courierEncounters.js);
//   rush  Rush Order  no combat, a short bonus window and a double bonus;
//   tail  The Tail    a frigate shadows you; sit still too long and it calls a friend (courierEncounters.js);
//   long  Long Haul   15-25 jumps with no null-sec on the way, paid by the jump (courierRoutes.js); a bulky load
//                     of at least LONG_CARGO_M3[0] m3, so it cannot be run in a shuttle;
//   null  Blockade Run into null-sec, paid well by the jump: agent level 3 and 4 to a
//                     null-sec NPC station hub, level 5 to a pirate headquarters. The level 4 and 5 cargo does
//                     not fit a shuttle.
//
// They are stock courier missions (cargo in the agent's hangar at accept, hand-in at a drop-off the stock
// runtime picks, or the one courierRoutes picks for the last two), so the offer, journal, bookmarks and hand-in are all stock. The cargo of every job fits a
// T1 frigate (at most CARGO_VOLUME_M3), so a pilot can always fly something that leaves quickly.
// Offered by Distribution agents in high and low sec, before freight and station couriers, for
// luMissionsCourierJobsSharePercent of their offers (0 = off). Content IDs 910130001-3, and for the distance
// jobs one ID per jump count (910130010-436): mission text is fixed per ID, and the offer has to say how far.

const picker = require("./picker");
const { buildCourierShell, fillCourierShell, freelanceTitle, authoredBonus, ISK_TYPE_ID } = require("./shells");
const { courierJobContentID } = require("./contentIds");
const { LEVEL_CAPS } = require("./stationCourier");
const { LONG_MIN_JUMPS, LONG_MAX_JUMPS, NULL_MAX_JUMPS, HQ_MAX_JUMPS } = require("./courierRoutes");

const KIND = "courierJob";
const CARGO_VOLUME_M3 = 100;
// Long Haul: 300-400 m3 of tourists, so it takes a real hauler. They are worth next to nothing
// and nobody buys them, so accepting and selling them beats nothing.
const LONG_CARGO_M3 = Object.freeze([300, 400]);
// Rush Order: minutes for the bonus, by agent level (stock courier windows are 60-150).
const RUSH_BONUS_MINUTES = Object.freeze({ 1: 20, 2: 25, 3: 30, 4: 40, 5: 50 });

// index is part of the content ID and never changes. iskPercent / bonusPercent are of the stock courier pay.
const JOBS = Object.freeze([
  Object.freeze({ index: 1, key: "hot", title: "Hot Cargo", typeID: 3812, refPriceISK: 300,
    iskPercent: 200, bonusPercent: 200,
    lines: {
      "messages.mission.offered.agentsays":
        "These data sheets were not ours until yesterday, and the people we took them from want them back. " +
        "Expect two frigates waiting for you in the destination system.<br><br>You do not have to fight. They are " +
        "slow to open fire and they cannot hold you: warp to the station and dock.",
      "messages.mission.briefing":
        "Carry the data sheets to the destination station. Two pirate frigates will wait for you in that system. " +
        "They carry no warp scramblers, so you can always warp away. Fly a fast ship.",
      "messages.mission.accepted.agentsays": "They are in your hangar. Do not stop to chat when you get there.",
      "messages.root.missioninprogress.agentsays": "The data sheets have not arrived. Get them to the destination.",
      "messages.mission.completed.agentsays": "You made it. I did not think you would. Here is your danger money.",
      "messages.mission.declined.agentsays": "Wise, perhaps.",
      "messages.mission.quitted.agentsays": "Then bring them back before someone takes them from you.",
    } }),
  Object.freeze({ index: 2, key: "rush", title: "Rush Order", typeID: 43, refPriceISK: 1000,
    iskPercent: 100, bonusPercent: 200,
    lines: {
      "messages.mission.offered.agentsays":
        "A clinic has an outbreak and about an hour of medicine left. Get these antibiotics there fast and the " +
        "bonus is double.<br><br>Nobody is after this one. It is you against the clock.",
      "messages.mission.briefing":
        "Carry the antibiotics to the destination station. The bonus is double, but its time limit is short: " +
        "check the timer in your mission journal and fly straight there.",
      "messages.mission.accepted.agentsays": "The antibiotics are in your hangar. The clock is running.",
      "messages.root.missioninprogress.agentsays": "The clinic is still waiting. Hurry.",
      "messages.mission.completed.agentsays": "Delivered. The clinic sends its thanks.",
      "messages.mission.declined.agentsays": "I need someone now, then.",
      "messages.mission.quitted.agentsays": "Then return the medicine so someone else can take it.",
    } }),
  Object.freeze({ index: 3, key: "tail", title: "The Tail", typeID: 3814, refPriceISK: 100,
    iskPercent: 150, bonusPercent: 150,
    lines: {
      "messages.mission.offered.agentsays":
        "Someone has been watching our couriers. Take these reports to the destination and do not give your " +
        "shadow a reason to move in.<br><br>Keep flying. If you sit in space, it will call for help.",
      "messages.mission.briefing":
        "Carry the reports to the destination station. A pirate frigate will follow you. Do not stay on one spot " +
        "in space for long: warp on or dock, and it never fires. It carries no warp scrambler.",
      "messages.mission.accepted.agentsays": "The reports are in your hangar. Watch your overview.",
      "messages.root.missioninprogress.agentsays": "The reports have not arrived. Keep moving.",
      "messages.mission.completed.agentsays": "All there, and you in one piece. Good work.",
      "messages.mission.declined.agentsays": "Then I will find a quieter pilot.",
      "messages.mission.quitted.agentsays": "Then bring the reports back.",
    } }),
]);

// ISK per jump by agent level (before the server-wide payout multiplier); the bonus is half as much again.
const LONG_ISK_PER_JUMP = Object.freeze({ 1: 20_000, 2: 35_000, 3: 60_000, 4: 110_000, 5: 200_000 });
// No run is paid beyond NULL_PAID_JUMPS, so the most a run pays with its bonus is about 3M / 8M / 20M at levels
// 3 / 4 / 5 (13 Dec 2026).
const NULL_ISK_PER_JUMP = Object.freeze({ 3: 67_000, 4: 178_000, 5: 444_000 });
const NULL_PAID_JUMPS = 30;
const NULL_RUN_PERCENT = 10; // of a level 3+ agent's offers
const NULL_MIN_LEVEL = 3;
const ROUTE_BONUS_PERCENT = 50;
const bonusMinutes = (jumps) => 30 + 3 * jumps;
const jumpsText = (jumps) => `${jumps} jump${jumps === 1 ? "" : "s"}`;

// One level's Blockade Run.
function blockade({ level, base, maxJumps, find, typeID, cargo, place }) {
  const fits = level < 4 ? "" : " The crates are too big for a shuttle: bring a real ship.";
  return Object.freeze({ key: "null", title: "Blockade Run", typeID, refPriceISK: 1500, perJump: NULL_ISK_PER_JUMP,
    paidJumps: NULL_PAID_JUMPS,
    find, minLevel: level, maxLevel: level,
    indexOf: (route) => base + route.jumps,
    routes: () => Array.from({ length: maxJumps }, (_, i) => ({ jumps: i + 1 })),
    lines: ({ jumps }) => ({
      "messages.mission.offered.agentsays":
        `This may be a trap, but they are paying us good. It goes into NULL SECURITY space: ${place} ` +
        `${jumpsText(jumps)} from here. Nobody will protect you out there, and expect the gate at the far end to be ` +
        `camped.${fits}<br><br>Fly something you can afford to lose.`,
      "messages.mission.briefing":
        `Carry the ${cargo} to ${place} in null security space, ${jumpsText(jumps)} by the shortest route. ` +
        `Docking there is open to you. The way there is not safe, and the last gate is likely camped.${fits}`,
      "messages.mission.accepted.agentsays": `The ${cargo} are in your hangar. Scout your gates.`,
      "messages.root.missioninprogress.agentsays": "Still waiting out there in null. Stay sharp.",
      "messages.mission.completed.agentsays": "You got through. They will be drinking to you tonight.",
      "messages.mission.declined.agentsays": "Sensible. Someone braver, then.",
      "messages.mission.quitted.agentsays": `Then bring the ${cargo} back.`,
    }) });
}

// One load of the Long Haul.
function longHaul({ base, typeID, refPriceISK, customer, load, carry, accepted, waiting, done, quit }) {
  const spread = LONG_MAX_JUMPS - LONG_MIN_JUMPS + 1;
  return Object.freeze({ key: "long", title: "Long Haul", typeID, refPriceISK, perJump: LONG_ISK_PER_JUMP,
    find: "longHaul", volumeM3: LONG_CARGO_M3,
    indexOf: (route) => base + (route.throughLowsec ? spread + 4 : 0) + route.jumps - LONG_MIN_JUMPS,
    routes: () => [false, true].flatMap((throughLowsec) => Array.from({ length: spread },
      (_, i) => ({ jumps: LONG_MIN_JUMPS + i, throughLowsec }))),
    lines: ({ jumps, throughLowsec }) => {
      const way = throughLowsec
        ? `${jumpsText(jumps)} away, and the way goes through low security space. No null security`
        : `${jumpsText(jumps)} away, high security space the whole way if you fly the safest route`;
      return {
        "messages.mission.offered.agentsays":
          `${customer} The destination is ${way}.<br><br>${load} at least ${LONG_CARGO_M3[0]} m3, so no ` +
          "shuttles. It pays by the jump, with half as much again if you are quick.",
        "messages.mission.briefing":
          `${carry} to the destination station, ${way}. You need at least ${LONG_CARGO_M3[0]} m3 of cargo space.`,
        "messages.mission.accepted.agentsays": accepted(jumpsText(jumps)),
        "messages.root.missioninprogress.agentsays": waiting,
        "messages.mission.completed.agentsays": done,
        "messages.mission.declined.agentsays": "Too far? I understand.",
        "messages.mission.quitted.agentsays": quit,
      };
    } });
}

// The distance jobs. variantOf(route) is the offset of the ID inside the job's own run, so one ID = one text.
const ROUTE_JOBS = Object.freeze([
  // Long Haul, one entry per load: each has its own text, so its own run of IDs. The loads share its turn.
  longHaul({ base: 10, typeID: 3719, refPriceISK: 100,
    customer: "A tour group has paid for the scenic route and needs a ride.",
    load: "With their luggage they take", carry: "Fly the tourists",
    accepted: (jumps) => `They are waiting in your hangar. ${jumps}: they will ask if you are there yet.`,
    waiting: "The tour group has not arrived. It is a long way, I know.",
    done: "All that way, and not one of them missing. You have earned this.",
    quit: "Then bring them back. Gently." }),
  longHaul({ base: 400, typeID: 3643, refPriceISK: 80,
    customer: "A research station is paying dearly for rare soil samples. The crates just say Soil, to fool thieves.",
    load: "Sealed in their crates they take", carry: "Carry the rare soil samples",
    accepted: (jumps) => `The samples are in your hangar. ${jumps}: please do not open them.`,
    waiting: "The samples have not arrived. It is a long way, I know.",
    done: "All that way, and every sample intact. You have earned this.",
    quit: "Then bring the samples back." }),
  // Blockade Run, one entry per agent level: its own cargo and destination, so its own run of IDs.
  // A shuttle holds 10 m3: the level 3 spirits (0.2 m3 a unit) fit one, the reactor batteries (1 m3) do not.
  blockade({ level: 3, base: 50, maxJumps: NULL_MAX_JUMPS, find: "blockadeRun", typeID: 9850,
    cargo: "spirits", place: "a station hub" }),
  blockade({ level: 4, base: 100, maxJumps: NULL_MAX_JUMPS, find: "blockadeRun", typeID: 3685,
    cargo: "reactor batteries", place: "a station hub" }),
  blockade({ level: 5, base: 200, maxJumps: HQ_MAX_JUMPS, find: "headquartersRun", typeID: 3685,
    cargo: "reactor batteries", place: "a pirate headquarters" }),
]);

const JOB_BY_CONTENT_ID = new Map(JOBS.map((job) => [courierJobContentID(job.index), job]));
const shell = (contentID, title, lines) => Object.freeze(buildCourierShell({
  missionID: contentID, title: freelanceTitle(title), lines }));
const shells = JOBS.map((job) => shell(courierJobContentID(job.index), job.title, job.lines));
for (const job of ROUTE_JOBS) {
  for (const route of job.routes()) {
    const contentID = courierJobContentID(job.indexOf(route));
    JOB_BY_CONTENT_ID.set(contentID, job);
    shells.push(shell(contentID, job.title, job.lines(route)));
  }
}
const COURIER_JOB_SHELLS = Object.freeze(shells);
const SHELL_BY_CONTENT_ID = new Map(COURIER_JOB_SHELLS.map((entry) => [entry.missionID, entry]));
const ALL_JOBS = Object.freeze([...JOBS, ...ROUTE_JOBS]);

function jobOfContentID(contentID) {
  return JOB_BY_CONTENT_ID.get(Number(contentID)) || null;
}

function cargoQuantity(job, level, volumeM3, fraction = 1) {
  const caps = LEVEL_CAPS[level];
  if (!caps) return 0;
  const volume = Math.max(0.0001, Number(volumeM3) || 0);
  if (job.volumeM3) { // a fixed bulk, whatever the level
    const [least, most] = job.volumeM3;
    return Math.ceil((least + (most - least) * Math.min(1, Math.max(0, fraction))) / volume);
  }
  const most = Math.min(Math.floor(CARGO_VOLUME_M3 / volume), Math.floor(caps.cargoValueISK / job.refPriceISK));
  return most > 0 ? Math.max(1, Math.floor(most * (0.4 + 0.6 * Math.min(1, Math.max(0, fraction))))) : 0;
}

function createCourierJobs({ agentIndex, itemVolume, settings, rewardsFor = null, rewardMultiplier = () => 1,
  clock = null, routes = null }) {
  if (!agentIndex || typeof itemVolume !== "function" || typeof settings !== "function") {
    throw new TypeError("luMissions courierJobs: agentIndex, itemVolume and settings are required");
  }
  const memory = picker.createOfferMemory({ keep: 1 });
  const counters = { offers: 0, shareStock: 0, noCargo: 0, noRoute: 0 };
  const jobsAt = (level) => (routes ? ALL_JOBS.filter((job) => !(job.minLevel > level || job.maxLevel < level)) : JOBS);

  function eligible(agentRecord) {
    const entry = agentRecord && agentIndex.get(agentRecord.agentID);
    if (!entry || entry.kind !== "courier" || !LEVEL_CAPS[entry.level]) return null;
    if (entry.band !== "highsec" && entry.band !== "lowsec") return null;
    return entry;
  }

  function claims(agentRecord) {
    return settings().sharePercent > 0 && eligible(agentRecord) !== null;
  }

  // Stock courier pay at the job's percentages, authored before the server-wide multiplier (which the stock
  // path applies again to an authored amount). The Rush Order also authors its short bonus window.
  function authorRewards(mission, agentRecord, job, level) {
    if (typeof rewardsFor !== "function") return;
    const base = rewardsFor(agentRecord, mission);
    const multiplier = Number(rewardMultiplier()) || 0;
    if (!base || !(multiplier > 0)) return;
    const scaled = (amount, percent) => Math.max(1, Math.round((Number(amount) / multiplier) * percent / 100));
    mission.missionRewards = {
      reward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: scaled(base.isk, job.iskPercent) },
      bonusReward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: authoredBonus(scaled(base.bonusIsk, job.bonusPercent)) },
      ...(job.key === "rush" ? { bonusTimeInterval: RUSH_BONUS_MINUTES[level] } : {}),
    };
  }

  // Distance jobs: pay by the jump. The stock path applies the server-wide multiplier to an authored amount.
  function authorRouteRewards(mission, job, level, jumps) {
    const isk = job.perJump[level] * (job.paidJumps ? Math.min(jumps, job.paidJumps) : jumps);
    mission.missionRewards = {
      reward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: isk },
      bonusReward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: authoredBonus(isk * ROUTE_BONUS_PERCENT / 100) },
      bonusTimeInterval: bonusMinutes(jumps),
    };
  }

  // Declining and asking again walks the jobs in turn, so a pilot sees them all; never the kind offered last.
  function offer(agentRecord, characterID, nowMs, past) {
    const entry = eligible(agentRecord);
    if (!entry) return null;
    const agentID = Number(agentRecord.agentID);
    const day = picker.dayIndex(clock ? clock() : nowMs);
    const { n, recent } = memory.next(characterID, agentID, past,
      (contentID) => (jobOfContentID(contentID) ? contentID : null));
    const lastKind = recent.length > 0 ? jobOfContentID(recent[recent.length - 1]).key : null;
    if (picker.hash32("job-share", characterID, agentID, day, n) % 100 >= settings().sharePercent) {
      counters.shareStock += 1;
      return null;
    }
    const first = picker.hash32("job", characterID, agentID, day) + n;
    // The Blockade Run is rarer than the rest: its own roll inside the courier share, the others take turns.
    const jobsHere = jobsAt(entry.level);
    const run = jobsHere.find((candidate) => candidate.minLevel);
    // One turn per kind of job, however many loads it has.
    const others = jobsHere.filter((candidate, i) =>
      candidate !== run && jobsHere.findIndex((other) => other.key === candidate.key) === i);
    const { sharePercent, nullRunPercent = NULL_RUN_PERCENT } = settings();
    let turn = first % others.length;
    if (others[turn].key === lastKind) turn = (turn + 1) % others.length;
    let job = run && run.key !== lastKind &&
      picker.hash32("job-null", characterID, agentID, day, n) % 100 < nullRunPercent * 100 / sharePercent
      ? run : others[turn];
    const loads = jobsHere.filter((candidate) => candidate.key === job.key);
    // The high bits: the low ones of this hash move with the rotation above, which would pin one load.
    job = loads[(picker.hash32("job-load", characterID, agentID, day, n) >>> 16) % loads.length];
    let route = null;
    if (job.find) {
      route = routes[job.find](entry.solarSystemID, picker.hash32("job-route", characterID, agentID, day, n));
      if (!route) { // nowhere to send this agent's pilots: the first job takes its place
        counters.noRoute += 1;
        job = JOBS[first % JOBS.length];
        if (job.key === lastKind) job = JOBS[(first + 1) % JOBS.length];
      }
    }
    const fraction = (picker.hash32("job-cargo", characterID, agentID, day, n) % 1000) / 1000;
    const quantity = cargoQuantity(job, entry.level, itemVolume(job.typeID), fraction);
    if (!(quantity > 0)) {
      counters.noCargo += 1;
      return null;
    }
    const contentID = courierJobContentID(route ? job.indexOf(route) : job.index);
    const mission = fillCourierShell(SHELL_BY_CONTENT_ID.get(contentID),
      { typeID: job.typeID, quantity, dropoffStationID: route ? route.stationID : 0 });
    if (route) {
      authorRouteRewards(mission, job, entry.level, route.jumps);
    } else {
      delete mission.luCourierDropoffStationID; // the stock runtime picks the destination
      authorRewards(mission, agentRecord, job, entry.level);
    }
    memory.record(characterID, agentID, contentID);
    counters.offers += 1;
    return mission;
  }

  function stats() {
    return { ...counters, registered: COURIER_JOB_SHELLS.length, sharePercent: settings().sharePercent,
      setting: "luMissionsCourierJobsSharePercent" };
  }

  return { kind: KIND, shells: COURIER_JOB_SHELLS, claims, offer, stats };
}

module.exports = { KIND, CARGO_VOLUME_M3, LONG_CARGO_M3, RUSH_BONUS_MINUTES, LONG_ISK_PER_JUMP, NULL_ISK_PER_JUMP, NULL_MIN_LEVEL,
  NULL_PAID_JUMPS, NULL_RUN_PERCENT,
  ROUTE_JOBS, JOBS, COURIER_JOB_SHELLS, jobOfContentID, cargoQuantity,
  createCourierJobs };
