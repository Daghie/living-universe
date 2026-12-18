"use strict";

// The dungeon owns each authored wave frontier and its committed virtual outcomes.
const policy = require("./requiredActorPolicy");
const { declarations } = policy;

function unbornRetirementKeys(instance) {
  const state = instance?.spawnState;
  const rows = state?.corpCombatUnbornRetirements;
  const keys = new Set();
  if (!rows) return keys;
  const actors = new Map((state.corpCombatRoster?.actors || []).map(actor => [actor.key, actor]));
  for (const [key, row] of Object.entries(rows)) {
    const actor = actors.get(key);
    const receipt = state.corpCombatOutcomes?.[row?.outcomeKey];
    const input = receipt?.input;
    if (!actor || row.planKey !== actor.planKey || row.typeID !== actor.typeID ||
        receipt?.version !== 1 || receipt.key !== row.outcomeKey || input?.instanceID !== instance.instanceID ||
        input.systemID !== instance.solarSystemID || input.siteID !== Number(instance.metadata?.siteID) ||
        input.slots?.filter(slot => slot.key === key && slot.entityID === null).length !== 1) {
      throw new Error("CORP_COMBAT_UNBORN_RETIREMENT_INVALID");
    }
    keys.add(key);
  }
  return keys;
}

function readFrontier(instance) {
  if (!instance?.spawnState?.corpCombatRoster || instance?.lifecycleState !== "active") return null;
  const state = instance.spawnState;
  const actors = declarations(instance, { templateID: instance.templateID }, state.populationHints);
  const declarationsByKey = new Map(actors.map(actor => [actor.key, actor]));
  const births = new Map();
  const entityIDs = new Set();
  for (const [planKey, encounter] of Object.entries(state.encounterStatesByKey || {})) {
    const spawned = encounter.spawnedEntityIDs || [];
    const identities = encounter.spawnedIdentitiesByEntityID || {};
    if (Object.keys(identities).length !== spawned.length) return null;
    for (const id of spawned) {
      const birth = identities[id];
      const actor = declarationsByKey.get(birth?.spawnEntryKey);
      if (!Number.isSafeInteger(id) || id <= 0 || entityIDs.has(id) || !actor ||
          actor.planKey !== planKey || actor.key !== birth.contentKey || actor.typeID !== birth.typeID || births.has(actor.key)) {
        return null;
      }
      entityIDs.add(id);
      births.set(actor.key, id);
    }
  }

  const confirmedDeaths = unbornRetirementKeys(instance);
  if ([...confirmedDeaths].some(key => births.has(key))) return null;
  for (const [key, receipt] of Object.entries(state.requiredActorRetirements || {})) {
    const actor = declarationsByKey.get(key);
    if (!actor || key !== receipt?.contentKey || actor.typeID !== receipt.typeID ||
        receipt.reason !== "destroyed" || !births.has(key) || births.get(key) !== receipt.entityID) return null;
    confirmedDeaths.add(key);
  }

  const entries = [];
  for (const actor of actors) {
    const entityID = births.get(actor.key) || null;
    if (!entityID && !confirmedDeaths.has(actor.key) && state.encounterStatesByKey?.[actor.planKey]?.spawnedAtMs > 0) {
      // The dungeon must recover a partially published native cohort before
      // a fleet can select any missing entry as previously unspawned work.
      return null;
    }
    entries.push({ key: actor.key, planKey: actor.planKey, typeID: actor.typeID,
      blocksEncounterProgress: actor.blocksEncounterProgress, entityID,
      phase: confirmedDeaths.has(actor.key) ? "destroyed" : entityID ? "born" : "unborn" });
  }
  return { instanceID: instance.instanceID, templateID: instance.templateID, entries };
}

// The dungeon supplies its normalized plans and existing prerequisite resolver.
// Selection remains read-only until the site commits the exact entry receipts.
function selectWaveWork(instance, plans, prerequisiteKeysFor, budget) {
  if (!Number.isSafeInteger(budget) || budget < 0) return null;
  const frontier = readFrontier(instance);
  if (!frontier || !plans.length) return null;
  const byPlan = new Map(plans.map(plan => [plan.key, []]));
  if (byPlan.size !== plans.length) return null;
  for (const entry of frontier.entries) {
    const group = byPlan.get(entry.planKey);
    if (!group) return null;
    group.push(entry);
  }

  const ordered = [...plans].sort((a, b) => a.waveIndex - b.waveIndex || a.key.localeCompare(b.key));
  const positions = new Map(ordered.map((plan, index) => [plan.key, index]));
  const dependencies = new Map();
  for (const plan of ordered) {
    if (!byPlan.get(plan.key).length || !["on_load", "wave_cleared"].includes(plan.trigger)) return null;
    if (plan.trigger === "on_load") continue;
    const prerequisites = prerequisiteKeysFor(plans, plan);
    if (!prerequisites.length || prerequisites.some(key => !positions.has(key) || positions.get(key) >= positions.get(plan.key))) {
      return null;
    }
    dependencies.set(plan.key, prerequisites);
  }

  const cleared = new Set();
  const slots = [];
  for (const plan of ordered) {
    const group = byPlan.get(plan.key);
    const previouslyActivated = instance.spawnState.encounterStatesByKey?.[plan.key]?.spawnedAtMs > 0;
    if (!previouslyActivated && dependencies.get(plan.key)?.some(key => !cleared.has(key))) continue;

    let activated = previouslyActivated;
    let hasBlockers = false;
    for (const entry of group) {
      if (entry.phase === "destroyed") continue;
      if (slots.length < budget) {
        slots.push({ key: entry.key, planKey: entry.planKey, entityID: entry.entityID, typeID: entry.typeID });
        activated = true;
      } else if (entry.blocksEncounterProgress) {
        hasBlockers = true;
      }
    }
    if (activated && !hasBlockers) cleared.add(plan.key);
  }
  return { slots, waveKeysCleared: [...cleared], allEncountersCleared: cleared.size === plans.length };
}

function reject(errorMsg) {
  return { success: false, errorMsg };
}

function validIdentity(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function captureIssuedAmmoUse(proof, opID, characterID, itemID) {
  const corporationID = Number(opID.split("-")[0]);
  if (!validIdentity(corporationID) || !proof || Object.getPrototypeOf(proof) !== Object.prototype ||
      Object.keys(proof).length !== 7 || proof.schema !== 1 || proof.opID !== opID ||
      proof.corporationID !== corporationID || proof.characterID !== characterID || proof.itemID !== itemID ||
      typeof proof.token !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(proof.token) ||
      !proof.rounds || Object.getPrototypeOf(proof.rounds) !== Object.prototype) return null;
  const rounds = Object.entries(proof.rounds);
  if (!rounds.length || rounds.some(([typeID, units]) =>
    !validIdentity(Number(typeID)) || String(Number(typeID)) !== typeID || !validIdentity(units))) return null;
  return { schema: 1, opID, corporationID, characterID, token: proof.token, rounds: Object.fromEntries(rounds), itemID };
}

function captureFunding(funding, slotCount, opID) {
  const outcome = funding?.outcome;
  if (!outcome || !Number.isSafeInteger(funding.priorHulls) || funding.priorHulls < 0 || outcome.kills !== slotCount ||
      !Number.isSafeInteger(funding.resolvedHulls) || funding.resolvedHulls < funding.priorHulls + slotCount ||
      typeof outcome.cleared !== "boolean" || typeof outcome.stalled !== "boolean" || !Array.isArray(outcome.losses) ||
      outcome.losses.some(id => !validIdentity(id)) || new Set(outcome.losses).size !== outcome.losses.length) return null;
  const amounts = [funding.priorValue, funding.quotedValue, funding.nativeDebit, outcome.earned, outcome.bounty, outcome.loot, outcome.remainingValue];
  if (amounts.some(n => !Number.isFinite(n) || n < 0 || !Number.isSafeInteger(Math.round(n * 100)))) return null;
  const issuedLosses = funding.issuedLosses;
  if (!Array.isArray(issuedLosses) || issuedLosses.length !== outcome.losses.length ||
      issuedLosses.some((loss, index) => loss?.characterID !== outcome.losses[index] || !validIdentity(loss.itemID) ||
        !validIdentity(loss.ownerID) || !validIdentity(loss.locationID) || !validIdentity(loss.typeID) ||
        !Number.isSafeInteger(loss.flagID) || loss.flagID < 0) ||
      new Set(issuedLosses.map(loss => loss.itemID)).size !== issuedLosses.length) return null;
  const losses = [];
  for (const loss of issuedLosses) {
    const { characterID, itemID, ownerID, locationID, flagID, typeID } = loss;
    const route = { characterID, itemID, ownerID, locationID, flagID, typeID };
    if (Object.hasOwn(loss, "issuedAmmoUse")) {
      const proof = captureIssuedAmmoUse(loss.issuedAmmoUse, opID, characterID, itemID);
      if (!proof) return null;
      route.issuedAmmoUse = proof;
    }
    losses.push(route);
  }
  const [prior, quote, , earned, bounty, loot, remaining] = amounts.map(n => Math.round(n * 100));
  if (earned !== bounty + loot || quote !== earned + remaining || quote > prior) return null;
  return { priorValue: funding.priorValue, priorHulls: funding.priorHulls, quotedValue: funding.quotedValue,
    resolvedHulls: funding.resolvedHulls, nativeDebit: funding.nativeDebit,
    issuedLosses: losses,
    outcome: { earned: outcome.earned, bounty: outcome.bounty, loot: outcome.loot, kills: slotCount,
      remainingValue: outcome.remainingValue, cleared: outcome.cleared, stalled: outcome.stalled,
      losses: [...outcome.losses], ...(outcome.stalled ? { strength: structuredClone(outcome.strength) } : {}) } };
}

function capture(request) {
  if (!request || !/^[1-9]\d{0,15}-[1-9]\d{0,15}$/.test(request.opID) ||
      !validIdentity(request.instanceID) || !validIdentity(request.siteID) || !validIdentity(request.systemID) ||
      !Number.isSafeInteger(request.chunk) || request.chunk < 0 || !validIdentity(request.atMs) ||
      !Array.isArray(request.slots) || (!request.slots.length && !request.funding)) return null;
  const slots = request.slots.map(slot => ({ key: slot?.key, entityID: slot?.entityID }));
  if (slots.some(slot => typeof slot.key !== "string" || !slot.key || (slot.entityID !== null && !validIdentity(slot.entityID))) ||
      new Set(slots.map(slot => slot.key)).size !== slots.length) return null;
  const funding = captureFunding(request.funding, slots.length, request.opID);
  if (request.funding && !funding) return null;
  slots.sort((left, right) => left.key.localeCompare(right.key));
  return { opID: request.opID, instanceID: request.instanceID, siteID: request.siteID, systemID: request.systemID,
    chunk: request.chunk, atMs: request.atMs, slots, ...(funding ? { funding } : {}) };
}

function acceptVirtualCombatOutcome(request, { getSceneBySystemID, projectWork }) {
  const input = capture(request);
  if (!input) return reject("CORP_COMBAT_OUTCOME_INVALID");
  const dungeon = require("./dungeonRuntime");
  const native = require("../../space/npc/nativeNpcStore");
  const { instanceID, siteID, systemID, atMs } = input;
  const key = `corp-virtual:${input.opID}:${input.chunk}`;
  const current = dungeon.getInstanceReadOnly(instanceID);
  const stored = dungeon.getPersistedInstance(instanceID);
  if (!current || !stored || current.solarSystemID !== systemID || Number(current.metadata?.siteID) !== siteID ||
      stored.solarSystemID !== systemID || Number(stored.metadata?.siteID) !== siteID) {
    return reject("CORP_COMBAT_OUTCOME_SITE_MISMATCH");
  }

  // Replays can arrive after reobservation or site completion. Only an actual
  // durable receipt authorizes a replay, independent of the scene's new state.
  const previous = stored.spawnState?.corpCombatOutcomes?.[key];
  if (previous) return JSON.stringify(previous.input) === JSON.stringify(input)
    ? { success: true, replayed: true, receipt: previous }
    : reject("CORP_COMBAT_OUTCOME_RECEIPT_MISMATCH");
  if (current.spawnState?.corpCombatOutcomes?.[key]) return reject("CORP_COMBAT_OUTCOME_PENDING");

  const scene = getSceneBySystemID(systemID);
  if (scene && (!(scene.sessions instanceof Map) || scene.sessions.size)) return reject("CORP_COMBAT_OUTCOME_OBSERVED");
  const frontier = readFrontier(current);
  if (!frontier) return reject("CORP_COMBAT_OUTCOME_ROSTER_PENDING");
  const currentEntries = new Map(frontier.entries.map(entry => [entry.key, entry]));
  const declarations = new Map(current.spawnState.corpCombatRoster.actors.map(actor => [actor.key, actor]));
  const projected = projectWork(current, input.slots.length);
  if (!projected) return reject("CORP_COMBAT_OUTCOME_SLOT_CHANGED");
  const selected = new Map(projected.slots.map(slot => [slot.key, slot.entityID]));
  if (selected.size !== input.slots.length || input.slots.some(slot => !selected.has(slot.key) || selected.get(slot.key) !== slot.entityID)) {
    return reject("CORP_COMBAT_OUTCOME_SLOT_CHANGED");
  }
  const unborn = { ...current.spawnState.corpCombatUnbornRetirements };
  const priorRetirements = current.spawnState.requiredActorRetirements || {};
  const states = { ...current.spawnState.encounterStatesByKey };
  const retirements = { ...priorRetirements };
  for (const slot of input.slots) {
    const entry = currentEntries.get(slot.key);
    if (entry?.phase === "unborn" && slot.entityID === null) {
      unborn[slot.key] = { planKey: entry.planKey, typeID: entry.typeID, outcomeKey: key };
      continue;
    }
    if (entry?.phase !== "born" || entry.entityID !== slot.entityID || priorRetirements[slot.key]) {
      return reject("CORP_COMBAT_OUTCOME_SLOT_CHANGED");
    }
    const hull = native.getStoredNativeHull(slot.entityID);
    if (!hull?.controller || !policy.recordMatches(hull.entity, current, siteID, declarations.get(slot.key)) ||
        hull.entity.dungeonSiteContentRole !== policy.ACTIVE_ROLE || Number(hull.entity.conditionState?.damage) >= 1 ||
        hull.controller.entityID !== slot.entityID || hull.controller.systemID !== systemID || hull.controller.transient === true) {
      return reject("CORP_COMBAT_OUTCOME_NATIVE_OWNER_MISMATCH");
    }
    const plan = states[entry.planKey];
    const remaining = plan.remainingEntityIDs || [];
    const liveMembership = entry.blocksEncounterProgress ? remaining : plan.nonBlockingEntityIDs || [];
    if (!liveMembership.includes(slot.entityID)) return reject("CORP_COMBAT_OUTCOME_SLOT_CHANGED");
    retirements[slot.key] = { contentKey: slot.key, entityID: slot.entityID, typeID: entry.typeID,
      reason: "destroyed", retiredAtMs: atMs, corpCombatOutcomeKey: key };
    states[entry.planKey] = { ...plan, remainingEntityIDs: remaining.filter(id => id !== slot.entityID),
      destroyedEntityIDs: [...new Set([...(plan.destroyedEntityIDs || []), slot.entityID])].sort((a, b) => a - b) };
  }

  const settled = [];
  for (const planKey of projected.waveKeysCleared) {
    const state = states[planKey] || {};
    if (!state.spawnedAtMs && frontier.entries.some(entry => entry.planKey === planKey &&
        entry.phase === "unborn" && !unborn[entry.key])) continue;
    states[planKey] = { ...state, key: planKey, spawnedAtMs: state.spawnedAtMs || atMs,
      completedAtMs: state.completedAtMs || atMs, completionTrigger: state.completionTrigger || "corp_virtual",
      spawnCount: state.spawnCount || 0, spawnedEntityIDs: state.spawnedEntityIDs || [], remainingEntityIDs: [] };
    settled.push(planKey);
  }
  const receipt = { version: 1, key, input, waveKeysCleared: settled,
    cleared: settled.length === current.spawnState.populationHints.encounters.length };
  if (input.funding && receipt.cleared !== input.funding.outcome.cleared) return reject("CORP_COMBAT_OUTCOME_COMPLETION_CHANGED");
  try {
    dungeon.mergeSpawnState(instanceID, {
      corpCombatOutcomes: { ...current.spawnState.corpCombatOutcomes, [key]: receipt },
      requiredActorRetirements: retirements,
      corpCombatUnbornRetirements: unborn,
      encounterStatesByKey: states,
    }, { durable: true, force: true, nowMs: atMs });
  } catch (error) {
    if (error.dungeonError !== "DUNGEON_RUNTIME_STATE_WRITE_FAILED") throw error;
    return reject("CORP_COMBAT_OUTCOME_PENDING");
  }
  return { success: true, replayed: false, receipt };
}


function readIssuedEncounterDeath(instance, scope) {
  const plan = instance?.spawnState?.encounterStatesByKey?.[scope?.authored?.planKey];
  if (!scope?.authored || instance?.instanceID !== scope.siteInstanceID ||
      instance.solarSystemID !== scope.systemID) return null;
  const receipt = plan?.issuedCombatDeaths?.[scope.spawnEntryKey];
  return receipt?.targetID === scope.targetID && receipt.birth === scope.nativeBirth &&
    receipt.targetTypeID === scope.targetTypeID && receipt.authored.spawnedAtMs === scope.authored.spawnedAtMs
    ? receipt : null;
}

function describeIssuedEncounter(scene, body) {
  const key = body?.dungeonEncounterKey;
  const instanceID = body?.dungeonSiteInstanceID;
  const stem = "instance:" + instanceID + ":";
  if (!instanceID || body.transient !== true || body.dungeonSiteContentRole ||
      !key?.startsWith(stem) || !body.dungeonSpawnEntryKey) return null;
  const dungeon = require("./dungeonRuntime");
  const instance = dungeon.getInstanceReadOnly(instanceID);
  const planKey = key.slice(stem.length);
  const plan = instance?.spawnState?.encounterStatesByKey?.[planKey];
  const identity = plan?.spawnedIdentitiesByEntityID?.[body.itemID];
  if (instance?.lifecycleState !== "active" || instance.solarSystemID !== scene.systemID ||
      !plan?.remainingEntityIDs?.includes(body.itemID) || !(plan.spawnedAtMs > 0) ||
      identity?.spawnEntryKey !== body.dungeonSpawnEntryKey || identity.typeID !== body.typeID) return null;
  return { planKey, spawnedAtMs: plan.originalSpawnedAtMs || plan.spawnedAtMs };
}

function findIssuedEncounterTarget(scene, scope) {
  const authored = scope.authored;
  const instance = require("./dungeonRuntime").getInstanceReadOnly(scope.siteInstanceID);
  const plan = instance?.spawnState?.encounterStatesByKey?.[authored.planKey];
  if (instance?.lifecycleState !== "active" || instance.solarSystemID !== scene.systemID ||
      !(plan?.spawnedAtMs > 0) || (plan.originalSpawnedAtMs || plan.spawnedAtMs) !== authored.spawnedAtMs) return null;
  const ids = (plan.remainingEntityIDs || []).filter(id => {
    const birth = plan.spawnedIdentitiesByEntityID?.[id];
    return birth?.spawnEntryKey === scope.spawnEntryKey && birth.typeID === scope.targetTypeID;
  });
  if (ids.length !== 1) return null;
  const body = scene.getEntityByID(ids[0]);
  return body?.dungeonSiteInstanceID === scope.siteInstanceID && body.dungeonSpawnEntryKey === scope.spawnEntryKey &&
    body.dungeonEncounterKey === scope.encounterKey && body.typeID === scope.targetTypeID ? body : null;
}

function acceptIssuedEncounterDeath(scene, body, scope, victory, atMs, wreckPlan) {
  const dungeon = require("./dungeonRuntime");
  const instanceID = scope.siteInstanceID;
  const proof = describeIssuedEncounter(scene, body);
  try {
    const persisted = dungeon.getPersistedInstance(instanceID);
    const previous = readIssuedEncounterDeath(persisted, scope);
    if (previous) return previous.token === victory.token;
    if (!proof || proof.planKey !== scope.authored.planKey || proof.spawnedAtMs !== scope.authored.spawnedAtMs ||
        victory.targetID !== body.itemID || victory.kill && (victory.kill.origin?.entityID !== body.itemID ||
          victory.kill.origin.dungeonSiteInstanceID !== instanceID)) return false;
    const current = dungeon.getInstanceReadOnly(instanceID);
    const plans = current.spawnState.encounterStatesByKey;
    const plan = plans[proof.planKey];
    if (plan.issuedCombatDeaths?.[scope.spawnEntryKey]) return false;
    const remainingEntityIDs = plan.remainingEntityIDs.filter(id => id !== body.itemID);
    const slot = JSON.stringify([proof.planKey, scope.spawnEntryKey]);
    const receipt = victory.kill ? { ...victory, kill: {
      ...victory.kill, origin: { ...victory.kill.origin, authoredSlot: slot },
    } } : victory;
    dungeon.mergeSpawnState(instanceID, { encounterStatesByKey: { ...plans, [proof.planKey]: {
      ...plan, remainingEntityIDs,
      ...(remainingEntityIDs.length === 0 && !plan.completedAtMs ? { completedAtMs: atMs } : {}),
      destroyedEntityIDs: [...new Set([...(plan.destroyedEntityIDs || []), body.itemID])],
      issuedCombatDeaths: { ...plan.issuedCombatDeaths, [scope.spawnEntryKey]: { ...receipt, targetTypeID: scope.targetTypeID, wreckPlan } },
    } } }, { durable: true, nowMs: atMs, force: true });
    return readIssuedEncounterDeath(dungeon.getPersistedInstance(instanceID), scope)?.token === victory.token;
  } catch (error) {
    if (["DUNGEON_RUNTIME_STATE_WRITE_FAILED", "DUNGEON_DURABLE_READ_FAILED"].includes(error.dungeonError)) return false;
    throw error;
  }
}


function ownsIssuedRetainedActor(scene, body) {
  if (!body || body.transient !== false || body.dungeonSiteContentRole !== policy.ACTIVE_ROLE) return false;
  const instance = require("./dungeonRuntime").getInstanceReadOnly(body.dungeonSiteInstanceID);
  if (!instance || instance.solarSystemID !== scene.systemID) return false;
  const declaration = instance.spawnState?.corpCombatRoster?.actors
    .find(row => row.key === body.dungeonSiteContentKey);
  const record = require("../../space/npc/nativeNpcStore").getNativeEntity(body.itemID);
  return Boolean(declaration && policy.recordMatches(record, instance, Number(instance.metadata?.siteID), declaration) &&
    record.dungeonEncounterKey === body.dungeonEncounterKey);
}


function restoreIssuedRecipientMotion(record, motion) {
  // The inventory cursor is sampled beside the projectile. A newer native
  // placement wins, and an existing runtime body is never repositioned.
  const { baseline, position, velocity, direction } = motion || {};
  const axes = ["x", "y", "z"];
  if (!Number.isFinite(motion?.atMs) ||
      ![baseline, position, velocity, direction].every(vector => axes.every(axis => Number.isFinite(vector?.[axis]))) ||
      !axes.every(axis => baseline[axis] === record.position?.[axis])) return undefined;
  return { position, velocity, direction };
}

function restoreIssuedRetainedRecipient(scene, scope, motion) {
  if (!scope?.retainedActor || scene.sceneKey !== scope.sceneKey || scene.systemID !== scope.systemID) return false;
  const record = require("../../space/npc/nativeNpcStore").getNativeEntity(scope.targetID);
  if (record?.transient !== false || record.createdAtMs !== scope.nativeBirth ||
      record.typeID !== scope.targetTypeID || record.dungeonSiteInstanceID !== scope.siteInstanceID ||
      record.dungeonSiteContentKey !== scope.siteContentKey || record.nativeDeathWreck) return false;
  const restored = require("../../space/npc/nativeNpcService").materializeStoredNativeController(scene, scope.targetID,
    { runtimeEntityMetadata: restoreIssuedRecipientMotion(record, motion) });
  return restored.success && ownsIssuedRetainedActor(scene, restored.data?.entity);
}


// Unlike legacy transient encounter shots, published combat anomalies now
// have durable Native bodies. Require their authored placement as well as
// the exact Native birth before starting a detached cold recall.
function publishedRecallEncounter(scope) {
  if (scope.authored || scope.retainedActor || !scope.siteInstanceID || !scope.spawnEntryKey ||
      scope.siteContentKey != null || scope.sceneKey !== "solar-system:" + scope.systemID ||
      !Number.isSafeInteger(scope.nativeBirth) || scope.nativeBirth <= 0) return null;
  const key = "instance:" + scope.siteInstanceID + ":";
  if (!scope.encounterKey?.startsWith(key)) return null;
  const read = require("../../gameStore").readPersisted("dungeonRuntimeState", "/instancesByID/" + scope.siteInstanceID);
  const instance = read.success && read.data;
  const plan = instance?.spawnState?.encounterStatesByKey?.[scope.encounterKey.slice(key.length)];
  const entry = plan?.spawnedIdentitiesByEntityID?.[scope.targetID];
  if (instance?.lifecycleState !== "active" || instance.instanceID !== scope.siteInstanceID || instance.solarSystemID !== scope.systemID ||
      instance.spawnState.corpCombatRoster || !(plan?.spawnedAtMs > 0) ||
      !plan.spawnedEntityIDs?.includes(scope.targetID) || entry?.spawnEntryKey !== scope.spawnEntryKey ||
      entry.typeID !== scope.targetTypeID || entry.contentKey != null) return null;
  return plan;
}

function matchesRecallRecipient(target, scope) {
  if (target?.transient !== false || target.entityID !== scope.targetID ||
      target.typeID !== scope.targetTypeID || target.systemID !== scope.systemID ||
      target.dungeonSiteInstanceID !== scope.siteInstanceID || target.dungeonEncounterKey !== scope.encounterKey ||
      (target.dungeonSiteContentKey ?? null) !== (scope.siteContentKey ?? null) ||
      target.dungeonSpawnEntryKey !== scope.spawnEntryKey) return false;
  return !target.dungeonSiteContentRole;
}

function restoreIssuedOrdinaryRecipient(scene, scope, motion) {
  if (!scope?.siteInstanceID || scope.authored || scope.retainedActor ||
      scene.sceneKey !== scope.sceneKey || scene.systemID !== scope.systemID ||
      !publishedRecallEncounter(scope)?.remainingEntityIDs?.includes(scope.targetID)) return false;
  const record = require("../../space/npc/nativeNpcStore").getNativeEntity(scope.targetID);
  if (!matchesRecallRecipient(record, scope) || record.createdAtMs !== scope.nativeBirth ||
      record.nativeDeathWreck) return false;
  return require("../../space/npc/nativeNpcService").materializeStoredNativeController(scene, scope.targetID,
    { runtimeEntityMetadata: restoreIssuedRecipientMotion(record, motion) }).success;
}

function finishIssuedEncounterWreck(ref, wreckID) {
  const dungeon = require("./dungeonRuntime");
  const stored = dungeon.getPersistedInstance(ref.instanceID);
  const receipt = stored?.spawnState?.encounterStatesByKey?.[ref.planKey]?.issuedCombatDeaths?.[ref.slot];
  if (receipt?.token !== ref.token) return false;
  if (receipt.wreckPublished === wreckID) return true;
  if (receipt.wreckPlan?.wreck.wreckID !== wreckID) return false;
  const current = dungeon.getInstanceReadOnly(ref.instanceID);
  const plans = current?.spawnState?.encounterStatesByKey;
  const plan = plans?.[ref.planKey];
  if (plan?.issuedCombatDeaths?.[ref.slot]?.token !== ref.token) return false;
  const { wreckPlan, ...finished } = receipt;
  dungeon.mergeSpawnState(ref.instanceID, { encounterStatesByKey: { ...plans, [ref.planKey]: {
    ...plan, issuedCombatDeaths: { ...plan.issuedCombatDeaths, [ref.slot]: { ...finished, wreckPublished: wreckID } },
  } } }, { durable: true, force: true });
  return dungeon.getPersistedInstance(ref.instanceID)?.spawnState?.encounterStatesByKey?.[ref.planKey]
    ?.issuedCombatDeaths?.[ref.slot]?.wreckPublished === wreckID;
}


function retainEarlierFlightHits(latest, nextToken, unresolvedFlights = {}) {
  const keep = token => token !== nextToken && Object.hasOwn(unresolvedFlights, token);
  const previous = Object.entries(latest?.priorImpacts || {}).filter(([token]) => keep(token));
  if (latest?.token && keep(latest.token)) {
    const { priorImpacts, ...hit } = latest;
    previous.push([hit.token, hit]);
  }
  return previous.length ? { priorImpacts: Object.fromEntries(previous) } : {};
}

function readIssuedEncounterHit(instance, scope, hullID, token) {
  if (!scope?.authored || instance?.instanceID !== scope.siteInstanceID ||
      instance.solarSystemID !== scope.systemID) return null;
  const plan = instance.spawnState?.encounterStatesByKey?.[scope.authored.planKey];
  const slot = plan?.issuedCombatHealth?.[scope.spawnEntryKey];
  const latest = slot?.byHull?.[hullID];
  const hit = !token || latest?.token === token ? latest : latest?.priorImpacts?.[token];
  return slot?.typeID === scope.targetTypeID && hit?.targetID === scope.targetID &&
    hit.birth === scope.nativeBirth && hit.spawnedAtMs === scope.authored.spawnedAtMs ? hit : null;
}

function acceptIssuedEncounterHit(scene, body, scope, marker, hullID, condition) {
  const dungeon = require("./dungeonRuntime");
  try {
    const stored = dungeon.getPersistedInstance(scope.siteInstanceID);
    if (readIssuedEncounterHit(stored, scope, hullID, marker.token)?.token === marker.token) return true;
    const birth = describeIssuedEncounter(scene, body);
    if (!birth || birth.planKey !== scope.authored.planKey || birth.spawnedAtMs !== scope.authored.spawnedAtMs ||
        body.itemID !== scope.targetID || body.typeID !== scope.targetTypeID ||
        scene.getEntityByID(body.itemID) !== body) return false;
    const instance = dungeon.getInstanceReadOnly(scope.siteInstanceID);
    const plans = instance.spawnState.encounterStatesByKey;
    const plan = plans[birth.planKey];
    if (plan.issuedCombatDeaths?.[scope.spawnEntryKey]) return false;
    const prior = plan.issuedCombatHealth?.[scope.spawnEntryKey];
    const hit = { token: marker.token, opID: marker.opID, characterID: marker.characterID,
      targetID: scope.targetID, birth: scope.nativeBirth, spawnedAtMs: birth.spawnedAtMs,
      ...retainEarlierFlightHits(prior?.byHull?.[hullID], marker.token,
        require("../inventory/itemStore").findItemById(hullID)?.issuedCombatAmmo?.unresolvedFlights) };
    const health = { condition, typeID: scope.targetTypeID, byHull: { ...prior?.byHull, [hullID]: hit } };
    dungeon.mergeSpawnState(instance.instanceID, { encounterStatesByKey: { ...plans, [birth.planKey]: {
      ...plan, issuedCombatHealth: { ...plan.issuedCombatHealth, [scope.spawnEntryKey]: health },
    } } }, { durable: true, force: true, nowMs: scene.getCurrentSimTimeMs() });
    return readIssuedEncounterHit(dungeon.getPersistedInstance(instance.instanceID), scope, hullID, marker.token)?.token === marker.token;
  } catch (error) {
    if (["DUNGEON_RUNTIME_STATE_WRITE_FAILED", "DUNGEON_DURABLE_READ_FAILED"].includes(error.dungeonError)) return false;
    throw error;
  }
}

// The wreck is temporary. Its exact settlement evidence lives on the paid
// hull until Ops accepts and removes that marker.
const retainedScopeFields = ["systemID", "sceneKey", "siteInstanceID", "siteContentKey",
  "targetID", "targetTypeID", "nativeBirth", "retainedActor"];
function sameRetainedScope(left, right) {
  return left?.retainedActor === true && right?.retainedActor === true &&
    retainedScopeFields.every(key => left[key] === right[key]);
}

function preserveRetainedWreck(wreck) {
  const database = require("../../gameStore");
  const items = require("../inventory/itemStore");
  const { handoffFence } = require("../../gameStore/durableHandoff");
  const { isDeepStrictEqual } = require("node:util");
  const pending = { success: false, errorMsg: "CORP_RETAINED_WRECK_RECEIPT_PENDING" };
  const saved = database.readPersisted("npcWrecks", "/wrecks/" + wreck.wreckID);
  const original = saved.success && saved.data;
  const winner = original?.issuedVictory;
  const origin = winner?.kill?.origin;
  const siteInstanceID = winner?.siteInstanceID || origin?.dungeonSiteInstanceID || original?.dungeonSiteInstanceID;
  if (!winner?.retainedActor || winner.targetID !== original.sourceEntityID ||
      (origin && (origin.entityID !== original.sourceEntityID || origin.dungeonSiteInstanceID !== siteInstanceID)) ||
      !Number.isSafeInteger(winner.birth) || winner.birth <= 0 || !Number.isSafeInteger(siteInstanceID) || siteInstanceID <= 0 ||
      !isDeepStrictEqual(winner, wreck.issuedVictory) ||
      !isDeepStrictEqual(original.issuedImpactHistory, wreck.issuedImpactHistory)) return pending;

  const scope = { systemID: original.systemID, sceneKey: original.sceneKey, siteInstanceID,
    siteContentKey: winner.contentKey, targetID: original.sourceEntityID, targetTypeID: original.sourceTypeID,
    nativeBirth: winner.birth, retainedActor: true };
  const fence = () => handoffFence(database, "items", { caller: "corp.combat.retainedWreckHandoff" });
  // A cache-only marker removal or new pending debit is not a clean handoff.
  const opening = fence();
  if (!opening.success || !opening.durable) return pending;
  let hulls;
  try { hulls = items.listIssuedCombatHullsForRecipient(scope); }
  catch (error) {
    if (error.message !== "ITEMS_RECIPIENT_PROJECTION_UNAVAILABLE") throw error;
    return pending;
  }
  const updates = new Map();
  const matchesOwner = (proof, marker, hullID) => proof.hullItemID === hullID && proof.characterID === marker.characterID &&
    proof.opID === marker.opID && (!proof.corporationID || proof.corporationID === marker.corporationID);
  const history = original.issuedImpactHistory;
  const hits = history?.birth === scope.nativeBirth && history.typeID === scope.targetTypeID ? history.hits : {};
  for (const hull of hulls) {
    const marker = hull.issuedCombatAmmo;
    // The raw index still sees a paid hull before static type metadata is
    // available. The inventory updater must not normalize its receipt away.
    if (marker?.schema !== 1 || marker.pending ||
        !isDeepStrictEqual(items.findItemById(hull.itemID)?.issuedCombatAmmo, marker)) return pending;
    const stored = database.readPersisted("items", "/" + hull.itemID);
    if (!stored.success || stored.data.ownerID !== hull.ownerID || stored.data.locationID !== hull.locationID ||
        stored.data.flagID !== hull.flagID || stored.data.typeID !== hull.typeID ||
        !isDeepStrictEqual(stored.data.issuedCombatAmmo, marker)) return pending;
    let next = marker;
    for (const [token, dispatch] of [[marker.token, marker.dispatch], ...Object.entries(marker.unresolvedFlights || {})]) {
      if (!sameRetainedScope(scope, dispatch?.scope)) continue;
      const hit = hits?.[token];
      const isWinner = token === winner.token;
      const proof = isWinner ? winner : hit;
      if (proof && !matchesOwner(proof, marker, hull.itemID)) return pending;
      if (!proof && (!dispatch.flight || dispatch.flightEnd)) continue;
      const receipt = { version: 1, token, hullItemID: hull.itemID, opID: marker.opID,
        characterID: marker.characterID, corporationID: marker.corporationID, wreckID: original.wreckID, scope,
        outcome: isWinner ? "victory" : hit ? "impact" : "miss", ...(isWinner ? { victory: winner } : {}) };
      if (dispatch.retainedWreckReceipt) {
        if (!isDeepStrictEqual(dispatch.retainedWreckReceipt, receipt)) return pending;
        continue;
      }
      const archived = { ...dispatch, retainedWreckReceipt: receipt };
      next = token === marker.token ? { ...next, dispatch: archived }
        : { ...next, unresolvedFlights: { ...next.unresolvedFlights, [token]: archived } };
    }
    if (next !== marker) updates.set(hull.itemID, next);
  }
  if (!updates.size) return { success: true };
  const written = items.updateInventoryItemsAtomic([...updates.keys()], item => ({ ...item, issuedCombatAmmo: updates.get(item.itemID) }));
  if (!written.success) return pending;
  const closing = fence();
  if (!closing.success || !closing.durable) return pending;
  for (const [itemID, expected] of updates) {
    const saved = database.readPersisted("items", "/" + itemID);
    if (!saved.success || !isDeepStrictEqual(saved.data.issuedCombatAmmo, expected)) return pending;
  }
  return { success: true };
}

function retainedWreckProof(item, marker) {
  const receipt = marker?.dispatch?.retainedWreckReceipt;
  const scope = marker?.dispatch?.scope;
  if (receipt?.version !== 1 || marker.pending || !sameRetainedScope(scope, receipt.scope) ||
      receipt.token !== marker.token || receipt.hullItemID !== item.itemID || receipt.opID !== marker.opID ||
      receipt.characterID !== marker.characterID || receipt.corporationID !== marker.corporationID) return null;
  if (receipt.outcome === "victory") {
    const victory = receipt.victory;
    if (!victory?.retainedActor || victory.token !== marker.token || victory.hullItemID !== item.itemID ||
        victory.opID !== marker.opID || victory.characterID !== marker.characterID || victory.corporationID !== marker.corporationID ||
        victory.birth !== scope.nativeBirth || victory.targetID !== scope.targetID || victory.contentKey !== scope.siteContentKey ||
        (victory.kill && (victory.kill.origin?.dungeonSiteInstanceID !== scope.siteInstanceID ||
          victory.kill.origin?.entityID !== scope.targetID))) return null;
  }
  return receipt;
}

module.exports = { preserveRetainedWreck, retainedWreckProof, retainEarlierFlightHits, acceptIssuedEncounterHit, readIssuedEncounterHit, finishIssuedEncounterWreck, ownsIssuedRetainedActor, restoreIssuedRetainedRecipient, restoreIssuedOrdinaryRecipient, publishedRecallEncounter, matchesRecallRecipient, describeIssuedEncounter, findIssuedEncounterTarget, acceptIssuedEncounterDeath, readIssuedEncounterDeath, unbornRetirementKeys, readFrontier, selectWaveWork, acceptVirtualCombatOutcome };
