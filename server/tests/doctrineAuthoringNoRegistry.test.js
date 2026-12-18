"use strict";

// Authoring a doctrine in a process that has no item registry.
//
// Static reference data is generated and not in git, so a fresh checkout, a
// tooling script and every database-less verify run see an empty item table.
// `hasItemRegistry` exists for exactly that case and the module's contract is
// that derived work is skipped rather than failed -- `derivePilotSkills` and
// `finalizeDoctrine` both honour it.
//
// `defineDoctrine` did not: it resolved the hull name unconditionally, so
// reading any catalog without generated data threw on its first hull. In the
// verify suite's runs that surfaced as twenty `no published item named "Rokh"`
// warnings in two seconds -- one per abyssal maintenance tick, each one a tick
// that did no work.
//
// This file must NOT link reference data. The name index is memoized per
// process, so a registry linked by any other assertion here would make the
// whole file test the wrong thing.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  DoctrineAuthoringError,
  defineDoctrine,
  defineLazyTypes,
  itemTypeIDByName,
} = require(path.join(
  repoRoot,
  "server/src/space/npc/governance/doctrineAuthoring",
));

// If the process somehow does have a registry, these assertions prove nothing.
// Asking for a hull by name is the cheapest way to find out, and it builds the
// same memoized index everything below reads.
function registryIsLoaded() {
  try {
    return Number(itemTypeIDByName("Rokh")) > 0;
  } catch {
    return false;
  }
}

const skip = registryIsLoaded()
  ? "an item registry is loaded; this file only means anything without one"
  : false;

test("a doctrine authored by hull name loads without an item registry", { skip }, () => {
  const doctrine = defineDoctrine({
    doctrineID: "rokh_without_a_registry",
    hull: "Rokh",
    modules: ["425mm Railgun II x8"],
    charges: { "425mm Railgun II": "Javelin L x100" },
  });

  assert.equal(doctrine.doctrineID, "rokh_without_a_registry");
  // Inert, and honest about it: the name is carried, nothing is claimed to
  // have resolved, and the shape is the one every consumer already reads.
  assert.equal(doctrine.hullName, "Rokh");
  assert.equal(doctrine.shipTypeID, 0);
  assert.deepEqual(doctrine.modules, []);
  assert.deepEqual(doctrine.charges, []);
  assert.deepEqual(doctrine.pilotSkills, []);
});

test("a lazy type table reads as zeros without a registry", { skip }, () => {
  // This is what let `industrialMiningCrewCatalog.js` stop destructuring the
  // industrial catalog's `TYPE` at require time. Three fast-lane suites load
  // that file with no reference data linked, and a table that threw on read
  // would take all three with it.
  const TYPE = defineLazyTypes({ VENTURE: "Venture", HULK: "Hulk" });
  assert.equal(TYPE.VENTURE, 0);
  assert.equal(TYPE.HULK, 0);
  // Zero rather than absent: the shape is the one a caller already reads, and
  // it matches `shipTypeID: 0` on an inert doctrine.
  assert.deepEqual(Object.keys(TYPE), ["VENTURE", "HULK"]);
});

test("authoring mistakes the registry has no opinion on still refuse to load", { skip }, () => {
  // Fleet metadata is checked against a fixed vocabulary, not against items,
  // so a missing registry is no reason to stop checking it.
  assert.throws(
    () => defineDoctrine({
      doctrineID: "bad_fleet_role",
      hull: "Rokh",
      fleetRole: "not-a-role",
    }),
    DoctrineAuthoringError,
  );
  assert.throws(
    () => defineDoctrine({ hull: "Rokh" }),
    DoctrineAuthoringError,
  );
});
