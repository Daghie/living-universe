"use strict";

require("./helpers/testEnv")();

// Issue 516: a player corp fleet op compares its squad with its site.
//
// Six Merlins (the corp's seeded one-rung combat ladder) sent to a Guristas
// Hidden Hideaway killed nothing on grid, and the off-grid formula credited
// the same squad 96 kills. Now:
// - the call is refused (or an auto-picked site is swapped for one the squad
//   can take) with the reason in the op's log, and nobody is pulled;
// - a squad strong enough is called as before;
// - off grid, the weak squad earns about nothing and a strong one still
//   earns, with kills counted against the site's own hulls.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const corpDir = path.join(__dirname, "..", "src", "_secondary", "playerCorporations");
const { createOps } = require(path.join(corpDir, "playerCorpOps"));
const rules = require(path.join(corpDir, "playerCorpCombatOps"));
const { createRandom } = require(path.join(corpDir, "playerCorpRecruitment"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));

const CORP = 98000001;
const CEO = 90000001;
const HOME = 30000142;
const MERLIN = 603;
const CARACAL = 621;

// The Guristas Hidden Hideaway as the combat anomalies content pack loads it
// (content-packs/evejs-combat-anomalies-1.4.4.json, client-dungeon:3433):
// one spawn entry per hull, no amount, generic notes. Positions, anchors and
// provenance are left out; the hull classes, roles and labels are the pack's
// (its fourth initial entry is a "Pithi Infiltrator" with hullClass cruiser).
const GENERIC_NOTES = Object.freeze([
  "Wave count and hull ranges come from the reviewed population catalog.",
  "The runtime materializes the documented minimum for each hull range.",
]);
const entry = (hullClass, label, role = "pirate_ship") => ({ entityKind: "npc", role, factionKey: "guristas", hullClass, label });
const wave = (key, label, trigger, spawnEntries) => ({
  key, label, supported: true, spawnQuery: "guristas_standard", amount: spawnEntries.length, trigger, spawnEntries, notes: [...GENERIC_NOTES],
});
const HIDEAWAY_TEMPLATE = {
  templateID: "client-dungeon:3433",
  resolvedName: "Guristas Hidden Hideaway",
  siteFamily: "combat",
  siteKind: "anomaly",
  difficulty: 1,
  populationHints: {
    encounters: [
      wave("initial", "Initial defenders", "on_load", [
        entry("cruiser", "Pithum Ascriber"),
        entry("frigate", "Pithi Infiltrator"),
        entry("frigate", "Pithi Infiltrator"),
        entry("cruiser", "Pithi Infiltrator"),
        entry("frigate", "Pithi Infiltrator"),
        entry("frigate", "Pithi Infiltrator"),
        entry("frigate", "Pithi Infiltrator"),
        entry("frigate", "Pithum Ascriber"),
        { entityKind: "npc", role: "sentry_gun", factionKey: "guristas", label: "Guristas Sentry Gun" },
      ]),
      wave("wave_1", "Wave 2", "wave_cleared", [entry("destroyer", "Pithior Guerilla"), entry("destroyer", "Pithior Guerilla")]),
      wave("wave_2", "Wave 3", "wave_cleared", [
        entry("cruiser", "Pithum Ascriber"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"),
      ]),
      wave("wave_3", "Wave 4", "wave_cleared", [
        entry("destroyer", "Pithior Guerilla"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"),
      ]),
      wave("wave_4", "Wave 5", "wave_cleared", [
        entry("cruiser", "Pithum Ascriber"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"),
      ]),
    ],
    waveModel: { waveCount: 5, guaranteedWaveCount: 5 },
  },
};
const HIDEAWAY_RATING = rules.siteRatingFromTemplate(HIDEAWAY_TEMPLATE);
const HIDEAWAY = {
  siteID: "hideaway", kind: "rat_site", name: "Guristas Hidden Hideaway", difficulty: 1,
  strength: HIDEAWAY_RATING.strength, hulls: HIDEAWAY_RATING.hulls,
};
const EASY = { siteID: "easy", kind: "rat_site", name: "Small Pocket", difficulty: 1, strength: 3, hulls: 6 };

function harness({ typeID = MERLIN, count = 6, sites = [HIDEAWAY] } = {}) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const memberRows = new Map();
  for (let index = 0; index < count; index += 1) {
    const characterID = 9_000_001 + index;
    memberRows.set(characterID, {
      characterID,
      corporationID: CORP,
      careerRole: "combat",
      state: "active",
      homeSystemID: HOME,
      homeStationID: 60003760,
      activeHullID: `${characterID}-1`,
      hangar: [{ hullID: `${characterID}-1`, typeID, name: String(typeID) }],
      pilot: { characterName: `Member ${index + 1}` },
    });
  }
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
  };
  // As `/corpmember ladder seed` leaves it: every member trained for its
  // rung, so ladder progress is 1 (the top skill factor, 1.2).
  const ladder = {
    combat: [
      { index: 0, hullTypeID: MERLIN, requirements: [] },
      { index: 1, hullTypeID: CARACAL, requirements: [] },
    ],
  };
  const ladders = { getLadder: (role) => ladder[role] || [], listCareers: () => Object.keys(ladder) };
  const members = {
    listMembers: () => [...memberRows.values()],
    isMember: (corporationID, characterID) => memberRows.has(Number(characterID)),
    getMemberActor: () => ({ pilotSkills: [] }),
    publishMember: () => {},
  };
  const simulation = { begun: [], beginOp(id) { this.begun.push(id); return { success: true }; }, endOp() { return { success: true }; } };
  const ops = createOps({
    store,
    members,
    ladders,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    simulation,
    systemName: (id) => `Sys${id}`,
    systemSecurity: () => 0.9,
    hullClassOf: (id) => ({ [MERLIN]: "frigate", [CARACAL]: "cruiser" }[id] || null),
    combatSites: () => sites,
    createRandom,
    now: () => nowMs,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return { ops, simulation, advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); }, now: () => nowMs };
}

const request = { corporationID: CORP, requestedByCharacterID: CEO };

function squad(hullClass, count, progress) {
  return Array.from({ length: count }, (_, index) => ({ characterID: index + 1, fleetRole: "dps", hullClass, progress }));
}

test("the pack's Hideaway is rated from its spawn entries: its strongest wave and every hull", () => {
  // the initial wave: a sentry (as a destroyer, 0.7) + 6 frigates (0.5) + 2 cruisers (1)
  assert.deepEqual(HIDEAWAY_RATING, { strength: 5.7, hulls: 23, source: "spawnEntries" });
});

test("a template with only wave notes is rated from them; one with neither by its difficulty", () => {
  const noted = {
    populationHints: {
      encounters: [
        { notes: ["1 x Sentry Guristas Sentry Gun", "6 x Frigate Pithi Infiltrator/Invader", "2 x Cruiser Pithum Ascriber/Silencer"] },
        { notes: ["2-3 x Destroyer Pithior Guerilla/Renegade"] },
      ],
    },
  };
  assert.deepEqual(rules.siteRatingFromTemplate(noted), { strength: 5.7, hulls: 12, source: "notes" });
  // generic notes, and a spawn entry that does not fight (a structure), rate nothing
  const bare = {
    populationHints: { encounters: [{ notes: [...GENERIC_NOTES], spawnEntries: [{ entityKind: "killableStructure", role: "structure" }] }] },
  };
  assert.equal(rules.siteRatingFromTemplate(bare), null);
  assert.equal(rules.siteRatingFromTemplate({}), null);
  assert.equal(rules.siteStrength({ kind: "rat_site", difficulty: 1, strength: 5.7 }), 5.7);
  assert.equal(rules.siteStrength({ kind: "rat_site", difficulty: 1 }), 2);
  assert.equal(rules.siteStrength({ kind: "rat_site", difficulty: 4 }), 14);
  assert.equal(rules.siteStrength({ kind: "rat_site" }), null, "no difficulty, no waves: not rated");
  assert.equal(rules.siteStrength({ kind: "hold", difficulty: 4 }), null, "a hold is not rated");
});

test("six Merlins are too weak for a Hidden Hideaway with margin, trained or not; six trained Caracals are not", () => {
  const target = { kind: "rat_site", strength: HIDEAWAY_RATING.strength };
  const trained = rules.strengthCheck({ attendees: squad("frigate", 6, 1), target });
  assert.equal(trained.squad, 3.6);
  assert.equal(trained.ratio, 0.63);
  assert.equal(trained.enough, false);
  assert.ok(trained.ratio <= rules.MIN_STRENGTH_RATIO - 0.15, "refused with margin, not on the edge");
  const untrained = rules.strengthCheck({ attendees: squad("frigate", 6, 0), target });
  assert.equal(untrained.squad, 2.4);
  assert.equal(untrained.enough, false);
  const strong = rules.strengthCheck({ attendees: squad("cruiser", 6, 1), target });
  assert.equal(strong.squad, 7.2);
  assert.equal(strong.enough, true);
  // logi raises a squad as it cuts its losses: 20% a pilot.
  const withLogi = rules.squadStrength([...squad("frigate", 6, 0), { characterID: 9, fleetRole: "logi", hullClass: "frigate", progress: 0 }]);
  assert.equal(withLogi, 2.88);
});

test("a weak squad's call to a named site is refused with the reason in the op's log; nobody is pulled", () => {
  const h = harness();
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: HOME, target: { siteID: "hideaway" } }).data.op;
  assert.equal(op.target.strength, 5.7);
  assert.equal(op.target.hulls, 23);
  const preview = h.ops.eligibility(CORP, op.opID);
  assert.equal(preview.attending.length, 6);
  assert.equal(preview.strength.enough, false, "the CEO sees it before calling");
  const called = h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(called.success, false);
  assert.equal(called.errorMsg, "PLAYER_CORP_OP_TOO_WEAK");
  assert.match(called.data.message, /too weak for Guristas Hidden Hideaway \(squad strength 3\.6, site 5\.7, needs 4\.6\)/);
  const after = h.ops.getOp(CORP, op.opID);
  assert.equal(after.status, "draft");
  assert.deepEqual(after.attendees, {});
  assert.equal(after.target.siteID, "hideaway", "a named site is kept, not swapped");
  assert.match(after.events.at(-1).text, /^Not called: the squad is too weak/);
  assert.deepEqual(h.simulation.begun, [], "no member's idle work was cut");
});

test("a scheduled call that is refused goes back to draft and is not tried again", () => {
  const h = harness();
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: HOME, target: { siteID: "hideaway" } }).data.op;
  assert.equal(h.ops.scheduleOp({ ...request, opID: op.opID, atMs: h.now() + 60_000 }).success, true);
  h.advance(60_000);
  const after = h.ops.getOp(CORP, op.opID);
  assert.equal(after.status, "draft");
  assert.equal(after.scheduledForMs, null);
  const tries = after.events.filter((item) => /^Not called/.test(item.text)).length;
  h.advance(10 * 60_000);
  assert.equal(h.ops.getOp(CORP, op.opID).events.filter((item) => /^Not called/.test(item.text)).length, tries);
});

test("an auto-picked site too strong for the squad is swapped for one it can take", () => {
  const h = harness({ sites: [HIDEAWAY, EASY] });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: HOME }).data.op;
  assert.equal(op.target.siteID, "hideaway", "the first site, as before");
  const called = h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(called.success, true);
  const after = h.ops.getOp(CORP, op.opID);
  assert.equal(after.status, "rallying");
  assert.equal(after.target.siteID, "easy");
  assert.equal(after.staging.siteID, "easy");
  assert.ok(after.events.some((item) => /^Target changed: Guristas Hidden Hideaway is too strong .* sent to Small Pocket instead$/.test(item.text)));
});

test("an auto-picked site with nothing easier in the system refuses the call", () => {
  const h = harness();
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: HOME }).data.op;
  const called = h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(called.errorMsg, "PLAYER_CORP_OP_TOO_WEAK");
  assert.equal(h.ops.getOp(CORP, op.opID).status, "draft");
});

test("a squad strong enough for the Hideaway is called as before", () => {
  const h = harness({ typeID: CARACAL });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: HOME, target: { siteID: "hideaway" } }).data.op;
  const called = h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(called.success, true);
  assert.equal(called.data.attending, 6);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "rallying");
});

test("a hold is never refused for strength", () => {
  const h = harness({ count: 1 });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: HOME, target: { kind: "hold" } }).data.op;
  assert.equal(h.ops.callOp({ ...request, opID: op.opID }).success, true);
});

// Off grid: squads against the Hideaway, in the op's 10 minute chunks.
const SITE_VALUE = rules.siteValue({ kind: "rat_site", security: 0.9, difficulty: 1 });
function chunk(attendees, seed, remainingValue = SITE_VALUE, site = { strength: HIDEAWAY_RATING.strength, siteHulls: HIDEAWAY_RATING.hulls }) {
  return rules.rollFleetChunk({
    kind: "rat_site", security: 0.9, difficulty: 1, ...site, siteValue: SITE_VALUE,
    remainingValue, attendees, hours: 1 / 6, random: createRandom(seed), riskMultiplier: 0,
  });
}
// Fights chunks until the site is cleared (or `max`): { kills, chunks, remaining }.
function fightOut(attendees, seed, max = 300, site = undefined) {
  let remaining = SITE_VALUE;
  let kills = 0;
  let chunks = 0;
  for (; chunks < max && remaining > 0.5; chunks += 1) {
    const fought = chunk(attendees, `${seed}:${chunks}`, remaining, site);
    kills += fought.kills;
    remaining = fought.remainingValue;
  }
  return { kills, chunks, remaining };
}

test("off grid, the live check's squad (six trained Merlins) kills nothing at the pack's Hideaway", () => {
  const out = fightOut(squad("frigate", 6, 1), "live", 6);
  assert.equal(out.kills, 0);
  assert.equal(out.remaining, SITE_VALUE);
  for (let seed = 0; seed < 20; seed += 1) {
    const weak = chunk(squad("frigate", 6, 0), `weak:${seed}`);
    assert.equal(weak.earned, 0, `seed ${seed}`);
    assert.equal(weak.strength.enough, false);
  }
});

test("off grid, a squad just over the bar clears the Hideaway slowly and kills what it holds", () => {
  // six trained destroyers: 5.04 against 5.7, ratio 0.88
  const out = fightOut(squad("destroyer", 6, 1), "slow");
  assert.ok(out.remaining <= 0.5, "cleared");
  assert.ok(out.chunks >= 6, `takes an hour or more (${out.chunks} chunks)`);
  assert.equal(out.kills, HIDEAWAY_RATING.hulls);
  // a strong squad clears it sooner, with the same kills
  const strong = fightOut(squad("cruiser", 6, 1), "strong");
  assert.ok(strong.chunks < out.chunks);
  assert.equal(strong.kills, HIDEAWAY_RATING.hulls);
});

test("off grid, a site rated only by its difficulty caps its kills too", () => {
  // difficulty 1: strength 2, about 7 hulls (3.6 a point of strength)
  const out = fightOut(squad("cruiser", 6, 1), "fallback", 300, {});
  assert.ok(out.remaining <= 0.5, "cleared");
  assert.equal(out.kills, 7);
});

test("off grid, the pace rises from nothing at the minimum ratio to full at 1.5", () => {
  assert.equal(rules.strengthPaceFactor(0.63), 0);
  assert.equal(rules.strengthPaceFactor(rules.MIN_STRENGTH_RATIO), 0);
  assert.ok(Math.abs(rules.strengthPaceFactor((rules.MIN_STRENGTH_RATIO + rules.FULL_STRENGTH_RATIO) / 2) - 0.5) < 1e-9);
  assert.equal(rules.strengthPaceFactor(rules.FULL_STRENGTH_RATIO), 1);
  assert.equal(rules.strengthPaceFactor(null), 1, "an unrated site keeps today's pace");
});

test("the call bar compares the exact ratio: a squad that rounds up to 0.80 is still under it", () => {
  const attendees = squad("destroyer", 6, 1);
  const squadValue = rules.squadStrength(attendees);
  const check = rules.strengthCheck({ attendees, target: { kind: "rat_site", strength: squadValue / 0.798 } });
  assert.equal(check.ratio, 0.8);
  assert.equal(check.enough, false);
});

test("a squad exactly at the bar is not called: off grid it would earn nothing and stall", () => {
  // 4 untrained frigates (4 x 0.5 x 0.8 = 1.6) against a difficulty 1 site (2): exactly 0.8
  const attendees = squad("frigate", 4, 0);
  const check = rules.strengthCheck({ attendees, target: { kind: "rat_site", difficulty: 1 } });
  assert.equal(check.squad / check.site, rules.MIN_STRENGTH_RATIO);
  assert.equal(check.enough, false);
  const fought = rules.rollFleetChunk({
    kind: "rat_site", security: 0.9, difficulty: 1, siteValue: SITE_VALUE, remainingValue: SITE_VALUE,
    attendees, hours: 1 / 6, random: createRandom("edge"), riskMultiplier: 1,
  });
  assert.equal(fought.stalled, true);
  assert.equal(fought.earned, 0);
});

test("off grid, a squad at or under the bar is stalled: it earns nothing, loses nothing and says so", () => {
  const weak = chunk(squad("frigate", 6, 0), "stall");
  assert.equal(weak.earned, 0);
  assert.equal(weak.stalled, true);
  // even at a certain loss risk, a stalled squad does not fight, so loses no hull
  const risky = rules.rollFleetChunk({
    kind: "rat_site", security: -0.5, difficulty: 10, strength: HIDEAWAY_RATING.strength, siteHulls: HIDEAWAY_RATING.hulls,
    siteValue: SITE_VALUE, remainingValue: SITE_VALUE, attendees: squad("frigate", 6, 0), hours: 10, random: () => 0, riskMultiplier: 100,
  });
  assert.equal(risky.stalled, true);
  assert.deepEqual(risky.losses, []);
  assert.equal(chunk(squad("cruiser", 6, 1), "fine").stalled, false);
  // a hold and an unrated site are never stalled
  const hold = rules.rollFleetChunk({ kind: "hold", security: 0.9, remainingValue: null, attendees: squad("frigate", 1, 0), hours: 1 / 6, random: createRandom("hold"), riskMultiplier: 0 });
  assert.equal(hold.stalled, false);
});

test("a template is rated from the waves the runtime spawns: unsupported ones are skipped, a single encounter counts", () => {
  const unsupported = { ...wave("big", "Big", "on_load", [entry("battleship", "Big"), entry("battleship", "Big")]), supported: false };
  const small = wave("small", "Small", "on_load", [entry("frigate", "Small"), entry("frigate", "Small")]);
  const listed = rules.siteRatingFromTemplate({ difficulty: 1, populationHints: { encounters: [unsupported, small] } });
  const alone = rules.siteRatingFromTemplate({ difficulty: 1, populationHints: { encounters: [small] } });
  assert.equal(listed.strength, alone.strength);
  assert.equal(listed.hulls, alone.hulls);
  const single = rules.siteRatingFromTemplate({ difficulty: 1, populationHints: { encounter: small } });
  assert.equal(single.source, "spawnEntries");
  assert.equal(single.strength, alone.strength);
});
