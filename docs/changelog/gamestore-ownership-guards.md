# The gameStore guards that cited a test nobody had written, 2026-08-28

`PENDING`, `6d5134f`. `server/src/gameStore/tableRepository.js` and `tableOwnership.js` both cited
coverage that did not exist, so roughly 33 owner modules routed their writes through a policy
nothing checked.

## What was actually guarding it

Nothing. Both files were shaped to be tested — an injectable store and exported classification
tables — and neither had been.

**21 new fast-lane cases**, no database opened by either: the write policy against an injected fake
store, and a completeness / no-stale guard over the ownership map.

## The map was right, except where it had never heard of a table

115 SQLite tables against 115 runtime classifications — exact. The exception was three family-estate
tables the map had never heard of: `familyEstateClaimState`, `familyEstateProjectState` and
`familyEstatePrologueState`.

They were runtime state persisted as per-table JSON and classified under no owner, which made them
the only counterexample to the ownership map's invariant that *a table is runtime iff it is
SQLite-backed*. They are SQLite-backed and owned by `service:estate` now, with 17 existing rows
migrated and verified identical.

The guard's one deliberate exemption is **gone** rather than grandfathered — which is the point:
an exemption that survives is a guard that stops meaning anything.

## What is still open

A plain `node script.js` that touches gameStore used to write the played world with no guard at
all; that is closed separately, in
[RUNNING.md § Writing a one-off script](../RUNNING.md#writing-a-one-off-script-toolswith-scratch-storejs).
