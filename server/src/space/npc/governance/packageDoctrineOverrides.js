"use strict";

// Our corrections to the imported doctrine authority, declared one at a time.
//
// ## Why this file exists rather than an edit to the authority file
//
// `authority/current-doctrine-authority-v2.json` is Dhaginator's, and the whole
// value of the import is that the next candidate of it is a **file swap**. A fix
// typed into that file, or into `packageDoctrineCatalog.js`, is a fix his next
// revision silently deletes -- and silently is the operative word, because
// nothing would go red. So corrections live here, outside his file, applied to
// his records on the way in.
//
// ## The precondition is the whole design
//
// Every correction declares what the upstream record must currently look like
// for the correction to make sense. If a newer authority file already fixes the
// defect -- or changes the record in some way this correction did not anticipate
// -- the precondition fails, **the correction is skipped**, and the skip lands in
// `getOverrideReport()`.
//
// Skipping rather than throwing is deliberate: an authority swap should not stop
// the world from booting. `packageDoctrineOverrides.test.js` asserts every
// declared correction applied, so a swap that obsoletes one is red in the fast
// lane with a message telling you to delete it, which is the moment you want to
// hear about it.
//
// An obsolete correction is meant to be deleted, not kept as history. The
// changelog and the work tracker are where the history lives.
//
// ## What is corrected, and what deliberately is not
//
// Found by `tools/doctrine-fit/reviewPackageFits.js` reading all 416 fits on
// 2026-08-29. Two findings, eleven records:
//
// **Ten anti-pirate tackle fits promise a web in their own note and seven of
// them can carry one.** The other three are entry-tier frigates that physically
// cannot: the Rifter has three of three mids filled, the Punisher two of two,
// and the Incursus clears its mid but is 8 CPU over with the cheapest web in the
// game. Those three keep the fit they were authored with and lose the promise
// instead, because degrading an entry frigate's tank or prop to satisfy a
// sentence is a worse fit bought with a text string.
//
// **One Caldari police frigate flies railguns under a note claiming Caldari fly
// missiles.** The Merlin has **zero launcher hardpoints** in client build
// 3396210, so the fit could not have been wrong in the way it looked: the hull
// cannot launch anything. The correction is the hull. It becomes a Kestrel --
// four launchers, four mids, the hull the Caldari ratter ladder already uses at
// this tier -- refitted as the tackle version of that ratter fit.
//
// Left alone on purpose: `police-minmatar-ratter-security-patrol-specialist`
// mounts missiles under a note claiming the Minmatar projectile family. The
// Typhoon is a genuine Minmatar missile battleship and it is the note that
// over-claims, which is not worth a correction.

const path = require("path");

// EVE's own slot flags. Mid slots are 19-26; a module row carries the one it was
// fitted to. See packageDoctrineCatalog.js for the rest of the ranges.
const FIRST_MID_FLAG = 19;
const LAST_MID_FLAG = 26;

// The cheapest web in the game, and the one the six anti-pirate fits that were
// authored correctly already carry. Using the same module keeps the ten that end
// up with a web identical to the six that always had one.
const STASIS_WEBIFIER = Object.freeze({
  name: "Fleeting Compact Stasis Webifier",
  typeID: 4027,
});

const WEB_NOTE = "The disruptor and web keep the target from escaping.";
const POINT_ONLY_NOTE = "The disruptor keeps the target from escaping.";
const WEAPON_FAMILY_NOTE = "The hull follows the empire's normal weapon family.";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function moduleNames(record) {
  return (Array.isArray(record.modules) ? record.modules : [])
    .map((entry) => String(entry && entry.name || ""));
}

function hasWeb(record) {
  return moduleNames(record).some((name) => /Stasis Web/i.test(name));
}

function notes(record) {
  return Array.isArray(record.gameplayNotes) ? record.gameplayNotes : [];
}

function firstFreeMidFlag(record) {
  const used = new Set(
    (Array.isArray(record.modules) ? record.modules : [])
      .map((entry) => Math.trunc(Number(entry && entry.flagID) || 0))
      .filter((flagID) => flagID >= FIRST_MID_FLAG && flagID <= LAST_MID_FLAG),
  );
  for (let flagID = FIRST_MID_FLAG; flagID <= LAST_MID_FLAG; flagID += 1) {
    if (!used.has(flagID)) {
      return flagID;
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Correction 1: the seven tackle fits that can carry the web their note promises
// ---------------------------------------------------------------------------

// Measured 2026-08-29 by splicing a web into each and running the strict
// validator over all 416: these seven pass, and the three entry frigates below
// do not. The hull each one is expected to be is asserted so a candidate that
// re-hulls one of them stops rather than fitting a web to something else.
const WEB_TARGETS = Object.freeze({
  "police-caldari-anti-pirate-response-entry": "Kestrel",
  "police-caldari-anti-pirate-response-competent": "Caracal",
  "police-caldari-anti-pirate-response-experienced": "Drake",
  "police-caldari-anti-pirate-response-specialist": "Cerberus",
  "police-minmatar-anti-pirate-response-competent": "Rupture",
  "police-minmatar-anti-pirate-response-experienced": "Hurricane",
  "police-minmatar-anti-pirate-response-specialist": "Vagabond",
});

// The Caldari entry record is re-hulled to a Kestrel by correction 3 before this
// one runs, which is why it expects a Kestrel rather than the Merlin the
// authority file carries. Order is declaration order; see applyPackageOverrides.
function webCorrection(packageID, expectedHull) {
  return {
    packageID,
    summary: `fit ${STASIS_WEBIFIER.name}, which this record's own note promises`,
    expect(record) {
      if (hasWeb(record)) {
        return "already carries a web upstream";
      }
      if (!notes(record).includes(WEB_NOTE)) {
        return "no longer promises a web in its notes";
      }
      const hullName = String(record.hull && record.hull.name || "");
      if (hullName !== expectedHull) {
        return `is a ${hullName || "hull with no name"} now, not the ${expectedHull} this was measured against`;
      }
      if (firstFreeMidFlag(record) === 0) {
        return "has no free mid slot";
      }
      return null;
    },
    apply(record) {
      const corrected = clone(record);
      corrected.modules.push({ ...STASIS_WEBIFIER, flagID: firstFreeMidFlag(corrected) });
      return corrected;
    },
  };
}

// ---------------------------------------------------------------------------
// Correction 2: the three entry frigates that cannot, and stop claiming they can
// ---------------------------------------------------------------------------

// A Rifter fills three of three mids, a Punisher two of two, and an Incursus is
// 8 CPU over with the cheapest web there is. An entry-tier frigate carrying a
// prop mod, a tank and a point has nothing left, which is a fact about frigates
// rather than a defect. So the note drops the half of the promise the hull
// cannot keep, and the fit is untouched.
const POINT_ONLY_TARGETS = Object.freeze({
  "police-minmatar-anti-pirate-response-entry": "Rifter",
  "police-gallente-anti-pirate-response-entry": "Incursus",
  "police-amarr-anti-pirate-response-entry": "Punisher",
});

function pointOnlyNoteCorrection(packageID, expectedHull) {
  return {
    packageID,
    summary: "drop the web from the note; this hull has no room for one",
    expect(record) {
      if (!notes(record).includes(WEB_NOTE)) {
        return "no longer promises a web in its notes";
      }
      if (hasWeb(record)) {
        return "carries a web upstream now, so the note is kept rather than corrected";
      }
      const hullName = String(record.hull && record.hull.name || "");
      if (hullName !== expectedHull) {
        return `is a ${hullName || "hull with no name"} now, not the ${expectedHull} this was measured against`;
      }
      return null;
    },
    apply(record) {
      const corrected = clone(record);
      corrected.gameplayNotes = notes(corrected)
        .map((note) => (note === WEB_NOTE ? POINT_ONLY_NOTE : note));
      return corrected;
    },
  };
}

// ---------------------------------------------------------------------------
// Correction 3: the Merlin that cannot fly the missiles its note claims
// ---------------------------------------------------------------------------

// The Merlin has three turret hardpoints and no launcher hardpoints, so the
// railguns were never the mistake -- the hull was. This is the tackle version of
// `police-caldari-ratter-security-patrol-entry`, which is the same empire, the
// same tier and the same Kestrel: its launchers, its ammo, its damage control
// and its rigs, with this record's own tackle mids in place of the ratter's
// shield hardener. The fourth mid is left free and correction 1 puts the web
// in it.
//
// **One thing the ratter fit has and this one cannot afford.** Measured on
// 2026-08-29: a point and a web cost 52 CPU where the ratter's hardener costs
// 27, and the Ballistic Control System that fills the ratter's second low costs
// 35 more than a Kestrel has left -- the fit lands at 217.8 against an output of
// 207. So the damage mod goes and an Overdrive Injector System I takes the low,
// which is free on both CPU and grid and is the module that actually serves
// "catch and stop". A tackle frigate trades its damage mod for its tackle; that
// is the same trade the three entry frigates in correction 2 lost outright.
const MERLIN_PACKAGE_ID = "police-caldari-anti-pirate-response-entry";

const KESTREL_HULL = Object.freeze({ name: "Kestrel", typeID: 602 });

const KESTREL_MODULES = Object.freeze([
  Object.freeze({ flagID: 27, name: "Light Missile Launcher I", typeID: 499 }),
  Object.freeze({ flagID: 28, name: "Light Missile Launcher I", typeID: 499 }),
  Object.freeze({ flagID: 29, name: "Light Missile Launcher I", typeID: 499 }),
  Object.freeze({ flagID: 30, name: "Light Missile Launcher I", typeID: 499 }),
  Object.freeze({ flagID: 19, name: "1MN Monopropellant Enduring Afterburner", typeID: 6003 }),
  Object.freeze({ flagID: 20, name: "Small F-S9 Regolith Compact Shield Extender", typeID: 8521 }),
  Object.freeze({ flagID: 21, name: "Initiated Compact Warp Disruptor", typeID: 5405 }),
  Object.freeze({ flagID: 11, name: "IFFA Compact Damage Control", typeID: 5839 }),
  Object.freeze({ flagID: 12, name: "Overdrive Injector System I", typeID: 1244 }),
  Object.freeze({ flagID: 92, name: "Small Core Defense Field Extender I", typeID: 31788 }),
  Object.freeze({ flagID: 93, name: "Small Core Defense Field Extender I", typeID: 31788 }),
]);

const KESTREL_CHARGES = Object.freeze([27, 28, 29, 30].map((flagID) => Object.freeze({
  flagID,
  name: "Scourge Light Missile",
  typeID: 210,
  quantity: 40,
})));

// The gunnery half of the Merlin pilot's training is worthless on a Kestrel and
// the missile half is missing. These are the ratter Kestrel's own skills at the
// same tier, plus Propulsion Jamming, which the Merlin carried for its point and
// the ratter has no use for.
const KESTREL_SKILLS_ADDED = Object.freeze([
  Object.freeze({ skillName: "Light Missiles", level: 1 }),
  Object.freeze({ skillName: "Missile Launcher Operation", level: 2 }),
  Object.freeze({ skillName: "Tactical Shield Manipulation", level: 1 }),
]);

const KESTREL_SKILLS_REMOVED = Object.freeze([
  "Small Hybrid Turret",
  "Motion Prediction",
  "Rapid Firing",
  "Sharpshooter",
]);

const MERLIN_HULL_CORRECTION = Object.freeze({
  packageID: MERLIN_PACKAGE_ID,
  summary: "re-hull the Merlin to a Kestrel; a Merlin has no launcher hardpoints",
  expect(record) {
    const hullName = String(record.hull && record.hull.name || "");
    if (hullName !== "Merlin") {
      return `is a ${hullName || "hull with no name"} now, not the Merlin this correction was written for`;
    }
    if (!notes(record).includes(WEAPON_FAMILY_NOTE)) {
      return "no longer claims the empire's normal weapon family";
    }
    if (!moduleNames(record).some((name) => /Railgun/i.test(name))) {
      return "no longer mounts railguns";
    }
    return null;
  },
  apply(record) {
    const corrected = clone(record);
    corrected.hull = { ...corrected.hull, ...KESTREL_HULL };
    corrected.modules = clone(KESTREL_MODULES);
    corrected.charges = clone(KESTREL_CHARGES);
    const removed = new Set(KESTREL_SKILLS_REMOVED);
    const skills = (Array.isArray(corrected.assignedSkills) ? corrected.assignedSkills : [])
      .filter((entry) => !removed.has(String(entry && entry.skillName || "")));
    const held = new Set(skills.map((entry) => String(entry && entry.skillName || "")));
    for (const skill of KESTREL_SKILLS_ADDED) {
      if (!held.has(skill.skillName)) {
        // `sources` is his provenance field and this level is ours, so it says
        // so rather than borrowing a prerequisite chain it did not come from.
        skills.push({ ...skill, sources: ["override:package-doctrine-overrides"] });
      }
    }
    corrected.assignedSkills = skills;
    return corrected;
  },
});

// ---------------------------------------------------------------------------

// Declaration order is application order, and correction 3 runs before the web
// goes into the Kestrel it produces.
// Frozen gun-hull drone additions. A changed upstream hull or non-empty bay
// needs review rather than silently overwriting the next authority revision.
const GUN_HULL_DRONE_CORRECTIONS = Object.freeze({
  "police-caldari-anti-pirate-response-competent": {
    "hull": "Caracal",
    "drones": "Hornet I x2"
  },
  "police-caldari-anti-pirate-response-experienced": {
    "hull": "Drake",
    "drones": "Hornet II x5"
  },
  "police-caldari-anti-pirate-response-specialist": {
    "hull": "Cerberus",
    "drones": "Hornet II x3"
  },
  "police-caldari-ratter-security-patrol-competent": {
    "hull": "Caracal",
    "drones": "Hornet I x2"
  },
  "police-caldari-ratter-security-patrol-experienced": {
    "hull": "Drake",
    "drones": "Hornet II x5"
  },
  "police-caldari-ratter-security-patrol-specialist": {
    "hull": "Raven",
    "drones": "Vespa II x5"
  },
  "police-caldari-heavy-response-entry": {
    "hull": "Drake",
    "drones": "Hornet I x5"
  },
  "police-caldari-heavy-response-competent": {
    "hull": "Raven",
    "drones": "Vespa I x5"
  },
  "police-caldari-heavy-response-experienced": {
    "hull": "Raven Navy Issue",
    "drones": "Vespa II x5"
  },
  "police-caldari-heavy-response-specialist": {
    "hull": "Golem",
    "drones": "Hornet II x5"
  },
  "police-minmatar-anti-pirate-response-competent": {
    "hull": "Rupture",
    "drones": "Warrior I x5"
  },
  "police-minmatar-anti-pirate-response-experienced": {
    "hull": "Hurricane",
    "drones": "Warrior II x5"
  },
  "police-minmatar-anti-pirate-response-specialist": {
    "hull": "Vagabond",
    "drones": "Warrior II x5"
  },
  "police-minmatar-ratter-security-patrol-competent": {
    "hull": "Rupture",
    "drones": "Warrior I x5"
  },
  "police-minmatar-ratter-security-patrol-experienced": {
    "hull": "Hurricane",
    "drones": "Warrior II x5"
  },
  "police-minmatar-ratter-security-patrol-specialist": {
    "hull": "Typhoon",
    "drones": "Valkyrie II x5"
  },
  "police-minmatar-heavy-response-entry": {
    "hull": "Hurricane",
    "drones": "Warrior I x5"
  },
  "police-minmatar-heavy-response-competent": {
    "hull": "Typhoon",
    "drones": "Valkyrie I x5"
  },
  "police-minmatar-heavy-response-experienced": {
    "hull": "Tempest Fleet Issue",
    "drones": "Valkyrie II x5"
  },
  "police-minmatar-heavy-response-specialist": {
    "hull": "Vargur",
    "drones": "Valkyrie II x5"
  },
  "police-amarr-anti-pirate-response-competent": {
    "hull": "Omen",
    "drones": "Acolyte I x5"
  },
  "police-amarr-anti-pirate-response-experienced": {
    "hull": "Harbinger",
    "drones": "Infiltrator II x5"
  },
  "police-amarr-anti-pirate-response-specialist": {
    "hull": "Zealot",
    "drones": "Acolyte II x5"
  },
  "police-amarr-ratter-security-patrol-competent": {
    "hull": "Omen",
    "drones": "Acolyte I x5"
  },
  "police-amarr-ratter-security-patrol-experienced": {
    "hull": "Harbinger",
    "drones": "Infiltrator II x5"
  },
  "police-amarr-ratter-security-patrol-specialist": {
    "hull": "Apocalypse",
    "drones": "Infiltrator II x5"
  },
  "police-amarr-heavy-response-entry": {
    "hull": "Harbinger",
    "drones": "Infiltrator I x5"
  },
  "police-amarr-heavy-response-competent": {
    "hull": "Apocalypse",
    "drones": "Infiltrator I x5"
  },
  "police-amarr-heavy-response-experienced": {
    "hull": "Apocalypse Navy Issue",
    "drones": "Infiltrator II x5"
  },
  "police-amarr-heavy-response-specialist": {
    "hull": "Paladin",
    "drones": "Acolyte II x5"
  },
  "generalist-angel-entry-combat-episode": {
    "hull": "Dramiel",
    "drones": "Warrior I x3"
  },
  "generalist-angel-competent-combat-episode": {
    "hull": "Dramiel",
    "drones": "Warrior I x3"
  },
  "generalist-angel-experienced-combat-episode": {
    "hull": "Dramiel",
    "drones": "Warrior II x3"
  },
  "generalist-angel-specialist-combat-episode": {
    "hull": "Dramiel",
    "drones": "Warrior II x3"
  },
  "generalist-blood-entry-combat-episode": {
    "hull": "Cruor",
    "drones": "Acolyte I x2"
  },
  "generalist-blood-competent-combat-episode": {
    "hull": "Cruor",
    "drones": "Acolyte I x2"
  },
  "generalist-blood-experienced-combat-episode": {
    "hull": "Cruor",
    "drones": "Acolyte II x2"
  },
  "generalist-blood-specialist-combat-episode": {
    "hull": "Cruor",
    "drones": "Acolyte II x2"
  },
  "pirate-angel-roamer-entry": {
    "hull": "Dramiel",
    "drones": "Warrior I x3"
  },
  "pirate-angel-loot-scooper-entry": {
    "hull": "Dramiel",
    "drones": "Warrior I x3"
  },
  "pirate-angel-lowsec-gatecamp-entry": {
    "hull": "Dramiel",
    "drones": "Warrior I x3"
  },
  "pirate-angel-salvager-entry": {
    "hull": "Dramiel",
    "drones": "Warrior I x3"
  },
  "pirate-blood-roamer-entry": {
    "hull": "Cruor",
    "drones": "Acolyte I x2"
  },
  "pirate-blood-loot-scooper-entry": {
    "hull": "Cruor",
    "drones": "Acolyte I x2"
  },
  "pirate-blood-lowsec-gatecamp-entry": {
    "hull": "Cruor",
    "drones": "Acolyte I x2"
  },
  "pirate-blood-salvager-entry": {
    "hull": "Cruor",
    "drones": "Acolyte I x2"
  }
});
function droneCorrection(packageID, spec) {
  return {
    packageID,
    summary: "Owner choice B: racial combat drones for " + spec.hull,
    expect(record) {
      if (record.hull?.name !== spec.hull) return "the reviewed hull changed";
      if (record.drones?.length) return "the authority now authors a drone bay";
      return null;
    },
    apply(record) {
      const { itemTypeIDByName, parseQuantifiedName, derivePilotSkills } = require("./doctrineAuthoring");
      const corrected = clone(record);
      const { name, quantity } = parseQuantifiedName(spec.drones);
      const typeID = itemTypeIDByName(name, packageID + " combat drones");
      corrected.drones = [{ typeID, name, quantity, purpose: "combat", active: true }];
      const skills = new Map((corrected.assignedSkills || []).map(s => [s.skillTypeID, s]));
      for (const skill of derivePilotSkills([typeID], { common: false, levelFloor: 1,
        extraSkills: { Drones: quantity } })) {
        const previous = skills.get(skill.typeID);
        skills.set(skill.typeID, { skillTypeID: skill.typeID, skillName: skill.name,
          level: Math.max(previous?.level || 0, skill.level),
          sources: [...new Set([...(previous?.sources || []), "override:gun-hull-drones-20261103"])] });
      }
      corrected.assignedSkills = [...skills.values()];
      return corrected;
    },
  };
}

const CORRECTIONS = Object.freeze([
  MERLIN_HULL_CORRECTION,
  ...Object.entries(GUN_HULL_DRONE_CORRECTIONS).map(([id, spec]) => droneCorrection(id, spec)),
  ...Object.entries(WEB_TARGETS).map(([packageID, hull]) => webCorrection(packageID, hull)),
  ...Object.entries(POINT_ONLY_TARGETS)
    .map(([packageID, hull]) => pointOnlyNoteCorrection(packageID, hull)),
]);

let lastReport = null;

/**
 * Apply every declared correction to a list of authority records.
 *
 * Returns a new list; the records handed in are not mutated, because they come
 * out of `require()` of the authority JSON and are shared with everything else
 * that reads it.
 */
function applyPackageOverrides(records) {
  const source = Array.isArray(records) ? records : [];
  const byPackageID = new Map(source.map((record, index) => [String(record && record.id || ""), index]));
  const output = source.slice();
  const applied = [];
  const skipped = [];

  for (const correction of CORRECTIONS) {
    const index = byPackageID.get(correction.packageID);
    if (index === undefined) {
      skipped.push({
        packageID: correction.packageID,
        summary: correction.summary,
        reason: "no record with this package id",
      });
      continue;
    }
    const record = output[index];
    const objection = correction.expect(record);
    if (objection) {
      skipped.push({ packageID: correction.packageID, summary: correction.summary, reason: objection });
      continue;
    }
    output[index] = correction.apply(record);
    applied.push({ packageID: correction.packageID, summary: correction.summary });
  }

  lastReport = Object.freeze({
    declared: CORRECTIONS.length,
    applied: Object.freeze(applied.map((entry) => Object.freeze(entry))),
    skipped: Object.freeze(skipped.map((entry) => Object.freeze(entry))),
  });
  return output;
}

/**
 * What the last `applyPackageOverrides` did. Null before the catalog has built.
 *
 * A non-empty `skipped` means an authority swap has moved out from under a
 * correction -- either it fixed the defect upstream, in which case delete the
 * correction, or it changed the record in a way nobody has looked at yet.
 */
function getOverrideReport() {
  return lastReport;
}

function listDeclaredCorrections() {
  return Object.freeze(CORRECTIONS.map((correction) => Object.freeze({
    packageID: correction.packageID,
    summary: correction.summary,
  })));
}

module.exports = {
  applyPackageOverrides,
  getOverrideReport,
  listDeclaredCorrections,
  POINT_ONLY_NOTE,
  STASIS_WEBIFIER,
  WEB_NOTE,
};
