"use strict";

// The imported doctrine packages, and the claims the import rests on.
//
// `npcDoctrineFitIntegrity.test.js` already sweeps these 416 for legality --
// registering the catalog is what covers it, and no test here repeats that.
// What this file guards is the part the sweep cannot see: that the import is
// still reading his file rather than a copy of it that has drifted, that every
// name still resolves to the type ID he recorded beside it, and that the three
// things worth having came across intact.
//
// The item this was written for put "write the real version of the band probe
// as a test on day one" first, so that "all 416 are legal in our validator"
// stays true rather than having been true once.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const governancePath = path.join(repoRoot, "server", "src", "space", "npc", "governance");

const catalog = require(path.join(governancePath, "packageDoctrineCatalog"));
const {
  itemNameByTypeID,
  itemTypeIDByName,
  STRICT_VALIDATION_OPTIONS,
} = require(path.join(governancePath, "doctrineAuthoring"));
const { validateDoctrine } = require(path.join(governancePath, "npcDoctrineGovernance"));
const {
  isAuthorableRole,
  isDeclaredSkillTier,
  isDeclaredSubprofile,
} = require(path.join(governancePath, "roleTaxonomy"));

// What the authority file says about itself. Asserted rather than described, so
// swapping in a later candidate of his fails here with the numbers side by side
// instead of quietly importing a different universe.
const EXPECTED_SCHEMA = "x-eve.law33.current-doctrine-authority.v2";
const EXPECTED_RECORDS = 416;
const EXPECTED_CLIENT_BUILD = 3396210;

test("the authority file is the candidate this import was measured against", () => {
  const provenance = catalog.getAuthorityProvenance();
  assert.equal(provenance.schema, EXPECTED_SCHEMA);
  assert.equal(provenance.recordCount, EXPECTED_RECORDS);
  assert.equal(provenance.clientBuild, EXPECTED_CLIENT_BUILD);
  // His own composition, which is a second opinion on the same file.
  assert.equal(provenance.composition.currentPackages, EXPECTED_RECORDS);
  assert.equal(provenance.composition.validationFailed, 0);
  // The four rules without which 80 Pirate Fallback records read as duplicates
  // of the 80 Pirate ones.
  assert.deepEqual(
    Object.keys(provenance.packageUseRules).sort(),
    ["Generalist", "Pirate Fallback", "Police Heavy Response", "Transporter"],
  );
});

test("all 416 packages build, and every one is legal in our own validator", { skip }, () => {
  const doctrines = catalog.getPackageDoctrines();
  assert.equal(doctrines.length, EXPECTED_RECORDS);

  const failures = [];
  for (const doctrine of doctrines) {
    const result = validateDoctrine(doctrine, STRICT_VALIDATION_OPTIONS);
    if (!result.success) {
      failures.push(`${doctrine.doctrineID}: ${result.errorMsg} ${JSON.stringify(result.data)}`);
    }
  }
  assert.deepEqual(failures, [], `${failures.length} of ${doctrines.length} would be refused`);
});

// The claim the whole import rests on: his names and his type IDs agree with
// ours. `resolveAgreedTypeID` refuses at load when they do not, so this test is
// really asserting that the check is reachable and not vacuous -- a catalog
// that resolved nothing would also raise no disagreement.
test("every name in the packages resolves here to the type ID he recorded", { skip }, () => {
  const provenance = catalog.getAuthorityProvenance();
  assert.ok(provenance.recordCount > 0);

  const authority = require(catalog.AUTHORITY_PATH);
  const seen = new Set();
  let checked = 0;
  for (const record of authority.records) {
    const entries = [
      record.hull,
      ...(record.modules || []),
      ...(record.charges || []),
      ...(record.drones || []),
      ...(record.cargo || []),
    ];
    for (const entry of entries) {
      const key = `${entry.typeID}|${entry.name}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      checked += 1;
      assert.equal(
        itemTypeIDByName(entry.name, "package import test"),
        entry.typeID,
        `"${entry.name}" is ${entry.typeID} in the authority file and ` +
          `${itemNameByTypeID(entry.typeID)} here`,
      );
    }
  }
  assert.ok(checked > 250, `only ${checked} distinct references checked -- expected 300-odd`);
});

test("every package declares a role, subprofile and skill tier the taxonomy knows",
  { skip }, () => {
    const undeclared = [];
    for (const doctrine of catalog.getPackageDoctrines()) {
      if (!isAuthorableRole(doctrine.role)) {
        undeclared.push(`${doctrine.doctrineID}: role ${doctrine.role}`);
      }
      if (!isDeclaredSubprofile(doctrine.role, doctrine.subprofile)) {
        undeclared.push(`${doctrine.doctrineID}: subprofile ${doctrine.subprofile}`);
      }
      // Unlike the 240 authored before the axis existed, every imported package
      // has a tier and an unset one would be data lost on the way in.
      if (!doctrine.skillTier || !isDeclaredSkillTier(doctrine.skillTier)) {
        undeclared.push(`${doctrine.doctrineID}: skillTier ${doctrine.skillTier}`);
      }
    }
    assert.deepEqual(undeclared, []);
  });

test("his four tiers survive the import instead of collapsing into a band", { skip }, () => {
  const byTier = new Map();
  const byBand = new Set();
  for (const doctrine of catalog.getPackageDoctrines()) {
    byTier.set(doctrine.skillTier, (byTier.get(doctrine.skillTier) || 0) + 1);
    byBand.add(doctrine.equipmentBand);
  }
  // His own header's count, which is the whole reason `skillTier` was declared
  // as a second axis: on one axis these four numbers become 102 and 314.
  assert.deepEqual(
    Object.fromEntries([...byTier].sort()),
    { competent: 105, entry: 102, experienced: 102, specialist: 107 },
  );
  assert.deepEqual([...byBand], [catalog.EQUIPMENT_BAND]);
});

test("the three things worth having came across", { skip }, () => {
  const doctrines = catalog.getPackageDoctrines();
  const byPackageID = new Map(doctrines.map((entry) => [entry.packageID, entry]));

  // 1. Skill provenance -- a resolved prerequisite tree per fit, not a bare
  //    list of levels.
  const withSources = doctrines.filter((doctrine) => (
    doctrine.pilotSkills.some((skill) => Array.isArray(skill.sources) && skill.sources.length > 0)
  ));
  assert.equal(
    withSources.length,
    doctrines.length,
    "every package assigns skills with provenance; a package with none lost it on the way in",
  );
  const sourceKinds = new Set();
  for (const doctrine of doctrines) {
    for (const skill of doctrine.pilotSkills) {
      for (const source of skill.sources || []) {
        sourceKinds.add(String(source).split(":")[0]);
      }
    }
  }
  // The three kinds `assignedSkills` records -- what the role trains, what a
  // prerequisite chain pulled in, and what the fit demands exactly. His fourth
  // kind, `item:`, is only on `minimumSkills`, which is not imported: that is
  // the fit's own requirement and our closure derives it from the same fit
  // rather than taking his word for it.
  //
  // `override:` is the fourth kind and is **ours**, not his. A correction in
  // `packageDoctrineOverrides.js` that has to train a skill he never assigned
  // labels it so, rather than borrowing a provenance it did not come from --
  // today that is the three missile skills the re-hulled Caldari entry Kestrel
  // needs and its Merlin pilot never had. This assertion is what makes a new
  // kind appearing upstream news; ours being in the list is declared.
  assert.deepEqual(
    [...sourceKinds].sort(),
    ["exact-fit-minimum", "override", "prerequisite", "role"],
  );

  // 2. Package identity, including the digest that makes "did his data change
  //    between candidates" a diff rather than a review.
  assert.equal(byPackageID.size, doctrines.length, "package IDs are not unique");
  for (const doctrine of doctrines) {
    assert.match(doctrine.packageDigest, /^[0-9a-f]{64}$/, doctrine.doctrineID);
    assert.ok(doctrine.heritage, `${doctrine.doctrineID} lost its heritage`);
    assert.ok(doctrine.purpose, `${doctrine.doctrineID} lost its purpose`);
  }

  // 3. The use rules. Without them the 80 Pirate Fallback records are
  //    indistinguishable from the 80 Pirate ones.
  const fallbacks = doctrines.filter((entry) => entry.packageRole === "Pirate Fallback");
  const primaries = doctrines.filter((entry) => entry.packageRole === "Pirate");
  assert.equal(fallbacks.length, 80);
  assert.equal(primaries.length, 80);
  for (const doctrine of fallbacks) {
    assert.match(doctrine.packageUseRule, /never a second genesis grant/i);
  }
  for (const doctrine of primaries) {
    assert.equal(doctrine.packageUseRule, undefined);
  }

  // All four rules have to reach a doctrine, not just the three keyed on a role
  // alone. `Police Heavy Response` is keyed on role and subprofile together and
  // was silently dropped by a role-only lookup -- and it is the rule that says
  // a Heavy Response may fall back to an ordinary T1 battleship when Navy
  // supply does not exist.
  const rules = catalog.getAuthorityProvenance().packageUseRules;
  const landed = new Set(doctrines.map((entry) => entry.packageUseRule).filter(Boolean));
  assert.deepEqual(
    [...landed].sort(),
    Object.values(rules).sort(),
    "a package use rule reached no doctrine",
  );
  assert.ok(
    doctrines.some((entry) => (
      entry.subprofile === "heavy_response" &&
      /ordinary T1 Heavy Response battleship/i.test(entry.packageUseRule || "")
    )),
    "the Police Heavy Response rule did not reach its own packages",
  );
});

// The trap that made 216 packages look like 216 pieces of work, and the one
// that made an entry-tier ratter look like a broken fit.
test("drones are launched by purpose, and only as many as the pilot can control",
  { skip }, () => {
    let mixedBays = 0;
    for (const doctrine of catalog.getPackageDoctrines()) {
      const flownTypeIDs = new Set(doctrine.defenseFlights.map((flight) => flight.droneTypeID));
      const miningTypeIDs = doctrine.droneBay
        .filter((entry) => entry.purpose === "mining")
        .map((entry) => entry.typeID);
      if (miningTypeIDs.length > 0) {
        mixedBays += 1;
        for (const typeID of miningTypeIDs) {
          assert.equal(
            flownTypeIDs.has(typeID),
            false,
            `${doctrine.doctrineID} sends ${itemNameByTypeID(typeID)} out as a defence flight`,
          );
        }
      }

      const dronesSkill = doctrine.pilotSkills.find((skill) => skill.name === "Drones");
      const launched = doctrine.defenseFlights
        .reduce((total, flight) => total + flight.launchCount, 0);
      if (launched > 0) {
        assert.ok(
          dronesSkill && launched <= dronesSkill.level,
          `${doctrine.doctrineID} launches ${launched} on Drones ` +
            `${dronesSkill ? dronesSkill.level : 0}`,
        );
      }
    }
    assert.ok(mixedBays > 0, "no bay mixes mining and combat drones -- this passed vacuously");
  });

// ---------------------------------------------------------------------------
// The rows, added 2026-08-29. All 416 are spawnable by name. Phase 2 adds one
// dedicated, single-profile group for each Manufacturer mobility package; no
// other package receives a population or general spawn home.

const npcData = require(path.join(repoRoot, "server", "src", "space", "npc", "npcData"));

test("every package contributes a profile row and a loadout row", { skip }, () => {
  const doctrines = catalog.getPackageDoctrines();
  const profiles = catalog.getPackageGeneratedRows("npcProfiles");
  const loadouts = catalog.getPackageGeneratedRows("npcLoadouts");
  assert.equal(profiles.length, EXPECTED_RECORDS);
  assert.equal(loadouts.length, EXPECTED_RECORDS);
  const manufacturerGroups = catalog.getPackageGeneratedRows("npcSpawnGroups");
  const manufacturerDoctrines = doctrines.filter((entry) => entry.role === "manufacturer");
  assert.equal(manufacturerGroups.length, 16);
  assert.equal(manufacturerGroups.length, manufacturerDoctrines.length);
  assert.deepEqual(
    manufacturerGroups.map((group) => group.entries[0].profileID).sort(),
    manufacturerDoctrines.map((doctrine) => doctrine.doctrineID).sort(),
  );
  assert.ok(manufacturerGroups.every((group) => group.entries.length === 1 &&
    group.entries[0].count === 1 && group.spawnGroupID.startsWith("research_")));

  const doctrineIDs = new Set(doctrines.map((entry) => entry.doctrineID));
  for (const profile of profiles) {
    assert.ok(doctrineIDs.has(profile.profileID), `${profile.profileID} names no doctrine`);
    // A profile pointing at a loadout that is not there spawns a naked hull,
    // which validates fine and flies with no guns.
    assert.ok(
      loadouts.some((loadout) => loadout.loadoutID === profile.loadoutID),
      `${profile.profileID} points at missing loadout ${profile.loadoutID}`,
    );
    assert.ok(profile.shipTypeID > 0, profile.profileID);
    assert.equal(profile.aliases.length, 0, `${profile.profileID} would add a fuzzy spawn token`);
    // Unowned until the corporation stock ledger exists. A non-zero owner here
    // is the defect the alliance-war profiles shipped once.
    assert.equal(profile.corporationID, 0);
    assert.equal(profile.factionID, 0);
    assert.equal(profile.bounty, 0);
  }
  for (const loadout of loadouts) {
    assert.equal(loadout.governance.enabled, true);
    assert.equal(loadout.governance.strictFitValidation, true);
    assert.ok(loadout.governance.pilotSkills.length > 0, loadout.loadoutID);
  }
});

// The reason `getRows` hands back the same frozen array rather than a clone:
// `npcData` compares row identity to decide whether its index is stale, so a
// source that clones can never compare equal to itself and rebuilds the index
// on every read. Five of the seven existing sources already do this.
test("the row arrays are stable by identity, so the npc index is not rebuilt every read",
  { skip }, () => {
    assert.equal(
      catalog.getPackageGeneratedRows("npcProfiles"),
      catalog.getPackageGeneratedRows("npcProfiles"),
    );
    assert.equal(
      catalog.getPackageGeneratedRows("npcLoadouts"),
      catalog.getPackageGeneratedRows("npcLoadouts"),
    );
  });

test("no package row shadows an existing profile or loadout", { skip }, () => {
  const packageProfileIDs = new Set(
    catalog.getPackageGeneratedRows("npcProfiles").map((row) => row.profileID),
  );
  const packageLoadoutIDs = new Set(
    catalog.getPackageGeneratedRows("npcLoadouts").map((row) => row.loadoutID),
  );
  assert.equal(packageProfileIDs.size, EXPECTED_RECORDS, "package profile IDs collide with each other");
  assert.equal(packageLoadoutIDs.size, EXPECTED_RECORDS, "package loadout IDs collide with each other");

  // Registration order puts this source last and the first row with an ID wins
  // the index, so a collision would be the package row losing silently. The
  // assertion is that there is nothing to lose.
  const others = npcData.listNpcProfiles()
    .filter((row) => !packageProfileIDs.has(row.profileID))
    .map((row) => row.profileID);
  const collisions = others.filter((profileID) => packageProfileIDs.has(profileID));
  assert.deepEqual(collisions, []);
});

test("every package profile names a behaviour profile that exists", { skip }, () => {
  const known = new Set(
    npcData.listNpcBehaviorProfiles().map((row) => row.behaviorProfileID).filter(Boolean),
  );
  assert.ok(known.size > 0, "no behaviour profiles loaded -- this would pass vacuously");
  const missing = catalog.getPackageGeneratedRows("npcProfiles")
    .filter((row) => !known.has(row.behaviorProfileID))
    .map((row) => `${row.profileID}: ${row.behaviorProfileID}`);
  assert.deepEqual(missing, []);
});

// Only the 16 Manufacturer packages may be referenced, and only through the
// one-hull research groups the mobility adapter explicitly claims. The actor
// receives its real worker/corporation identity at flight creation; the static
// profile remains unowned.
test("only Manufacturer mobility groups reference package profiles", { skip }, () => {
  const packageProfileIDs = new Set(
    catalog.getPackageGeneratedRows("npcProfiles").map((row) => row.profileID),
  );
  const manufacturerProfileIDs = new Set(
    catalog.getPackageDoctrines()
      .filter((doctrine) => doctrine.role === "manufacturer")
      .map((doctrine) => doctrine.doctrineID),
  );
  const referenced = [];
  const walk = (value, where) => {
    if (typeof value === "string") {
      if (packageProfileIDs.has(value)) {
        referenced.push(`${where} -> ${value}`);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, index) => walk(entry, `${where}[${index}]`));
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) {
        walk(entry, `${where}.${key}`);
      }
    }
  };
  // Named rather than derived, so a reader can see which tables were searched.
  // Each accessor is asserted to exist: a typo here would walk nothing and pass
  // this test for the wrong reason, which is the failure mode a "nothing
  // references it" assertion has.
  const readers = {
    npcSpawnGroups: npcData.listNpcSpawnGroups,
    npcSpawnPools: npcData.listNpcSpawnPools,
    npcSpawnSites: npcData.listNpcSpawnSites,
    npcStartupRules: npcData.listNpcStartupRules,
  };
  for (const [table, read] of Object.entries(readers)) {
    assert.equal(typeof read, "function", `npcData has no reader for ${table}`);
    const rows = read();
    assert.ok(Array.isArray(rows), table);
    walk(rows, table);
  }
  assert.equal(referenced.length, manufacturerProfileIDs.size);
  assert.deepEqual(
    [...new Set(referenced.map((entry) => entry.split(" -> ")[1]))].sort(),
    [...manufacturerProfileIDs].sort(),
  );
  assert.ok(referenced.every((entry) => entry.startsWith("npcSpawnGroups")),
    `a package profile escaped the Manufacturer research groups: ${referenced.join(", ")}`);
});
