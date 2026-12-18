# LU Corp blueprints: copies, research limits and bulk restocks

How an LU Corp's industrialists use the corp's blueprints, and how stock goals for items made many
per run are built. The shared rules are in
`server/src/_secondary/playerCorporations/jobs/blueprintCopies.js`.

## What was wrong

- Builds took the corp's original (BPO), so research and builds fought over it, and research ran
  whenever an original was free, however long the next level took (a high ME level can be days).
- Copies were made only once two batches waited, one small copy per batch, also for ammo.
- Ammo, fuel blocks and spare kit charges were built as soon as one round was short: many tiny jobs.
- A batch could exceed EveJS's 30-day job limit and be refused at install.

## What it does now

- **Builds from copies.** A type a member can copy (an industrialist with the copying skills, a
  station that offers copying where the original sits; with industry hubs a research hub that also
  builds) has its board builds made only from copies, never the original (sale builds still use
  originals, see Still open). Batches are sized by the copies: one per
  free copy, then from copies in a job ("waiting for a copy in use"), the rest "waiting for a copy".
  The board lists one copy job per type (`copies/<blueprintTypeID>`) when the copies the corp has
  (free, in a job or on the way) do not cover the waiting batches plus one spare, at most five
  copies. A type nobody can copy builds from its original as before.
- **Runs per copy.** An item made one per run (hulls, modules) gets small copies holding the
  largest batch; a bulk item (more than one unit per run) gets the blueprint's max runs per copy,
  cut at install so the copy job takes at most 24 hours for the member who installs it.
- **Copies before research.** The worker copies an original until its copies cover the waiting
  batches and a spare, then researches ME to 10 and TE to 20, one level a job, never a level whose
  job would take that member over 24 hours (EveJS's quote; without one, the blueprint's base time
  and EveJS's level multipliers, labelled "an estimate"). The stop shows on the Production page's
  "Could not start" card, e.g. "ME 6, next level 31h: research stopped".
- **Invention first.** Invention takes copies only, never the original. The copy runs invention
  still needs are held on specific copies at research hubs; a build takes a held copy only when other
  copies can hold those runs instead.
- **The planner** bills a type built from copies at the lowest ME/TE of the original the board copies
  (the best ME original) and the copies on hand, so no batch needs more than the plan gathered.
- **Bulk stock.** Ammo, fuel blocks and spare kit charges of an item made many per run are built only
  once under half their target, then refilled to the full target, at least 10 runs, in batches of at
  least 10. The refill is latched per corp, goal and type at `/restocking/<corpID>` in the
  `playerCorpPlanning` table, so the output of its own running jobs does not stop it at half. A latch
  is dropped only when its line was planned and is full, or a successful read no longer lists the
  line. The Stock tab shows ammo, fuel blocks and spare charges, a waiting line as "Restock below N".
- **Job limits.** No manufacturing batch is longer than EveJS's 30-day limit at the recipe's base time
  times the server's job time factor (`industryJobSpeed` through `modApi`).
- **Work trips.** A trip to install a batch carries the batch's station; a batch the board moved to
  another station while the member flew is not claimed (`JOB_MOVED`), and the trip ends.

Each corp's copyable types, holds and latches come from that corp's own hangar and members, read
on its own pass; one corp never changes another's.

## Files and tests

`jobs/blueprintCopies.js` (rules), `jobs/jobBoard.js` (copy mode, holds, copy jobs, 30-day cap),
`jobs/industryWorker.js` (`scienceFor`, `jobSeconds`, install-time copy fit, work-trip check),
`jobs/reservations.js` (`copyFor`), `planner/planner.js` (copy billing, `restockBelow`/`minRuns`),
`planner/planningRuntime.js` (`copyableTypes`, `bulkStock`, the latch, `movedFrom`), `wiring.js`,
`runtimeAccess.js`, and the Stock tab in `luCommand/client/corpWindow.py`.

Tests: `server/tests/playerCorpBlueprintCopies.test.js`, and the industry blueprints blocks in
`playerCorpJobs`, `playerCorpIndustryWorker`, `playerCorpPlanner`, `playerCorpPlanningRuntime`,
`playerCorpIndustryPlanning`, `playerCorpWorkTrips` and `playerCorpMultiPlayerCorp` (two corps,
and a member joining the other corp).

## Still open

- Sale builds (an industrialist building from a BPO the board does not use) still build from the
  original; they do not make or use copies.
