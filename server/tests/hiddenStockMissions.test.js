"use strict";

// Port 261126.2, owner M1: stock missions that do not work are not offered to agents; held and accepted missions are
// untouched (the filter sits at offer time only: listSelectableMissionIDsForAgent and, after RV1, the captured-arc
// branch of offerMission and offerSpecificMission). The list is the 28 Nov diagnosis's 471 BROKEN rows, minus 14117
// (catalog false positive, stock BSS 1.4.0 completes it by approach) plus the first missions of
// epic arcs 40 and 53 (those arcs break at 14492/14852). Port 261223.2 (LU decision, 23 Dec): the
// 4 Explorer career starts come off and every step of the 18 epic arcs that cannot be finished is hidden; see
// hiddenStockMissions.js.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "mission reference table absent",
};

const hidden = require("../src/config/hiddenStockMissions");

test("the hidden list is pinned: 532 unique stock mission IDs, none in the LU range", () => {
  // Owner FINAL 1 Dec: 471 - 14117 (BSS catalog false positive, stock pack 1.4.0 completes it by a 2500 m
  // approach) + 14490 and 14851 (the heads of epic arcs 40 and 53, whose second missions are broken). 472.
  // LU decision, 23 Dec: - 4 Explorer career starts + 64 visible steps of the 18 broken epic arcs. 532.
  assert.equal(hidden.HIDDEN_STOCK_MISSION_IDS.length, 532);
  assert.equal(new Set(hidden.HIDDEN_STOCK_MISSION_IDS).size, 532);
  assert.ok(hidden.HIDDEN_STOCK_MISSION_IDS.every((id) => Number.isInteger(id) && id > 0 && id < 910000000));
  assert.equal(hidden.isHiddenStockMission(hidden.HIDDEN_STOCK_MISSION_IDS[0]), true);
  assert.equal(hidden.isHiddenStockMission(875), false);
  assert.equal(hidden.isHiddenStockMission(14117), false,
    "14117 is un-hidden (owner FINAL 1 Dec): stock BSS 1.4.0 completes it by a 2500 m approach");
});

// Owner FINAL 1 Dec (audit AUDIT-epic-arcs-hidden-missions-20261201.md/.csv): Penumbra (40) and Wildfire (53)
// break at their second mission (14492 / 14852), so their first missions are hidden too - a visible head would
// start an arc that can never finish (hide the chain head instead). LU decision, 23 Dec: every step
// of a broken arc is hidden, so arc 55's head 15015, visible until then, is hidden now.
test("Q2 pin: the first missions of the broken epic arcs are hidden", () => {
  assert.equal(hidden.isHiddenStockMission(14490), true, "arc 40 (Penumbra) head 14490 must be hidden");
  assert.equal(hidden.isHiddenStockMission(14851), true, "arc 53 (Wildfire) head 14851 must be hidden");
  assert.equal(hidden.isHiddenStockMission(14623), true, "arc 48 head stays hidden");
  assert.equal(hidden.isHiddenStockMission(14746), true, "arc 52 head stays hidden");
  assert.equal(hidden.isHiddenStockMission(15015), true, "arc 55 head 15015 is hidden (LU decision, 23 Dec)");
  assert.equal(hidden.isHiddenStockMission(15028), true, "arc 56 head stays hidden");
  for (const head of [15565, 15622, 15626, 15630, 15634, 15638, 15642, 15646, 15650, 15654, 15658, 15662]) {
    assert.equal(hidden.isHiddenStockMission(head), true, `certification arc head ${head} stays hidden`);
  }
});

test("a hidden mission is admitted for some agent but never offered; a WORKS mission still is", needsReference, () => {
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const hiddenSet = new Set(hidden.HIDDEN_STOCK_MISSION_IDS);
  let hiddenAdmitted = 0; // non-vacuous: the unfiltered admitted list really holds hidden IDs
  const offeredHidden = [];
  const offeredWorking = new Set();
  const seenKinds = new Set();
  for (const agent of agentAuthority.listAgents()) {
    const key = `${agent.level}|${agent.missionKind}|${agent.divisionID || ""}`;
    if (seenKinds.has(key)) continue; // one agent per (level, kind, division) keeps the scan short
    seenKinds.add(key);
    const admitted = missionAuthority.listMissionIDsForAgent(agent);
    hiddenAdmitted += admitted.filter((id) => hiddenSet.has(Number(id))).length;
    const selectable = missionAuthority.listSelectableMissionIDsForAgent(agent);
    for (const id of selectable) {
      if (hiddenSet.has(Number(id))) offeredHidden.push(`${id}@${agent.agentID}`);
      else offeredWorking.add(Number(id));
    }
  }
  assert.ok(hiddenAdmitted > 0, "the scan must meet hidden IDs in an unfiltered list (else this row proves nothing)");
  assert.deepEqual(offeredHidden, [], "no hidden mission may be offered");
  assert.ok(offeredWorking.size > 0, "working stock missions are still offered");
});

test("per agent: the offered list is exactly the admitted list minus the hidden IDs (both directions, WORKS kept per ID)", needsReference, () => {
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const hiddenSet = new Set(hidden.HIDDEN_STOCK_MISSION_IDS);
  const kinds = new Set();
  let exactAgents = 0; // agents where the offered list is the plain admitted list (no other selection step)
  let hiddenDropped = 0;
  for (const agent of agentAuthority.listAgents()) {
    const key = `${agent.level}|${agent.missionKind}|${agent.divisionID || ""}`;
    if (kinds.has(key)) continue;
    kinds.add(key);
    const admitted = missionAuthority.listMissionIDsForAgent(agent).map(Number);
    const kept = new Set(admitted.filter((id) => !hiddenSet.has(id)));
    const offered = new Set(missionAuthority.listSelectableMissionIDsForAgent(agent).map(Number));
    for (const id of offered) assert.ok(kept.has(id), `${id} offered by ${agent.agentID} but hidden or not admitted`);
    if (!missionAuthority.isOrdinarySecurityAgent(agent)) {
      // no further selection step here: every admitted, not hidden ID is offered
      for (const id of kept) assert.ok(offered.has(id), `${id} (working) not offered by ${agent.agentID}`);
      exactAgents += 1;
      hiddenDropped += admitted.length - kept.size;
    }
  }
  console.log(`M1 per-agent row RAN: ${kinds.size} agent kinds scanned, ${exactAgents} exact-list agents, ${hiddenDropped} hidden IDs dropped from admitted lists`);
  assert.ok(exactAgents > 0, "some agents offer the plain admitted list");
  assert.ok(hiddenDropped > 0, "and at least one of them has hidden IDs in its admitted list (else the row proves nothing)");
});

test("chain guard: no known mission chain (career, golden, security) has a hidden part after its head", () => {
  // Chain follow-ups (agentMissionRuntime next-chain / forced offers) are deliberately not filtered, so a hidden LATER
  // part would still be offered after its head. Coord rule 28 Nov: hide such a chain head instead. Today the count is 0
  // (VERIFIED by this scan: 41 golden/career chains + 297 security chain parts); this row turns red the day it is not.
  const careerAgentMissions = require("../src/services/agent/careerAgentMissions");
  const { productionMissionPolicy } = require("../src/config/productionMissionPolicy");
  const securityChains = require("../src/config/securityMissionChains.json").missionsByID;
  const hiddenSet = new Set(hidden.HIDDEN_STOCK_MISSION_IDS);
  const chains = [...careerAgentMissions.listGoldenMissionChains(), ...(productionMissionPolicy.goldenMissionChains || [])];
  assert.ok(chains.length >= 41, `golden/career chains found: ${chains.length}`);
  const brokenLater = chains.filter((chain) => chain.missionIDs.slice(1).some((id) => hiddenSet.has(Number(id))));
  assert.deepEqual(brokenLater.map((chain) => chain.name), []);
  assert.ok(Object.keys(securityChains).length >= 297);
  assert.deepEqual(Object.keys(securityChains).filter((id) => hiddenSet.has(Number(id)) && securityChains[id].part > 1), []);
});

// --- RV2 (coord 1 Dec 2026): the captured epic arcs are a second offer path; they must meet the same hidden list.
// The offer rows below are UNIT rows. On this tip missionAuthority drops every Blood-Stained Stars mission from its
// catalog while the content pack is not installed in the game store (missionAuthority.js:322-333 ->
// bloodStainedStars.js:145-146 -> isAvailable()); that pack-availability gap is a separate item. So the rows give
// the mission runtime production's catalog entries - the generated table's own records - for their mission lookups
// only, and leave the arcs, agents, mission fields and both offer paths as the real code. The injection is in place
// before the runtime module captures missionAuthority.getMissionByID.

// Owner FINAL 1 Dec un-hid 14117 (the BSS head), so no captured-arc mission is hidden any more. The two negative
// rows keep proving the offer guards with a genuinely hidden epic-arc mission from the audit CSV; 14492 is arc 40
// mission 2, metadataOnly with no encounters and no completion (VERIFIED, AUDIT-epic-arcs-hidden-missions-20261201).
const HIDDEN_ARC_MISSION = 14492;

function writeCharacter(characterID, name, agentRecord) {
  const character = require("../src/services/character/characterState");
  const written = character.writeCharacterRecord(characterID, {
    characterID, characterName: name, corporationID: 1000009,
    homeStationID: agentRecord.stationID, cloneStationID: agentRecord.stationID,
    stationID: agentRecord.stationID, solarSystemID: agentRecord.solarSystemID,
    balance: 0, implants: [], boosters: [],
  });
  assert.equal(written.success, true);
  return characterID;
}

let capturedArcOffer = null;
// The runtime destructures missionAuthority.getMissionByID at require time, so the injected lookup must be in place
// before the module is loaded. Kept on the shared export for this file's process: every module loaded after this
// point sees the same catalog the runtime does. Other IDs still go to the real lookup.
// 17188.. and 17130.. are all of Visions of Greatness and Fractured Legacy: both arcs offer only with their whole
// catalog present.
const INJECTED_MISSION_IDS = [14117, HIDDEN_ARC_MISSION, 17188, 17184, 17190, 17186, 17187, 17183, 17189, 17185,
  17130, 17131, 17132];
function capturedArcOfferRuntime() {
  if (capturedArcOffer) return capturedArcOffer;
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const { requireStaticJsonTable } = require("../src/services/_shared/staticJsonTableReader");
  const runtimePath = require.resolve("../src/services/agent/agentMissionRuntime");
  assert.equal(require.cache[runtimePath], undefined,
    "the mission runtime must load after the injected catalog, never before it");
  const generatedMissions = Object.fromEntries(INJECTED_MISSION_IDS.map((missionID) =>
    [String(missionID), requireStaticJsonTable("missionAuthority").missionsByID[String(missionID)] || null]));
  const realGetMissionByID = missionAuthority.getMissionByID;
  const lookup = (missionID) => Object.hasOwn(generatedMissions, String(missionID))
    ? structuredClone(generatedMissions[String(missionID)])
    : realGetMissionByID(missionID);
  missionAuthority.getMissionByID = lookup;
  capturedArcOffer = { runtime: require("../src/services/agent/agentMissionRuntime"), lookup };
  return capturedArcOffer;
}

test("arc chain guard: a hidden later part never sits behind a visible arc head (Blood-Stained Stars, Visions, Fractured)", needsReference, () => {
  // The captured arcs offer through offerMission's arc branch (and continuations through offerSpecificMission), not
  // through listSelectable. A hidden LATER part therefore stalls the chain after its head, so the coord rule of
  // 28 Nov holds here too: hide such a head instead. A hidden HEAD is fine: the whole chain is never offered.
  const bloodStainedStars = require("../src/services/agent/bloodStainedStars");
  const vogData = require("../src/services/agent/visionsOfGreatness.data.json");
  const flData = require("../src/services/agent/fracturedLegacy.data.json");
  const hiddenSet = new Set(hidden.HIDDEN_STOCK_MISSION_IDS.map(Number));
  function scanArc(name, ids, nextOf) {
    const members = new Set(ids.map(Number));
    const targets = new Set();
    let edges = 0;
    for (const id of members) {
      for (const next of nextOf(id)) {
        edges += 1;
        if (members.has(Number(next))) targets.add(Number(next));
      }
    }
    const heads = [...members].filter((id) => !targets.has(id));
    const hiddenIds = [...members].filter((id) => hiddenSet.has(id));
    const hiddenTargets = [...targets].filter((id) => hiddenSet.has(id));
    const stalls = []; // a hidden part reachable from a VISIBLE head, i.e. a chain head left to hide
    for (const head of heads) {
      if (hiddenSet.has(head)) continue; // a hidden head is never offered, so its later parts cannot be reached
      const seen = new Set();
      const stack = [head];
      while (stack.length > 0) {
        const id = stack.pop();
        if (seen.has(id)) continue;
        seen.add(id);
        if (id !== head && hiddenSet.has(id)) { stalls.push(`${name}:${head}->${id}`); continue; }
        for (const next of nextOf(id)) if (members.has(Number(next))) stack.push(Number(next));
      }
    }
    return { name, members: members.size, edges, heads, hiddenIds, hiddenTargets, stalls };
  }
  const arcs = [
    scanArc("bloodStainedStars", bloodStainedStars.missionIDs(), (id) => bloodStainedStars.continuationMissionIDs(id)),
    scanArc("visionsOfGreatness", vogData.arc.missionIDs, (id) => (vogData.missionsByID[String(id)] || {}).nextMissionIDs || []),
    scanArc("fracturedLegacy", flData.arc.missionIDs, (id) => (flData.missionsByID[String(id)] || {}).nextMissionIDs || []),
  ];
  const [bss, vog, fl] = arcs;
  // Non-vacuous: real arcs and real continuation edges. After the owner's 1 Dec un-hide of 14117 no captured-arc
  // mission is hidden (BSS is playable start to finish; VoG/FL never had a hidden part). This pin goes red the day
  // one is hidden again, and the stalls scan below then has to hold too.
  assert.ok(bss.members >= 64, `BSS arc missions: ${bss.members}`);
  assert.ok(bss.edges >= 63, `BSS continuation edges: ${bss.edges}`);
  assert.equal(vog.members, 8);
  assert.equal(fl.members, 3);
  assert.ok(bss.heads.includes(14117), `BSS arc head is 14117; heads=${bss.heads.join(",")}`);
  assert.deepEqual([...bss.hiddenIds, ...vog.hiddenIds, ...fl.hiddenIds], [],
    "captured-arc missions are all un-hidden (owner 1 Dec)");
  assert.deepEqual(arcs.flatMap((arc) => arc.stalls), [], "a hidden part behind a visible arc head: hide the head (coord rule 28 Nov)");
  assert.deepEqual(arcs.flatMap((arc) => arc.hiddenTargets), [], "no hidden ID is a continuation/arc target in a captured arc");
  console.log(`M1 arc chain row RAN: ${arcs.map((arc) => `${arc.name} ${arc.members} missions/${arc.edges} edges, heads ${arc.heads.join("+")}, hidden ${arc.hiddenIds.join(",") || "none"}, hidden targets ${arc.hiddenTargets.length}`).join("; ")}`);
});

test("unit: the un-hidden BSS head 14117 is offered through the captured-arc branch", needsReference, () => {
  // Owner FINAL 1 Dec: 14117 is a catalog false positive (stock BSS pack 1.4.0 completes it by a 2500 m approach).
  // This pin fails if 14117 is hidden again: the arc's first mission must reach the pilot, or BSS cannot start.
  // LU decision, 23 Dec (the three working epic arcs): it also turns red when ANY of the arc's 64 steps is put on the
  // hidden list, or when the arc table no longer holds exactly 64.
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const bloodStainedStars = require("../src/services/agent/bloodStainedStars");
  const { runtime, lookup } = capturedArcOfferRuntime();
  const steps = bloodStainedStars.missionIDs();
  assert.equal(new Set(steps).size, 64, "steps of The Blood-Stained Stars");
  const listed = new Set(hidden.HIDDEN_STOCK_MISSION_IDS);
  assert.deepEqual(steps.filter((id) => listed.has(id)), [], "no step of The Blood-Stained Stars is hidden");
  const agentRecord = agentAuthority.getAgentByID(3019356);
  assert.ok(agentRecord, "BSS agent 3019356 (Sister Alitura) must be in the agent catalog");
  assert.equal(bloodStainedStars.isAgent(3019356), true);
  assert.ok(lookup(14117), "the injected catalog must hold mission 14117, or this row proves nothing");
  assert.equal(hidden.isHiddenStockMission(14117), false, "14117 must be un-hidden");
  assert.deepEqual(bloodStainedStars.nextMissionIDs({}, 3019356), [14117], "a fresh pilot's arc frontier is the head");
  const characterID = writeCharacter(140000703, "M1 arc offer 14117", agentRecord);
  const dialogue = runtime.doAgentAction(characterID, 3019356, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  assert.equal(dialogue.success, true);
  const record = runtime.getMissionRecord(characterID, 3019356);
  assert.ok(record, "the un-hidden BSS head must be offered (else the arc cannot start)");
  assert.equal(Number(record.contentID), 14117);
});

test("unit: the captured-arc branch of offerMission does not offer a hidden frontier mission", needsReference, () => {
  // RV1 REPRODUCED: on 732fb9781 this branch offered its frontier without the hidden check (then the BSS head
  // 14117). The owner un-hid 14117 on 1 Dec and no captured arc holds a hidden mission any more, so this row
  // doubles the BSS frontier onto a genuinely hidden epic-arc mission (audit CSV) to keep the guard under test.
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const bloodStainedStars = require("../src/services/agent/bloodStainedStars");
  const { runtime, lookup } = capturedArcOfferRuntime();
  const agentRecord = agentAuthority.getAgentByID(3019356);
  assert.ok(agentRecord, "BSS agent 3019356 (Sister Alitura) must be in the agent catalog");
  assert.equal(bloodStainedStars.isAgent(3019356), true);
  assert.ok(lookup(HIDDEN_ARC_MISSION), "the injected catalog must hold the hidden mission, or this row proves nothing");
  assert.equal(hidden.isHiddenStockMission(HIDDEN_ARC_MISSION), true, "the frontier used here must be genuinely hidden");
  const originalNext = bloodStainedStars.nextMissionIDs, originalCanOffer = bloodStainedStars.canOfferMission;
  bloodStainedStars.nextMissionIDs = () => [HIDDEN_ARC_MISSION];
  bloodStainedStars.canOfferMission = () => true; // the doubled frontier is reachable by construction (test double)
  try {
    assert.deepEqual(bloodStainedStars.nextMissionIDs({}, 3019356), [HIDDEN_ARC_MISSION],
      "a fresh pilot's doubled arc frontier is the hidden mission");
    const characterID = writeCharacter(140000701, "M1 arc offer", agentRecord);
    const dialogue = runtime.doAgentAction(characterID, 3019356, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    assert.equal(dialogue.success, true);
    const record = runtime.getMissionRecord(characterID, 3019356);
    assert.equal(record, null, `hidden frontier mission ${HIDDEN_ARC_MISSION} must not be offered; the dialogue offered ${record && record.contentID}`);
  } finally { bloodStainedStars.nextMissionIDs = originalNext; bloodStainedStars.canOfferMission = originalCanOffer; }
});

test("unit: offerSpecificMission refuses the hidden mission named by a conversation continuation", needsReference, () => {
  // RV1 SPECULATIVE became the second half of the fix: advanceConversationMission reaches offerSpecificMission with
  // a continuation record, and that path skipped the hidden list. A held record is returned before the check. The
  // continuation here is arc 40's second mission 14492 (genuinely hidden, audit CSV) reaching its own source agent.
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const { runtime, lookup } = capturedArcOfferRuntime();
  const clientMissionRecord = lookup(HIDDEN_ARC_MISSION);
  assert.ok(clientMissionRecord, "the injected catalog must hold the hidden mission, or this row proves nothing");
  assert.equal(hidden.isHiddenStockMission(HIDDEN_ARC_MISSION), true, "the continuation used here must be genuinely hidden");
  const agentRecord = agentAuthority.getAgentByID(Number(clientMissionRecord.sourceAgentID));
  assert.ok(agentRecord, `the hidden mission's source agent ${clientMissionRecord.sourceAgentID} must be in the agent catalog`);
  const characterID = writeCharacter(140000702, "M1 arc continuation", agentRecord);
  const result = runtime.offerSpecificMission(characterID, agentRecord, clientMissionRecord);
  assert.equal(result.success, true);
  assert.equal(result.data && result.data.kind, "unavailable", "a hidden mission is not offered through a continuation");
  assert.equal(runtime.getMissionRecord(characterID, agentRecord.agentID), null);
});

// --- Port 261223.2: luHideBrokenStockMissionsEnabled. On (default) = the rows above. Off = stock's offers.
test("switch: ships ON", () => {
  const row = require("../src/config/schema/xeve").find((entry) => entry.key === "luHideBrokenStockMissionsEnabled");
  assert.ok(row, "the key is declared");
  assert.equal(row.defaultValue, true);
});

test("switch off: agents offer the listed missions again, as stock; read live, both directions", needsReference, () => {
  const config = require("../src/config");
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const hiddenSet = new Set(hidden.HIDDEN_STOCK_MISSION_IDS);
  const agent = agentAuthority.listAgents().find((entry) => !missionAuthority.isOrdinarySecurityAgent(entry) &&
    missionAuthority.listMissionIDsForAgent(entry).some((id) => hiddenSet.has(Number(id))));
  assert.ok(agent, "an agent with a listed mission exists (else this row proves nothing)");
  const offeredHidden = () => missionAuthority.listSelectableMissionIDsForAgent(agent)
    .filter((id) => hiddenSet.has(Number(id))).length;
  const before = config.luHideBrokenStockMissionsEnabled;
  try {
    config.luHideBrokenStockMissionsEnabled = false;
    assert.equal(hidden.isHiddenStockMission(hidden.HIDDEN_STOCK_MISSION_IDS[0]), false);
    assert.deepEqual(missionAuthority.listSelectableMissionIDsForAgent(agent).map(Number),
      missionAuthority.listMissionIDsForAgent(agent).map(Number), "stock's list, untouched");
    assert.ok(offeredHidden() > 0);
    config.luHideBrokenStockMissionsEnabled = true;
    assert.equal(offeredHidden(), 0);
  } finally { config.luHideBrokenStockMissionsEnabled = before; }
});

test("a listed mission a pilot already accepted stays, in both positions of the switch", needsReference, () => {
  const config = require("../src/config");
  const missionState = require("../src/services/agent/missionRuntimeState");
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const { runtime, lookup } = capturedArcOfferRuntime();
  const clientMissionRecord = lookup(HIDDEN_ARC_MISSION);
  const agentRecord = agentAuthority.getAgentByID(Number(clientMissionRecord.sourceAgentID));
  const characterID = writeCharacter(140000704, "M1 held mission", agentRecord);
  missionState.mutateCharacterState(characterID, (characterState) => {
    characterState.missionsByAgentID[String(agentRecord.agentID)] = {
      missionSequence: 1, agentID: agentRecord.agentID, contentID: HIDDEN_ARC_MISSION,
      missionTemplateID: `client-mission:${HIDDEN_ARC_MISSION}`, missionKind: "encounter",
      runtimeStatus: "accepted", placeholder: false, objectiveMode: "dungeon", lastUpdatedAtMs: Date.now(),
      offeredAtFileTime: missionState.currentFileTimeString(), acceptedAtFileTime: missionState.currentFileTimeString(),
      expiresAtFileTime: missionState.futureFileTimeString(24 * 60 * 60 * 1000),
      rewards: { isk: 1000, bonusIsk: 0, loyaltyPoints: 0, itemRewards: [], bonusItemRewards: [] },
    };
    return null;
  });
  const before = config.luHideBrokenStockMissionsEnabled;
  try {
    for (const value of [true, false, true]) {
      config.luHideBrokenStockMissionsEnabled = value;
      const result = runtime.offerSpecificMission(characterID, agentRecord, clientMissionRecord);
      assert.equal(result.data && result.data.kind, "existing", `held mission found with the switch ${value}`);
      const held = runtime.getMissionRecord(characterID, agentRecord.agentID);
      assert.equal(Number(held && held.contentID), HIDDEN_ARC_MISSION);
      assert.equal(held.runtimeStatus, "accepted");
    }
  } finally { config.luHideBrokenStockMissionsEnabled = before; }
});

// --- Port 261223.2 (LU decision, 23 Dec): whole arcs, and the Explorer career starts.
const BROKEN_ARC_IDS = new Set([40, 48, 52, 53, 55, 56, 64, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77]);
const EXPLORER_STARTS = [14990, 14997, 14998, 14999];

test("the 4 Explorer career starts are offered again by their career agents", needsReference, () => {
  // Red when one of the four is back on the list.
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const agents = agentAuthority.listAgents().filter((agent) => Number(agent.agentTypeID) === 12);
  for (const missionID of EXPLORER_STARTS) {
    assert.equal(hidden.isHiddenStockMission(missionID), false, `${missionID} must be off the list`);
    const holders = agents.filter((agent) => missionAuthority.listMissionIDsForAgent(agent).map(Number).includes(missionID));
    assert.ok(holders.length > 0, `a career agent holds ${missionID} (else this row proves nothing)`);
    for (const agent of holders) {
      assert.ok(missionAuthority.listSelectableMissionIDsForAgent(agent).map(Number).includes(missionID),
        `${missionID} must be offered by ${agent.agentID}`);
    }
  }
});

test("broken epic arcs: none of their 41 agents offers a step, each answers normally, no LU offer", needsReference, () => {
  // Red when any visible step of a broken arc is off the list (its agent selects and offers it). The LU spy turns red
  // only when both of stockSeam.js's guards go (agent types 10/11 are not regular, and these agents have own lists).
  const config = require("../src/config");
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const { runtime } = capturedArcOfferRuntime();
  const inBrokenArc = (id) => BROKEN_ARC_IDS.has(Number(missionAuthority.getMissionByID(id)?.epicArcID));
  const agents = agentAuthority.listAgents()
    .filter((agent) => missionAuthority.listMissionIDsForAgent(agent).some(inBrokenArc));
  const steps = new Set(agents.flatMap((agent) => missionAuthority.listMissionIDsForAgent(agent)
    .filter(inBrokenArc).map(Number)));
  assert.equal(agents.length, 41, "agents holding a step of a broken arc");
  assert.equal(steps.size, 200, "steps of broken arcs that an agent holds");
  const share = config.luMissionsOfferSharePercent;
  let luAsked = 0;
  try {
    config.luMissionsOfferSharePercent = 100;
    runtime.setExternalMissionHooks({ offerProvider: () => { luAsked += 1; return null; } });
    let characterID = 140000710;
    for (const agent of agents) {
      assert.deepEqual(missionAuthority.listSelectableMissionIDsForAgent(agent), [], `agent ${agent.agentID} offers nothing`);
      writeCharacter(characterID, `M1 broken arc ${characterID}`, agent);
      const dialogue = runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
      assert.equal(dialogue.success, true, `agent ${agent.agentID} answers`);
      assert.ok(Array.isArray(dialogue.data && dialogue.data.agentSays), `agent ${agent.agentID} says something`);
      assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null, `agent ${agent.agentID} offered a mission`);
      characterID += 1;
    }
    assert.equal(luAsked, 0, "no LU offer at an epic arc agent");
  } finally {
    config.luMissionsOfferSharePercent = share;
    runtime.setExternalMissionHooks({});
  }
});

test("unit: Visions of Greatness and Fractured Legacy still offer their first mission", needsReference, () => {
  // Red when 17188 or 17130 is not offered, when ANY step of Visions (8) or Fractured Legacy (3) is put on the hidden
  // list, or when an arc table holds another count. Blood-Stained Stars: the 14117 row above.
  const listed = new Set(hidden.HIDDEN_STOCK_MISSION_IDS);
  for (const [name, data, count] of [
    ["Visions of Greatness", require("../src/services/agent/visionsOfGreatness.data.json"), 8],
    ["Fractured Legacy", require("../src/services/agent/fracturedLegacy.data.json"), 3],
  ]) {
    const steps = data.arc.missionIDs.map(Number);
    assert.equal(new Set(steps).size, count, `steps of ${name}`);
    assert.deepEqual(steps.filter((id) => listed.has(id)), [], `no step of ${name} is hidden`);
  }
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const { runtime } = capturedArcOfferRuntime();
  let characterID = 140000760;
  for (const [agentID, head] of [[3020233, 17188], [3020089, 17130]]) {
    const agentRecord = agentAuthority.getAgentByID(agentID);
    assert.ok(agentRecord, `arc agent ${agentID} must be in the agent catalog`);
    writeCharacter(characterID, `M1 working arc ${head}`, agentRecord);
    const dialogue = runtime.doAgentAction(characterID, agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    assert.equal(dialogue.success, true);
    const record = runtime.getMissionRecord(characterID, agentID);
    assert.equal(Number(record && record.contentID), head, `${head} must be offered`);
    characterID += 1;
  }
});

test("unit: handing in a held arc step whose next step is hidden pays once, completes and offers nothing after it", needsReference, async (t) => {
  // Arc 40: 14511 (held, accepted) -> 14601 (hidden, its own agent). The hand-in names the next step, as
  // advanceConversationMission does. Red when the "continuation not offered" way fails the turn-in or throws.
  const character = require("../src/services/character/characterState");
  const missionState = require("../src/services/agent/missionRuntimeState");
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const log = require("../src/utils/logger");
  const { runtime, lookup } = capturedArcOfferRuntime();
  const held = lookup(14511);
  assert.deepEqual((held && held.nextMissionIDs || []).map(Number), [14601], "14511 leads to 14601");
  assert.equal(hidden.isHiddenStockMission(14601), true, "the next step must be hidden");
  const agentRecord = agentAuthority.getAgentByID(Number(held.sourceAgentID));
  const nextAgentID = Number(lookup(14601).sourceAgentID);
  const characterID = writeCharacter(140000705, "M1 hand in before hidden step", agentRecord);
  missionState.mutateCharacterState(characterID, (characterState) => {
    characterState.missionsByAgentID[String(agentRecord.agentID)] = {
      missionSequence: 1, agentID: agentRecord.agentID, contentID: 14511, missionTemplateID: "client-mission:14511",
      missionKind: "talkToAgent", runtimeStatus: "accepted", placeholder: false, objectiveMode: "agent",
      objectiveCompleted: true, gmCompleted: true, lastUpdatedAtMs: Date.now(),
      offeredAtFileTime: missionState.currentFileTimeString(), acceptedAtFileTime: missionState.currentFileTimeString(),
      expiresAtFileTime: missionState.futureFileTimeString(24 * 60 * 60 * 1000),
      rewards: { isk: 1000, bonusIsk: 0, loyaltyPoints: 0, itemRewards: [], bonusItemRewards: [] },
    };
    return null;
  });
  const balance = () => Number(character.getCharacterRecord(characterID).balance || 0);
  const warned = t.mock.method(log, "warn");
  const done = await runtime.completeMission(characterID, agentRecord, { continuationMissionID: 14601 });
  assert.equal(done.success, true, JSON.stringify(done));
  assert.ok(warned.mock.calls.some((call) => /continuation not offered .*mission=14601/.test(String(call.arguments[0]))),
    "control: the turn-in went the 'continuation not offered' way");
  const paid = balance();
  assert.ok(paid > 0, "reward paid");
  assert.equal(runtime.getMissionRecord(characterID, agentRecord.agentID), null, "mission closed");
  assert.equal(runtime.getMissionRecord(characterID, nextAgentID), null, "nothing offered after it");
  assert.ok(missionState.getCharacterStateSnapshot(characterID).history.some(
    (row) => Number(row.contentID) === 14511 && row.runtimeStatus === "completed"), "completed");
  await runtime.completeMission(characterID, agentRecord, { continuationMissionID: 14601 });
  assert.equal(balance(), paid, "paid once");
});
