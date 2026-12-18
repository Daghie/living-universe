"use strict";
const policy = require("./moonBeltPolicy");
const { createDeposits } = require("./moonBeltDeposits");

const PENDING_RETRY_MS = 1000;

function createRuntime(d) {
  const metadata = new Map(); // Fixed vocabulary, at most 60 immutable rows.
  function entity(rock, belt) {
    if (!metadata.has(rock.typeID)) {
      const found = d.resolveName(rock.name);
      const type = found?.match;
      if (!found?.success || type?.typeID !== rock.typeID || type.volume !== 10 || type.categoryID !== 25)
        throw Error(`MOON_BELT_REFERENCE_MISMATCH:${rock.name}`);
      metadata.set(rock.typeID, type);
    }
    const type = metadata.get(rock.typeID);
    const visual = d.visual(type, { entityID: rock.itemID, visualTypeID: type.typeID, radius: 500 });
    return { kind: "asteroid", generatedAsteroid: true, resourceFieldSource: policy.SOURCE,
      resourceSource: policy.SOURCE, resourceGeneration: rock.generation, resourcePolicyRevision: policy.REVISION,
      itemID: rock.itemID, typeID: visual.visualTypeID || type.typeID, visualTypeID: visual.visualTypeID || type.typeID,
      groupID: type.groupID, categoryID: type.categoryID, slimTypeID: type.typeID,
      slimGroupID: type.groupID, slimCategoryID: type.categoryID, miningYieldTypeID: type.typeID, miningYieldKind: "ore",
      itemName: type.name, slimName: type.name, ownerID: 1, radius: 500,
      graphicID: visual.graphicID || type.graphicID || 0, slimGraphicID: visual.graphicID || type.graphicID || 0,
      beltID: rock.beltID, fieldStyleID: belt.fieldStyleID, resourceQuantity: rock.quantity,
      position: { ...rock.position }, velocity: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, staticVisibilityScope: "bubble" };
  }
  const deposits = createDeposits({ ...d, baseline(rock) {
    const generated = entity(rock, { fieldStyleID: null });
    return d.normalize({ entityID: rock.itemID, visualTypeID: generated.visualTypeID, beltID: rock.beltID,
      resourceSource: policy.SOURCE, resourceGeneration: rock.generation, resourcePolicyRevision: policy.REVISION,
      yieldTypeID: rock.typeID, yieldKind: "ore", unitVolume: 10, originalQuantity: rock.quantity,
      remainingQuantity: rock.quantity, originalRadius: 500, updatedAtMs: d.nowMs() });
  } });
  function entities(systemID, belt) {
    const result = deposits.reconcile(systemID, belt, d.band(systemID));
    return { ...result, entities: result.rocks.map(rock => entity(rock, belt)) };
  }
  function tickScene(scene, nowMs) {
    if (nowMs < (scene._moonBeltNextAtMs || 0)) return;
    scene._moonBeltNextAtMs = nowMs + 60_000;
    // The store is still busy with the batch that made the last fence wait: try again in a second,
    // without reading a single belt (was: every belt, every 100 ms, one WARN each).
    if (deposits.fencePending()) { scene._moonBeltNextAtMs = nowMs + PENDING_RETRY_MS; return; }
    for (const belt of d.belts(scene.systemID)) {
      try {
        const result = entities(scene.systemID, belt);
        if (!result.changed) continue;
        for (const generated of result.entities) scene.addStaticEntity(generated, { broadcast: true, nowMs });
        // New IDs cannot be in an old cycle or targeting cache. The next state
        // read adopts the committed finite rows, including on a long-lived grid.
        scene._miningRuntimeState = null;
      } catch (error) {
        if (error.pending === true) { scene._moonBeltNextAtMs = Math.min(scene._moonBeltNextAtMs, nowMs + PENDING_RETRY_MS); break; }
        d.report?.(belt.itemID, error);
      }
    }
  }
  return { ...deposits, entities, tickScene };
}

module.exports = { createRuntime };
