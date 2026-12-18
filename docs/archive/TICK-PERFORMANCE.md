# Map and economy CPU costs

Map polling and background economy work share the server's event loop with
flight simulation. This batch removes repeated work in four paths without
changing the simulation tick interval or population limits.

Corporation reads bootstrap once and normalize only the requested live row.
Mining mission renewals, claims and closures persist once at the end of each
synchronous demand-pump pass. Territory station listings reuse their plan and
hosting index within that call. Advanced production recipes stop searching
the catalog once they have the material they need.

## Controlled measurements

Measured on 2026-09-16 with Node 24, against baseline `f023500`. Each workload
ran in five fresh processes per version, alternating baseline and changed code.
The values below are medians. Initialization is outside the timed region;
mining persistence uses a warmed, disposable SQLite store and the real
split-state writer. Corporation reads use a repository fixture after bootstrap,
so their timing measures lookup work rather than disk access.

| Workload | Before | After | Work removed |
| --- | ---: | ---: | --- |
| 200 corporation reads with 1,000 additional records | 325.89 ms | 1.08 ms | 200 whole-table enumerations become zero |
| Renew 100 active mining demands | 18.78 ms | 1.01 ms | 100 persistence calls become one |
| List 200 hosted mining stations | 23.33 ms | 2.63 ms | 1,801 plan reads become one; 200 hosting scans become one |
| Build 1,000 default advanced-material recipes | 2.90 ms | 1.70 ms | 36,000 catalog lookups become 2,000 |

Before/after ranges across those five runs were 306.65-342.78 / 1.05-1.17 ms
for corporations, 18.23-20.78 / 0.95-1.62 ms for mining, 19.52-30.18 /
2.21-3.48 ms for territories, and 2.74-3.79 / 1.64-1.79 ms for recipes.
These are observed ranges, not confidence intervals.

The original live CPU sample attributed about 31% to monitor requests and
25% to mining-mission processing. Those shares are priorities, not expected
speedups. The measurements here cover specific workloads, not complete
monitor requests, industry pulses or live simulation ticks. A controlled
live comparison with map polling present and absent remains outstanding.

## Regression checks

Run from the worktree root:

```text
node --test server/tests/mapDemandPerformance.test.js server/tests/territoryIndustryPerformance.test.js
npm --prefix server test
npm --prefix server run test:world
```

The focused tests print timings, but assert work counts and results rather
than machine-dependent timing limits. Loading the five changed source modules
from the baseline while keeping these tests gives the four expected failures:
table enumerations, persistence calls, plan reads and catalog lookups.

The checks also cover live corporation changes and detached return values,
renewal expiry, mission acceptance counts, closure and error fields, retry after
a failed persistence write, and saving earlier claims when a later request
throws. Territory checks replace bases and revoke hosting between calls.
Recipe checks retain stock-dependent alternatives and default fallback order.

Validation on this checkout: the fast lane passed 2,807 tests and skipped 231
world-only cases. The world lane passed 3,034 and failed four, with no skips.
All four failures reproduce with the five changed production modules loaded
from the baseline: three population assertions report 947 pilots against 963
expected, and one rebuild changes pilot identities. Those three tests stop
before their later territory checks. This batch does not make the full world
lane green.

## State and persistence boundaries

There is no process-wide corporation-record or permission-result cache.
Corporation reads still read current storage. Territory indexes exist only
during a synchronous operation; each later call reads the current plan,
including configured-state replacements.

The demand batch is not a new database transaction. It preserves the existing
persistence mechanism and failure reporting. Completed updates are persisted
from a `finally` block if a later request throws. Failed writes retain dirty
state for retry. Mission creation retains its separate durable store and the
existing restart reconciliation behavior.

Recipe selection keeps reading current stock. The default recipe needs only
the first existing catalog entry in each family; a stock-aware recipe still
tries alternatives in their original order.
