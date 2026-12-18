"use strict";

require("./helpers/testEnv")();

// A combat op's foe tag, through the real squads on the fake op grid: the op
// tags its foe on the controller and on the entity, so a rebuilt controller
// leaves the foe hostile to the op at once and no other op can claim it; a
// rat that carries another group is never the op's, and stand-down clears
// only the op's own tags.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCombatRelations } = require("../src/space/npc/npcCombatRelations");
const { foeGroupOf, teamGroupOf } = require("../src/_secondary/playerCorporations/playerCorpCombatSquads");
const { CORP, FOE, OP_ID, engaged, grid } = require("./helpers/playerCorp/opGrid");

const D = 90000014;

// A second fleet op holding the same grid, with one hull of its own.
function secondOp(world) {
  return {
    ...world.op,
    opID: `${CORP}-2`,
    squads: { dps: { squadID: "dps", order: { kind: "engage" } } },
    attendees: { [D]: { characterID: D, name: "Di", shipTypeID: 603, state: "staged", squadID: "dps" } },
  };
}

test("a foe whose controller is rebuilt stays the op's foe and hostile at once, and no other op can claim it", () => {
  const world = grid();
  assert.equal(engaged(world).foes, 1);
  const foe = world.entities.get(FOE);
  assert.equal(world.controllers.get(FOE).combatGroupID, foeGroupOf(OP_ID));
  assert.equal(foe.combatGroupID, foeGroupOf(OP_ID), "the entity carries the op's tag too");

  // The engine rebuilds the rat's controller: none of the old one's tags.
  world.controllers.set(FOE, { operatorKind: "rat", manualOrder: null });
  const relations = createCombatRelations();
  relations.set(teamGroupOf(OP_ID), foeGroupOf(OP_ID), "hostile");
  const team = { combatGroupID: teamGroupOf(OP_ID) };
  assert.equal(relations.between({}, foe, team, world.controllers.get(FOE)), "hostile",
    "hostile before any poll: the relation falls back to the entity's group");

  // Another op on the same grid sees the rat as this op's, not a free one.
  const other = secondOp(world);
  world.pollOp(other);
  world.pollOp(other); // the second poll scans the foes
  assert.ok(world.squads.describe(other).ships.length > 0, "the second op is on grid");
  world.poll();
  assert.equal(world.squads.describe(other).foes, 0);
  assert.equal(foe.combatGroupID, foeGroupOf(OP_ID));
  assert.equal(world.squads.describe(world.op).foes, 1, "still the first op's foe");
});

test("a rat that already carries another group on its entity is never the op's foe", () => {
  const world = grid();
  // Tagged by another fleet; its controller was rebuilt since, so only the entity says so.
  world.entities.get(FOE).combatGroupID = "alliance-ai:other";
  assert.equal(engaged(world).foes, 0);
  assert.equal(world.entities.get(FOE).combatGroupID, "alliance-ai:other");
  assert.equal(world.controllers.get(FOE).combatGroupID, undefined, "the op tagged nothing");
  world.squads.standDown(world.op);
  assert.equal(world.entities.get(FOE).combatGroupID, "alliance-ai:other", "stand-down leaves another group alone");
});

test("stand-down clears the op's tag from the foe's entity and its controller", () => {
  const world = grid();
  assert.equal(engaged(world).foes, 1);
  world.squads.standDown(world.op);
  assert.equal(world.entities.get(FOE).combatGroupID, null, "gone from the entity");
  assert.equal(world.controllers.get(FOE).combatGroupID, null, "and from the controller");
});

// #482 49a1d684: a foe re-created under its itemID is tagged again on the next
// scan, and a foe that leaves the grid alive takes no op's tag with it.
test("a foe re-created under its itemID is tagged again, and one that leaves the grid alive loses the op's tag", () => {
  const world = grid();
  assert.equal(engaged(world).foes, 1);
  // A fresh entity object and controller under the same itemID carry no tag.
  const fresh = { ...world.entities.get(FOE), combatGroupID: undefined };
  world.entities.set(FOE, fresh);
  world.controllers.set(FOE, { operatorKind: "rat", manualOrder: null });
  world.poll();
  assert.equal(fresh.combatGroupID, foeGroupOf(OP_ID), "the re-created entity is the op's foe again");
  assert.equal(world.controllers.get(FOE).combatGroupID, foeGroupOf(OP_ID), "and its controller");
  // It leaves this system alive: the op drops it and its tag goes with it.
  world.entities.delete(FOE);
  world.poll();
  assert.equal(world.squads.describe(world.op).foes, 0);
  assert.equal(fresh.combatGroupID, null, "no op's tag follows it off the grid");
  assert.equal(world.controllers.get(FOE).combatGroupID, null);
});
