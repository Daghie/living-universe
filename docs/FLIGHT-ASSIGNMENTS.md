# Flight assignment custody

Protection and pirate hunts select existing flights and claim them through
`livingFlightAssignments.js`. A mission journey remains the persisted owner
until the ships return to ordinary duty. Selection reserves nothing. A claim
rechecks reservations and combat pins before assigning or handing off a journey.
A combat pin is a fight, not work: mining lasers, command bursts and survey scans, and locks on
mineable rocks, never pin a wing (`_secondary/miningWorkState.js`); weapons, ship locks, scrambles
and recent aggression do.

Future corporation planners use `runtime.assignments.ready(flight, now)` to
select and `runtime.assignments.claim(flight, spec, now)` to dispatch. The spec
contains an operation `ownerID`, a `kind`, and a destination with `systemID` and
`anchorID`. Failed claims leave existing custody intact. Planners still decide
affiliation, jurisdiction, threat, role and how much home defence to retain.

An arrived standby journey can transfer with `{ handoffOwnerID: previousOwner }`
as the fourth claim argument. Capture that owner at selection. A returning,
pending or differently owned journey cannot be transferred. Diversion and return
continue through the journey API with the current owner's ID.

An idle ordinary guard with spent charges or repairable damage takes a
`security_rearm` journey to its pilots' home station. Arrival docks the wing;
the existing deployment recovery owns ammunition, supply requests and the
five-minute supported-home repair. Pending recovery keeps it docked and out of
calls. Once ready, it can undock directly for a call or resume outside standby.
Existing standby journeys are checked without a saved-world migration. Pirate police
never take standby: they patrol their route and rearm only when short or damaged. Mining
and shipment escorts, expedition standby and specialist reserves keep their owners.

The shared module owns reservation facts and ownership checks. Runtime supply
adapters retain the authoritative recorded-loss, replacement-hold and issued-fit
checks. Protection memoizes its existing supply and power estimates once per
synchronous sweep; hunts memoize supplies once per tick. Neither cache includes
reservation fields or combat pins. A new sweep rebuilds the supply cache. The
public runtime assignment adapter checks supplies on each call.

Encounter interception uses a separate readiness rule in the same module.
Freight and mining work can be attacked. They cannot be voluntarily reassigned
to a strategic mission while that work owns the flight. Encounter selection
continues to exclude flights already owned by another encounter or journey.

The assignment tests cover competing claims, changed reservations after a cached
selection, combat pins, standby ownership and supply failures. The protection
sweep test checks one supply and power scan per flight across competing calls.

## Capsuleer casualties and task holds

The dead pilot releases task ownership before boarding another ship. A claim must check the
recovery task hold as well as normal flight reservations and supply. The hold deadline belongs
to the task, survives restart and accepts any suitable pilot when released; it does not reserve
that task for its former pilot. Ore and ice authority claims, expedition claims and salvage
attempts enforce that deadline. Ordinary shuttle, courier and market routes use a deadline queue
and a dock index. After the hour, an idle, supplied pilot of the same employer, faction and role,
with sufficient skill at the task's actual NPC berth, can take it from another roster. A durable
exchange intent moves the pilots and replacement demands before clearing the hold. The former
pilot remains a persistent identity on the other roster and waits for its next task. If no
suitable pilot is present the released task waits; the old pilot can also take it when ready.

Group recovery retains the original task snapshot even after casualty unassignment clears the
flight mission. Only actual surviving issued hulls count toward required crew and cover. A
recovery journey can bypass the old task reservation to reach a refuge, but still respects combat
pins, legal paths, gate movement and original cargo custody. Docking starts the one-hour
reinforcement deadline. Final rejoin and group-completion markers let an interrupted final write
adopt the completed handoff without moving the hull or stripping cargo twice.

Retirement does not bypass casualty recovery. Its original lost-fit receipt stays in the retirement
record, and a newly boarded fit is held there until the actual return and equipment settlement.
An active clone recovery prevents deletion of that retiring pilot.

A cancelled mining request keeps a durable pending-return marker while its crew travels to
base. Authority ticks cannot release or reassign it merely because its hold deadline expired.
The group releases the actual flight claim at base, then records the return receipt; replay
does not ask the old expedition owner to divert that completed journey again.
