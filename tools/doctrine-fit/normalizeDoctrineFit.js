"use strict";

// What a doctrine actually flies, with everything else stripped off.
//
// `npcDoctrineFitIntegrity.test.js` proves every doctrine is a **legal** fit.
// That is not the guarantee a refactor needs. A refactor needs "the same fits,
// on the same hulls, with the same modules, ammo, drones and pilot skills as
// before" -- and a fit can change completely while staying legal. Converting
// 240 doctrines from type IDs to names on 2026-08-28 needed exactly that
// question answered and there was no tool in the tree that answered it, so one
// was written as a throwaway script in a gitignored directory. This is that
// pair, promoted, because the doctrine-package import nearly tripled the
// catalog and every pass over it afterwards asks the same question again.
//
// Two rules decide what belongs in the normal form:
//
//   1. **If a spawn would notice it, it is in.** Hull, module types and how
//      many, which slots when the fit names them, ammo and which modules it
//      loads into, drones, defence flights, the pilot's derived skills.
//   2. **If only a reader would notice it, it is out** -- but its *key* is
//      recorded. Bounty, weight, faction, profile blocks and the rest are
//      metadata; a change to one is not a change to the ship. Their names are
//      kept so a field appearing or disappearing is still visible, without
//      their values drowning the signal the fit block carries.
//
// Nothing here requires the governance code. It takes built doctrine objects
// and returns plain data, so it can be called from a test, from the CLI beside
// it, or against a snapshot taken by an older version of the tree.

// Keys whose values are the fit. Everything else on a doctrine is metadata.
const FIT_KEYS = Object.freeze([
  "shipTypeID",
  "hullName",
  "modules",
  "charges",
  "droneBay",
  "defenseFlights",
  "pilotSkills",
]);

function toInt(value) {
  return Math.trunc(Number(value) || 0);
}

function sortedInts(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map(toInt).filter((entry) => entry > 0).sort((left, right) => left - right);
}

function sortedStrings(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((entry) => String(entry || "").trim()).filter(Boolean).sort();
}

// Modules collapse to "this many of this type, in these slots". A fit carrying
// five launchers is five rows in one catalog and one row with `quantity: 5` in
// another, and those are the same ship.
function normalizeModules(modules) {
  const byKey = new Map();
  for (const entry of Array.isArray(modules) ? modules : []) {
    const typeID = toInt(entry && entry.typeID);
    if (typeID <= 0) {
      continue;
    }
    // A fit that names its slots is a stronger statement than one that lets
    // the auto-fitter choose, so the slots are part of the identity when they
    // are there and absent when they are not.
    const flagIDs = sortedInts(
      Array.isArray(entry && entry.flagIDs)
        ? entry.flagIDs
        : (toInt(entry && entry.flagID) > 0 ? [entry.flagID] : []),
    );
    const key = `${typeID}|${flagIDs.join(",")}`;
    const existing = byKey.get(key);
    const quantity = Math.max(1, toInt(entry && entry.quantity) || 1);
    if (existing) {
      existing.quantity += quantity;
      continue;
    }
    byKey.set(key, {
      typeID,
      quantity,
      ...(flagIDs.length > 0 ? { flagIDs } : {}),
    });
  }
  return [...byKey.values()].sort((left, right) => (
    left.typeID - right.typeID ||
    String(left.flagIDs || "").localeCompare(String(right.flagIDs || ""))
  ));
}

// A charge is only the same charge if it loads into the same modules. The
// selector is therefore part of the fit and not a detail of how it was
// authored -- a selectorless row binds to every compatible module on the hull,
// which is a different ship from one that names two launchers.
function normalizeCharges(charges) {
  return (Array.isArray(charges) ? charges : [])
    .map((entry) => {
      const moduleTypeIDs = sortedInts(
        Array.isArray(entry && entry.moduleTypeIDs)
          ? entry.moduleTypeIDs
          : (toInt(entry && entry.moduleTypeID) > 0 ? [entry.moduleTypeID] : []),
      );
      const moduleFlagIDs = sortedInts(
        Array.isArray(entry && entry.moduleFlagIDs)
          ? entry.moduleFlagIDs
          : (toInt(entry && entry.moduleFlagID) > 0 ? [entry.moduleFlagID] : []),
      );
      return {
        typeID: toInt(entry && entry.typeID),
        quantityPerModule: Math.max(
          1,
          toInt(entry && (entry.quantityPerModule !== undefined
            ? entry.quantityPerModule
            : entry.quantity)) || 1,
        ),
        ...(moduleTypeIDs.length > 0 ? { moduleTypeIDs } : {}),
        ...(moduleFlagIDs.length > 0 ? { moduleFlagIDs } : {}),
      };
    })
    .filter((entry) => entry.typeID > 0)
    .sort((left, right) => (
      left.typeID - right.typeID ||
      String(left.moduleTypeIDs || "").localeCompare(String(right.moduleTypeIDs || "")) ||
      String(left.moduleFlagIDs || "").localeCompare(String(right.moduleFlagIDs || ""))
    ));
}

function normalizeDroneBay(droneBay) {
  const byKey = new Map();
  for (const entry of Array.isArray(droneBay) ? droneBay : []) {
    const typeID = toInt(entry && entry.typeID);
    if (typeID <= 0) {
      continue;
    }
    // `role` decides whether a drone is launched to fight or sits in the bay,
    // so two bays holding the same drones under different roles are two
    // different ships.
    const role = String(entry && entry.role || "").trim().toLowerCase();
    const key = `${typeID}|${role}`;
    const existing = byKey.get(key);
    const quantity = Math.max(1, toInt(entry && entry.quantity) || 1);
    if (existing) {
      existing.quantity += quantity;
      continue;
    }
    byKey.set(key, { typeID, quantity, ...(role ? { role } : {}) });
  }
  return [...byKey.values()].sort((left, right) => (
    left.typeID - right.typeID || String(left.role || "").localeCompare(String(right.role || ""))
  ));
}

function normalizeDefenseFlights(defenseFlights) {
  return (Array.isArray(defenseFlights) ? defenseFlights : [])
    .map((entry) => ({
      droneTypeID: toInt(entry && entry.droneTypeID),
      launchCount: Math.max(1, toInt(entry && entry.launchCount) || 1),
      targetSizeClasses: sortedStrings(entry && entry.targetSizeClasses),
    }))
    .filter((entry) => entry.droneTypeID > 0)
    .sort((left, right) => (
      left.droneTypeID - right.droneTypeID || left.launchCount - right.launchCount
    ));
}

// Skills as `typeID: level`, and deliberately without their names or their
// `sources`. The name is looked up from the same registry the type ID came
// from, so it cannot disagree; the provenance is bookkeeping about why a skill
// is there, and a pilot with Astrogeology IV flies identically whether the
// reason was recorded or not.
function normalizePilotSkills(pilotSkills) {
  const levels = {};
  for (const entry of Array.isArray(pilotSkills) ? pilotSkills : []) {
    const typeID = toInt(entry && entry.typeID);
    if (typeID <= 0) {
      continue;
    }
    levels[typeID] = Math.max(levels[typeID] || 0, toInt(entry && entry.level));
  }
  // Rebuilt in numeric key order, so key ordering can never read as a change.
  const ordered = {};
  for (const typeID of Object.keys(levels).map(Number).sort((left, right) => left - right)) {
    ordered[typeID] = levels[typeID];
  }
  return ordered;
}

// One doctrine, reduced to what a spawn flies plus the names of the fields it
// carries beside that.
function normalizeDoctrineFit(doctrine) {
  const source = doctrine && typeof doctrine === "object" ? doctrine : {};
  const metadataKeys = Object.keys(source)
    .filter((key) => !FIT_KEYS.includes(key) && key !== "doctrineID")
    .sort();
  return {
    shipTypeID: toInt(source.shipTypeID),
    hullName: String(source.hullName || "").trim(),
    modules: normalizeModules(source.modules),
    charges: normalizeCharges(source.charges),
    drones: normalizeDroneBay(source.droneBay),
    defenseFlights: normalizeDefenseFlights(source.defenseFlights),
    pilotSkills: normalizePilotSkills(source.pilotSkills),
    metadataKeys,
  };
}

// `[{ key, file, doctrines }]` from the catalog registry -> `{ doctrineID: fit }`.
// Flat rather than grouped by catalog on purpose: moving a doctrine from one
// catalog to another does not change the ship, and a snapshot that says it did
// is a snapshot that cries wolf during exactly the refactors this exists for.
function snapshotCatalogs(catalogs) {
  const fits = {};
  const duplicates = [];
  for (const catalog of Array.isArray(catalogs) ? catalogs : []) {
    for (const doctrine of Array.isArray(catalog && catalog.doctrines) ? catalog.doctrines : []) {
      const doctrineID = String(doctrine && doctrine.doctrineID || "").trim();
      if (!doctrineID) {
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(fits, doctrineID)) {
        duplicates.push(doctrineID);
        continue;
      }
      fits[doctrineID] = normalizeDoctrineFit(doctrine);
    }
  }
  const ordered = {};
  for (const doctrineID of Object.keys(fits).sort()) {
    ordered[doctrineID] = fits[doctrineID];
  }
  return { fits: ordered, duplicates: duplicates.sort() };
}

function stableStringify(value) {
  return JSON.stringify(value);
}

// The fit halves of two snapshots, compared. Metadata key changes come back in
// their own bucket so an added field does not read as 240 changed ships.
function diffSnapshots(before, after) {
  const beforeFits = (before && before.fits) || {};
  const afterFits = (after && after.fits) || {};
  const added = [];
  const removed = [];
  const changed = [];
  const metadataOnly = [];

  for (const doctrineID of Object.keys(afterFits).sort()) {
    if (!Object.prototype.hasOwnProperty.call(beforeFits, doctrineID)) {
      added.push(doctrineID);
    }
  }
  for (const doctrineID of Object.keys(beforeFits).sort()) {
    if (!Object.prototype.hasOwnProperty.call(afterFits, doctrineID)) {
      removed.push(doctrineID);
      continue;
    }
    const left = beforeFits[doctrineID];
    const right = afterFits[doctrineID];
    const fitFields = [];
    for (const field of ["shipTypeID", "hullName", "modules", "charges", "drones",
      "defenseFlights", "pilotSkills"]) {
      if (stableStringify(left[field]) !== stableStringify(right[field])) {
        fitFields.push(field);
      }
    }
    if (fitFields.length > 0) {
      changed.push({
        doctrineID,
        fields: fitFields,
        before: Object.fromEntries(fitFields.map((field) => [field, left[field]])),
        after: Object.fromEntries(fitFields.map((field) => [field, right[field]])),
      });
      continue;
    }
    const keysBefore = left.metadataKeys || [];
    const keysAfter = right.metadataKeys || [];
    if (stableStringify(keysBefore) !== stableStringify(keysAfter)) {
      metadataOnly.push({
        doctrineID,
        addedKeys: keysAfter.filter((key) => !keysBefore.includes(key)),
        removedKeys: keysBefore.filter((key) => !keysAfter.includes(key)),
      });
    }
  }

  return {
    added,
    removed,
    changed,
    metadataOnly,
    // What a caller asserts on. Metadata key drift is reported and is not a
    // fit change, so it does not fail anything by itself.
    fitChanged: added.length > 0 || removed.length > 0 || changed.length > 0,
  };
}

// One line per difference, in the words the person reading the failure needs.
function describeDiff(diff) {
  const lines = [];
  for (const doctrineID of diff.removed) {
    lines.push(`  - ${doctrineID}: gone from the tree`);
  }
  for (const doctrineID of diff.added) {
    lines.push(`  + ${doctrineID}: new, no baseline to compare against`);
  }
  for (const entry of diff.changed) {
    lines.push(`  ~ ${entry.doctrineID}: ${entry.fields.join(", ")} changed`);
    for (const field of entry.fields) {
      lines.push(`      was ${stableStringify(entry.before[field])}`);
      lines.push(`      now ${stableStringify(entry.after[field])}`);
    }
  }
  for (const entry of diff.metadataOnly) {
    const parts = [];
    if (entry.addedKeys.length > 0) {
      parts.push(`+${entry.addedKeys.join(" +")}`);
    }
    if (entry.removedKeys.length > 0) {
      parts.push(`-${entry.removedKeys.join(" -")}`);
    }
    lines.push(`  . ${entry.doctrineID}: same ship, metadata keys ${parts.join(" ")}`);
  }
  return lines.join("\n");
}

module.exports = {
  FIT_KEYS,
  describeDiff,
  diffSnapshots,
  normalizeDoctrineFit,
  snapshotCatalogs,
};
