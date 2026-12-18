"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("N1 named parity: separately derived player and LU ships with the same real fit and skills complete canonical locks together", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, ordered: true, targetHullName: "Rifter", episode: "fitted-player-parity" });
  const hull = f.hulls[0], peerID = f.target.itemID + 51;
  const store = require("../src/space/npc/nativeNpcStore");
  const originalFit = store.buildNativeFittedItems(hull.itemID);
  assert.ok(originalFit.length > 0);
  const fit = originalFit.map(item => ({ ...item, itemID: item.itemID + 10_000_000,
    locationID: peerID, ownerID: 92000993 }));
  const skills = new Map(f.actors[0].pilotSkills.map(entry => [entry.typeID, {
    typeID: entry.typeID, skillLevel: entry.level, trainedSkillLevel: entry.level,
    effectiveSkillLevel: entry.level,
  }]));
  assert.ok(skills.size > 0);
  const session = { characterID: 92000993, _space: { shipID: peerID, systemID: f.scene.systemID } };
  const peer = require("../src/space/runtime/shipEntity").buildRuntimeShipEntity({
    itemID: peerID, typeID: hull.typeID, groupID: hull.groupID, categoryID: 6,
    characterID: session.characterID, pilotCharacterID: session.characterID,
    ownerID: session.characterID, corporationID: hull.corporationID, nativeNpc: false,
    spaceState: { position: { ...hull.position, z: hull.position.z + 500 }, mode: "STOP" },
    fittedItems: fit, skillMap: skills,
  }, f.scene.systemID, { session, persistSpaceState: false });
  f.scene.dynamicEntities.set(peerID, peer);
  t.after(() => f.scene.dynamicEntities.delete(peerID));
  assert.equal(peer.nativeNpc, false);
  assert.equal(peer.typeID, hull.typeID);
  assert.deepEqual(fit.map(item => [item.typeID, item.flagID]), originalFit.map(item => [item.typeID, item.flagID]));
  assert.ok(peer.scanResolution > 0);
  assert.ok(Math.abs(peer.scanResolution - hull.scanResolution) < 1e-9,
    "independent native/player dogma derives the same effective fitted scan resolution");
  for (let tick = 0; tick < 8 && !f.recording.locks.some(r => r.success); tick++) f.step();
  const request = f.recording.locks.find(r => r.success);
  assert.ok(request);
  assert.equal(f.scene.addTarget(session, f.target.itemID).success, true);
  const luPending = f.scene.getSortedPendingTargetLocks(hull).find(row => row.targetID === f.target.itemID);
  const peerPending = f.scene.getSortedPendingTargetLocks(peer).find(row => row.targetID === f.target.itemID);
  assert.ok(luPending && peerPending);
  // The named hull is a Vigilant (fitted scan resolution 300) versus a Rifter: ~7.4 s, above the #585 2.5 s NPC lock
  // floor (82fe1ac93), which is why strict parity holds here. A faster default hull would need the floor rule below.
  assert.ok(luPending.totalDurationMs > require("../src/_secondary/npcLockBalance").FLOOR_MS,
    `named parity hull (type ${hull.typeID}) locks above the NPC floor: ${luPending.totalDurationMs} ms`);
  assert.ok(Math.abs(luPending.completeAtMs - peerPending.completeAtMs) < 0.001);
  const completions = [];
  while (!f.scene.getTargetsForEntity(hull).includes(f.target.itemID) && f.clock.now < request.atMs + 30_000) {
    f.step();
    for (const entity of [hull, peer]) if (!completions.some(row => row.id === entity.itemID) &&
      f.scene.getTargetsForEntity(entity).includes(f.target.itemID)) completions.push({ id: entity.itemID, atMs: f.clock.now });
  }
  assert.equal(completions.length, 2);
  assert.ok(Math.abs(completions[0].atMs - completions[1].atMs) <= 250);
  assert.ok(completions.every(row => row.atMs >= luPending.completeAtMs));
  console.log("B21_N1_FITTED_PLAYER_PARITY", JSON.stringify({ hullID: hull.itemID, peerID,
    typeID: hull.typeID, fit: fit.map(item => [item.typeID, item.flagID]),
    skills: [...skills.values()], luScan: hull.scanResolution, playerScan: peer.scanResolution,
    targetSignature: f.target.signatureRadius, luPending, peerPending, completions, cadenceMs: 250 }));
});

// Authored, real stock-issued hulls; actual targeting requests and completions.
test("N1 class controls: effective fitted LU lock physics versus real small/large targets", { skip }, async t => {
  const { setup } = require("./helpers/livingEngagementTimingWorld");
  const data = require("../src/space/npc/npcData");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const canonical = require("../src/space/runtime/targeting").computeTargetLockDurationMs;
  for (const hullName of ["Ares", "Vigilant", "Brutix", "Megathron"]) {
    const hullTypeID = itemTypeIDByName(hullName);
    const profile = data.listNpcProfiles().find(p => p.shipTypeID === hullTypeID &&
      p.profileID.startsWith("living_jita_") && data.getNpcLoadout(p.loadoutID)?.governance);
    assert.ok(profile, "real governed LU profile for " + hullName);
    for (const targetHullName of ["Rifter", "Raven"]) await t.test(hullName + " versus " + targetHullName, sub => {
      const f = setup(sub, { count: 1, ordered: true, episode: hullName + "-" + targetHullName,
        profileName: profile.profileID.slice("living_jita_".length), targetHullName });
      const hull = f.hulls[0];
      assert.equal(hull.typeID, hullTypeID);
      assert.ok(hull.scanResolution > 0 && f.target.signatureRadius > 0);
      for (let tick = 0; tick < 8 && !f.recording.locks.some(r => r.success); tick++) f.step();
      const request = f.recording.locks.find(r => r.success && r.targetID === f.target.itemID);
      assert.ok(request, "canonical request is actually issued");
      const pending = request.pending.find(r => r.targetID === f.target.itemID);
      assert.ok(pending);
      const expectedMs = canonical(hull, f.target);
      assert.ok(Math.abs(pending.completeAtMs - request.atMs - expectedMs) < 0.001);
      while (f.clock.now + 250 < pending.completeAtMs) {
        f.step();
        assert.equal(f.scene.getTargetsForEntity(hull).includes(f.target.itemID), false);
      }
      for (let tick = 0; tick < 8 && !f.scene.getTargetsForEntity(hull).includes(f.target.itemID); tick++) f.step();
      assert.ok(f.scene.getTargetsForEntity(hull).includes(f.target.itemID));
      const completion = f.recording.completions.find(r => r.hullID === hull.itemID && r.targetID === f.target.itemID);
      assert.ok(completion && completion.atMs >= pending.completeAtMs && completion.atMs <= pending.completeAtMs + 250);
      if (hullName === "Megathron" && targetHullName === "Raven") {
        for (let tick = 0; tick < 40 && !f.recording.cycles.length; tick++) f.step();
        assert.ok(f.recording.cycles.length > 0, "N8 real ordinary large LU hull opens its native bank");
        assert.ok(f.recording.cycles[0].atMs >= completion.atMs + 250,
          "the ordinary large hull pays post-lock bank readiness");
      }
      const peer = { ...hull, nativeNpc: false, scanResolution: hull.scanResolution };
      // #585 option A (82fe1ac93, owner order 19 Nov; livingNpcLockBalanceEnabled, default on): no NPC lock -- LU
      // pilots included -- is under 2.5 s, so a fast sensor (Ares) keeps player parity only above the floor. On: the
      // LU lock is the player's own formula time raised to the floor. Off: strict parity, as before #585.
      const lockBalance = require("../src/_secondary/npcLockBalance");
      const config = require("../src/config");
      const balanceBefore = config.livingNpcLockBalanceEnabled;
      try {
        config.livingNpcLockBalanceEnabled = true;
        assert.equal(canonical(hull, f.target), Math.max(lockBalance.FLOOR_MS, canonical(peer, f.target)),
          "balance on: the LU lock is the player's formula time, raised to the 2.5 s NPC floor");
        config.livingNpcLockBalanceEnabled = false;
        assert.equal(canonical(hull, f.target), canonical(peer, f.target),
          "balance off: same effective fitted attributes have strict player/LU parity");
      } finally {
        config.livingNpcLockBalanceEnabled = balanceBefore;
      }
      console.log("B21_N1_CLASS", JSON.stringify({ hullName, targetHullName, hullID: hull.itemID,
        scanResolution: hull.scanResolution, signatureRadius: f.target.signatureRadius,
        requestAtMs: request.atMs, scheduledAtMs: pending.completeAtMs, actualAtMs: completion.atMs,
        expectedMs, quantumMs: 250, effectiveAttributeParity: true }));
    });
  }
});

test("N1 modifier controls: canonical mid-lock scan damp and target-signature rebasing retains progress", { skip }, t => {
  const { setup } = require("./helpers/livingEngagementTimingWorld");
  const targeting = require("../src/space/runtime/targeting");
  const f = setup(t, { count: 1, ordered: true, targetHullName: "Rifter", episode: "attribute-rebase" });
  const hull = f.hulls[0];
  for (let tick = 0; tick < 8 && !f.recording.locks.some(r => r.success); tick++) f.step();
  const initial = f.scene.getSortedPendingTargetLocks(hull).find(r => r.targetID === f.target.itemID);
  assert.ok(initial);
  const originalComplete = initial.completeAtMs;
  f.clock.now += 500;
  const scanBefore = targeting.buildEntityTargetingAttributeSnapshot(hull);
  hull.scanResolution *= 0.5;
  f.scene.handleEntityTargetingAttributeChanges(hull, scanBefore, f.clock.now);
  const damped = f.scene.getSortedPendingTargetLocks(hull).find(r => r.targetID === f.target.itemID);
  assert.ok(damped.completeAtMs > originalComplete);
  const dampedAt = damped.completeAtMs;
  const signatureBefore = targeting.buildEntityTargetingAttributeSnapshot(f.target);
  f.target.signatureRadius *= 5;
  f.scene.handleEntityTargetingAttributeChanges(f.target, signatureBefore, f.clock.now);
  const bloomed = f.scene.getSortedPendingTargetLocks(hull).find(r => r.targetID === f.target.itemID);
  assert.ok(bloomed.completeAtMs < dampedAt);
  assert.ok(bloomed.completeAtMs > f.clock.now);
  const rebasedAt = bloomed.completeAtMs;
  for (let tick = 0; tick < 180 && !f.scene.getTargetsForEntity(hull).includes(f.target.itemID); tick++) f.step();
  assert.ok(f.scene.getTargetsForEntity(hull).includes(f.target.itemID));
  assert.ok(f.recording.completions.some(r => r.atMs >= rebasedAt));
  console.log("B21_N1_REBASE", JSON.stringify({ originalComplete, dampedAt, rebasedAt,
    completions: f.recording.completions }));
});
