"use strict";

const { buildEnvironmentProp } = require("./anomalyPackCompiler");
const normal = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const mentions = (text, name) => normal(name).split(" ").length >= 2 &&
  ` ${normal(text)} `.includes(` ${normal(name)} `);

// Bind report statements to exact native objects, never to a guessed mission title or NPC type.
// Ambiguous/conditional targets are retained as research gaps rather than silently retargeted.
function researchedMissionContract({ ir, nativeMission, selected, inputs, completion, project, reference, todo, encounterIndex }) {
  if (!selected) return null;
  const props = ir.objects.filter((object) => ["environment", "structure"].includes(object.role));
  const objective = nativeMission.killMission || {};
  const cargo = Number.isSafeInteger(objective.objectiveTypeID) && objective.objectiveQuantity > 0;
  const itemType = cargo && inputs.typesByID.get(objective.objectiveTypeID);
  const itemName = itemType && inputs.localizationByID.get(itemType.typeNameID)?.text;
  const objectiveFacts = (selected.metadataFacts || []).filter((fact) => normal(fact.observed.key) === "objective");
  const facts = cargo ? selected.mechanicFacts || [] : objectiveFacts;
  for (const fact of facts) {
    const text = fact.observed.shortSourceStatement || fact.observed.value || "";
    if (/\b(?:do not|don['’]t|must not|avoid|without|optional|not required|not necessary)\b/i.test(text)) continue;
    if (!cargo && /\b(?:and|then)\b.*\b(?:kill|destroy|eliminate|clear|guards?|enemies|ships)\b/i.test(text)) continue;
    if (cargo && (!itemName || !` ${normal(text)} `.includes(` ${normal(itemName)} `))) continue;
    const destroy = /\b(?:destroy\w*|explod\w*|blow\w* up|kill\w*)\b/i.test(text);
    const loot = cargo && /\b(?:loot\w*|retriev\w*|collect\w*|pick\w* up|take|contain\w*)\b/i.test(text);
    if (!destroy && !loot) continue;
    const candidates = props.filter((object) => mentions(text, object.objectName) || mentions(text, object.typeName));
    if (!candidates.length) continue;
    if (candidates.length !== 1 || candidates[0].objectTriggerSpawn) {
      todo("/securityMission/researchContracts/unresolvedObjectTarget", candidates.map((object) => object.objectID),
        "wiki_target_binding_unresolved", reference(fact),
        "Resolve ambiguous or event-spawned native target before replacing the completion/acquisition rule. A shared type/name alone does not select a room or activation event.");
      continue;
    }
    const object = candidates[0];
    const names = [object.objectName, object.typeName].filter(Boolean).map(normal);
    const words = normal(text);
    const destroyTarget = destroy && names.some((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:destroy|kill|blow up)(?: the| a| an| named| enemy| pirate| large| small){0,6} ${escaped}\\b|\\b${escaped} (?:is |has been |must be |will be )?(?:destroyed|killed|explodes|blows up)`).test(words);
    });
    if (!destroyTarget && !loot) continue;
    const prop = project(ir, object.roomKey, { ...buildEnvironmentProp(object),
      label: object.objectName || object.typeName, suppressSlimName: false,
      ...(object.objectNameID ? { nameID: object.objectNameID, dunObjectNameID: object.objectNameID } : {}) });
    const triggerEntity = { dunObjectID: object.objectID };
    const refs = reference(fact);
    if (!destroyTarget) {
      const acquisition = { objectiveTypeID: objective.objectiveTypeID, objectiveQuantity: objective.objectiveQuantity,
        mechanic: "loot_container", triggerEntity };
      const containers = [{ ...prop, contentKey: `mission-fetch:${object.objectID}`, role: "mission_fetch", count: 1,
        persistsAfterResponse: true, explicitLoot: [{ typeID: objective.objectiveTypeID, quantity: objective.objectiveQuantity }] }];
      todo("/populationHints/containers", containers, "wiki_acquisition_native_object_binding", refs,
        "Validate initial container contents and source timing live. Native item/object identities and positions are retained; the report-to-object acquisition binding is provisional.");
      return { objectID: object.objectID, containers, sourceRefs: refs, completion: { ...completion, acquisition,
        requiresMechanics: [...new Set([...(completion.requiresMechanics || []), "security-mission-native-containers-v1"])] } };
    }
    const key = `security-objective:${object.objectID}`;
    const entry = { ...prop, key: `${key}:target`, entityKind: "killableStructure", killableStructure: true,
      blocksEncounterProgress: false, ...(!cargo ? { objectiveTarget: true } : {}),
      sourceRefs: refs, evidenceClass: "wiki_goal_native_object_binding" };
    const plan = { key, roomKey: object.roomKey, trigger: object.roomKey === ir.entryRoom.roomKey ? "on_load" : "on_room_active",
      amount: 1, spawnQuery: "native-structure", spawnEntries: [entry] };
    const updated = cargo ? { ...completion, acquisition: { objectiveTypeID: objective.objectiveTypeID,
      objectiveQuantity: objective.objectiveQuantity, mechanic: "container_on_trigger_kill", triggerEntity } }
      : { objectiveMode: "destroy_objective_target", mode: "objective_target_destroyed", objectiveTargets: [triggerEntity],
        completeOnEncounterClear: false, completeObjectiveOnEncounterClear: false };
    todo("/populationHints/completion", updated, "wiki_goal_native_object_binding", refs,
      "Validate exact objective/acquisition trigger live. Only the uniquely mentioned native structure is selected, not all enemies. Native cargo must still be physically acquired and handed in; it is not completed by a kill alone.");
    todo(`/populationHints/encounters/${encounterIndex}`, plan, "wiki_goal_native_object_binding", refs,
      "Validate target health, spawn timing and destructibility through existing structure/damage owners. Native hull/name/placement remain exact; source event interpretation is provisional.");
    return { objectID: object.objectID, encounter: plan, sourceRefs: refs, completion: updated };
  }
  return null;
}

module.exports = { researchedMissionContract };
