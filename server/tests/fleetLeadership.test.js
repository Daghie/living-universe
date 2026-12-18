"use strict";

// Who leads the fleet, and who leads it after that one dies.
//
// Today a fleet's FC is designated once at spawn, and its death degrades the
// fleet to individual brains permanently -- the fight stops being a fight and
// becomes a brawl. Effort 2 makes leadership an election that reruns, so a
// fleet keeps fighting coherently through its leader's death.
//
// One leader, not two. The FC and the movement anchor were separate concepts
// in the first fleet-movement design and were merged into one before either
// shipped; effort 1's redesign then deleted the anchor outright, so what is
// left is the target-calling FC alone -- one election, one death path.
//
// What has to hold:
//
//   a hull whose doctrine declares `fc: true` leads if the fleet has one
//   otherwise the toughest hull holding the back line leads
//   a brawler leads only when there is no back line left alive
//   the sitting leader keeps the job while it lives, tough or not
//   a dead leader is replaced on the next pass
//   the same fleet always elects the same hull -- no coin flips
//
// The role AI spec on the roadmap is the design authority.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { electFleetLeader } = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetLeadership"),
);

test("a doctrine-designated FC hull leads, however tough the rest are", () => {
  const leaderID = electFleetLeader([
    { entityID: 700, station: "line", effectiveHitpoints: 90_000 },
    { entityID: 701, station: "line", effectiveHitpoints: 12_000, fc: true },
    { entityID: 702, station: "melee", effectiveHitpoints: 40_000 },
  ]);
  assert.equal(leaderID, 701, "the fit built to lead leads");
});

test("with no designated hull, the toughest back-line hull leads", () => {
  // Back line first, because the FC is meant to be the last ship standing and
  // a brawler in the melee is the first thing anything shoots.
  const leaderID = electFleetLeader([
    { entityID: 700, station: "line", effectiveHitpoints: 40_000 },
    { entityID: 701, station: "melee", effectiveHitpoints: 90_000 },
    { entityID: 702, station: "line", effectiveHitpoints: 62_000 },
    { entityID: 703, station: "tackle", effectiveHitpoints: 8_000 },
  ]);
  assert.equal(leaderID, 702);
});

test("the sitting leader keeps the job while it lives", () => {
  // Re-election every pass would hand the fleet a new FC every time the
  // current one took a volley, and the fleet's called target with it. The
  // election reruns on a death, not on a health bar.
  const fleet = [
    { entityID: 700, station: "line", effectiveHitpoints: 4_000 },
    { entityID: 702, station: "line", effectiveHitpoints: 62_000 },
  ];
  assert.equal(electFleetLeader(fleet, 700), 700);
});

test("a leader that is no longer alive is replaced", () => {
  // 701 is not in the live list at all -- it died between passes.
  const leaderID = electFleetLeader([
    { entityID: 700, station: "line", effectiveHitpoints: 40_000 },
    { entityID: 702, station: "line", effectiveHitpoints: 62_000 },
  ], 701);
  assert.equal(leaderID, 702);
});

test("a fleet with nobody left elects nobody", () => {
  assert.equal(electFleetLeader([], 701), 0);
});

test("two equally tough hulls elect the same one every time", () => {
  const fleet = [
    { entityID: 702, station: "line", effectiveHitpoints: 62_000 },
    { entityID: 700, station: "line", effectiveHitpoints: 62_000 },
  ];
  assert.equal(electFleetLeader(fleet), electFleetLeader([...fleet].reverse()));
});
