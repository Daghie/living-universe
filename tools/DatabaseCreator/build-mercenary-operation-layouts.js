"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { buildEnvironmentProp } = require("../ClientDungeonCompiler/lib/anomalyPackCompiler");
const { findRowsByKeys } = require("../ClientDungeonCompiler/lib/compiler");
const { compileDungeonIR, loadDungeonInputs } = require("../ClientDungeonCompiler/lib/dungeonCompiler");
const nativeRoomLayoutFacts = require("./native-room-layout-facts");

const OPERATION_DUNGEON_IDS = [12356, 12367, 12368, 12369];
const ACTIVITY_MESSAGE_IDS = new Map([
  [12367, [872444, 872445]],
  [12368, [872446, 872447]],
  [12369, [872448, 872449]],
]);

async function readActivityDefinitions(sourceRoot, sdeDir) {
  const text = await fs.readFile(path.join(sdeDir, "mercenaryTacticalOperations.jsonl"), "utf8");
  const records = text.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const messageIDs = new Set([...ACTIVITY_MESSAGE_IDS.values()].flat());
  const localization = await findRowsByKeys(path.join(sourceRoot, "localization_fsd_en-us.jsonl"), messageIDs);
  const definitions = new Map();
  for (const { _key: dungeonID, name, description, developmentImpact, anarchyImpact, infomorphBonus } of records) {
    const [nameMessageID, descriptionMessageID] = ACTIVITY_MESSAGE_IDS.get(dungeonID) || [];
    assert.ok(!definitions.has(dungeonID) && name?.en && description?.en &&
      localization.get(nameMessageID)?.text === name.en && localization.get(descriptionMessageID)?.text === description.en &&
      [developmentImpact, anarchyImpact, infomorphBonus].every(Number.isInteger),
    `Missing matching activity settings or localization for Mercenary Tactical Operation ${dungeonID}`);
    definitions.set(dungeonID, { dungeonID, nameMessageID, descriptionMessageID, developmentImpact, anarchyImpact, infomorphBonus });
  }
  assert.equal(definitions.size, ACTIVITY_MESSAGE_IDS.size, "Incomplete Mercenary Tactical Operation catalogue");
  return definitions;
}

async function buildMercenaryOperationLayouts(sourceRoot, clientBuild, sdeDir) {
  const [inputs, activities] = await Promise.all([
    loadDungeonInputs(sourceRoot, OPERATION_DUNGEON_IDS, { clientBuild }),
    readActivityDefinitions(sourceRoot, sdeDir),
  ]);
  const layouts = OPERATION_DUNGEON_IDS.map((id) => {
    const row = inputs.dungeonsByID.get(id);
    assert.ok(row?.archetypeID === 80, `Missing Mercenary Tactical Operation dungeon ${id}`);
    return compileDungeonIR(row, inputs, { clientBuild });
  });
  const spawnTypes = new Set(layouts.flatMap((ir) => ir.objects
    .filter((object) => object.role === "spawn_anchor").map((object) => object.typeID)));
  const components = await findRowsByKeys(path.join(sourceRoot, "spacecomponentsbytype.jsonl"), spawnTypes);

  return Object.fromEntries(layouts.map((ir) => {
    const { dungeon, entryRoom, gates, objectives, rooms, source } = ir;
    assert.ok(ir.audit.valid && rooms.length === 2 && gates.length === 1 &&
      gates[0].roomKey === entryRoom.roomKey && objectives?.objectiveChainID === 88,
    `Unexpected room, gate or objective layout for Mercenary Tactical Operation ${ir.dungeonID}`);
    const { objectsByID: _lookup, ...layout } = ir;
    const native = nativeRoomLayoutFacts(layout);
    const destination = rooms.find((room) => room.roomKey !== entryRoom.roomKey);
    const environmentProps = ir.objects.filter((object) =>
      object.role === "environment" || object.role === "structure")
      .map((object) => buildEnvironmentProp(object, source));
    const reactiveSpawners = ir.objects.filter((object) => object.role === "spawn_anchor" &&
      components.get(object.typeID)?.reactiveSpawnComponent).map((object) => ({
      objectID: object.objectID,
      roomKey: object.roomKey,
      typeID: object.typeID,
      ...components.get(object.typeID).reactiveSpawnComponent,
    }));
    assert.equal(reactiveSpawners.length, 2, `Missing native wave and boss spawners for ${ir.dungeonID}`);

    const templateID = `client-dungeon:${ir.dungeonID}`;
    const roomProfiles = native.rooms.map(({ objects: _objects, ...room }) => ({
      ...room,
      initialState: room.roomKey === entryRoom.roomKey ? "active" : "pending",
    }));
    return [templateID, {
      templateID,
      overwriteExisting: true,
      source: "client",
      sourcePriority: 100,
      sourceDungeonID: ir.dungeonID,
      archetypeID: dungeon.archetypeID,
      dungeonNameID: dungeon.dungeonNameID,
      resolvedName: ir.resolvedName,
      descriptionID: dungeon.descriptionID ?? null,
      factionID: dungeon.factionID,
      siteKind: "operation",
      siteFamily: "mercenary_operation",
      siteOrigin: "client_dungeon",
      metadataOnly: false,
      entryObjectTypeID: dungeon.entryTypeID,
      entryRoomKey: entryRoom.roomKey,
      rooms: roomProfiles,
      objectivesID: dungeon.objectivesID,
      clientObjectives: objectives.clientObjectives,
      ...(activities.has(ir.dungeonID) ? { mercenaryActivity: activities.get(ir.dungeonID) } : {}),
      siteSceneProfile: {
        source,
        exactClientContent: true,
        roomProfiles,
        gateProfiles: [{
          ...native.gates[0],
          destinationRoomID: destination.roomID,
          destinationRoomKey: destination.roomKey,
          initialState: "unlocked",
        }],
      },
      populationHints: {
        source,
        exactClientContent: true,
        environmentProps,
        exactContentCaps: { environmentProps: environmentProps.length, gates: 1 },
        completion: { completeObjectiveOnEncounterClear: false },
      },
      clientDungeonContent: {
        clientBuild,
        rawDungeonRecord: dungeon,
        reactiveSpawners,
      },
    }];
  }));
}

module.exports = { buildMercenaryOperationLayouts };
