# Issue #188 and #189 faction population policy

This 12.8 policy uses the later #189 population mix when it conflicts with the
earlier #188 family totals. A role is the work a pilot does; a family is the
flight container and route behavior. Coverage is checked against every
authorable role for each active faction. The supported deterministic targets
are exactly 1,000, 2,000, 3,000, 4,000 and 5,000 pilots, plus 10,000, 15,000
and 20,000, whose tables were generated once from the same formulas and recorded
in `livingFactionPlacementPolicy.js` (this page lists the five smaller sizes).
Their tables are literal policy data: seed, restart, cohort, policy revision and prior world
state do not rotate which named faction receives a remainder.

## Population budgets

| Block | 1,000 | 2,000 | 3,000 | 4,000 | 5,000 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Travel | 40 | 80 | 120 | 160 | 200 |
| Hauling and market | 138 | 298 | 458 | 618 | 778 |
| Manufacturer | 90 | 90 | 90 | 90 | 90 |
| Mining, support and salvage | 324 | 564 | 804 | 1,044 | 1,284 |
| Combat | 408 | 968 | 1,528 | 2,088 | 2,648 |

The block columns sum exactly to their population target. The corresponding
global role totals are:

| Role | 1,000 | 2,000 | 3,000 | 4,000 | 5,000 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Shuttle | 31 | 71 | 111 | 151 | 191 |
| Courier | 9 | 9 | 9 | 9 | 9 |
| Hauler | 129 | 289 | 449 | 609 | 769 |
| Market operator | 9 | 9 | 9 | 9 | 9 |
| Manufacturer | 90 | 90 | 90 | 90 | 90 |
| Miner | 290 | 510 | 730 | 951 | 1,171 |
| Mining support | 25 | 45 | 65 | 84 | 104 |
| Salvager | 9 | 9 | 9 | 9 | 9 |
| Escort | 123 | 303 | 498 | 639 | 822 |
| Police | 102 | 258 | 399 | 540 | 675 |
| Highsec pirate | 84 | 176 | 232 | 396 | 476 |
| Combat | 99 | 231 | 399 | 513 | 675 |

At 1,000 the faction block rows are, in policy order, five rows of
`4/15/10/36/46`, then `5/16/10/36/44`, `5/15/10/36/46`,
`5/15/10/36/45` and `5/17/10/36/43` for travel/hauling/manufacturer/mining
support and salvage/combat. The resulting named-faction totals at the five
supported targets are `111,111,111,111,111,111,112,111,111`;
`223,223,222,222,222,222,222,222,222`; `334,334,334,333,333,333,333,333,333`;
`445,445,445,445,444,444,444,444,444`; and
`556,556,556,556,556,555,555,555,555`. These are fixed rows, not a seed or
cohort rotation.

The active roster is Caldari, Minmatar, Amarr, Gallente, Guristas, Angel Cartel,
Blood Raiders, Sansha's Nation and Serpentis. ORE remains outside the ambient
budget; adding it requires all twelve roles, legal routes and a recalculated
population mix.

## Employers, roles and operating routes

Every faction/role cell has a canonical same-faction corporation, route,
doctrine, hull, work or combat assignment, and stock path. A registered
specialist has weight 3 and a same-faction fallback has weight 1. Deterministic
selection uses the target, faction, role and flight index. No foreign employer
can satisfy a faction floor. The five active pirate factions use a native
roster at weight 1, with no specialist weighting: Guristas two corporations,
the Angel Cartel four, Blood Raiders one, Sansha's Nation two and Serpentis two.
A role's canonical corporation is the roster entry at its role index, and the
rest join as same-faction generalists; a mixed flight keeps one employer.
`PIRATE_EMPLOYERS` in `livingFactionPlacementPolicy.js` holds the roster. Only
corporations with a registered identity and audited legal presence in this 12.8
source are listed. Foreign hosting does not create faction coverage. A future
subsidiary must pass the same static-faction, owned-or-explicitly-hosted base,
geography and connected-route audit before it can enter the policy.

Flights are emitted from declared role packs of at most four pilots. Combat
escorts, police patrols and generic combat patrols are three ships; raider
gangs are four. The combat table's four-ship column is a pirate faction's
raider gangs and an empire's four-ship police patrols: empires field no
`highsec_pirate` role, so each faction fields every role its kind fields.
Each salvage wing is one salvager plus two combat escorts, and those escorts
count in the combat budget. No partial combat formation is emitted. The
corporation and faction are fixed for the entire flight and copied to every
actor. Mixed mining, salvage and convoy packs retain their group ownership.
Each pirate faction also has one fitted, same-faction escort flight reserved
for lowsec moon expeditions; it escorts one active operation at a time and can
be reused after returning home. A raiding party never attacks its own employer's
faction (owner decision, 5 October 2026). Corporation membership supplies that
faction; saved labels and explicit conflict orders cannot override it. The rule
applies to both complete encounter wings and arriving responses, as well as
roaming, hunting and expedition escort contacts. Without a foreign opponent,
no encounter forms. Saved staging or active encounters that cross this rule
use the existing call-off path with no new casualties and resume normal work.

Until 2026-09-27 the empires' four-ship gangs were `highsec_pirate` pilots in
the `pirate` family, on the theory that the family describes movement and
grants no hostility. The rest of the game read the role as a pirate: miners
treated those gangs as belt rats, they joined pirate hunts and took pirate
roaming slots, and the scheduler could pick them to attack. They are police now
([the LU Monitor feedback spec, §1b](LU-MONITOR-FEEDBACK-SPEC.md#1b-empire-raider-gangs-become-police-patrol-gangs)).
A world planned before then keeps its raider gangs until it is replaced.

## Industrial workforce accounting

The 90 manufacturer-role pilots are the authoritative Manufacturer people in
every supported ambient population budget: ten per faction, not a population
group separate from the industrial workforce. Researcher specialization is an
activity of that same Manufacturer identity, not a second person. The floor is
not a cap; existing played-world workers above ten are retained. Workforce
reconciliation keeps existing employers, names, IDs, skills, jobs, projects,
reservations and journeys while recording canonical allegiance separately from
operating geography.

Industry tables are projections/extensions of the authoritative Manufacturer
pilot. They reference that pilot through the explicit
`manufacturerIdentityID`/authoritative Manufacturer identity link. Legacy
`pilotID` and character references remain for compatibility and migration, but
are not population authority; the explicit identity link is the deduplication
authority.
Joining an industry row to its Manufacturer actor therefore preserves one
person even when the same identity has production, research, job, project or
reservation rows. A missing row is a missing workforce projection, not another
worker; it never causes a second census person to be fabricated.

Intrinsic capability is separate from current industry work. Every allocated
Manufacturer has an intrinsic manufacturing slot and research capacity in a
fresh supported world. A real station/facility, eligible queue and valid
input/output work path are required before industry work is usable; missing
facilities remain visible as work-availability blockers and do not create a
phantom facility. A Manufacturer becomes active only while an authorized
station job names its queue, reserved inputs and output receipt path. An
available facility without that job remains usable but blocked by
`NO_ACTIVE_MANUFACTURING_CONTRACT`; it is not promoted by the flight's patrol
or transport route.

## Role work contracts

Issue #244 defines work per pilot role, including every pilot in a mixed
flight. Shuttles need authored network travel. Couriers need a station
collection with pickup, return delivery and completion. Haulers need a finite
cargo reservation, custody and destination. Market operators need the market
trade joined to that collection and settlement. Manufacturers need the
authorized facility, queue, inputs and output described above. Miners and
mining support need a real duty route and anchor, an issued usable hull and a
persisted non-depleted resource source; support must share the flight with an
eligible miner. Salvagers need recoverable wreck output, a claimed fleet, a home
destination and the return settlement. Escorts need a protected flight or an
explicit defensive standby. Police, raiders and combat pilots need a declared
patrol/raid/defence assignment or a live encounter.

Declarations are rebuilt in place for legacy saves and whenever the runtime
assigns a different route. A miner relocating between systems keeps the destination
duty declaration while its finite network journey is in progress. The declaration
does not make the work usable by itself: depleted or absent resource state blocks
the wing, unavailable evidence remains unknown, and `awaitingStockShipTypeID`
blocks usability while leaving intrinsic capability intact. Active mining requires
an extraction, cargo-return, relocation or deposit receipt rather than any
non-docked phase.

The planner asks for that role's territory family for empire and pirate
factions alike. A pirate faction has no role specialists among its employers; if
none hosts the role, the pilot stays allocated at its legal pirate
stronghold and the missing work remains a blocker. A patrol route never
qualifies courier, freight, market, manufacturing or salvage work. Scheduler
departure applies the same rule: station Manufacturers remain docked for
industry, while freight and collection flights wait for real cargo and salvage
flights wait for a recoverable wreck assignment.

Collection qualification follows the saved transaction. A positive finite quantity,
linked funded trade and complete outbound/return routes make the contract usable.
Reservation is still blocked until pickup is assigned; outbound pickup is active;
purchase completion establishes cargo custody for the return; and home arrival waits
for idempotent settlement. Interrupted or replayed transactions retain their existing
stock and ISK receipts instead of creating replacement cargo.

## Safe allocation migration

Allocation policy revision 3 (`ALLOCATION_POLICY_REVISION`) is separate from population and territory
revisions. Existing matching flight and actor IDs are retained. A mismatched
flight is pending while it is undocked, materialized, carrying cargo, in an
encounter, holding an economic reservation, or referenced by active work. A
safe whole-flight retirement identifies intact local-fit or legacy stock and
records an idempotent return operation before replacement. The durable custody,
return, and replacement completion required by #245 remains pending until that
issue's acceptance criteria are met. Encounter records, loss history, and
counters are copied through reconciliation. Pending blockers and stock receipts
are visible in the census and LU Monitor.

## Census and monitor semantics

The census and LU Monitor show configured target and actual world state as
separate values. Allocated means that a planned actor or flight exists;
legally based means that its assigned corporation, base and route pass the
current per-actor territory audit, including live hosting permission and matching
actor/flight employment and base custody. Capable means the pilot can perform its role; usable means the
required host and work path exist. Operational counts only `active` and
`idle_ready` pilots whose complete contract is evidenced. `blocked` names the
missing cargo, facility permission, inputs, wreck, protected flight or encounter.
These counts remain separate at actor and faction/role-cell level.

A stopped-server reader or an older saved flight without current work evidence
continues to report `unknown` with
`ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244`; it never replaces missing evidence
with true. Existing-world policy mismatch is held for review and safe
whole-flight migration; retirement and equipment handoff remain deferred to
#245. These reports are read-only and do not touch a played-world database.
