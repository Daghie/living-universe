"use strict";

// The seam that replaced services/agent/researchRuntime.js's require up into
// space/npc/ambientTraffic/. What is worth testing is not that it forwards --
// it is the two states a registration seam can fail in, because both fail
// silently and both end with a synthetic pilot being written to as though it
// were a player:
//
//   * nothing registered, read as "this character is a player";
//   * a synthetic pilot whose ticket issuer never registered, read as "no
//     ticket was required".
//
// The first is why classifyPilot has three answers instead of returning a
// boolean. The second is why a missing command authority refuses.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const authority = require(path.join(
  repoRoot,
  "server/src/services/agent/syntheticPilotResearchAuthority",
));

const SYNTHETIC_ID = 2_120_000_001;
const PLAYER_ID = 1_000_001;

// A whole directory, because the authority now serves the record and list
// reads that characterState, charMgrService and configService need as well as
// the predicate, and refuses a directory missing any of the three rather than
// registering one that answers some questions and fails open on the rest.
function directoryAnswering(syntheticIDs = []) {
  const synthetic = new Set(syntheticIDs);
  return {
    isSyntheticPilot: (characterID) => synthetic.has(characterID),
    getPilotRecord: (characterID) =>
      synthetic.has(characterID) ? { characterID } : null,
    listPilots: () => [...synthetic].map((characterID) => ({ characterID })),
  };
}

function resetRegistrations() {
  authority.unregisterPilotDirectory();
  authority.unregisterCommandAuthority();
}

test("with nothing registered, unanswerable is not the same answer as player", () => {
  resetRegistrations();
  assert.deepEqual(authority.describeRegistration(), {
    pilotDirectory: false,
    commandAuthority: false,
  });
  assert.equal(authority.classifyPilot(SYNTHETIC_ID), authority.PILOT_UNKNOWN);
  assert.notEqual(authority.PILOT_UNKNOWN, authority.PILOT_PLAYER);

  // The same character, once something can answer for it. A boolean seam would
  // have returned false in both cases and lost the difference.
  authority.registerPilotDirectory(directoryAnswering([]));
  assert.equal(authority.classifyPilot(SYNTHETIC_ID), authority.PILOT_PLAYER);
  resetRegistrations();
});

test("a registered directory separates synthetic pilots from players", () => {
  resetRegistrations();
  authority.registerPilotDirectory(directoryAnswering([SYNTHETIC_ID]));
  assert.equal(authority.classifyPilot(SYNTHETIC_ID), authority.PILOT_SYNTHETIC);
  assert.equal(authority.isSyntheticPilot(SYNTHETIC_ID), true);
  assert.equal(authority.classifyPilot(PLAYER_ID), authority.PILOT_PLAYER);
  assert.equal(authority.isSyntheticPilot(PLAYER_ID), false);
  resetRegistrations();
});

test("a synthetic pilot with no ticket issuer is refused, not waved through", () => {
  resetRegistrations();
  authority.registerPilotDirectory(directoryAnswering([SYNTHETIC_ID]));

  // Classified correctly, and still refused: nothing can check the ticket, so
  // the ticket does not pass. This is the direction the failure has to go.
  assert.equal(authority.classifyPilot(SYNTHETIC_ID), authority.PILOT_SYNTHETIC);
  assert.equal(
    authority.consumeResearchCommandAuthorizationDetails({}, {
      characterID: SYNTHETIC_ID,
      command: authority.RESEARCH_COMMANDS.START_RESEARCH,
      agentID: 3,
      skillTypeID: 11433,
    }),
    null,
  );
  assert.equal(
    authority.consumeResearchCommandAuthorization({}, {
      characterID: SYNTHETIC_ID,
      command: authority.RESEARCH_COMMANDS.START_RESEARCH,
      agentID: 3,
      skillTypeID: 11433,
    }),
    false,
  );
  resetRegistrations();
});

test("a registered command authority is asked, and its answer is carried back", () => {
  resetRegistrations();
  const asked = [];
  authority.registerCommandAuthority({
    consumeResearchCommandAuthorizationDetails(authorization, expected) {
      asked.push({ authorization, expected });
      return authorization === "valid-ticket" ? { ...expected, checked: true } : null;
    },
  });

  const expected = {
    characterID: SYNTHETIC_ID,
    command: authority.RESEARCH_COMMANDS.BUY_DATACORES,
    agentID: 3,
  };
  assert.deepEqual(
    authority.consumeResearchCommandAuthorizationDetails("valid-ticket", expected),
    { ...expected, checked: true },
  );
  assert.equal(
    authority.consumeResearchCommandAuthorizationDetails("forged", expected),
    null,
  );
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[0].expected, expected);
  resetRegistrations();
});

test("registration refuses a shape it cannot call, and keeps what it had", () => {
  resetRegistrations();
  const directory = directoryAnswering([SYNTHETIC_ID]);
  authority.registerPilotDirectory(directory);

  for (const invalid of [null, undefined, {}, { isSyntheticPilot: true }]) {
    assert.equal(authority.registerPilotDirectory(invalid).success, false);
    assert.equal(authority.registerCommandAuthority(invalid).success, false);
  }
  // A refused registration must not have unregistered the working one, or the
  // refusal would create the very unregistered state it is guarding against.
  assert.equal(authority.classifyPilot(SYNTHETIC_ID), authority.PILOT_SYNTHETIC);
  assert.deepEqual(authority.describeRegistration(), {
    pilotDirectory: true,
    commandAuthority: false,
  });
  resetRegistrations();
});

test("services/agent names nothing under space/npc/ambientTraffic", () => {
  // The inversion this seam removed. services/agent/ is stock EveJS; reaching
  // up into the mod from there is what made the mod non-optional, and the
  // sibling manufacturerIndustryIdentityBridge proves the other direction
  // works. A require added back here fails this rather than shipping.
  const agentDir = path.join(repoRoot, "server/src/services/agent");
  const offenders = [];
  for (const entry of fs.readdirSync(agentDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) {
      continue;
    }
    const source = fs.readFileSync(path.join(agentDir, entry.name), "utf8");
    if (source.includes("space/npc/ambientTraffic")) {
      offenders.push(entry.name);
    }
  }
  assert.deepEqual(offenders, []);
});
