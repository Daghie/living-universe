# The living economy

The NPC economy: how it is stored, what it costs to run, and the production chain that
now closes from ore to minerals to a finished hull.

## Closing the economy loop, 2026-08-29

Three changes that finish one thing: the corporation-drives-demand loop had one unclosed
direction and one link that did not exist at all.

The loop this was measured against was audited link by link. Nine of its eleven links were already real.
These are the other two, plus the yield calculation that only became worth doing once ore was
actually being reprocessed at volume.

The loop closes like this now: a ship dies → the corporation files a replacement demand → the
manufacturer plans it → the plan is short of minerals → ore already on the dock is reprocessed →
what that cannot cover sends miners for the rock → the ore comes home → it is reprocessed → the
hauler carries the minerals to the line → the line runs on the pilot's own skills → the ship is
delivered.

### Ore stopped being a dead-end stock

**What did not exist.** Nothing in the economy consumed a unit of ore. Every manufacturing recipe
takes minerals — SDE blueprint materials, or the `FOUNDATION_MINERAL_VALUE_SHARES` basket for the
bridge recipes. Minerals carry a `productionBatch` in the catalog but no blueprint produces one, so
`getRecipe` returns nothing and no industry job ever makes a mineral. The only ore→mineral
conversion in the tree fired on exactly one path: a living-universe miner flight docking at a
refinery. A custody delivery took the `creditRawOre` branch beside it, deliberately, because
procurement was out there bidding for raw ore.

So a corporation could hold two million units of Veldspar and be blocked on Tritanium at the same
time, and no pulse stage would notice.

**What it does now.** A new `oreReprocessing` stage runs after the coverage audit and before
industry, so minerals it makes are usable by a line in the same pulse. It is demand-driven rather
than periodic: it converts when a mineral is short and an ore that yields it is not, in whole
portions, and only enough to cover the shortfall. Ore nobody needs stays ore — which is what keeps
procurement's ore bidding honest instead of turning it into a mineral factory.

The shortfall it reads is the *regional* one: `demandCoverage` sizes every production input against
the whole region, and an input the region cannot cover is exactly the one that stamps a requirement
`PRODUCTION_INPUT_STOCK_EXHAUSTED`. Inputs the region can already route are the hauler's job and are
left alone.

Ore choice is cheapest-first, measured as ISK of ore burned per unit of the short mineral delivered,
so a corporation short of Tritanium feeds Veldspar into the hopper rather than Kernite. Every
mineral a conversion yields counts against its own shortfall, not just the one that justified it:
reprocessing Scordite for Pyerite lands Tritanium too, and pretending otherwise plans the Tritanium
twice.

#### Where a corporation reprocesses, and why it is not freighted first

**At whichever station already holds the ore, at that station's own yield.** The item that filed
this asked for the decision to be made in writing rather than in the code, and the alternative —
freight the ore to a designated refinery first — buys nothing the tree does not already have.
`demandCoverage` sizes inputs regionally and the freight lane already hauls them to the producer as
`production_input` cargo, so minerals made where the ore sits are picked up by the leg that already
exists. Freighting the ore first would put another leg in front of that one and change nothing
about who ends up carrying what to the line.

#### The debit and the credit cannot disagree

A conversion is a debit and a credit against the market daemon, and that is the failure mode worth
designing around. A run is a persisted record that freezes its content — station, ore, portions,
yield, outputs — at planning, so every adjustment token it mints is stable and a retry replays
rather than duplicates.

The ore is debited first and the minerals credited after, never in one batch. A crash between them
owes minerals against ore already consumed, which the next pulse pays; the reverse order would hand
out free minerals. The two legs also answer a token clash differently, and this is the part worth
reading before touching it:

- **A clash on the credit salts and retries**, bounded at three attempts, exactly as a mining
  deposit does. The worst case is crediting the same minerals twice.
- **A clash on the debit is quarantined immediately and never salted.** The worst case there is
  destroying the ore twice, which is not a trade worth making — and a quarantined run has done
  nothing, so the next pulse simply plans a fresh one under a new ID.

A run that is quarantined *after* its debit has burned ore and forfeited minerals. That is a real
loss and it is visible as `oreReprocessingRunsQuarantined` rather than silent.

### An NPC refinery's yield is a calculation, not a config percent

**What was wrong.** `getNpcRefineryEfficiency()` returned
`livingEconomyNpcRefineryEfficiencyPercent`, default 72, clamped and raised a little under
mobilization. Every NPC refine in the world used it. It did not know which station it was standing
in, who was doing the refining, or what was in the hopper — while `services/reprocessing/` carried
the real thing and the character path already computed a proper yield through it.

**What it does now.** The yield resolves from the station's own base reprocessing figure — read
from the same `stationRecord.reprocessingEfficiency` field the character path reads, falling back to
the same 0.5, so the two never disagree about the same dock — lifted by the best refiner on that
station's payroll. `livingEconomyIndustrialWorkforce` now mints Reprocessing and Reprocessing
Efficiency levels alongside the Industry, Science, Metallurgy and Mass Production lines it already
carried; it had no refining skill at all before.

The ore-specific processing skills are deliberately not modelled. The workforce does not train them
and inventing levels for them would be a second fiction on top of the one being removed.

**The frozen-efficiency contract survives, and it is load-bearing.** A deposit records the
efficiency it settled at, because the refine tokens are quantity-bearing and a replay at a different
rate collides at the daemon. Nothing re-derives a yield at settlement, a legacy deposit with no
field still replays at 0.5, and a reprocessing run freezes its outputs the same way.

**The setting stays, with a new meaning.** `livingEconomyNpcRefineryEfficiencyPercent` is now a
global multiplier on the calculated yield rather than the yield itself: default **100** instead of
72, range 30–200. An operator turning NPC refining up or down is worth keeping.

#### What that costs in mineral inflow

A typical station now refines at `0.5 × (1 + 0.03×Reprocessing) × (1 + 0.02×ReprocessingEfficiency)`.
A fully-skilled refiner is 0.5 × 1.15 × 1.10 = **0.6325**, against the flat **0.72** every refinery
in the universe used before — about a **12% reduction in mineral inflow** from mining, before
mobilization. That is the price of the number being real, and an operator who wants the old volume
sets the multiplier to 114. The 0.9 ceiling and the mobilization surge toward it are unchanged.

### A blocked line asks for the ore

**What did not exist.** The manufacturer's material request already worked and already reached the
freight lane. What it never reached was a miner: the chain stopped at minerals. A plan short of
Tritanium looked for Tritanium somewhere else, gave up, and recorded that it had given up. Nothing
read the stamp, and no step mapped Tritanium back to Veldspar.

**What it does now.** A `miningDemand` stage runs immediately after reprocessing. A requirement that
has been `blocked_inputs` for longer than `livingEconomyMiningDemandBlockedMinutes` resolves the ores
whose reprocessing output includes the missing mineral, sizes them at the corporation's own refining
yield, picks the cheapest that would cover the shortfall, and files a mining demand for it.

**The threshold is a policy, and it is stated rather than tuned.** Mining answers in tens of
minutes; the market and the freight lane answer in seconds. A shortfall the market can still rescue
does not belong on a miner, so a requirement waits out the window before it reaches this stage.
Default 10 minutes; 0 sends miners the moment a line blocks.

**This is the sharp half.** The ordinary one — a corporation whose ore shelves have simply stayed
thin — is [the stock demand](mining.md#something-in-the-world-raises-a-demand),
added later the same day. The two share one row space and this half has first claim on it.

**It does not decide where.** `miningResourceIntelligence` is the mission authority's own locator,
already answering "which systems carry Veldspar" off CCP's 24,071-row table and striking off the
ones whose belts turn out empty. A demand names the ore and the reason; the authority names the
system.

**Minerals a reprocessing run has already promised send nobody mining.** Reprocessing runs first for
exactly this reason — ore on the dock beats any miner — and a shortfall it covers is one nobody is
sent out for.

#### Why the economy does not call the mission layer

The mission layer is off by default and lives on the secondary seam, so core reaching into
`_secondary/` would be the wrong direction. The economy files a demand row and stops. The mission
service, when it is running, polls `listOpenMiningDemands()` on its own tick, requests a mission,
and claims the demand by writing the mission ID back through `resolveMiningDemand()`.

A demand nobody collects is recorded, deduplicated and aged out exactly the same; it simply never
acquires a mission ID. A demand a mission *is* carrying has its window renewed by every report,
because a mining trip can outlast the two-hour TTL and a demand expiring under a miner still flying
it would file a second mission for the same ore.

### Files, and what covers them

| Carries it | |
| --- | --- |
| `server/src/space/npc/ambientTraffic/livingEconomyReprocessing.js` | New. Shortfalls, run planning, the two-leg settlement, and `resolveRefineryEfficiency`. |
| `server/src/space/npc/ambientTraffic/livingEconomyMiningDemand.js` | New. Blocked-age gate, ore choice, demand lifecycle. |
| `livingEconomyRuntime.js` | The two pulse stages, the yield resolver replacing the constant, `listOpenMiningDemands` / `resolveMiningDemand`, pruning. |
| `livingEconomyDemandCoverage.js` | Stamps `blockedInputsSinceMs` — the age of *this* blockage, not of the demand package containing it. |
| `livingEconomyIndustrialWorkforce.js` | The two refining skills and `bestRefiningPilot`. |
| `livingEconomyState.js` | `reprocessingRuns`, `miningDemands`, `nextReprocessingRunNumber`, eight metrics. |
| `_secondary/miningMissions/server.js` | `pumpEconomyDemands` — the poll that turns a demand into a mission. |

Covered by `server/tests/livingEconomyOreReprocessing.test.js` (14 cases) and
`server/tests/livingEconomyMiningDemand.test.js` (10 cases), both in the fast lane. The suite is
934/934 with the world lane on; the verify suite is 54/57 with **no PORT failures** — the three
red are the documented ENV ones (market daemon, portrait store).

Both new collections ride in the meta storage row rather than taking a split collection each: a
reprocessing run settles within a pulse or two, and a mining demand is one row per corporation per
ore.

### The reprocessing require was lazy and eager at once (2026-08-29)

`livingEconomyRuntime.js` required `services/reprocessing` at the top of the file, and forty lines
in, `getReprocessing()` carried a comment explaining at length that the require is deliberately
deferred because reprocessing "reaches the whole space world through its type tables". Both could
not be true: the top-level require had already paid the cost the helper existed to avoid, and the
only two call sites shadowed the module-level binding with the helper's return value anyway.

The item filing this left the choice open — delete the require or delete the helper — and asked for
a measurement first, because a deferral buys nothing if something else in the require graph pulls
the module in regardless. Measured: importing `livingEconomyRuntime` loaded **477 modules in ~795 ms,
and 454 of those were `services/reprocessing` alone.** Nothing else reaches it. The deferral is
nearly the whole import cost of the economy runtime.

So the top-level require goes and the helper stays. After: **181 modules, ~529 ms**, and
`services/reprocessing` is absent from the require cache until a mining deposit is actually refined.
The comment now carries the measurement rather than a claim.

### The catalog's four goods arrays say what they are for (2026-08-29)

No code change. `livingEconomyCatalog.js` defines goods in four places — `GOODS` (the seeded basket,
no ore in it), `PROCUREMENT_GOODS` (the six ores, salvage, scrap), `PROCUREMENT_INPUT_GOODS` and
`TRADE_GOODS` (the union, and the array `getGood` indexes) — and nothing said so at any of them.

`catalog.GOODS.filter((good) => good.category === catalog.CATEGORY.ORE)` returns an empty array while
`catalog.getGood(1230)` returns Veldspar. Both look right and the first is the obvious thing to
write; it cost an hour on 2026-08-29, because the reprocessing stage written against `GOODS` found no
ore at any station, planned nothing and reported nothing wrong. An empty filter is not an error.

There is now a note above `GOODS` naming all four, saying which one `getGood` reads, and giving the
rule of thumb: iterating station stock wants `GOODS`, asking about a type ID wants `getGood`, naming
the ore set wants `livingEconomyReprocessing.listOreGoods`. Each of the other three points back to
it, as does `getGood`.

Checked at the same time, since the item asked: the eight sites in the tree that filter `GOODS` all
mean the seeded basket. Two of them are the telemetry loops, which therefore report station stock
value over the seeded goods only and do not count ore held on a dock — true before this change and
after it, and worth knowing before reading those numbers as a total.

### Open

- **Neither stage has been watched on a live world.** Every case here is a unit test against
  injected stock and injected reprocessing data. What a played server's actual ore-to-shortfall
  ratio does to the run cap (`livingEconomyOreReprocessingMaxRunsPerPulse`, default 8) is unmeasured.
- **The mineral inflow drop is arithmetic, not an observation.** 0.72 to ~0.63 is what the formula
  says; whether that starves anything visible on a played world has not been run.

## Living economy internals, 2026-08-23 to 2026-08-25

Four changes with no gameplay behaviour in them, and one that a community operator reported as a
symptom. `packaging/docs/ARCHITECTURE.md` is authoritative for what the modules do and what their
interfaces are; this page is what moved and what it cost.

### An idle server was writing 16 MiB/s to disk (`c8617c5`)

The living economy keeps its whole state — 8,000 freight jobs, 1,900 blueprints, 1,400 industry pilots —
in one JSON row of `npcRuntimeState`, and at the shipped 5,000-pilot population that row is **22 MB**.
Twenty call sites rewrote all of it whenever anything changed: a job created, a ship arriving, a mining
deposit landing. On a server with nobody connected that was seven full rewrites a minute, and through
SQLite's write-ahead log and the checkpoint back into the 437 MB game database it measured **16.0 MiB/s
of disk traffic at idle** — which is what a community operator reported against 0.3.1.

Ordinary events mark the state dirty and a batched write happens at most once per
`livingEconomyPersistIntervalMs` (new, default 60000; zero restores a write per pulse). Measured on the
same world: **16.0 → 3.5 MiB/s**, and the row goes from 7 rewrites a minute to 1.

Procurement settlement, estate deliveries and the catalog migration still write through immediately,
because each has money or an escrowed reservation riding on the write. The cost is that a hard kill loses
up to a minute of NPC economy bookkeeping rather than none — the exposure `livingUniverseRuntime`'s own
state has always carried.

`livingEconomy` is 17/17 with the change against a 17/17 control run, and the full suite is unchanged at
51/54 either way. Shipped in Living Universe 0.3.2; [RELEASING.md](../RELEASING.md) is how that release
was cut.

### The mod stopped rolling dice it cannot roll again

Procurement settlement stamped each in-flight attempt with `nowMs + Math.random()` — the one unseeded call
in Living Universe, and a colliding one: adding a full-precision fraction to a timestamp that size rounds
it into a few thousand slots, so two concurrent settles on one order could read as the same attempt and one
of them cleared the other's guard. It stamps with the fill sequence it already had, which is exact.

Alongside it, seeded randomness collapsed from **five algorithms over eight copies to one**
`livingDeterminism` module, and every adjustment token moved into
`livingEconomyStockAdjustmentIdentity` — the daemon's refusal message was being matched by four separate
regexes whose extractors read different fields, so the same refusal counted as an identity collision in one
file and as a plain failure in another.

**Salvage loot rolls, which industrial hirelings come out seasoned, and the pilot name pool now draw from
the shared algorithm, so content generated from here on differs from before.** Wrecks, hirelings and pilots
that already exist keep what they have. No token shape changed, so committed daemon receipts still replay.
16 fast-lane tests pin the hash against the implementation it replaced and every committed token shape byte
for byte.

**Freight is the replay exception**, and `packaging/docs/ARCHITECTURE.md` says so now — it claimed every
external effect replays safely, while `allocateJobID` mixes a random UUID into every `LEF-` job ID and all
six freight adjustment tokens are built from it. See the open item below.

### Requiring the economy cost 1.9 seconds and a whole space world

`livingEconomyRuntime` pulled in 454 modules, including a full 8,490-system space world, because three
stock tables were built at import off a catalog getter written to be lazy, and because refining and salvage
loot were required eagerly for two calls that only run when a deposit or a wreck actually turns up. It is
**37 ms and 40 modules** now, so the economy can be unit tested in the sub-second lane instead of only
through integration scripts that need a freshly generated database. The first read of a stock table pays the
world load it used to pay at import.

Alongside it, the three module-level callbacks the economy used to reach the universe — mark a flight dirty,
assign a freight route, the salvage recovery pair — became one **`worldPort`** object with do-nothing
defaults. Seven `typeof === "function"` guards went with them, and so did a real asymmetry: an economy reset
cleared route assignment and salvage but left dirty-flight marking installed, so for up to one tick after a
reset the economy could change a flight and not be able to route it. Adapters are merged rather than
replaced, so `forcePulse` with no options keeps whatever is installed.

### `livingUniverseRuntime` says what it does

Its interface was ten exports and a 60-key bag named `_testing`, so anything reading `module.exports` to
find out what the module offers saw a seventh of the truth, and two places in production imported through a
sibling's test hatch.

The surface is three named groups — **`plan`** for the world-free half, **`machines`** for what a flight does
on a tick, **`persistence`** for dirty tracking — and `_testing` holds the two reach-ins that genuinely only
a test wants. Convoy geometry moved to `ambientTrafficGeometry`, `deterministicUnit` became a real export,
and the 13 verify scripts call the groups by name. No behaviour changed; nothing an operator runs moves.

### Open: one unseeded call survives

`allocateJobID` in `livingEconomyRuntime` salts a freight job ID with `crypto.randomUUID()`, and every
freight adjustment token embeds that ID. The salt is doing real work — it stops a recycled job number from
colliding with an old committed token — but it means freight receipts are the one thing a replay cannot
reproduce. Replacing the salt with the job's creation epoch would keep the guarantee and be replayable; it
changes a persisted key, so it was left alone.

## A miner parked forever behind a refine receipt the daemon had already committed

`PENDING`, 2026-08-27. `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js`,
`livingEconomyState.js`, `server/tests/livingEconomyMiningRefine.test.js`.
Module: `livingEconomy`.

### What was wrong: the refine receipt collision

A community operator on 0.3.2 reported this every few seconds, for hours, surviving a repair, an
uninstall and a fresh game database:

```
WARN [LivingEconomy] Market adjustment failed
(LEM-living_flight_2449:mining:1787533125913:000414:refine:38):
seed stock adjustment id was already used with a different delta
```

The refusal is the market daemon doing its job. Each refine credit carries an idempotency token so
a crash replay cannot credit the same minerals twice, and this token already had a receipt against
a different mineral count.

The token is `LEM-<flightID>:mining:<populationEpoch>:<cycle>:refine:<typeID>` and carries no
quantity, which is what lets an exact replay be recognised. Its uniqueness rests on the flight's
mining cycle counter, and that counter is the problem: it lives in `livingUniverseRuntime`'s state,
which persists on an interval (5s, rising to 25s at 5,000 pilots), while the daemon commits each
receipt immediately. Stop the server uncleanly and the counter rewinds. The miner runs cycle 414 a
second time over a different rock, mints the same token, and asks for a different quantity.

Nothing gave up. The deposit stayed `pending` and was resubmitted every pulse forever, which is the
spam. Worse, `shouldHoldMiningFlight` holds a miner at the station for as long as its deposit is
pending, so that flight stopped working permanently and its ore never reached the market. Each
poisoned row also aborted the whole atomic batch call, forcing a per-row fallback every pulse.

Industry, campaign, replacement and salvage all escape a collision through
`livingEconomyStockAdjustmentIdentity.js`. The mining settlement path used none of it, and that
helper does not exist in 0.3.2 at all.

Two neighbouring causes were already closed and are not this: a population rebuild mints a fresh
epoch, and refinery efficiency is frozen per deposit.

### What it does now: the receipt is minted from a fresh counter

A refused refine token salts itself and retries. The salt is safe because a deposit's content is
frozen at creation, both its ore manifest and its refinery efficiency, so its recomputed delta is
stable and a refusal is always some other deposit's receipt. These minerals were never credited,
and the salted token credits them exactly once.

Three salted attempts is the limit. Past that the clash is not a rewound counter, so the deposit
forfeits its minerals, quarantines as `adjustment_conflict`, and stamps its miner's manifest lost so
`ensureMiningManifest` rotates the flight into a fresh cycle instead of leaving it docked. The
quarantine lands on the event journal as `mining_deposit_conflict`.

Two counters make it visible: `miningRefineAdjustmentCollisionRetries` and
`miningDepositsQuarantined`.

The cost is one bounded double credit. The salt is deposit-scoped, so a sibling mineral line that
committed at the daemon without its success reaching us forfeits the replay that would have deduped
it. That is the same trade replacement staging already makes, and the alternative is a wedged
deposit and a parked miner.

Deposits already stuck on an upgraded server heal themselves within three pulses, so no repair
script is needed.

### Clearing it on 0.3.2, without the fix

The token ledger is `seed_stock_adjustments` in the **market** database, which is why a game
database rebuild, a repair and an uninstall all left it in place. Nothing prunes it.

With the server stopped, an ordinary reseed deletes every adjustment row for the Living Economy
stations. Player market orders, price history and order events survive, because only `--total-reset`
touches those.

```bash
node server/scripts/bootstrapLivingEconomyMarket.js            # dry run
node server/scripts/bootstrapLivingEconomyMarket.js --apply
```

It backs the market database up to `_local/living-economy-backups` first unless you pass
`--skip-backup`. NPC stock at those stations resets to seed levels, and the freed deposits then
credit their minerals on top of what the original cycle already credited.

### Covered by

`server/tests/livingEconomyMiningRefine.test.js`, five cases in the fast lane: the unsalted token
shape byte for byte, the salted shape, the salt-then-settle path, the quarantine and the miner
release, and an ordinary daemon failure still retrying its unsalted token.

## Reseeding a source journal that fails its own validation

`4b3fb92`, 2026-08-23. `server/src/space/npc/ambientTraffic/livingEconomyState.js`,
`livingEconomyRuntime.js`, `server/src/services/xEve/xEveEventBridge.js`, `server/index.js`.
Module: `livingEconomy`.

### What was wrong: the source journal failed its own validation

The server would not boot. It never reached its first tick, and the fatal named a validation
failure without saying which one.

A fresh source epoch appended one event on top of the previous epoch's 4,096 retained rows, which
left `nextEventNumber` below every stored event ID. The journal then rejected itself on every boot.
Nothing repaired it, because `writeState()` does not validate, so the bad state persisted through
restarts and every later strict read failed.

This is what made a live market daemon attached to the full verify suite cost six unrelated
scripts, and why the damage survived stopping the daemon. `reset-living-economy-journal.js` was the
manual repair.

### What it does now: a failed journal is reseeded

The runtime preserves the raw rows under `_local/diagnostics` and reseeds the journal from running
state. Accounts and market stock are untouched.

A read that cannot reach the rows at all is still a durability fault and still stops the boot.
Reseeding is for a journal that is present and inconsistent, not for one that is unreadable.

The fatal now carries the validation cause, so it names the fault rather than the symptom.

### Related

`ed119e1`, the same class of defect one layer up: `setRuntimeStateForTest` marks the runtime
initialized, so `initialize()` early-returns and its `if (!runtimeState.createdAtMs)` stamp never
runs. A state from `buildDefaultState()` carries `createdAtMs` 0, the first `addEvent()` persists a
journal `validateSourceJournal()` rejects, and it stays rejected. The test helper now stamps the
epoch the way `initialize()` and `commitPreparedReset()` already do.

