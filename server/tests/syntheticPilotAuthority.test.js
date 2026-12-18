"use strict";

// The neutral half of the synthetic-pilot seam, and the guard that keeps stock
// services off the mod module.
//
// #207 removed the require from services/agent/researchRuntime.js. It did not
// remove the dependency: characterState, skillState, charMgrService and
// configService still named
// space/npc/ambientTraffic/livingUniversePilotDirectory by path, and
// researchRuntime reached it through characterState anyway. This module is
// where the pilot half went so all four could stop.
//
// What is worth testing here is not forwarding. It is the state a registration
// seam fails in, because it fails silently and ends with a synthetic pilot
// being written to as though it were somebody's character:
//
//   * nothing registered, read as "this character is a player".
//
// That is why classifyPilot has three answers instead of returning a boolean,
// and why the last test in this file walks the stock service tree rather than
// trusting that nobody adds the require back.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const authority = require(path.join(
  repoRoot,
  "server/src/services/_shared/syntheticPilotAuthority",
));

const SYNTHETIC_ID = 2_120_000_001;
const PLAYER_ID = 1_000_001;

const MOD_MODULE = "space/npc/ambientTraffic/livingUniversePilotDirectory";

function directoryAnswering(syntheticIDs = []) {
  const synthetic = new Set(syntheticIDs);
  return {
    isSyntheticPilot: (characterID) => synthetic.has(characterID),
    getPilotRecord: (characterID) =>
      synthetic.has(characterID) ? { characterID, syntheticNpcPilot: true } : null,
    listPilots: () => [...synthetic].map((characterID) => ({ characterID })),
  };
}

test("with nothing registered, unanswerable is not the same answer as player", () => {
  authority.unregisterPilotDirectory();
  assert.deepEqual(authority.describeRegistration(), { pilotDirectory: false });
  assert.equal(authority.classifyPilot(SYNTHETIC_ID), authority.PILOT_UNKNOWN);
  assert.notEqual(authority.PILOT_UNKNOWN, authority.PILOT_PLAYER);

  // The same character, once something can answer for it. A boolean seam would
  // have said false in both cases and lost the difference -- and false is the
  // answer that lets a synthetic pilot be edited as a player.
  authority.registerPilotDirectory(directoryAnswering([]));
  assert.equal(authority.classifyPilot(SYNTHETIC_ID), authority.PILOT_PLAYER);
  authority.unregisterPilotDirectory();
});

test("an unregistered authority answers empty rather than throwing", () => {
  // Stock EveJS with no mod installed. Every one of these is a read a stock
  // service makes on a server that has no synthetic pilots in it, so the
  // answers below are the correct ones rather than a degraded mode.
  authority.unregisterPilotDirectory();
  assert.equal(authority.getPilotRecord(SYNTHETIC_ID), null);
  assert.deepEqual(authority.listPilots(), []);
  assert.equal(authority.isSyntheticPilot(SYNTHETIC_ID), false);
});

test("a registered directory separates synthetic pilots from players", () => {
  authority.unregisterPilotDirectory();
  authority.registerPilotDirectory(directoryAnswering([SYNTHETIC_ID]));

  assert.equal(authority.classifyPilot(SYNTHETIC_ID), authority.PILOT_SYNTHETIC);
  assert.equal(authority.classifyPilot(PLAYER_ID), authority.PILOT_PLAYER);
  assert.equal(authority.isSyntheticPilot(SYNTHETIC_ID), true);
  assert.equal(authority.isSyntheticPilot(PLAYER_ID), false);
  assert.equal(authority.getPilotRecord(SYNTHETIC_ID).syntheticNpcPilot, true);
  assert.equal(authority.getPilotRecord(PLAYER_ID), null);
  assert.deepEqual(authority.listPilots(), [{ characterID: SYNTHETIC_ID }]);

  authority.unregisterPilotDirectory();
});

test("a directory missing any method is refused whole, and refusal keeps the working one", () => {
  authority.unregisterPilotDirectory();
  authority.registerPilotDirectory(directoryAnswering([SYNTHETIC_ID]));

  const whole = directoryAnswering([SYNTHETIC_ID]);
  const partials = [
    null,
    undefined,
    {},
    { isSyntheticPilot: whole.isSyntheticPilot },
    { isSyntheticPilot: whole.isSyntheticPilot, getPilotRecord: whole.getPilotRecord },
    { getPilotRecord: whole.getPilotRecord, listPilots: whole.listPilots },
  ];
  for (const partial of partials) {
    const result = authority.registerPilotDirectory(partial);
    assert.equal(result.success, false);
    assert.equal(result.errorMsg, "SYNTHETIC_PILOT_DIRECTORY_INVALID");
    // Named, so a wiring mistake says which method it was rather than leaving
    // somebody to diff two module.exports blocks.
    assert.ok(result.missing.length > 0);
  }

  // A refusal that unregistered would create the very unknown state the
  // refusal is guarding against.
  assert.equal(authority.classifyPilot(SYNTHETIC_ID), authority.PILOT_SYNTHETIC);
  assert.deepEqual(authority.describeRegistration(), { pilotDirectory: true });
  authority.unregisterPilotDirectory();
});

test("the real pilot directory registers itself at load", () => {
  // The safety argument in one assertion: a synthetic pilot lives in the
  // directory's own map, so there is no moment in which one exists and nothing
  // can answer for it. Proven rather than inferred -- an unregistered
  // authority answers PILOT_PLAYER for every character and looks identical to
  // a correctly wired one on a server that happens to have no pilots yet.
  authority.unregisterPilotDirectory();
  assert.equal(authority.describeRegistration().pilotDirectory, false);

  require(path.join(repoRoot, "server/src", MOD_MODULE));
  assert.equal(authority.describeRegistration().pilotDirectory, true);
});

test("the research seam and the shared authority give one answer, not two", () => {
  // syntheticPilotResearchAuthority forwards here rather than keeping its own
  // copy of the state. Two copies would drift, and the half that had not been
  // registered would be the one answering PILOT_PLAYER for a synthetic pilot.
  const research = require(path.join(
    repoRoot,
    "server/src/services/agent/syntheticPilotResearchAuthority",
  ));

  authority.unregisterPilotDirectory();
  assert.equal(research.classifyPilot(SYNTHETIC_ID), research.PILOT_UNKNOWN);
  assert.equal(research.describeRegistration().pilotDirectory, false);

  // Registered through the shared module, read back through the research one.
  authority.registerPilotDirectory(directoryAnswering([SYNTHETIC_ID]));
  assert.equal(research.classifyPilot(SYNTHETIC_ID), research.PILOT_SYNTHETIC);
  assert.equal(research.describeRegistration().pilotDirectory, true);

  // And the other way round.
  research.unregisterPilotDirectory();
  assert.equal(authority.describeRegistration().pilotDirectory, false);
  research.registerPilotDirectory(directoryAnswering([SYNTHETIC_ID]));
  assert.equal(authority.classifyPilot(SYNTHETIC_ID), authority.PILOT_SYNTHETIC);

  // The vocabulary is one set of constants, not two that happen to match.
  assert.equal(research.PILOT_UNKNOWN, authority.PILOT_UNKNOWN);
  assert.equal(research.PILOT_PLAYER, authority.PILOT_PLAYER);
  assert.equal(research.PILOT_SYNTHETIC, authority.PILOT_SYNTHETIC);

  authority.unregisterPilotDirectory();
});

test("no stock service names the pilot directory", () => {
  // The inversion this seam exists to remove, and the reason it is a directory
  // walk rather than a list: #207 fixed services/agent/ and the dependency
  // survived in four other services nobody had listed. A require added back
  // anywhere under a stock service fails this rather than shipping.
  //
  // The two exemptions are Living Universe's own files, which arrived with the
  // mod rather than with EveJS -- `git cat-file -e stock-0.12.8:<path>` is what
  // separates them. A mod module requiring a mod module is not this bug, and
  // both use write surface (syncActorChanges, removePilots) that the identity
  // seam deliberately does not carry.
  const modOwnedServices = new Set([
    "corporation/corpReadOnlyEmployeeProjection.js",
    "industrialHirelings/industrialHirelingIdentity.js",
  ]);

  const servicesDir = path.join(repoRoot, "server/src/services");
  const offenders = [];

  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), relative);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".js")) {
        continue;
      }
      if (modOwnedServices.has(relative)) {
        continue;
      }
      const source = fs.readFileSync(path.join(dir, entry.name), "utf8");
      if (source.includes(MOD_MODULE)) {
        offenders.push(relative);
      }
    }
  };
  walk(servicesDir, "");

  assert.deepEqual(offenders, []);
});

test("the exempted mod services are still the only two, and still mod files", () => {
  // The exemption list above is only honest while those files really are the
  // mod's. If one of them is deleted or folded into stock, the list silently
  // starts hiding a real offender, so it is checked rather than trusted.
  for (const relative of [
    "corporation/corpReadOnlyEmployeeProjection.js",
    "industrialHirelings/industrialHirelingIdentity.js",
  ]) {
    const full = path.join(repoRoot, "server/src/services", relative);
    assert.ok(fs.existsSync(full), `${relative} is exempted but does not exist`);
    assert.ok(
      fs.readFileSync(full, "utf8").includes(MOD_MODULE),
      `${relative} no longer names the mod -- drop it from the exemption list`,
    );
  }
});
