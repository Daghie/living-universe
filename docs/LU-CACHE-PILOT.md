# Checked JavaScript and bounded route geometry

LU's route-geometry service is the first checked-JavaScript pilot. It still runs
as CommonJS JavaScript, with no compilation or generated runtime files. The old
route-planner import delegates to a factory in
[`routeGeometry.js`](../server/src/_secondary/routeGeometry/routeGeometry.js).
No stock EveJS file was changed for this integration.

## Contract and lifetime

The factory receives two targeted world-data readers and the AU conversion.
TypeScript checks these JSDoc contracts in strict mode. Its configuration includes
only this service and compile-only contract tests, so adopting it does not require
annotating the rest of EveJS. CI runs the check before the fast lane.

`lru-cache` holds copied gate positions for at most 1,024 systems and 8,192
position units. An empty system costs one unit. A system larger than the position
budget can answer a query but is not retained. These are retention limits, not
measurements of V8 heap bytes or peak temporary allocation. The least recently
used indexes are evicted and rebuilt on demand. No TTL timer or event subscription
is needed.

The production `worldData` source loads static gate tables for the process
lifetime. Its per-system reader copies only that system's gate array. The cache
does not read all systems on a miss, and a hit avoids that copy and index build.
An injected mutable source must call `invalidateSystem(id)` after an insert,
in-place edit, deletion or replacement, before the next query. `clearCache()`
releases all retained indexes on a source reset or teardown. Station positions
are read on every route query and are not cached here.

This is not a live-world mutation cache or an authorization cache. It does not
observe arbitrary edits automatically. Route specs already holding computed leg
distances belong to the route planner; invalidating this service does not rewrite
those specs. A future live gate editor must invalidate both owners.

## Checks

```bash
npm --prefix server run typecheck:route-geometry
node --test server/tests/routeGeometryCache.test.js
npm --prefix server test
npm --prefix server run test:world
```

The type check also proves that wrong unit types, missing readers and non-iterable
gate results are rejected. `fast-check` generates 200 mutation sequences with a
fixed replay seed. Results are compared with an uncached reference model through
insertion, in-place editing, deletion, replacement, source resets and eviction.
The focused tests also cover empty-result caching, both retention limits,
instance isolation and incomplete-route fallbacks.

A deterministic work-count test adds 11,000 unrelated systems and runs 1,000
queries on a three-system route. It expects three gate-source reads and four
rows visited in total. Invalidating one system costs one additional source read
and two visited rows. This protects the existing reuse behavior; the previous
unbounded Map already avoided repeated reads. It is not a speedup claim.

During the pilot, temporary mutations disabling reuse, invalidation, the system
limit or the position limit each made the focused tests fail. The source was
restored afterward. Existing real-world route tests exercise the compatibility
adapter and preserve the route geometry and fallback behavior.

Validation on Node 24.19.0 passed the type check, all seven focused tests, 2,133
fast-lane tests and 2,268 world-lane tests. The fast lane skipped 136 cases; the
world lane skipped one SDE-path discovery check because this worktree has linked
game data but no local SDE directory. Targeted isolated `verifyLivingEconomy.js`
passed using a fresh generated world. That filtered run left 56 other verifiers
unexecuted and reported result 2 for incomplete suite coverage, as designed.
The dependency audit still reports five existing advisories in protobufjs and
its UTF-8 helper, body-parser, qs and yaml; unrelated upgrades are outside this pilot.

## Scope

The production dependency is `lru-cache`. TypeScript, Node type declarations and
`fast-check` are development dependencies. Installer overlays continue to derive
from source when the branch is promoted; generated patches were not edited.

The limits can cause rebuilds when a workload touches more systems than fit in
the cache. Live tick latency, overnight memory growth and the best cache capacity
have not been measured by this pilot. It supplies a bounded owner and repeatable
correctness/work checks, not evidence that LU's reported memory leak is resolved.
