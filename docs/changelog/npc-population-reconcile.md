# Resizing the population stopped replacing the world, 2026-08-28

`e038134`, `9b54714`. Three changes to how the NPC population is planned, seeded and stored.
[LIVING-ECONOMY-PERSISTENCE.md](../LIVING-ECONOMY-PERSISTENCE.md) owns the economy half of the
storage layer; this page is the population half and the merge that made them one.

## Changing the population size replaced every pilot

The server accepted a saved population only when its size matched the configured one exactly. So
editing `livingUniversePopulation` threw away every pilot's name, employer, trip count and loss
record and minted a fresh world.

It reconciles now: flights that still exist in the new plan keep their pilots, the difference is
minted, the excess retires. Growing 400 to 1,000 keeps 350 of the 400 pilots rather than none of
them, and a retired pilot's character ID is never handed to somebody else.

**Not every flight survives**, because a family's escort band is chosen from that family's own
headcount — so a plan change that resizes a family still re-cuts its escorts.

## A pilot's job was seeded from the clock

Employer, home station and route are facts about the pilot. They were seeded from the wall clock, so
any re-plan gave the same pilot the same name and the same face and a different job. They are seeded
from the world now.

**This reshuffles your existing pilots once.** On the next start, ambient pilots change corporation,
home station and route, keeping their names and portraits. It happens once and then never again.

Where a flight *starts* on its route is still clock-seeded, deliberately: that is a departure time
rather than an identity.

## Two copies of the split write path became one

The NPC population and the living economy both store their state as one database row per pilot,
flight, job or deposit, and each carried its own ~900-line copy of the code that does it. A fix to
how the world is written landed in one and not the other.

There is one copy now, with thirteen tests in the five-second lane; neither half had any before.

Nothing about how a world is stored changed — every row, path and manifest field was compared
against the old code before and after.

## Retirement now finishes custody before replacement

The original reconcile removed an idle unmatched flight, queued its issued hull
for return, and minted a replacement in the same in-memory pass. Calling the
return first was not a crash-safe gate, and the remembered home or stock
location did not prove where the ship had actually docked.

Reconcile now marks a whole flight with one durable retirement operation and
leaves its actors, cargo, jobs, research, encounter, and journey custody intact.
The operation progresses during normal runtime passes through busy, returning,
custody settlement, returned or confirmed-loss, replacement shortage, and
activated states. Only a durably fenced return/loss receipt releases the
outgoing identity. Replacement identities are linked back to that operation and
cannot depart until their complete issued fit and activation state are durable.
