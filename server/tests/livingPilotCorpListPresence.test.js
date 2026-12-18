"use strict";

// Owner choice 4 (28 Oct 2026) was "docked = online in corporation member
// lists". What the corporation member list reads, pinned: it lists only hired
// industrial crews (their own presence source), never Living Universe pilots,
// so keeping docked Living Universe pilots in Local changes no member list.
// A hired crew member's online flag still follows its own presence.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const projection = require("../src/services/corporation/corpReadOnlyEmployeeProjection");

const CORPORATION_ID = 1000035;

function record(characterID, pilotSourceID, extra = {}) {
  return {
    characterID,
    characterName: `Pilot ${characterID}`,
    corporationID: CORPORATION_ID,
    syntheticNpcPilot: true,
    loginDisabled: true,
    accountID: 0,
    pilotSourceID,
    solarSystemID: 30000142,
    createDateTime: "132000000000000000",
    ...extra,
  };
}

test("a docked Living Universe pilot is in no corporation member list; a hired crew member's online flag follows its presence", () => {
  const pilots = [
    // The Living Universe presence sync's record for a docked pilot.
    record(2120000001, "ambient_living_universe", {
      stationID: 60003760, presenceState: "docked_offline", localVisible: true,
    }),
    record(2120000002, projection.INDUSTRIAL_HIRELING_PILOT_SOURCE_ID, { localVisible: true }),
    record(2120000003, projection.INDUSTRIAL_HIRELING_PILOT_SOURCE_ID, { localVisible: false }),
  ];
  const members = projection.createCorporationReadOnlyEmployeeProjection({
    pilotDirectory: { listPilots: () => pilots, getPilotRecord: (id) => pilots.find((p) => p.characterID === id) || null },
    listCanonicalMembers: () => [],
    getCanonicalMember: () => null,
  }).listMembersForRead(CORPORATION_ID);
  const byID = new Map(members.map((member) => [member.characterID, member]));
  assert.equal(byID.has(2120000001), false);
  assert.equal(byID.get(2120000002).syntheticOnline, true);
  assert.equal(byID.get(2120000003).syntheticOnline, false);
});

// LU Corp: getCorporationMember answers a role-less stand-in row for a player
// corporation's synthetic member (syntheticPilotStandIn). The projection reads
// the stored row instead, so the member keeps its projected read-only row: the
// kick remover and the governance no-op guards key on readOnlySyntheticEmployee.
test("a player corp member served a stand-in row still reads as its projected read-only employee", () => {
  const pilot = record(2129000001, projection.PLAYER_CORP_MEMBER_PILOT_SOURCE_ID, { localVisible: true });
  const read = projection.createCorporationReadOnlyEmployeeProjection({
    pilotDirectory: { listPilots: () => [pilot], getPilotRecord: (id) => (id === pilot.characterID ? pilot : null) },
    corporationRuntimeState: {
      listCorporationMembers: () => [],
      getCorporationMember: (corporationID, characterID) => ({ characterID, corporationID, roles: "0", synthetic: true }),
      getStockCorporationMember: () => null,
    },
  }).getMemberForRead(CORPORATION_ID, pilot.characterID);
  assert.equal(read.readOnlySyntheticEmployee, true);
  assert.equal(read.syntheticSourceID, projection.PLAYER_CORP_MEMBER_PILOT_SOURCE_ID);
});
