# LU performance and development checks

Use this guide for repeated lookups, cache lifetimes, memory investigations and
adoption of type checks or dependencies. Apply the relevant sections to the task.

## Select work by the defect

For a performance fix, identify the repeated caller or retaining owner using a
representative profile, retained-object comparison or deterministic reproduction.
Record the workload and the expensive work before choosing a library or redesign.
While the cause is unknown, keep the next step diagnostic; a package
demonstration does not complete the performance fix.

Choose a pilot that exercises the reported defect. A static-data cache can prove
eviction mechanics, but cannot establish that live-world memory growth is fixed.
The [route-geometry pilot](LU-CACHE-PILOT.md) demonstrated checked JavaScript, bounded retention and
mutation/work-count tests. Its previous cache already avoided repeated reads;
that pilot did not demonstrate a speedup or resolve the reported memory leak.

Consult [fleet-scale findings](FLEET-SCALE.md) for profiling context and
[the seam pilot](SEAM-PILOT.md) before proposing an extension-framework migration.

## Repeated lookups

A helper that returns one answer can still scan or allocate for the entire world
on every call. When changing ticks, economy pulses, per-entity loops or polled
reads:

1. Trace the repeated caller through its helpers. Count whole-table reads,
   visited rows, deep clones, normalization, sorting and rebuilt `Set`/`Map`
   indexes, multiplied by calls per pulse or tick, at realistic world sizes
   including unrelated rows. An indexed helper still repeats whole-world work if
   its caller builds a fresh index for each question.
2. Match the work to the request: a targeted lookup for one answer, an index
   shared by the operation when a bulk operation needs many. For a longer-lived
   index, account for mutation and rebuild costs as well as reads.
3. Give reused data an explicit lifetime ([below](#cache-ownership-and-mutation)).
4. Add a deterministic regression at the repeated caller that counts the
   expensive work (rows materialized, table reads, index builds) against a large
   unrelated fixture, fails on the original code and passes after the fix while
   preserving answers. Measure runtime separately: work-count assertions establish
   the work avoided, not a tick-latency improvement, and wall-clock thresholds make
   fragile unit tests.

The single-station case in
[territoryIndustryPerformance.test.js](../server/tests/territoryIndustryPerformance.test.js)
is the model: 11,000 unrelated permissions and repeated station and transport
checks, detecting unrelated authorization reasons materialized on every lookup,
and checking revocation and replacement. The bulk-listing case separately checks
that one listing shares its work. [FLEET-SCALE.md](FLEET-SCALE.md) records the
measured cases.

## Cache ownership and mutation

Before adding or extending a cache, state its owner, retained data, lifetime,
capacity rule and invalidation paths. Retain disposable derived data. Authoritative
world records, live orders and pending writes keep their existing ownership.
Select capacity using expected cardinality and value size; account for empty
results and oversized values. TTL alone is not evidence of bounded retention.

Exercise insertion, in-place mutation, replacement, deletion and reset through the
real mutation path. Where permissions or ownership affect the answer, test
revocation and transfer. Distinguish an empty answer from a miss. Verify eviction
and teardown release retained entries and rebuilding preserves the answer.

Tests that manually invalidate a cache prove only that explicit API. Automatic
freshness claims require tests showing that the production writer triggers it.
For operation-scoped snapshots, define the boundary where they expire, including
cooperative yields or awaits. Test any downstream cache that also retains the
derived answer; clearing an inner cache does not refresh its callers' snapshots.

Use generated mutation sequences when order combinations are difficult to cover
with examples. Compare against a simple uncached reference model and retain the
failure seed/path for replay. Keep work-count regressions alongside correctness
tests; either can pass while the other fails.

## Memory evidence

Compare RSS, JavaScript heap and external-memory trends under the workload that
exposed growth. Identify retained objects and their owners before attributing
growth to a particular cache. Temporary allocation and retained growth need
different evidence. Capture disruptive diagnostics on a disposable reproduction.

After a fix, repeat the workload for a duration that previously exposed growth.
Report bounded retention, reduced allocations and a resolved leak as separate
claims, supported by their respective measurements. A short replay or a green
unit suite leaves an overnight leak unverified.

## Gradual type checking and dependencies

When changing a LU-owned service with a useful data or dependency contract,
prefer checking its existing JavaScript with JSDoc and TypeScript's `noEmit`.
Keep CommonJS and the runtime launch path. Bound the checked scope at explicit
service interfaces; inspect imported dependencies so the check does not silently
expand into an EveJS-wide conversion. Run the check in CI and demonstrate that
a representative incorrect call is rejected. Type checks do not prove cache
freshness, cleanup or algorithmic complexity.

Add a dependency for a concrete capability the selected service needs, such as
bounded eviction or generated mutation testing. Inspect the current manifests,
scripts and CI before choosing versions or commands; a pilot on another branch
does not establish that the tooling is installed here. Keep checking/test tools
in development dependencies and verify runtime packages with LU's supported Node
and CommonJS setup. Expand adoption when it catches a real defect or removes
repeated implementation work, accounting for runtime and upstream porting costs.

Report the changed behavior, regression evidence, measured runtime effect and
remaining unverified claims. Use [AGENTS.md § Verify](../AGENTS.md#verify)
for test lanes and delivery; this guide adds no separate approval step.

## Pilot decision log

`server/src/_secondary/livingPilotLog` writes one info line per Living Universe pilot state change, so a test or Gridcheck report can grep why a pilot did what it did:

```
[LivingPilot] flight=<id> ship=<entityID|0> system=<id> state=<from>-><to> reason=<text>
[LivingPilot] flight=<id> suppressed=<K>
```

A call writes only with `observed: true` (a player is in that system) or `involved: true` (equivalently `scope: "observed" | "involved" | "help"`; help call, hunt, chase, locked or shot by a player); everything else is dropped unbuilt unless `LU_PILOT_LOG_ALL=1` (default off; about 45 MB/h at 5,000 pilots otherwise). Identical consecutive states (same `to`) per flight and ship are dropped; at most 10,000 flights are remembered and `forgetFlight(flightID)` releases one on retirement. A flight writes at most 6 lines a minute; the rest are counted and reported once as `suppressed=K` when the minute rolls over or `flushSuppressed()` runs. Spaces in values become `_`. Grep one pilot with `grep "\[LivingPilot\] flight=living_flight_7 "`. An optional `extra: { key: value }` adds ` key=value` after reason (at most 4 keys, keys `[a-z0-9_]`, values cut to 24 characters). Behaviour code calls `logPilotState({ flightID, entityID, systemID, from, to, reason })`.

### Escort stay lines (`[LivingEscortStay]`)

b22 D3 (#364 part 2) adds one more INFO line family for item 14 (an escort staying and fighting for its miner), written by `livingEscortObserve.js`: one line per CHANGE per hull and kind, never per think, logging only (no state is read back):

```
[LivingEscortStay] ship=<id> flight=<id> kind=order       type=attack|follow|resume target=<id> success=0|1 detail=<issued|held-stay|held-return|return|<errorMsg>>
[LivingEscortStay] ship=<id> flight=<id> kind=branch      branch=attack|follow targets=<ids> near=<n> contacts=<n>
[LivingEscortStay] ship=<id> flight=<id> kind=stay-start  target=<id> command=<orderID> result=begun|refused untilMs=<ms|0>
[LivingEscortStay] ship=<id> flight=<id> kind=stay-end    reason=<no-client|target-gone|target-changed|target-warping|own-warp|bubble|range-250km|not-local|combat-escape|flight-escape|c1-leaving|client-projection-changed|opening-cancelled|offense-ended|deadline-or-ended|client-back> target=<id>
```

`released` lines already exist as `[LivingPilot] ... state=fight->released reason=<why>` (`releaseCombat` / `releaseCallWing`). The C4 `engage->tackle|logi|primary` lines (`fightRoles.announce`) are written only for a hull that is really fighting (its C1 verdict is FIGHT, it flies an order or a call, or it is a pirate gang hull; a non-pirate unordered fighter that fights without a C1 FIGHT verdict writes no `engage->` line): a hull's one-line-per-change budget is no longer spent on a pre-fight focus (#398).

Late hunt orders (#400 / M10) remove the flight’s already joined hulls from C4 immediately, including named camp roles and tackler slots (`livingPirateHunts` order-set site → `fightRoles.leave`). Remaining group members recompute roles on their next query. Hits and camp landings cannot rejoin a hull while `pirateHuntOrders.live` supplies its hunt order; returning or cleared orders allow normal joining. Cleanup uses the order-set site’s existing live-hull loop and indexed C4 membership only when a flight transitions from no live order (absent or returning) to a live one; repeated live-order updates do not repeat cleanup.

### Worker MODE flip lines (`[LivingMinerFlip]`)

For LU miner, hauler and salvage hulls, more than two applied MODE changes within
20 seconds writes one INFO line, at most once per hull per ten minutes:

```
[LivingMinerFlip] ship=42 flight=wing42 phase=mission_waiting journey=waiting lease=none c1=none modes=GOTO@1000,STOP@2000,FOLLOW@3000 senders=mining-approach,returnHome,combat.followBall
```

The last four transitions are kept in memory in a WeakMap keyed by the physical
hull. Times are scene simulation milliseconds; samples without finite scene time
are skipped rather than using wall time. `lease` is `travel`, `escape` or `none`, and `c1` is
`fight`, `leave` or `none`. The line uses the flight's current phase and journey
stage. Queued commands carry their sender to the applied mode write; mining
approach/arrival, combat movement, returnHome and journey/escape warp sources are
named when available. Engine stops use `evolve.stop`; untagged commands use their
command name. Internal STOP resets inside GOTO/WARP do not count as transitions.
No field is saved and the detector does not alter movement. A normal approach
then stop produces no line. The post-fight miner churn remains unconfirmed;
keep its next live sample with these lines to identify the competing senders.
Implementation: `_secondary/livingWorkerMovement/modeFlips.js`.

## World time and the Living Universe clock

Off-grid Living Universe code reads world time from one clock,
`space/npc/ambientTraffic/livingSimClock.js`: real time plus an offset. A test
world marked as an e2e world can move that offset (`livingSimClock.advance(ms)`,
or a warp from `livingSimWarp.js`), and every timer moves together. A played
world has offset 0, writes no clock row, and refuses every advance.

Pick the clock by what the read means:

- **World time -> `simNow()`.** Off-grid deadlines and schedules (flight
  transitions, dwell, holds and backoffs, mission legs, job and industry clocks,
  hunts, cooldowns and stamps stored in world state), and the default for "the
  caller gave no time".
- **Durations and budgets -> `performance.now()` / `Date.now()`.** A pass, a
  slice, a profiler read, a per-tick budget, a real-time wait, a log rate limit or
  dedupe window. A warp must not make a 4 ms slice look like four minutes.
- **On-grid scene behaviour -> the scene's own time.** Gate jump cloak, align and
  warp timing, module cycles, the weapons timer: it must match what the player
  sees, so it never moves to `simNow()`.

`simNow()` is O(1): one store read the first time, none after, no allocation. The
clock row is written only when the offset changes, never per pass. The guard test
`livingSimClockSweep.test.js` lists every remaining real-time read in
`space/npc/ambientTraffic/` and the estate project files with its reason; a new
`Date.now()` there fails it until you move it to `simNow()` or list it.
