"use strict";

// Port 261126.2, owner M1: stock missions that do not work are not offered to agents; held and accepted missions are
// untouched (the filter sits at offer time only: listSelectableMissionIDsForAgent and, after RV1, the captured-arc
// branch of offerMission and offerSpecificMission). The list is the 28 Nov diagnosis's 471 BROKEN rows, minus 14117
// (owner FINAL 1 Dec: catalog false positive, stock BSS 1.4.0 completes it by approach) plus the first missions of
// epic arcs 40 and 53 (owner FINAL 1 Dec: those arcs break at 14492/14852); see hiddenStockMissions.js.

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

test("the hidden list is pinned: 472 unique stock mission IDs, none in the LU range", () => {
  // Owner FINAL 1 Dec: 471 - 14117 (BSS catalog false positive, stock pack 1.4.0 completes it by a 2500 m
  // approach) + 14490 and 14851 (the heads of epic arcs 40 and 53, whose second missions are broken). 472.
  assert.equal(hidden.HIDDEN_STOCK_MISSION_IDS.length, 472);
  assert.equal(new Set(hidden.HIDDEN_STOCK_MISSION_IDS).size, 472);
  assert.ok(hidden.HIDDEN_STOCK_MISSION_IDS.every((id) => Number.isInteger(id) && id > 0 && id < 910000000));
  assert.equal(hidden.isHiddenStockMission(hidden.HIDDEN_STOCK_MISSION_IDS[0]), true);
  assert.equal(hidden.isHiddenStockMission(875), false);
  assert.equal(hidden.isHiddenStockMission(14117), false,
    "14117 is un-hidden (owner FINAL 1 Dec): stock BSS 1.4.0 completes it by a 2500 m approach");
});

// Owner FINAL 1 Dec (audit AUDIT-epic-arcs-hidden-missions-20261201.md/.csv): Penumbra (40) and Wildfire (53)
// break at their second mission (14492 / 14852), so their first missions are hidden too - a visible head would
// start an arc that can never finish (coord rule 28 Nov: hide the chain head instead). Arcs 48/52/55/56 and the
// certification courses 64-77 keep their hidden sets.
test("Q2 pin: the first missions of epic arcs 40 and 53 are hidden; the other arcs' sets are unchanged", () => {
  assert.equal(hidden.isHiddenStockMission(14490), true, "arc 40 (Penumbra) head 14490 must be hidden");
  assert.equal(hidden.isHiddenStockMission(14851), true, "arc 53 (Wildfire) head 14851 must be hidden");
  // Unchanged by this decision: 48 and 52 heads hidden, 55 head visible, 56 head hidden.
  assert.equal(hidden.isHiddenStockMission(14623), true, "arc 48 head stays hidden");
  assert.equal(hidden.isHiddenStockMission(14746), true, "arc 52 head stays hidden");
  assert.equal(hidden.isHiddenStockMission(15015), false, "arc 55 head 15015 stays visible");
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
const INJECTED_MISSION_IDS = [14117, HIDDEN_ARC_MISSION];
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
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const bloodStainedStars = require("../src/services/agent/bloodStainedStars");
  const { runtime, lookup } = capturedArcOfferRuntime();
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
