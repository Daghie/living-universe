# NPC module effects bind to the fitted module

`34176e4`, 2026-08-23 (mining lasers) and `PENDING`, 2026-08-24 (turrets and launchers).
`server/src/space/runtime.js`, `server/src/space/npc/npcPresentation.js`.

The mining half was fixed first and is written up first. The combat half is
[below](#the-same-defect-in-combat), and is the same two mistakes in the same function.

## What was wrong

A mining fleet that was working looked idle. No laser drew from any NPC hull, so the only way to
tell a crew was mining was to read the cargo numbers in the crew panel.

EntityShip presentation re-keyed an NPC's module effects onto the hull ID and put the fitted type
into `graphicInfo` as a bare integer. The V24 client resolves `effects.Laser` through
`turrets.StandardWeapon`, which iterates `graphicInfo`. Iterating an int raises `TypeError` inside
the client, the effect is dropped, and nothing appears on the grid. The server logged nothing,
because from its side the effect was sent.

A mining laser has no hull hardpoint in the first place, so keying it to the hull was wrong
independently of the client crash.

## What it does now

The module effect binds to the real fitted module, the same way a player's mining laser binds.
`graphicInfo` carries the shape the client expects rather than a bare int.

## Coverage

`server/scripts/verifyLivingUniversePhysicalBehavior.js` gained 35 lines asserting the payload
shape. It runs in the `livingUniverse` module of the verify suite.

Two things arrived with the fix and are worth knowing separately:

- `EVEJS_SPACE_RUNTIME_AUTOSTART=0` constructs `space/runtime.js` idle, with no persistence prune,
  no warm pass and no 100 ms tick, so a unit test can import it. `startTicking()` brings the world
  up. See [the unit test lane](unit-test-lane.md).
- `npm --prefix server test` runs the `node:test` unit tests.

---

## The same defect in combat

`PENDING`, 2026-08-24.

### What was wrong

Two alliance fleets, twenty battleships, traded damage on one grid for four minutes with no turret
turning, no tracer, no impact and no sound. Ships took damage from nothing and died from nothing.

The shots were real. `space-npc-combat-debug.log` has 59 successful `npc.weapons.module-activate`
lines for 425mm Railgun IIs and Neutron Blaster Cannon IIs, and the destiny log has 512
`effects.ProjectileFired` broadcasts going out to the observer. The server did everything right and
the client threw all of it away, twice over:

1. **`graphicInfo` was a bare int.** `turrets.StandardWeapon.__init__` opens with
   `ABILITY_SLOT_ID_KEY in trigger.graphicInfo` — `in` against an int is `TypeError` in Python 2, so
   the effect object never finished constructing. This is the identical crash the mining beam had;
   the 2026-08-23 fix scoped its cure to `effectState.miningEffect === true`, and combat weapons
   went on sending `graphicInfo: 3090`.

   The comment the value was sent under claimed it picked the hardpoint model. It does not. Neither
   client turret path reads `graphicInfo`: `EntityShip.FitHardpoints` takes the model from the
   hull's `gfxTurretID` attribute and `TurretSet.FitTurrets` takes it from each fitted module's own
   type. The field was pure liability.

2. **Every native NPC was re-keyed onto its hull.** `StandardWeapon.PopulateTurrets` does
   `shipBall.modules.get(trigger.moduleID)`, and the client fills `modules` from one of two places
   depending on the *presented* category:

   | Presented category | Client class | Turret sets keyed by |
   | --- | --- | --- |
   | 11, Entity | `EntityShip` | the ship's own ID, one set from `gfxTurretID` |
   | anything else | `PlayerShip` | each `slimItem.modules` tuple's item ID |

   `isEntityUsingNpcShipHardpointPresentation` returned true for *any* `nativeNpc`, so hull-keying
   was applied to both. It is right for a rat, whose presentation type is an NPC entity. It is wrong
   for an alliance-war hull, which is a real player battleship with real fitted guns presented as
   category 6 — the client had those turret sets filed under the guns' item IDs, the lookup missed,
   and `FxSequencer` logged `StandardWeapon: Turret not fitted on shipID will retry` in the client's
   log and nowhere the server could see.

### What it does now

`graphicInfo` is never a bare int. A caller with a real dict to send — vorton arc targets, a
precursor spool — still sends it; the turret and missile families send `null`, which is what CCP's
own server sends.

Hull-keying is applied only where the client will actually key by hull: a presented category of 11,
or an entity advertising no slim modules at all (which is the `gfxTurretID` fallback branch of
`TurretSet.FitTurrets`, also keyed by ship ID). Everything else binds to the fitted module the way a
capsuleer's guns do.

### Coverage

`server/scripts/verifyLivingUniversePhysicalBehavior.js` pins both shapes: an entity-category NPC
still hull-keys and now carries `graphicInfo: null`, and a native NPC in a real player hull with
slim modules keeps its fitted-module binding.

### Reading the client yourself

The three modules that answer this, in `Eve C/EVE Online - 3396210/tq/code.ccp`:

- `eve/client/script/environment/effects/turrets.pyj` — `StandardWeapon`, `MissileLaunch`
- `eve/client/script/environment/model/turretSet.pyj` — `FitTurrets`
- `eve/client/script/environment/spaceObject/entityShip.pyj` — `FitHardpoints`

`spaceObject/repository.pyj` is the category-to-class table.
[docs/CLIENT-CODE.md](../CLIENT-CODE.md)
has the three commands that turn one of those into source.
