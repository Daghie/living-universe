"use strict";

// the rats of the LU mining pockets, ship by ship. The stock pack draws the guards of its
// guarded pockets from the "all commanders" / "all deadspace" pools, so a level 1 mining ship could meet commander
// battleships. These lists replace that: ordinary rats, no warp scrambler, web, ECM or neutralizer, a finite
// number of waves, shaped after the live mission where EVE University has one (ship choices and timings are ours).
//
// Keyed by pocket (pack dungeon ID), so a level-shifted copy of a pocket has the same rats. A pocket not listed
// has none. buildMining.js reads this for the briefing warning; miningCatalog puts it on the site template.

const ship = (profileID, typeID, name) => Object.freeze([`parity_${profileID}`, typeID, name]);

const HIJACKER = ship("gistii_hijacker", 16877, "Gistii Hijacker");
const ROGUE = ship("gistii_rogue", 16886, "Gistii Rogue");
const ANGEL_ROGUE = ship("angel_rogue", 2372, "Angel Rogue");
const GISTII_RAIDER = ship("gistii_raider", 16885, "Gistii Raider");
const SILENCER = ship("pithum_silencer", 17004, "Pithum Silencer");
const INVADER = ship("pithi_invader", 16997, "Pithi Invader");
const IMPUTOR = ship("pithi_imputor", 16994, "Pithi Imputor");
const INFILTRATOR = ship("pithi_infiltrator", 16996, "Pithi Infiltrator");
const INFESTER = ship("infester_alvi", 3750, "Infester Alvi");
const SPLINTER = ship("splinter_alvi", 18087, "Splinter Alvi");
const RENDER = ship("render_alvi", 18088, "Render Alvi");
const DECIMATOR = ship("decimator_alvi", 3749, "Decimator Alvi");
const SILVERFISH = ship("silverfish_alvi", 3744, "Silverfish Alvi");
const WRECKER = ship("wrecker_alvum", 3746, "Wrecker Alvum");
const DESTRUCTOR = ship("destructor_alvum", 18082, "Destructor Alvum");

// The briefing warns about these by class (miningText.js).
const CRUISERS = new Set([SILENCER, WRECKER, DESTRUCTOR]);
const bringsCruisers = (waves) => waves.some((entry) => entry.ships.some((hull) => CRUISERS.has(hull)));

// [seconds after the pocket loads, ships]. 0 = there when you arrive.
const wave = (afterSeconds, ...ships) => Object.freeze({ afterSeconds, ships: Object.freeze(ships) });

// The gas attracts the drones: three waves, five minutes apart.
const CLOUD_HARVEST = Object.freeze([
  wave(60, RENDER, RENDER, DECIMATOR),
  wave(360, DECIMATOR, DECIMATOR, WRECKER),
  wave(660, SILVERFISH, WRECKER, WRECKER),
]);

const RATS = Object.freeze({
  2450: Object.freeze([wave(0, HIJACKER, ROGUE)]),                                       // Asteroid Catastrophe
  2466: Object.freeze([wave(0, INFESTER, SPLINTER)]),                                    // Persistent Pests
  2467: Object.freeze([                                                                  // Drone Distribution
    wave(40, INFESTER, SPLINTER), wave(100, INFESTER), wave(160, SPLINTER, RENDER), wave(220, INFESTER, SPLINTER),
  ]),
  2468: Object.freeze([                                                                  // Pile of Pithix
    wave(0, WRECKER), wave(90, DECIMATOR, DECIMATOR, DECIMATOR), wave(240, DESTRUCTOR),
  ]),
  2475: CLOUD_HARVEST,                                                                   // Cloud Harvest North
  2476: CLOUD_HARVEST,                                                                   // Cloud Harvest South
  2478: Object.freeze([                                                                  // Ice Installation
    wave(60, DECIMATOR, DECIMATOR, WRECKER, WRECKER), wave(360, DECIMATOR, DECIMATOR, DECIMATOR),
  ]),
  2481: Object.freeze([                                                                  // Not Gneiss at All
    wave(0, INVADER, IMPUTOR, INFILTRATOR), wave(240, INVADER, IMPUTOR, INFILTRATOR),
  ]),
  2512: Object.freeze([                                                                  // Arisite Sample Run
    wave(0, GISTII_RAIDER, GISTII_RAIDER, GISTII_RAIDER), wave(180, SILENCER, SILENCER),
  ]),
  2596: Object.freeze([wave(0, HIJACKER, ROGUE)]),                                       // Delivery Shortfall
  2710: Object.freeze([wave(0, HIJACKER, ROGUE), wave(600, ANGEL_ROGUE, ROGUE)]),        // Recall Ore Recovery
});

const ratsOf = (dungeonID) => RATS[dungeonID] || [];

const ratCount = (dungeonID) => ratsOf(dungeonID).reduce((total, entry) => total + entry.ships.length, 0);

// The site's encounter list, in the shape the dungeon site service reads.
function ratEncounters(dungeonID) {
  return ratsOf(dungeonID).map(({ afterSeconds, ships }, index) => {
    const key = `rats_${index + 1}`;
    return {
      key,
      label: "Claim Rats",
      supported: true,
      deadspace: true,
      trigger: afterSeconds > 0 ? "timer" : "on_load",
      ...(afterSeconds > 0 ? { delaySeconds: afterSeconds } : {}),
      waveIndex: index + 1,
      amount: ships.length,
      maxSpawnEntries: ships.length,
      spawnQuery: ships[0][0],
      spawnEntries: ships.map(([profileID, typeID, label], shipIndex) => ({
        key: `${key}_npc_${shipIndex + 1}`,
        entityKind: "npc",
        profileID,
        spawnQuery: profileID,
        typeID,
        label,
      })),
    };
  });
}

module.exports = { RATS, bringsCruisers, ratsOf, ratCount, ratEncounters };
