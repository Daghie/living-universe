# Gas site authority and persistence

**Since the port to EveJS 261223.2** EveJS places its own gas sites as scanner signatures, and LU keeps its
known-space anomalies beside them in `server/src/_secondary/knownSpaceGasSites.js` (own site ids, no save field). EveJS's gas
sites (`gas_nebula`, `wormhole_gas`) stand in only 1 of 4 systems (`server/src/_secondary/evejsGasShare.js`, settings
`livingUniverseEvejsGasSystemsPercent` and `livingUniverseEvejsWormholeGasSystemsPercent`, 25 each, 100 = plain EveJS).
The placement, lifecycle-lane and migration paragraphs below describe 1.0.2: those modules are gone. An old LU gas site of
a 1.0.2 world is worked until its own time is up, then the group's next LU site opens with no ship needed
(`knownSpaceGasSites.js`, `keepOldGasSites` in `luBoot.js`; checked in the code, not run).

The [player guide](../packaging/docs/GAS-SITES.md) owns gameplay behavior. The
catalog and selection apply after installed content packs merge, before dungeon
indexes and immutable selection descriptors are built. The shipped pack remains
unchanged and keeps its manifest checksum.

`server/src/_secondary/gasSiteCatalog.js` records 25 ordinary gases by name with
expected type IDs, reviewed finite cloud totals for 74 templates, and the frozen
price snapshot. Names and the Cosmic Anomaly entry are verified against generated
reference data once per catalog build. A missing item, wrong identity or changed
cloud total excludes the affected template. Event gases are absent. The base
Legacy extracted tables may still contain the 74 raw client gas templates. The
content-pack boundary removes those exact bundled identities before merging the
shipped pack, including on tables without extraction metadata; custom gas templates
retain their ownership and collision checks. Shared reference data is never rewritten.

`gas` quota is disabled; `gas_nebula` owns known space and `wormhole_gas` owns
eligible wormholes. The nine reservoirs retain class restrictions inside wormholes.

The placement factory partitions the static eligible world once per process,
sorted by system ID within each security band. Special/development space and
unresolvable bands receive no slot. Groups share one slot; replacement rotates
within that group. Indexed per-system dungeon summaries decide whether the slot
is occupied, including old surplus and terminal instances waiting for replacement.
There is no second placement table whose ownership can drift on restart.

Dungeon instances own generation, host system, lifecycle timestamps, encounter
progress, finite remainders and any unfinished extraction. Completion is durable;
replacement waits 24 hours from completion. Normal expiry is also durable and
starts a 24-hour wait. Old-grid occupancy postpones replacement. One atomic durable
dungeon mutation removes the predecessor and creates its successor. A replay of
its old instance ID creates nothing. New generation lifetime starts at the actual
replacement time, so offline time does not accumulate multiple replacements.

The gas lifecycle lane processes at most 64 due entries per invocation. It keeps
one transient retry time: 60 seconds after a damaged entry or failed owner write,
one second after a full batch. Other lifecycle families retain their own boundaries.
Retry timing is not the respawn authority: saved lifecycle timestamps remain the
source of truth, and a fresh process may retry an interrupted transition immediately.
The existing scheduler supplies the scope; this adds no per-cloud timer or world
scan per pilot. Scoped work reads indexed summaries and hydrates only gas instances.

Migration runs before ordinary reconciliation. A durable version marker changes
signature/provider identity in place, preserving instance and site IDs, generation,
expiry, encounter progress and recorded depletion. Reconciliation preserves old
wrong-band sites instead of replacing them to match the new catalog. Previously
procedural overlay clouds are frozen once on the old instance; later generations
materialize only authored clouds. Authored and procedural identities remain distinct.
Recorded old quantities are adopted conservatively for the same owning instance.
**Older overlay depletion that was never persisted cannot be reconstructed.** It
is not inferred from player cargo. Existing inventory is never rewritten by migration.

Player gas cycles use a durable source intent, the inventory owner's idempotent
real-item grant, then a durable source remainder. The source verifies cloud identity, gas type and finite remainder before intent.
The intent freezes recipient, ship, hold, gas, quantity, debit and receipt sequence. Restart finishes that same
transfer before another cycle or retirement. A lost cargo reply reuses the receipt;
a stale scene is refreshed without another debit. Site state retains one pending transfer and a
sequence, without an expanding source receipt history. After the source confirms
its remainder durably, it retires that cycle's inventory receipt durably. Recovery
retries retirement before another cycle or site replacement; at most one gas
receipt remains per interrupted site. Targeted receipt pruning avoids a predicate
walk over unrelated receipts, though the existing inventory owner stages a shallow
copy of its shared ledger row. Scene mirroring remains the existing mining owner's job. This does not change
modules, skills, NPC fits or critical-yield arithmetic.

## Discovery and harvesting

Call `modApi.gasSites.findGasSites(systemID)` to inspect **existing active** ambient
gas. This is a read: it does not seed, materialize, claim, reserve, grant inventory,
recover a pending write or move lifecycle. It uses the indexed system lookup.
An empty result means no active deposit in that system; a depleted cloud is zero.

Each row contains `instanceID`, `siteID`, `systemID`, `templateID`, `generation`,
`name`, `siteKind`, `position`, `valueBand`, `risk`, `legacy`, `lifecycleState`,
`expiresAtMs`, `clouds`, `totalRemainingQuantity` and `remainingVolumeM3`. Each cloud
contains `cloudID`, `typeID`, `name`, `unitVolumeM3`, `originalQuantity` and
`remainingQuantity`. A pending extraction is already deducted from the advertised
remaining quantity. Treat `(instanceID, cloudID)` as the identity: slot-level cloud
IDs can be reused by a later instance. Re-read immediately before any future claim
or debit; discovery is not custody or permission to harvest.

`inspectGasSites(systemID)` additionally describes the current terminal instance
and `respawnAtMs`; Monitor uses this read through `GET /gas-sites?system=` on the
existing authenticated loopback bridge. The panel exposes `/api/gas-sites?system=`
and reads it only while the system's Gas sites inspector tab is open. Bridge failure
is shown as unavailable, not as an empty resource result.

The Atlas's **Ice & gas sites** list (opened from the Atlas sidebar, read once per
open, never polled) uses `GET /resource-sites` (panel `/api/resource-sites`): every
ambient gas site from the dungeon family index (`listGasSites()`), the rotation
groups (`listGasPlacementGroups()`; a group with no site names the lowest-ID system
where its site appears when a ship first enters), and the ice systems from the ice
authority with their live generated belts. The "Curse ore" kind adds one row per
Curse system from the LU slot ledger (`inspect.listCurseMiningSlots()`): sites live,
mined out, ore left and the next 24-real-hour renewal. It is world-wide without
visiting a system and never seeds, materializes or wakes a site.

The `gasHarvesting` Living Universe module composes the existing finite expedition,
mission journey, multi-role home refit, destruction and capsuleer recovery owners.
Its factories live in `server/src/_secondary/gasHarvesting*.js`. Gas uses a separate
`gasExpedition` flight record, the `known_space_gas` journey kind and a stable
`gas:<ownerID>` recovery task. Ice follows its existing paths. One active-flight
index is rebuilt on world load; ordinary ticks visit gas trips only. Dispatch runs
at most once per minute, checks at most 16 shortfalls and starts at most two trips.
Empty shortfalls return before fleet qualification or site discovery.

`gasHarvestingDemand` audits actual faction production recipes. All 25 ordinary
gas descriptors have zero default target and are excluded from trade-goods
procurement. Current recipes contain no gas inputs, so the scheduler stays idle.
A future actual recipe input must also have an authorized factory requirement or
the existing usage/burst policy's real target. Available station stock and incoming
cargo reduce that requirement. No buffer, passive production, starting grant,
reaction recipe, market buyer or sale income is added.

Admission requires every miner and support pilot to have a legal supplied hull,
home equipment and a permitted path both to the existing source and to the
authorized station. Fits come from the name-authored multi-role catalog. Active
claims reserve only unharvested requested units. A live supply check before the
equipment exchange excludes the claimant's own reservation and subtracts the
other wings' remaining claims; fully booked supply refuses another claim. Sites
with active or unknown authored defender state refuse NPC harvesting. This is not
an off-grid combat victory or a safe window for arriving players.

Native gas cycles use the existing mining owner and its actual fitted dogma;
unobserved work uses the same off-grid arithmetic, capped at 64 cycles per pilot
for one saved interval. Only miners yield. The source, requested whole-wing units
and actual hold capacity independently clamp extraction. Waste depletes the source
but enters no cargo. A saved per-pilot elapsed cursor prevents credited cycles
from running again on restart or after observed-to-virtual handover.
An individually rejoining pilot starts a whole new cycle after arrival. When
required-crew recovery moves the wing away, its return journey harvests nothing;
the saved work clock restarts only on arrival at the original cloud. Task holds
also save a paused work clock, so release cannot bank cycles from the held hour.
Native departure releases mining effects, bursts and cloud locks while retaining hostile
locks. Gas cargo capture reads current native cargo records for the requested gas.

Both paths use the dungeon extraction intent. NPC custody freezes the original
world, flight, task, pilot and issued life. The pilot's hold after-image, cursor
and receipt are durable before the native cargo mirror; the source then commits
the debit and retires that receipt. An unresolved write blocks another transfer.
Fractional dogma cycle times remain exact in the cursor; only the world checkpoint
timestamp rounds up to the next integer millisecond required by its manifest.
Confirmed native destruction resolves any pending extraction against the actual
pre-removal cargo and real wreck before recording the gas casualty and consuming
the original equipment token. A replacement life cannot inherit a late grant.
Source debit equals held/transferred gas plus explicit waste; wreck gas stays out
of station stock.

Delivery uses the existing mining-deposit custody handoff and the faction
resource owner's `gas-deposit:<depositID>` credit receipt. Raw gas stays raw at the
actual authorized berth. A lost credit reply replays the same receipt. Later hull
loss cannot erase gas already handed to station custody. Recovery, claims, source
remainders, holds and deposit receipts survive separate-process restart. Returned
equipment is reconciled through normal finite home repair/rearm before the ore
refit; identical surviving modules and magazines are aggregated before rearming.

Monitor fleet projections copy this saved gas task and current pilot holds.
They show site, phase, requested/carried/delivered/lost units, destination and a
saved hold or blocker. Travel, task holds and crew recovery remain distinct from
active work; a source anchor appears only while the wing is working at that cloud.
They do not poll, seed or claim the source. The separate Gas sites tab remains
the live finite-site read.

## Verification

The source/lifecycle focused files are `server/tests/gasSites.test.js`,
`server/tests/gasSitesWorld.test.js`, `server/tests/gasReceiptRetention.test.js`,
`tools/lu-monitor/gasSites.test.js` and the gas
case in `tools/lu-monitor/panelInspector.test.js`. The world file links only static
reference tables to an attested scratch store. A fixture removes the 74 raw gas
rows from its private base read before installing the reviewed pack: older linked
reference tables lack the matching extraction metadata and otherwise collide.
It changes no shared table. This fixture does not qualify pack installation against
those old tables; a deployment needs current extracted reference data. Its child
fixture opens that same scratch journal in fresh processes for interrupted cargo
recovery, saved cooldown, rotation and replay. Apply the shared test lock and resource caps from the worker
rules when running a file. Harvesting adds `gasHarvesting.test.js`,
`gasHarvestingCargo.test.js`, `gasHarvestingCycles.test.js`, `gasHarvestingClock.test.js`,
`gasHarvestingNative.test.js`,
`gasHarvestingDemand.test.js`, `gasHarvestingSettlement.test.js`,
`gasHarvestingWorld.test.js` and `gasHarvestingNativeWorld.test.js` under
`server/tests/`. The trip fixture drives real observed/unobserved journey ports,
then separate processes prove interrupted source recovery, a saved one-hour hold,
finite completion, home refit and exactly-once station delivery. The native fixture
places real issued hulls beside an authored finite cloud to check actual fitted
cycles, native cargo, real wreck loss and clone rejoin after restart. Its cleared
defenders and manufactured replacement equipment are explicit fixture conditions,
not production grants. Multi-role world and capsuleer files cover miner/support
loss during active and returning gas work. These automated checks do not qualify
client rendering, actual combat timing or sustained live tick cost.
