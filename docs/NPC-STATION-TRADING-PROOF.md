# NPC station trading proof

Production work following this experiment is tracked in
[NPC station trading integration](NPC-STATION-TRADING.md).

This builds the research's first experiment. Autonomous station trading is not
enabled in the world server. The experiment runs two synthetic faction treasuries,
finite station stock, funded orders, purchases and delayed collection. It checks
conservation after every simulated day and interrupts settlement against an actual
disposable Rust market daemon.

## Run it

From the worktree root, with the server dependencies installed:

```text
cargo test --manifest-path externalservices/market-server/Cargo.toml
cargo build --manifest-path externalservices/market-server/Cargo.toml
node --test server/tests/npcStationTrading.test.js
node tools/npc-station-trading/prove.js
```

The last command writes `_local/station-trading/report.json`. An optional first
argument selects another report file. It starts its own daemon on a temporary
loopback port, creates its own market and treasury databases in a uniquely named
temporary directory, and removes that directory after stopping the daemon.
It never opens the configured market database or the played world.

The 180-day runs use the fast model market. The separate settlement checks use
the actual daemon over HTTP and reopen the treasury database after interruption.
These are different kinds of evidence; the simulation does not measure live
daemon throughput or the space tick.

## What changed in the daemon

Public books and station, system and regional summaries now include funded NPC
orders stored in `market_orders`. Their source tag remains intact. The regression
test first reproduced a missing NPC bid, then passed after the query correction.

`PlaceOrder` accepts an optional `idempotency_key`. The daemon commits its order
and placement receipt in one SQLite transaction. An identical retry returns the
original order ID, including after restart; a changed request under the same key
fails. Existing callers without a key retain their existing placement behavior.
The additive receipt table is created by normal daemon schema initialization.

The proof uses this placement contract and the existing idempotent `FillOrder`
contract. It writes its treasury/custody intent before calling the daemon. An
uncertain reply leaves that intent pending. Recovery retries the same identity.
After a confirmed fill, the treasury adapter transfers money and goods together
in its own transaction. A failed local write rolls back that transaction without
undoing or repeating the daemon's fill.

## Stock and production assumptions

The fixture contains all 556 selected orders from a 1,603,101-order EVE Ref
snapshot captured on 15 September 2026. It covers Jita IV - Moon 4 and Dodixie
IX - Moon 20, for Antimatter Charge S, Tritanium, Pyerite and Nocxium.
The compressed archive SHA-256 is
`57b8dbce728ba405fd30b2f92afd7767f4dd5db9c708f25024dc0f7d63887a40`.
The fixture records the source URL, timestamps, byte count and static-data build.
[EVE Ref snapshot index](https://data.everef.net/market-orders/index.json).

Build 3396210's Antimatter Charge S blueprint consumes 204 Tritanium, 17 Pyerite
and one Nocxium per 100 rounds. The importer resolves the blueprint and items by
name in the local static data. It retains every selected order's depth and source
timestamp. Bid rows are reference data only; they create no unfunded NPC demand.

The two seed modes share all other settings:

- Consumption sizing starts with seven days of total planned consumption per
  item, then allocates that total by the two stations' TQ ask quantities.
- `/10` divides the aggregate TQ ask quantity by ten before rounding and
  allocation. This comparison has no per-item cap.

The reference price is the quantity-weighted median within the cheapest tenth
of ask depth. There is no multi-day history sample and no local-trade reference
learning. A one-unit ask cannot set the price of a deep book. Prices move at most
five percent per review within configured reference bounds. Manipulated quotes
above the purchasing ceiling remain unsold.

Each faction consumes 100,000 rounds a day. One extracts minerals; the other can
make 250,000 rounds a day using the real recipe. Mineral extraction is an explicit
goods source, not a test of mining, ore refining or native manufacturing jobs.
Each starts with 50 million ISK and receives a recorded allowance capped at
5 million ISK per processed day. Downtime grants no accumulated allowance.
This income calibration permits ordinary production; it does not establish a
balanced long-term money supply.

Purchasing targets three days of supply and surplus sales protect five days.
Only available on-hand stock can be sold or consumed. Inbound cargo reduces a
purchase request but cannot feed a factory. Collection takes two simulated days,
occupies a transport slot and charges a declared fee. Unreachable deals are refused.
Lost cargo is recorded once and never credited on a later arrival retry.

## Results and acceptance

The focused tests cover reserves, aggregate rounding, delivered batch cost,
self-trade rejection, insufficient funds, retry collisions, cargo loss, rollback
after a failed local write, and conservative cancellation when the daemon has an
unaccounted external fill.

The daemon proof checks both order sources and both sides, plus all nine
interruption boundaries for placement, fill and cancellation. It restarts the
daemon 18 times. Purchased goods appear at the selling station; home stock stays
empty until collection arrives. Repeated delivery and settlement leave balances
unchanged. The treasury and item audit includes open commitments and cargo.

The simulation compares ordinary operation, war demand, a lost convoy, a blocked
route, withheld Nocxium, manipulated prices, exhausted funding and downtime. It
asserts a maximum of 16 order/trade changes per day. The report includes shortages,
final-period recovery, cargo loss, trading volume, cash, declared income, fees,
days of ammunition, opening-stock turnover, CPU time and logical SQLite writes.
It does not measure disk I/O throughput, actual pilots grounded, or live hauling.

With consumption-sized stock, ordinary operation meets all ammunition demand.
All four opening inventories turn over during the run. Temporary war, route,
input and price disruptions cause shortages and recover before the final 30 days.
Removing income leaves a continuing shortage, as expected from a finite treasury.
These outcomes are executable assertions, not just printed observations.

`/10` still holds opening reserves of every mineral after 180 days. Most disruptions
therefore produce no ammunition shortage. Its mineral recovery beyond initial
stock exhaustion remains unproven. Passing conservation checks on that seed is
not evidence that its stock sizing is suitable for this population.

## What this does not qualify

Validation on 15 September 2026 passed 25 Rust tests, 23 focused Node tests,
22 real-daemon proof cases and all 16 simulation runs. The world lane passed
3,176 cases across its setup and main runs, with no skips. The fast suite passed
2,962 cases with 214 expected world-gated skips using four workers. An earlier
default-concurrency retry exhausted Windows virtual memory; reducing worker
count changed concurrency only, not the test set. These counts describe this
checkout at validation time, which also carried other uncommitted work.

The proof's SQLite treasuries and stock tables are test adapters under `tools/`.
They are not production persistence and must not be imported by the world server.
A production adapter must use gameStore and declare ownership there.

The real player wallet, inventory, taxes and notification paths in the market
proxy have not been qualified by this experiment. Both daemon source tags are
tested with the disposable treasury adapter. That is not a claim that every
player/faction buyer-seller combination works end to end in the game client.

The production integration now supplies procurement recovery, paid shopping,
reserve-protected sales, expiry and access-loss settlement, native collection,
finite-input manufacturing checks and opening/rollback policy. Its separate
[implementation evidence](NPC-STATION-TRADING.md) records the boundaries between
controlled fixtures, native world authority, isolated acceptance and live play.
This experiment now includes funded waiting bids and history valuation, shared
with production. Waiting bids reserve cash and can receive local seller fills;
their goods still need transport to the buyer's factory. The ordinary
consumption-sized run asserts that such bids actually fill. No played-world
migration or reseeding is part of this proof.

## Rebuilding the sample

Keep a pinned EVE Ref archive and its index entry, decompress the archive to CSV,
then run:

```text
node tools/npc-station-trading/import-snapshot.js <csv> <bz2> <source.json> <static-data-dir> <output.json>
```

The index entry must include the archive's expected byte size. The importer
rejects an incomplete archive, duplicate selected order IDs, malformed quantities,
missing item/station authority and missing ask coverage. It records archive and
CSV hashes. Preserve those inputs together when repeating an experiment.
