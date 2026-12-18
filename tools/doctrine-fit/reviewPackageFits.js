"use strict";

// Does each imported fit do what its own note says it does?
//
//   node tools/doctrine-fit/reviewPackageFits.js
//   node tools/doctrine-fit/reviewPackageFits.js --batch Generalist
//   node tools/doctrine-fit/reviewPackageFits.js --batch Police --show
//   node tools/doctrine-fit/reviewPackageFits.js --json
//
// `npm --prefix server test` proves all 416 imported packages are **legal**.
// Legal is not meant: a cruiser carrying frigate guns passes every check in this
// tree and has shipped here twice. This is the pass that reads intent, and it
// exists because 416 fits are too many to read cold -- it does the mechanical
// half so a human reads the fifty that look wrong rather than all of them.
//
// **It reports, it does not fail.** Every check below has a legitimate
// exception: a kiting frigate really does undersize its guns, a shuttle really
// does fit nothing, an ECM boat really does leave hardpoints empty. So the exit
// code is 0 unless the catalog will not build, and the output is a worklist
// rather than a verdict. Something that turns red on a judgement call gets
// muted, and a muted check is worse than no check.
//
// The seven things it looks for, in the order a wrong fit is usually caught:
//
//   1. **Weapon size against hull class.** Read off `chargeSize` on the turret
//      or launcher rather than off the module's name, so a renamed module still
//      classifies. Frigates and destroyers want small, cruisers and
//      battlecruisers medium, battleships large.
//   2. **Hardpoints left empty.** `turretSlotsLeft` and `launcherSlotsLeft`
//      against what the fit actually mounts.
//   3. **Slots left empty.** High, mid and low, from our dogma rather than from
//      his `validation` block -- his says every slot type has eight available on
//      a shuttle, which is a placeholder rather than a measurement.
//   4. **A mixed tank.** Shield buffer or repair in the mids at the same time as
//      armour buffer or repair in the lows. Legitimate on a few hulls and wrong
//      on most.
//   5. **Drone bay and bandwidth.** What the bay holds against what the hull can
//      carry and what the pilot can control.
//   6. **Ammo that re-roles the ship.** The fleet movement doctrine reads a
//      hull's role off its guns, so short-range ammo in a fit whose purpose says
//      "sniper" moves it from the back line into the melee.
//   7. **A purpose the fit does not deliver.** The cheapest check and the one
//      that catches the most: a purpose naming tackle with no point fitted, a
//      salvager with no salvager, a miner with no mining laser.
//
// See docs/SHIP-DOCTRINES.md § What does this fit actually reach.

process.env.EVEJS_LIVING_UNIVERSE_ENABLED = "false";
process.env.EVEJS_LIVING_ECONOMY_ENABLED = "false";
process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";
process.env.EVEJS_SKIP_NPC_STARTUP = "1";

const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");

// Before any product import, exactly as the snapshot tool does it: the item type
// registry reaches gameStore transitively and gameStore refuses to open without
// a scratch-store attestation naming this helper as its author.
require(path.join(repoRoot, "server", "tests", "helpers", "isolatedGameStore"));

// The three product modules this reads, bound by `linkProductModules()` below
// rather than at require time. Every one of them caches static tables on first
// use, so requiring them before `linkReferenceData()` has junctioned the tables
// in gets a module that has already decided the world is empty -- which reads as
// "no published item named Caldari Shuttle" rather than as a missing link.
let resolveItemByTypeID = null;
let getShipBaseAttributeValue = null;
let getTypeAttributeValue = null;
let getPackageDoctrines = null;

function linkProductModules() {
  const reference = require(
    path.join(repoRoot, "server", "tests", "helpers", "referenceData"),
  ).linkReferenceData();
  if (!reference.available) {
    return reference;
  }
  ({ resolveItemByTypeID } = require(
    path.join(repoRoot, "server", "src", "services", "inventory", "itemTypeRegistry"),
  ));
  ({ getShipBaseAttributeValue, getTypeAttributeValue } = require(
    path.join(repoRoot, "server", "src", "services", "fitting", "liveFittingState"),
  ));
  ({ getPackageDoctrines } = require(
    path.join(repoRoot, "server", "src", "space", "npc", "governance", "packageDoctrineCatalog"),
  ));
  return reference;
}

// EVE's own slot flags. High 27-34, mid 19-26, low 11-18, rig 92-99. His module
// rows carry the flag they were fitted to, which is how the import keeps a fit
// in the slots he authored, and it is the only signal here that says which rack
// a module sits in without guessing from its group.
const SLOT_RANGES = Object.freeze({
  low: [11, 18],
  mid: [19, 26],
  high: [27, 34],
  rig: [92, 99],
});

function slotOfFlag(flagID) {
  for (const [slot, [first, last]] of Object.entries(SLOT_RANGES)) {
    if (flagID >= first && flagID <= last) {
      return slot;
    }
  }
  return "other";
}

// Hull group -> the charge size its weapons are expected to take. Anything not
// in here is a hull with no weapon expectation -- an industrial, a shuttle, a
// mining barge -- and check 1 stays quiet on it rather than guessing.
const EXPECTED_CHARGE_SIZE_BY_HULL_GROUP = Object.freeze({
  Frigate: 1,
  "Assault Frigate": 1,
  Interceptor: 1,
  "Covert Ops": 1,
  "Electronic Attack Ship": 1,
  "Stealth Bomber": 1,
  Destroyer: 1,
  "Interdictor": 1,
  "Tactical Destroyer": 1,
  "Command Destroyer": 1,
  Cruiser: 2,
  "Heavy Assault Cruiser": 2,
  "Heavy Interdiction Cruiser": 2,
  "Logistics": 2,
  "Force Recon Ship": 2,
  "Combat Recon Ship": 2,
  "Strategic Cruiser": 2,
  Battlecruiser: 2,
  "Combat Battlecruiser": 2,
  "Attack Battlecruiser": 2,
  "Command Ship": 2,
  Battleship: 3,
  "Black Ops": 3,
  Marauder: 3,
});

const CHARGE_SIZE_NAME = Object.freeze({ 1: "small", 2: "medium", 3: "large", 4: "x-large" });

// Groups whose members mount a charge and shoot it. `chargeSize` is meaningful
// on exactly these, which is what keeps check 1 off a hull's rigs and its
// cap boosters.
const WEAPON_GROUPS = Object.freeze(new Set([
  "Energy Weapon", "Hybrid Weapon", "Projectile Weapon",
  "Missile Launcher Rocket", "Missile Launcher Light",
  "Missile Launcher Heavy", "Missile Launcher Heavy Assault",
  "Missile Launcher Cruise", "Missile Launcher Torpedo",
  "Missile Launcher Rapid Light", "Missile Launcher Rapid Heavy",
  "Missile Launcher Bomb", "Missile Launcher Defender",
]));

const TURRET_GROUPS = Object.freeze(new Set([
  "Energy Weapon", "Hybrid Weapon", "Projectile Weapon",
]));

// The two racks a tank can live in. A fit holding both is not automatically
// wrong -- a few hulls genuinely dual-tank -- but on most of them it is a fit
// that does two things badly, which is exactly the shape a validator cannot see.
//
// The group names here are the ones this data set actually uses, read off the
// 416 rather than guessed: EVE's own naming is inconsistent enough that
// "Energized Armor Membrane" and "Energized Armor Resistance Membrane" are both
// plausible and only one of them exists. A name that matches nothing makes the
// check silently pass, which is the failure mode worth knowing about here.
const SHIELD_TANK_GROUPS = Object.freeze(new Set([
  "Shield Extender", "Shield Booster", "Shield Hardener",
  "Shield Resistance Amplifier", "Shield Recharger", "Shield Power Relay",
  "Shield Boost Amplifier", "Shield Flux Coil",
]));

const ARMOR_TANK_GROUPS = Object.freeze(new Set([
  "Armor Reinforcer", "Armor Repair Unit", "Armor Hardener",
  "Armor Resistance Shift Hardener", "Armor Coating", "Armor Plating Energizer",
  "Energized Armor Membrane", "Energized Armor Resistance Membrane", "Armor Plate",
]));

// A hull is only expected to shoot if its package says it has a fighting job.
// Reading that off the hull alone flags fifty courier travel fits, sixteen
// mining-episode frigates and every Police escort logistics cruiser -- all of
// which are correctly gunless, and all of which drown the finding that matters.
const COMBAT_ROLES = Object.freeze(new Set([
  "Generalist", "Pirate", "Pirate Fallback", "Police",
]));

// The subprofiles inside a combat role whose job is not shooting.
const NON_SHOOTING_SUBPROFILES = Object.freeze(new Set([
  "escort", "salvager", "loot_scooper", "ore_miner", "ice_miner",
]));

// Purpose keyword -> the module groups that would deliver it. The check reads
// the fit's own one-line `purpose` and its `gameplayNotes`, so a package that
// says what it is for is held to it. Every entry here is a promise a fit can
// make in prose and fail to keep in modules.
const PURPOSE_PROMISES = Object.freeze([
  // A point and a web are two different promises and have to be checked
  // separately. Accepting either satisfied ten Police anti-pirate fits whose own
  // note says "the disruptor **and web** keep the target from escaping" and
  // which carry no web at all -- the finding this whole pass was written to
  // catch, missed by an `or`.
  Object.freeze({
    label: "a point",
    words: ["tackle", "\\bpoint\\b", "scram", "hold them", "prevent.*warp", "warp disrupt"],
    groups: ["Warp Scrambler"],
  }),
  Object.freeze({
    label: "a web",
    words: ["\\bweb\\b", "webif", "slow.*down", "stasis"],
    groups: ["Stasis Web"],
  }),
  Object.freeze({
    label: "salvage",
    words: ["salvag", "wreck"],
    groups: ["Salvager", "Tractor Beam"],
  }),
  // "mining" alone is too eager: a Deep Space Transport whose purpose is "ore
  // and ice cargo in the dedicated mining hold" is hauling the ore rather than
  // cutting it, and flagging it teaches a reader to skim the output. Only the
  // verbs count.
  Object.freeze({
    label: "mining",
    words: ["\\bmines?\\b", "\\bmining (?!hold)", "ore extract", "harvest"],
    groups: ["Mining Laser", "Strip Miner", "Ice Harvester", "Frequency Mining Laser",
      "Gas Cloud Harvester"],
  }),
  Object.freeze({
    label: "remote repair",
    words: ["remote repair", "logistic", "repair.*fleet", "heal"],
    groups: ["Remote Armor Repairer", "Remote Shield Booster", "Remote Hull Repairer",
      "Remote Capacitor Transmitter"],
  }),
  Object.freeze({
    label: "electronic warfare",
    words: ["jam", "ecm", "damp", "electronic warfare", "target paint", "neut"],
    groups: ["ECM", "Sensor Dampener", "Target Painter", "Tracking Disruptor",
      "Energy Neutralizer", "Energy Nosferatu", "Burst Jammer"],
  }),
  Object.freeze({
    label: "probing",
    words: ["scan", "prob", "explor", "signature"],
    groups: ["Scanner Probe Launcher", "Cargo Scanner", "Ship Scanner", "Survey Scanner"],
  }),
  Object.freeze({
    label: "cloak",
    words: ["cloak", "covert", "unseen", "stealth"],
    groups: ["Cloaking Device"],
  }),
]);

// Ammo that decides which end of the grid a ship fights at. The fleet movement
// doctrine reads reach off the fit, so this is the charge deciding the role
// rather than the hull deciding it.
const SHORT_RANGE_AMMO = Object.freeze([
  "Multifrequency", "Gamma", "Xray", "Antimatter", "Plutonium", "Uranium",
  "Void", "Null", "Conflagration", "Hail", "Barrage", "Phased Plasma",
  "EMP", "Fusion", "Rage", "Javelin", "Inferno Rage", "Mjolnir Rage",
]);

const LONG_RANGE_AMMO = Object.freeze([
  "Radio", "Microwave", "Infrared", "Iron", "Tungsten", "Lead", "Thorium",
  "Spike", "Tremor", "Scorch", "Aurora", "Quake", "Depleted Uranium",
  "Precision", "Fury", "Nuclear", "Proton",
]);

// Most combat packages carry the note "The hull follows the empire's normal
// weapon family", which is a promise the fit can break. His heritages cover the
// four empires and the five pirate factions, and each has one gun.
const WEAPON_FAMILY_BY_HERITAGE = Object.freeze({
  amarr: "Energy Weapon",
  blood: "Energy Weapon",
  sansha: "Energy Weapon",
  gallente: "Hybrid Weapon",
  serpentis: "Hybrid Weapon",
  minmatar: "Projectile Weapon",
  angel: "Projectile Weapon",
  caldari: "missile",
  guristas: "missile",
});

const WEAPON_FAMILY_WORDS = Object.freeze([
  "normal weapon family", "established hull and weapon family", "weapon family",
]);

const SNIPER_WORDS = Object.freeze([
  "snip", "long range", "long-range", "stand off", "stand-off", "kite", "kiting",
  "from range", "at range", "back line", "backline",
]);

const BRAWL_WORDS = Object.freeze([
  "brawl", "close range", "close-range", "orbit", "in close", "point blank",
  "up close", "melee", "web and", "scram",
]);

function attr(typeID, name) {
  const value = Number(getTypeAttributeValue(typeID, name));
  return Number.isFinite(value) ? value : 0;
}

function shipAttr(typeID, name) {
  const value = Number(getShipBaseAttributeValue(typeID, name));
  return Number.isFinite(value) ? value : 0;
}

function groupNameOf(typeID) {
  const item = resolveItemByTypeID(typeID);
  return String((item && (item.groupName || item.groupname)) || "").trim();
}

function describeHull(shipTypeID) {
  const item = resolveItemByTypeID(shipTypeID);
  return {
    typeID: shipTypeID,
    name: String((item && item.name) || "").trim(),
    groupName: groupNameOf(shipTypeID),
    high: Math.trunc(shipAttr(shipTypeID, "hiSlots")),
    mid: Math.trunc(shipAttr(shipTypeID, "medSlots")),
    low: Math.trunc(shipAttr(shipTypeID, "lowSlots")),
    turrets: Math.trunc(shipAttr(shipTypeID, "turretSlotsLeft")),
    launchers: Math.trunc(shipAttr(shipTypeID, "launcherSlotsLeft")),
    droneCapacity: shipAttr(shipTypeID, "droneCapacity"),
    droneBandwidth: shipAttr(shipTypeID, "droneBandwidth"),
  };
}

// One module entry in our shape carries the slots it occupies, so a four-gun
// rack is one entry with four flags rather than four entries.
function describeModules(doctrine) {
  return (doctrine.modules || []).map((entry) => {
    const groupName = groupNameOf(entry.typeID);
    const flagIDs = Array.isArray(entry.flagIDs) ? entry.flagIDs : [];
    return {
      typeID: entry.typeID,
      name: entry.name || "",
      groupName,
      quantity: Math.max(1, Math.trunc(Number(entry.quantity) || 1)),
      flagIDs,
      slots: flagIDs.map(slotOfFlag),
      chargeSize: Math.trunc(attr(entry.typeID, "chargeSize")),
      isWeapon: WEAPON_GROUPS.has(groupName),
      isTurret: TURRET_GROUPS.has(groupName),
    };
  });
}

function countSlots(modules) {
  const used = { high: 0, mid: 0, low: 0, rig: 0, other: 0 };
  for (const module of modules) {
    if (module.slots.length > 0) {
      for (const slot of module.slots) {
        used[slot] += 1;
      }
      continue;
    }
    // A module his rows gave no flag for still occupies something; count it as
    // unplaced rather than dropping it, so the slot arithmetic stays honest.
    used.other += module.quantity;
  }
  return used;
}

function matchesAny(text, patterns) {
  return patterns.some((pattern) => new RegExp(pattern, "i").test(text));
}

function reviewDoctrine(doctrine) {
  const hull = describeHull(doctrine.shipTypeID);
  const modules = describeModules(doctrine);
  const used = countSlots(modules);
  const charges = doctrine.charges || [];
  const droneBay = doctrine.droneBay || [];
  const intent = [
    String(doctrine.purpose || ""),
    ...(doctrine.gameplayNotes || []),
  ].join(" ");
  const findings = [];

  const weapons = modules.filter((module) => module.isWeapon);
  const turretCount = modules
    .filter((module) => module.isTurret)
    .reduce((total, module) => total + Math.max(module.flagIDs.length, module.quantity), 0);
  const launcherCount = weapons
    .filter((module) => !module.isTurret)
    .reduce((total, module) => total + Math.max(module.flagIDs.length, module.quantity), 0);

  // 1. Weapon size against hull class.
  const expected = EXPECTED_CHARGE_SIZE_BY_HULL_GROUP[hull.groupName];
  if (expected) {
    for (const weapon of weapons) {
      if (weapon.chargeSize > 0 && weapon.chargeSize !== expected) {
        findings.push({
          check: "weapon-size",
          severity: weapon.chargeSize < expected ? "high" : "medium",
          text: `${weapon.name} is ${CHARGE_SIZE_NAME[weapon.chargeSize] || weapon.chargeSize} ` +
            `on a ${hull.groupName}, which mounts ${CHARGE_SIZE_NAME[expected]}`,
        });
      }
    }
  }

  // Does this hull have a fighting job? Reading it off the hull alone flags
  // every courier travel frigate, every mining-episode Venture and every Police
  // escort logistics cruiser, all of which are correctly gunless -- and 90
  // false findings bury the one that is real.
  const groupNames = new Set(modules.map((module) => module.groupName));
  const carriesToolset = [
    "Mining Laser", "Strip Miner", "Frequency Mining Laser", "Ice Harvester",
    "Salvager", "Remote Armor Repairer", "Remote Shield Booster",
    "Remote Hull Repairer", "Remote Capacitor Transmitter", "Cloaking Device",
  ].some((group) => groupNames.has(group));
  // `expected` being set is the hull's own half of the question: a Hauler, a
  // Shuttle or a Mining Barge mounts no weapons at any size, so the 36
  // Generalist hauling-episode packages on Haulers are cargo runs rather than
  // gunless warships however combat-shaped their role reads.
  const expectsWeapons = Boolean(expected)
    && COMBAT_ROLES.has(doctrine.packageRole)
    && !NON_SHOOTING_SUBPROFILES.has(doctrine.subprofile || "")
    && !carriesToolset;

  // 2. Hardpoints left empty. A fit that mounts nothing at all on a hull whose
  // job is shooting is the finding; a fit that leaves one of six turret slots
  // for a neut or a nos is ordinary EVE, so only a rack under half full is
  // worth a reader's time.
  if (expectsWeapons && hull.turrets + hull.launchers > 0
    && turretCount + launcherCount === 0) {
    findings.push({
      check: "hardpoints",
      severity: "high",
      text: `a fighting hull with ${hull.turrets} turret and ${hull.launchers} launcher ` +
        "hardpoints and no weapon on any of them",
    });
  } else if (expectsWeapons && launcherCount === 0 && hull.turrets > 0
    && turretCount * 2 < hull.turrets) {
    // Only when nothing is launching. A Guristas battleship mounts four
    // launchers and leaves all four turret hardpoints bare, and that is the
    // hull being flown as the missile boat its heritage says it is.
    findings.push({
      check: "hardpoints",
      severity: "medium",
      text: `${turretCount}/${hull.turrets} turret hardpoints used`,
    });
  }

  // 3. Slots the fit cannot actually have. An empty slot is a fitting choice
  // and is reported by --show rather than flagged; a rack with more modules in
  // it than the hull has slots is arithmetic, and is always wrong.
  for (const rack of ["high", "mid", "low"]) {
    if (used[rack] > hull[rack]) {
      findings.push({
        check: "slots",
        severity: "high",
        text: `${used[rack]} modules in ${hull[rack]} ${rack} slot(s)`,
      });
    }
  }
  if (used.other > 0) {
    findings.push({
      check: "slots",
      severity: "medium",
      text: `${used.other} module(s) with no slot flag, so nothing says which rack they fit`,
    });
  }

  // 4. A mixed tank.
  const shieldTank = modules.filter((module) => SHIELD_TANK_GROUPS.has(module.groupName));
  const armorTank = modules.filter((module) => ARMOR_TANK_GROUPS.has(module.groupName));
  if (shieldTank.length > 0 && armorTank.length > 0) {
    findings.push({
      check: "mixed-tank",
      severity: "medium",
      text: `shield (${shieldTank.map((m) => m.name).join(", ")}) and armour ` +
        `(${armorTank.map((m) => m.name).join(", ")}) on one hull`,
    });
  }
  if (shieldTank.length === 0 && armorTank.length === 0 && expectsWeapons) {
    findings.push({ check: "no-tank", severity: "medium", text: "a fighting hull with no tank" });
  }

  // 5. Drone bay and bandwidth.
  const bayM3 = droneBay.reduce(
    (total, entry) => total + attr(entry.typeID, "volume") * (entry.quantity || 1),
    0,
  );
  if (bayM3 > hull.droneCapacity + 0.001) {
    findings.push({
      check: "drones",
      severity: "high",
      text: `${bayM3.toFixed(1)} m3 of drones in a ${hull.droneCapacity} m3 bay`,
    });
  }
  if (hull.droneCapacity > 0 && droneBay.length === 0) {
    findings.push({
      check: "drones",
      severity: "low",
      text: `an empty ${hull.droneCapacity} m3 drone bay`,
    });
  }

  // 6. Ammo that re-roles the ship.
  const ammoNames = charges.map((charge) => charge.name || "").join(", ");
  const shortRange = matchesAny(ammoNames, SHORT_RANGE_AMMO);
  const longRange = matchesAny(ammoNames, LONG_RANGE_AMMO);
  const wantsRange = matchesAny(intent, SNIPER_WORDS);
  const wantsClose = matchesAny(intent, BRAWL_WORDS);
  if (wantsRange && shortRange && !longRange) {
    findings.push({
      check: "ammo-role",
      severity: "high",
      text: `purpose reads long-range but the only ammo is short-range (${ammoNames})`,
    });
  }
  if (wantsClose && longRange && !shortRange) {
    findings.push({
      check: "ammo-role",
      severity: "medium",
      text: `purpose reads close-range but the only ammo is long-range (${ammoNames})`,
    });
  }
  if (weapons.length > 0 && charges.length === 0) {
    findings.push({
      check: "ammo-role",
      severity: "high",
      text: `${weapons.length} weapon type(s) and no ammo`,
    });
  }

  // 7. A purpose the fit does not deliver.
  for (const promise of PURPOSE_PROMISES) {
    if (!matchesAny(intent, promise.words)) {
      continue;
    }
    if (promise.groups.some((group) => groupNames.has(group))) {
      continue;
    }
    findings.push({
      check: "unkept-purpose",
      severity: "high",
      text: `purpose mentions ${promise.label} and nothing on the hull delivers it`,
    });
  }

  // 8. A note claiming the empire's own gun while the fit mounts another
  // empire's. Cheap, and it caught a Caldari police frigate flying hybrids in a
  // batch where every other Caldari hull launches missiles.
  const family = WEAPON_FAMILY_BY_HERITAGE[String(doctrine.heritage || "").toLowerCase()];
  if (family && matchesAny(intent, WEAPON_FAMILY_WORDS) && weapons.length > 0) {
    const launches = weapons.some((weapon) => !weapon.isTurret);
    const fitted = family === "missile"
      ? (launches ? "missile" : weapons.find((w) => w.isTurret).groupName)
      : (groupNames.has(family) ? family : (launches ? "missile" : "another turret"));
    if (fitted !== family) {
      findings.push({
        check: "weapon-family",
        severity: "medium",
        text: `the note claims the ${doctrine.heritage} weapon family (${family}) and the fit ` +
          `mounts ${fitted}`,
      });
    }
  }

  return {
    doctrineID: doctrine.doctrineID,
    packageID: doctrine.packageID,
    role: doctrine.packageRole,
    subprofile: doctrine.subprofile || "",
    heritage: doctrine.heritage,
    tier: doctrine.skillTier,
    hull,
    purpose: String(doctrine.purpose || ""),
    moduleCount: modules.length,
    used,
    turretCount,
    launcherCount,
    ammoNames,
    findings,
  };
}

function severityRank(severity) {
  return { high: 0, medium: 1, low: 2 }[severity] ?? 3;
}

function parseArgs(argv) {
  const args = { batch: "", json: false, show: false, check: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--batch") { args.batch = String(argv[index + 1] || "").trim(); index += 1; }
    else if (arg === "--check") { args.check = String(argv[index + 1] || "").trim(); index += 1; }
    else if (arg === "--json") { args.json = true; }
    else if (arg === "--show") { args.show = true; }
    else if (arg === "--help" || arg === "-h") { args.help = true; }
    else { args.unknown = arg; }
  }
  return args;
}

const USAGE = `
Read the imported doctrine packages for intent -- what a validator cannot see.

  node tools/doctrine-fit/reviewPackageFits.js
  node tools/doctrine-fit/reviewPackageFits.js --batch Generalist [--show]
  node tools/doctrine-fit/reviewPackageFits.js --check weapon-size
  node tools/doctrine-fit/reviewPackageFits.js --json

--batch  one of his nine roles, e.g. Generalist, Pirate, "Pirate Fallback", Police
--check  one of weapon-size hardpoints slots mixed-tank no-tank drones ammo-role
         unkept-purpose
--show   print every fit in the batch, not only the ones with findings

Exit code is 0 unless the catalog will not build. Every check here has a
legitimate exception, so this is a worklist rather than a verdict.
`.trim();

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (args.unknown) {
    process.stderr.write(`unknown argument ${args.unknown}\n\n${USAGE}\n`);
    return 2;
  }

  const reference = linkProductModules();
  if (!reference.available) {
    process.stderr.write(
      `no reference data: ${reference.reason}\n` +
      "This needs the generated static tables -- see docs/RUNNING.md.\n",
    );
    return 2;
  }

  let doctrines;
  try {
    doctrines = getPackageDoctrines();
  } catch (error) {
    process.stderr.write(
      `the package catalog would not build: ${error.message}\n` +
      "This needs the generated static tables -- see docs/RUNNING.md.\n",
    );
    return 2;
  }

  const reviews = doctrines
    .filter((doctrine) => !args.batch || doctrine.packageRole === args.batch)
    .map(reviewDoctrine)
    .map((review) => (args.check
      ? { ...review, findings: review.findings.filter((f) => f.check === args.check) }
      : review));

  if (args.json) {
    process.stdout.write(`${JSON.stringify({ reviews }, null, 2)}\n`);
    return 0;
  }

  const byRole = new Map();
  const byCheck = new Map();
  let flagged = 0;
  for (const review of reviews) {
    const role = review.role || "(none)";
    if (!byRole.has(role)) {
      byRole.set(role, { total: 0, flagged: 0 });
    }
    const bucket = byRole.get(role);
    bucket.total += 1;
    if (review.findings.length > 0) {
      bucket.flagged += 1;
      flagged += 1;
    }
    for (const finding of review.findings) {
      byCheck.set(finding.check, (byCheck.get(finding.check) || 0) + 1);
    }
  }

  for (const review of reviews) {
    if (review.findings.length === 0 && !args.show) {
      continue;
    }
    const heading = `${review.packageID}  [${review.role}` +
      `${review.subprofile ? `/${review.subprofile}` : ""}, ${review.tier}]  ` +
      `${review.hull.name} (${review.hull.groupName})`;
    process.stdout.write(`${heading}\n`);
    process.stdout.write(`    purpose: ${review.purpose}\n`);
    if (args.show) {
      process.stdout.write(
        `    slots: ${review.used.high}/${review.hull.high}H ` +
        `${review.used.mid}/${review.hull.mid}M ${review.used.low}/${review.hull.low}L, ` +
        `turrets ${review.turretCount}/${review.hull.turrets}, ` +
        `launchers ${review.launcherCount}/${review.hull.launchers}\n`,
      );
      if (review.ammoNames) {
        process.stdout.write(`    ammo: ${review.ammoNames}\n`);
      }
    }
    const sorted = [...review.findings]
      .sort((left, right) => severityRank(left.severity) - severityRank(right.severity));
    for (const finding of sorted) {
      process.stdout.write(`  ${finding.severity.padEnd(6)} ${finding.check}: ${finding.text}\n`);
    }
    process.stdout.write("\n");
  }

  process.stdout.write(`${reviews.length} fits reviewed, ${flagged} with findings\n\n`);
  process.stdout.write("by role:\n");
  for (const [role, bucket] of [...byRole.entries()].sort((a, b) => b[1].total - a[1].total)) {
    process.stdout.write(`  ${String(role).padEnd(18)} ${String(bucket.total).padStart(4)} fits, ` +
      `${String(bucket.flagged).padStart(4)} flagged\n`);
  }
  process.stdout.write("\nby check:\n");
  for (const [check, count] of [...byCheck.entries()].sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  ${check.padEnd(18)} ${String(count).padStart(4)}\n`);
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { main, reviewDoctrine };
