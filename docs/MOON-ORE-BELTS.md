# Finite moon ore in ordinary belts

Issue #258 implements the owner's 4 October 2026 geology decisions. These rocks
join ordinary asteroid belts. Native refinery extractions remain independent.

| Eligible band | Moon tiers and odds | Maximum combined deposit |
| --- | --- | ---: |
| Highsec | R4:R8 = 2:1 | 8,000 m3 |
| Lowsec, including enriched corridors | R64 only | 4,000 m3 |
| Nullsec | R16:R32 = 2:1 | 8,000 m3 |

About three eligible belts in ten have a deposit (presence 0.3), selected deterministically by belt ID; every belt that had one at the old 0.1 still has it.
Each occupied belt receives two equal-sized rocks; their combined volume cannot
exceed the table's cap. Each rock selects a tier, one of its four families, and
a grade independently. Grade odds are 80% base, 15% enhanced and 5% richest.
Wormholes, Pochven, Zarzakh, developer and Triglavian systems remain excluded by
the shared resource authority. Ordinary ore pools, quantities and identities
retain their existing rules.

All 60 raw grades use the preserved item names, IDs, 10 m3 unit volume and
100-unit refining portions. Compressed grades remain recognized cargo and
refining inputs; these deposits never create them. All native refining
co-products remain intact. A crystal's compatibility follows the actual yielded
ore, including its grade, rather than an asteroid's visual proxy.

## Depletion and renewal

A deposit renews 24 **real** hours after both rocks reach zero. Partial mining
never starts a renewal timer. Time the server was off counts, and a long absence
cannot queue extra generations. Revisiting, reseeding, ordinary belt reset and
restart retain remaining quantities. A loaded scene checks its belts at most
once a minute and adopts the next generation without unloading the grid.

The mining owner writes one visited belt slot under
`miningRuntimeState/systems/<systemID>/moonBelts/<beltID>` and the two ordinary
finite resource rows. Preparation intent precedes the baselines; the ready slot
and its clock must cross the existing durable store fence before mining can use
them. Failed writes or fences leave that slot unavailable until reconciliation
succeeds. Recovery keeps the same frozen generation and never tops up existing
rows. New generations have new entity IDs in a separate namespace. Old mining
receipts retain their identities and cannot debit the new rocks.

`miningRuntimeState/moonBeltClock` carries the last saved real time. A constant
size minute checkpoint uses the normal asynchronous flush, and graceful
shutdown checkpoints the final partial minute. Renewal no longer reads that row: it compares the real time with the deposit's
saved depletion time, so a crash cannot delay it. Depletion and generation
changes explicitly fence their clock with their resource rows.
No world scan or synchronous minute clock flush is added.

Scene and virtual mining use the same baselines and saved remainders. Observed
moon mining fences the resource debit before granting cargo. A later cargo
failure can therefore lose extracted units; it cannot grant unbacked ore.
Virtual batches retain the existing durable allocation and custody receipts.

## Existing fields and NPC access

The artificial `moon_ore` spawn family is retired. Its content pack stays
loadable so already active instances can finish or expire, but the universe
compiler refuses new plans even if an old enabled pack is present. Startup
reconciliation retains active legacy slots until their normal lifecycle ends.
No native extraction or refinery field is retired by this change.

Existing supplied tier 3 empire miners may borrow existing supplied escorts for
moon ore in lowsec or nullsec. A saved route uses reciprocal stargates, excludes
special space and foreign highsec, and starts in the faction's own audited
highsec. Demand trips remain capped at 32 jumps and four active expeditions per
faction. Idle work keeps its one-trip, five-jump, minute evaluation and candidate
limits. Ordinary deep ore retains its corridor restrictions.

Destination surveys select actual belt rocks and pin their entity IDs. A
depleted visited belt cannot be advertised as fresh. Actual stored modules,
loaded crystals, skills and drones determine mining capability on and off grid;
an incompatible fit delays departure. This feature creates no pilots, fits,
skills, charges, station rights, stock or cash.

All nine factions refine all delivered ore, including moon ore, under
[the mineral reserve policy](MINERAL-RESERVES.md). Working targets use three
online days of committed factory input use plus the current 24-fit recovery
bill. Moon grades share their family's complete refining vector and keep their
exact IDs in cargo and receipts. There is no independent 500-unit shelf for
every moon grade. Existing exact raw job reservations and frozen refining runs
retain their inputs and yields; sub-portions remain real ore.

## Operator view and supply audit

The Monitor's **Ore & moon goo** overlay shows highsec R4/R8, lowsec R64 and
nullsec R16/R32, with a separate gold halo for advanced ordinary lowsec ore.
Tooltips include deposit chance, combined cap, two-rock limit and 24-hour renewal.
This is eligible geology, not a survey of current rocks or delivered faction
stock. Mining resource discovery advertises belts containing an occupied slot;
dispatch still surveys the current finite generation.

Run the static audit through the normal capped, single-job test workflow:

```sh
node tools/moon-belt-supply-audit.js --inventory <preserved-inventory.json> --out <scratch-supply.json>
```

It reads static JSON only, compares all 120 raw/compressed identities and native
material vectors to the preserved inventory, verifies generation IDs and emits
expected and actual standing geology. On build 3396210, there are 40,928 eligible
belts:

| Band | Belts | Expected occupied belts | Expected standing ore, m3 | First-generation ore, m3 |
| --- | ---: | ---: | ---: | ---: |
| Highsec | 11,960 | 1,196 | 9,568,000 | 9,216,000 |
| Lowsec, including corridors | 7,137 | 713.7 | 2,854,800 | 2,924,000 |
| Nullsec | 21,831 | 2,183.1 | 17,464,800 | 17,480,000 |

These totals precede mining losses, cargo capacity, travel, scarcity and actual
refinery efficiency. Dividing by 24 gives only an upper renewal envelope if
every deposit were fully depleted immediately. The audit also emits all native
co-products at illustrative 50% and 100% yields. It does not predict income.

Moon material valuation remains issue #255 work: price the complete refining
vector at actual efficiency and whole portions, reconcile existing ore/material
anchors and real buyer fills, and review income against delivered supply. The
existing price policy is unchanged here. Reaction chains remain separate work.
