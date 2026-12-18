"use strict";

require("./helpers/testEnv")();

// Rally batch 1b diagnostics (DIAG-op13-live3): the op log says WHO is on grid, who dropped out of the roster (no hull
// profile) and who is staged but not spawned (and why). Once per op, pilot and reason; never per poll.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createOpSquads } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpSquads"));

const CORP = 98000001;
const SYSTEM = 30000144;
const BELT = 40009001;
const VENTURE = 32880;
const NO_PROFILE_TYPE = 99999;
const MINER = 2129000001;
const OTHER = 2129000002;

function harness(attendees, held = new Set()) {
  const lines = [];
  const entities = new Map([[BELT, { itemID: BELT, kind: "asteroidBelt", position: { x: 0, y: 0, z: 0 } }]]);
  const scene = { systemID: SYSTEM, sessions: new Map([[1, {}]]), dynamicEntities: entities, getEntityByID: (id) => entities.get(Number(id)) || null };
  let nextEntity = 9_000_001;
  const miningOps = {
    spawnManagedIndustrialMiningCrew(sceneArg, options) {
      const memberBindings = options.roster.map((member) => {
        const entityID = nextEntity++;
        entities.set(entityID, { itemID: entityID, kind: "ship", position: { x: 0, y: 0, z: 0 } });
        return { memberID: member.memberID, entityID, role: member.role };
      });
      return { success: true, data: { fleetRecord: { fleetID: 78 }, memberBindings } };
    },
    setManagedCrewShipOrders: () => ({ success: true, data: { entityIDs: [], skippedIDs: [] } }),
  };
  const op = { opID: `${CORP}-idle-${SYSTEM}`, corporationID: CORP, status: "running", staging: { solarSystemID: SYSTEM, beltID: BELT },
    squads: { miner: { squadID: "miner", order: null } }, attendees };
  const squads = createOpSquads({
    ladders: { isAvailable: () => true,
      listHullDoctrines: () => [{ doctrine: { doctrineID: "venture_v1", shipTypeID: VENTURE, hullName: "Venture", role: "miner", modules: [], charges: [] }, careerRole: "miner" }] },
    miningOps, getScene: (systemID) => (systemID === SYSTEM ? scene : null),
    registry: { registerRuntimeNpcRowSource: () => ({ success: true }) },
    physicalBudget: { reserve: () => ({ success: true }), release() {} },
    getCorporationRecord: () => ({ allianceID: 0, ceoID: 1 }),
    idle: { enabled: () => true, listIdleOps: () => [JSON.parse(JSON.stringify(op))], creditOre: () => ({ success: true }) },
    ops: { listCalledOps: () => [], creditLiveOre: () => ({ success: true }), markLost: () => ({ success: true }) },
    danger: { isHeld: (characterID) => held.has(Number(characterID)) }, dangerPoll() {},
    npc: { issueManualOrder() {} },
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error() {} },
    setRepeating: () => ({ fake: true }), clearRepeating() {}, now: () => 1_000_000,
  });
  return { squads, lines };
}

const pilot = (characterID, shipTypeID = VENTURE) => ({ characterID, name: `P${characterID}`, shipTypeID, state: "staged", squadID: "miner" });

test("the on-grid line names the pilots that were spawned", () => {
  const h = harness({ [MINER]: pilot(MINER) });
  h.squads.wake(); h.squads.poll();
  const line = h.lines.find((entry) => entry.includes("on grid:"));
  assert.ok(line, `an on-grid line: ${JSON.stringify(h.lines)}`);
  assert.match(line, new RegExp(`characters=${MINER}\\b`));
});

test("a staged pilot whose ship has no hull profile is named as a roster dropout, once", () => {
  const h = harness({ [MINER]: pilot(MINER), [OTHER]: pilot(OTHER, NO_PROFILE_TYPE) });
  h.squads.wake(); h.squads.poll(); h.squads.poll(); h.squads.poll();
  const drops = h.lines.filter((entry) => entry.includes("roster dropout") && entry.includes(String(OTHER)));
  assert.equal(drops.length, 1, `once: ${JSON.stringify(h.lines)}`);
  assert.match(drops[0], /no hull profile/);
});

test("a staged pilot held off by danger is named as not spawned, once", () => {
  const h = harness({ [MINER]: pilot(MINER), [OTHER]: pilot(OTHER) }, new Set([OTHER]));
  h.squads.wake(); h.squads.poll(); h.squads.poll(); h.squads.poll();
  const lines = h.lines.filter((entry) => entry.includes("not spawned") && entry.includes(String(OTHER)));
  assert.equal(lines.length, 1, `once: ${JSON.stringify(h.lines)}`);
  assert.match(lines[0], /sheltering from danger/);
});
