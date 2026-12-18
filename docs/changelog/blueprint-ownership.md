# Blueprint ownership

Who is allowed to build what, and how 1,445 blueprint originals reached the NPC corporations that
own the designs.

## The defect this closes

The living economy manufactured against SDE blueprint *definitions* — a recipe, a material list, a
run time. Ownership was modelled nowhere. Nothing in the tree said who may build what, so a Caldari
corporation could build a Minmatar hull and a pirate corporation could build a Navy issue. When a
definition was missing entirely the planner invented one, at `900_000_000 + typeID`.

Nothing was wrong in the code. There was no authority for it to consult.

## Where the authority came from

Dhaginator's Law-33 BPO genesis library, ratified against client build 3396210: 13 corporations,
1,445 blueprint originals across 245 distinct designs, and 119 types that may never come from a
player blueprint, the market or loot. Measured against our world on 2026-08-29, all 13 corporations,
all 13 headquarters stations and all 1,445 blueprint names were already present here, resolving to
his exact type IDs. Nothing had to be reconciled.

`tools/build-blueprint-authority.js` distils it into
`server/src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority.json`. The source carries a
great deal the server has no use for — pilot counts, ratification notes, per-row category metadata,
the invention and direct-output lists that belong to a manufacturing layer nobody has built. What
survives is the ownership claim. The generator is committed so the distillation is reproducible;
the library itself lives outside this repository.

## Genesis

`livingEconomyBlueprintGenesis.runGenesis()` grants each corporation its originals into its own
headquarters station, serviceable — ME 6, TE 10, original, corporate hangar. Those are the same
figures the living economy's invented originals already carried, so the economy adopting a real one
changes what the blueprint *is* without changing what production costs; the research lane still
grinds them to ME 8 / TE 16. It runs from
`livingEconomyRuntime.initialize()` behind `livingEconomyBlueprintGenesisEnabled`, after the economy
state is consistent and outside the migration path. A failure warns and lets the economy start; the
corporations then hold what they held yesterday, which is nothing.

Everything lands through `itemStore` and `industryRuntimeState`, never a private table beside them.
That is the whole point of the shape: `GetBlueprintDataByOwner` answers for an NPC corporation
exactly as it answers for a player, so the client's own blueprint window is already the UI for this.

**Exactly-once is a receipt, not a flag.** `itemStore.grantItemsToOwnerLocationIdempotent` already
kept a durable receipt ledger keyed on a caller-supplied string; genesis keys one receipt per
corporation. A second run finds its own receipts, mints nothing, and reports the originals as
duplicates. `GENESIS_REVISION` in the module is what re-runs it under fresh keys, which a corrected
library needs and an ordinary restart must never do.

**The move from ME 0 to ME 6 did not bump the revision, on purpose.** A re-run grants a second 1,445
items rather than editing the first. A world seeded before the change keeps its unresearched
originals, and `livingEconomyBlueprintHoldings.raiseToServiceableFloor` corrects one the first time
the economy adopts it — one state write per original, once.

`industryRuntimeState.seedBlueprintsForOwner` is the batch sibling of the existing
`seedBlueprintForOwner`, added for this. Seeding 1,445 originals one at a time would have cost 1,445
item writes and 1,445 blueprint-state writes; the batch form costs one of each per corporation.

## The rule the planner enforces

Behind `livingEconomyBlueprintOwnershipEnforced`, `livingEconomyIndustry` asks the authority before
it builds a candidate. Only two answers refuse:

1. **The product is a boundary type** — one of the 119 that may never come from a blueprint. This is
   a claim about the type, so it binds every producer.
2. **The corporation is one the library describes, some library corporation holds an original of
   this design, and this one does not.** That is the Caldari-corporation-building-a-Minmatar-hull
   case exactly.

Everything else builds as it did before.

### Why the obvious rule was the wrong one

The rule as originally specified — "the corporation holds an original before it manufactures" —
was measured before it was written, and it would have gutted the economy: **40,486 of 42,949 viable
station×good pairs refused, 94.3%**, with 55 of 145 producible goods left with no producer anywhere.

Three facts explain the gap:

- The living economy produces at **1,684 stations owned by 168 corporations**. The library describes
  13 of them, covering 238 stations. For the other 155 it is not an authority at all, and reading
  its silence as refusal invents a claim it never made.
- Inside the 13, the flat rule still refused 70%, dominated by **tech II** — `Miner II`,
  `Damage Control II`, `Modulated Strip Miner II`. Tech II legitimately has no original; it comes
  from invention, which is why the library carries `inventionInputs` and `t2Outputs` as separate
  lists. Refusing it for having no BPO reads the data backwards.
- The `900_000_000 + typeID` invention turned out to affect **3 goods**, not a broad surface: Nanite
  Repair Paste, the Minmatar Shuttle and the Amarr Shuttle. 142 of 145 recipes already carried a
  real blueprint type ID.

### What the shipped rule costs

Measured against the live catalog: **2,186 of 42,949 pairs refused (5.09%), across 69 goods and 11
corporations, with zero goods left unbuildable anywhere.** Boundary refusals cost nothing today —
none of the 119 boundary types is a good the economy currently produces.

The largest single refusal is the honest one: 133 stations were building Ravens without holding the
Raven original.

Refusals are counted rather than logged. The planner reaches this decision on the order of forty
thousand times per full scan, so a line per refusal would be a log nobody could read;
`livingEconomyIndustry.getBlueprintAuthorityMetrics()` carries the counts.

## Putting the originals to work

Behind `livingEconomyBlueprintOriginalsInUse`, `livingEconomyBlueprintHoldings` is the bridge that
makes the corporations' originals the thing the economy works from rather than an inventory nothing
consumes.

The living economy already had a full blueprint pipeline — research an original up, copy it, and
manufacture from the copies. What it lacked was an original: `ensureBlueprintOriginal` invented a
station-local one out of nothing every time it needed one. The change is that it now **adopts the
corporation's real blueprint item** when the corporation genuinely holds that design, and only
invents one when it does not.

An adopted original:

- reads its efficiency from the real blueprint state, so research finished by the industry service
  or by a player with corporation roles shows up without the economy being told;
- is **marked installed** while a research or copy job runs, so the client's own blueprint window
  shows an NPC corporation's blueprint in a job;
- has finished research **written back to the item**, so a corporation's library visibly improves
  over the life of the world;
- is **corporation-wide, not station-local**. All the stations a corporation produces at reach one
  handle on one item, which is what makes the lock guard anything: two of them cannot cut a copy
  from the same blueprint at once.

### Why manufacturing is not what binds

The item this came from asked for a manufacturing job installed through
`industryRuntimeState.installManufacturingJob`. That path is not available to the living economy:
it needs a logged-in character, a corporation wallet, corporation roles and the whole bill of
materials as real hangar items in the facility. The economy has none of those — its materials are
stock-ledger rows and its pilots are workforce records, not characters with sessions.

Binding manufacturing to the original would also have been the wrong rule for the same reason the
94% rule was. A corporation holds **one** original of a design and produces it at up to **33**
stations; measured against the live catalog, binding the factory floor to it removes **2,349 of
43,794 concurrent production lines**, and the three Blood Raider hulls drop from five simultaneous
producers to one.

EVE's own answer is the one the economy already implemented: the original is copied, and factories
run the copies. So the original is what the copies come from, the scarcity lands on the science lane
where it belongs, and no production line is lost.

### The lock token

Blueprint state holds a numeric `jobID`; the economy's job IDs are `LEI-00000123` strings. The lock
token is derived from the job number in a band based at **960,000,000,000,000** — below the real
allocator's floor of 970,000,000,000,000, which it cannot reach without ten trillion player jobs. A
token cannot be mistaken for a real industry job, and `getJobByID` finding nothing behind it is why
the blueprint still reports the headquarters hangar it never left rather than a facility it was
never moved to.

`release` only ever clears the economy's own tokens. A player who installed a real industry job
against a corporation blueprint holds a real job ID, and freeing that would hand back a blueprint
the industry service still believes is busy.

**Nothing releases a lock across a restart.** The economy's job is gone and the blueprint is still
marked installed, so `reconcileLocks` runs at boot against the jobs the restored economy still
believes are live and frees the rest.

## The gates are off by default

`livingEconomyBlueprintGenesisEnabled`, `livingEconomyBlueprintOwnershipEnforced` and
`livingEconomyBlueprintOriginalsInUse` all default to false. Genesis writes 1,445 items into a played
world, enforcement changes what the economy produces, and putting the originals to work changes what
its blueprints are — none should happen to an existing server because it pulled a merge.
