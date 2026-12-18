# The bounty payload the 3396210 client actually parses

`cb8793d`, 2026-08-21. `server/src/services/bounty/bountyProxyService.js`.

## What was wrong

Bounties and kill rights were never cached on the client, and every ball added to the grid threw a
client-side error.

Living Universe wrapped the two bounty reads in `buildDict` where stock wraps them in `buildList`.
`bountySvc.FetchBountiesAndKillRightsFromServer` runs `[bounty for targetID, bounty in bounties]`
over the result. Iterating a Python dict yields its integer keys, so the comprehension unpacks an
int and the client raises `'int' object is not iterable`.

This is the mod's own defect, not a merge artefact from the 0.12.6 port. The ported file's diff
against stock 0.12.6 is character-identical to the mod's diff against its own 0.12.3.1 baseline.

The reason no test caught it: the mod's `verifyLivingUniversePilots.js` asserted the dict shape.
The suite was testing the shape the mod intended rather than the one the client parses.

## What it does now

`bountyProxyService.js` is back to stock 0.12.6 bytes. That drops it out of the port's modified
set, so it costs nothing at the next EveJS release. The verifier's assertion moved to the list
shape.

`verify-merged.js` carries the file as a known no-op and `verify-added.js` records the moved
assertion as an intended deviation, so neither reports the revert as drift.
