# NPC survivors stay in the fight

Killing a ship in a roaming group no longer clears its surviving wingmates while
they are fighting or tackled. Defeating one side of an NPC encounter, or reaching
its time limit, also waits for surviving combatants to disengage before cleanup.
Survivors keep their physical hulls, damage, target locks and deployed drones.

Roaming casualties enter the loss and replacement records immediately. Each dead
hull is recorded once, even if its wingmates remain in combat for many ticks.
The roaming scheduler checks combat before applying replacement-supply holds or
moving a flight to its group's next location. A flight with recorded casualties
cannot join another encounter before it regroups.

Once combat ends, existing virtual regrouping and replacement resume. A flight
with no survivors can enter replacement immediately. The ordinary travel hold
still applies to intact traffic. Casualty and encounter cleanup use current
combat state without releasing a tackled survivor at the travel hold's ten-minute
limit.

## Why cleanup was interrupting fights

Two paths bypassed the travel hold. Encounter finalization restored every
participant's route by clearing its physical ships, including the winning fleet.
Ordinary casualty handling also cleared the entire flight before reaching the
combat check. Roaming supply holds and group transitions could perform the same
cleanup on the following tick.

The regression tests drive the real encounter dispatcher and flight scheduler,
with isolated scenes and captured removals. They check survivor identity, drone
retention, tackle, encounter expiry, repeated losses, regrouping and roaming
transitions. They do not replace an in-client play test.

## Running cost

Surviving fleets remain physically simulated while combat holds them on grid.
They retain their existing ship-budget reservations. The additional tick cost
depends on how long fights last and has not been measured.
