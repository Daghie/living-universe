# Pilot tiering, and what a pilot flies when it loses its ship

Two changes to what a Living Universe pilot *is*, landed together on 2026-08-29 because they are the
same half-built idea seen from two sides: the world had no weak pilots in it, and losing a ship cost
nothing.

Both are described in the imported doctrine authority as properties of the population rather than of
a spawn, and neither existed here at all. Grepping `space/npc/governance/` and
`livingUniverseRuntime.js` for `fallbackDoctrine`, `fallbackFit` or `downgrade` returned nothing.

## Nothing spread the pilots across the tiers

A pilot's tier was whatever the spawn group it was minted into happened to author, and nothing looked
at the population as a whole. The four catalogs the population draws from are 157 `elite` fits out of
240, so most of the world flew the best fit its role has, and how many rookies existed was a side
effect of which spawn groups the plan drew from.

`pilotTierDistribution.js` decides it for the population instead. Per role: largest-remainder
allocation against four weights, assignment by a stable hash of `WORLD_GENESIS_SEED` and the actor
ID, and deficit reconciliation against whatever is already tiered.

Measured on a fresh 400-pilot plan, the mix now lands per role rather than globally:

| Role | entry | competent | experienced | specialist |
| --- | --- | --- | --- | --- |
| hauler | 26 | 51 | 38 | 13 |
| miner | 18 | 35 | 26 | 9 |
| highsec_pirate | 15 | 30 | 23 | 8 |
| police | 12 | 24 | 18 | 6 |
| shuttle | 6 | 13 | 10 | 3 |
| escort | 2 | 3 | 2 | 1 |
| mining_support | 2 | 3 | 2 | 1 |
| **total** | **81** | **159** | **119** | **41** |

A replan re-tiers **0 of 400**.

The table predates 2026-09-27, when the empires' four-ship gangs moved from `highsec_pirate` to
`police`. Those pilots now count and climb as police on their race's ladder, and `highsec_pirate`
holds only the pirate factions' raiders
([ISSUE-188-189](../ISSUE-188-189-FACTION-POPULATION.md#employers-roles-and-operating-routes)).

### This is the skill tier, not the equipment band

They are two axes and the difference is the reason `roleTaxonomy.SKILL_TIERS` exists beside `TIERS`.
A tier says which hull a pilot has earned the right to fly; a band says how rich the fit on it is. A
green pilot in a rich fit is an ordinary thing, and validating the imported packages at a single band
collapses three of their four tiers into `elite`.

### Two divergences from the imported authority, both deliberate

**The weights are config, not constants.** 20/40/30/10 is its balance call and not obviously ours, so
the four live in the `xeve` domain as `livingUniverseSkillTierWeight*`. They are normalized against
each other, so 2/4/3/1 means the same thing and nobody has to do the arithmetic.

**A shrink keeps its over-tiered pilots instead of throwing.** `assignTierTargets`
(`law33IdentityGenesisAuthority.js:64`) throws when the persisted counts already exceed a target
rather than silently rebalancing, and that is right for a genesis that runs once against a fixed
thousand pilots. It is wrong here: `livingUniversePopulationSize` is 1 to 5,000 and
`reconcilePopulationPlan` resizes a live world on purpose, so a shrink can legitimately leave more
experienced pilots than the smaller population's share allows. Throwing would turn a supported
operation into a crash.

The property that throw was protecting is that a later run cannot silently re-tier existing pilots,
and keeping the excess protects it just as well — a pilot with a tier is never reassigned either way.
So the excess is kept and reported as `overAllocated`, and the runtime logs one line naming the
role and tier cells that drifted.

## No pilot had a fallback fit

A ship loss incremented `actor.replacementCount` and the pilot returned in the fit it started with.
Losing a Machariel and undocking in a Machariel is a respawn, not a loss.

`fallbackDoctrineID` is a declared field on the doctrine schema now, and `doctrineFallbacks.js` owns
resolving it — because it is the one doctrine field that points at another doctrine, and
`defineDoctrine` builds one at a time out of a catalog that has not finished loading.

### The 80 wasted records

The import brings in 80 records whose role is literally `Pirate Fallback`, one per `Pirate` primary,
and whose own use rule says what they are for: *"Never a second genesis grant. Used only as the
corporation-owned lawful fallback when a Pirate primary replacement cannot be supplied."* Without the
relationship declared they read as 80 near-duplicates of the 80 primaries — same role, same heritage,
same tier, same subprofile, a different hull. A fifth of the import, imported and unusable.

The link is derived rather than hand-mapped because two independent spellings of it agree 80 times
out of 80: every fallback is its primary's package ID with `-fallback` appended, **and** every one
matches its primary on all four taxonomy axes. A `Pirate` primary with no fallback record now throws
the import, which is the same refusal `selectPrimary` makes at `:100`.

### "No richer than the primary" is not what it looks like

The obvious reading — fewer T2 modules, a lower rarity score, the two numbers `resolveBandPolicy`
already computes — is false in the data, and measuring it is what turned an afternoon into a
decision. Across the 80 pairs:

| Candidate rule | Pairs the imported data breaks |
| --- | --- |
| fallback has no more T2 modules | 27 of 80 |
| fallback has no higher rarity score | 52 of 80 |
| fallback costs no more (SDE base price) | 18 of 80 |
| fallback hull costs no more | 12 of 80 |
| **fallback hull is no richer a meta group** | **0 of 80** |

The first three fail for one real reason: a fallback is a *plainer hull*, and a plainer hull leaves
room in the budget for a proportionally better fit. A Dramiel carrying 12.06 of rarity falls back to
a Rifter carrying 13.83, and the Rifter is unambiguously the poorer ship.

Base price does not rescue it either, because the SDE's `basePrice` is a stale CCP field and not a
market price — it puts an Ashimmu at 36M and a Harbinger at 40.4M, which is backwards against any
real market and produces all 12 of the "richer hull" rows above.

What holds without exception is the hull's meta group: faction hulls fall back to Tech I hulls and a
fallback never climbs. So the rule is hull meta group and declared equipment band, plus same role,
same subprofile, not itself, and no fallback of its own — one step, which is also what makes a cycle
impossible without walking the graph. The module-level metrics are deliberately not checked: a rule
that 52 of 80 imported records break is a rule about our taste, not about the data.

### The skill union merges lists rather than re-deriving

A pilot derived from the primary alone cannot legally undock in the fallback, so the skill closure
has to cover both. It merges the two doctrines' finished `pilotSkills` lists — higher level wins,
provenance is unioned — rather than re-running the closure over both fits.

That is not a style choice. Each catalog derives its skills with its own options: the imported
packages use `{ floor: 1, common: false, droneSkills: false }` plus per-skill overrides, precisely so
the four tiers do not collapse into one, while the four authored catalogs use the default floor of 4
and the common support skills. A re-derivation would have to guess which set to use and be wrong for
at least one catalog — measured on the first imported pair, it produced 17 skills against the
primary's own 30, silently dropping every override in the authority file.

### When a pilot actually drops to it

The cheap rule, deliberately: lose a ship, fly the fallback until `livingUniverseFallbackFitTripCount`
further trips are completed, then recover. Counted in trips rather than in time, so a pilot parked in
a station does not recover a hull it never earned; a further loss while already down resets the
counter rather than extending it. It needs no economy attached, and it is one call inside
`recordShipDestruction`, which is the single choke point both loss paths already went through.

The better rule reads the corporation's actual stock and issues the fallback when the stock cannot
cover the primary. That is where the tree is heading
(`2026-08-29-corporations-own-the-ships-pilots-draw-them`), and it replaces the countdown without
touching the schema half, which is wanted either way.

## What is still open

**No pilot in the played world has a fallback yet.** Only the imported packages declare one, and
nothing spawns an imported package — no spawn group, spawn pool or population plan names one
(`2026-08-29-nothing-flies-the-imported-doctrine-packages`). The machinery is built, tested and
inert until that item or a fallback authored onto the 240 gives it something to carry
(`2026-08-29-the-240-authored-doctrines-have-no-fallback-and-no-tier`).

**The 240 authored doctrines declare no skill tier**, so the population is spread across four tiers
that every doctrine it can draw is happy to be flown at. The spread is real on the pilot and invisible
on the hull until the tiers are authored — same item.
