# Corporation ship stock

Who owns the ships the NPC population flies, and what happens when a corporation runs out of them.

## Finite deployments

With corporation stock enabled, every pilot draws a complete validated fit from a named station.
The debit includes the hull, modules, rigs, ammunition for each selected module, and drones.
Stock elsewhere cannot answer that request. A declared legal fallback may fly if its whole fit
is available; otherwise the flight waits. The old grounding setting cannot authorize deficit hulls.
Issued pilots keep their existing doctrine when the population refreshes.

Each fresh pilot has one durable grant identity for three copies of its validated complete fit:
one initial issue and two local spares. Restarting or reshaping the same population does not
repeat that grant. Genuine growth above the recorded population high-water receives grants;
retirement replacements draw returned or later-supplied fits instead. A historical frozen
deployment plan can replay its original receipts after a crash. A world without that plan
keeps its existing balances at their recorded stations and gets no inferred reserve or loss
refill during migration. Historical loss and deficit totals remain readable.

Every faction also receives one frozen weapon-ammo allowance, roughly a million
units of each charge its pilots actually use, including crystals. The two spare
fits' ammo counts inside it. Existing available ammo reduces the grant, and credits
are split only among the current home bases that use that charge. Restart, growth,
retirement, respawn or moving bases cannot repeat the allowance. Later moves require
real freight. Ordinary new-pilot fit grants and the once-per-slot correction below
retain their separate receipts. The amount, distribution and existing-world rules
are in [Empire supplies](../EMPIRE-ECONOMY.md#one-time-starting-ammunition).

New worlds get no free minerals, salvage or planetary inputs. Mining, refining,
salvage flights, production and funded buying must supply factories. Existing-world
cleanup is off until an operator reviews a receipt-proven dry-run manifest; it
leaves mixed stock, issued equipment, transit cargo and player orders alone.

### Once-per-slot correction of our rebuild or fit allocation error

Issue #257 owner decisions S1 and 3 October 2026 retain two local spare fits per pilot and surplus-only
fetching. A grounded pilot with a recorded unfulfilled initial entitlement, or a
genesis address at another home plus an intact orphan-return receipt there, can
receive a generated correction at its current home, once per actor slot ever.
The 28 September rebuild reused actor numbers while denying those new pilots
their current-world entitlement. Personal identity continuity is not required:
`our-error-rebuild-or-displacement` describes that evidence honestly.
Recorded destruction, consumption, incomplete returns, retirement replacements and unclear history do
not qualify. An empty shelf alone never proves an allocation error.
An earlier world's loss under a reused actor number, without this pilot's loss
counters or a loss in the current world epoch, is unclear and receives no grant.

The correction restores three copies of the current validated doctrine, minus
this pilot's complete issued or reserved fit already held at that home. Shared
available stock is not counted as that pilot's property or debited to fund the
grant. The old station's stock and receipts remain unchanged. Genesis spares are
fungible faction stock; an old return receipt proves a credit, not that those
individual items remain unused today.

Credit, issue and receipt commit through the existing stock transaction. The
durable operation token `fit-recovery:1:<actorID>` binds the actor slot, across
every world epoch and corporation. Earlier epoch-scoped correction credits also
consume that slot; permanent custody retains the claim after detailed receipts age out.
The receipt includes the classification, evidence, full entitlement, held items
and generated item manifest, including the original world creation time as evidence.
Restart or a lost commit reply cannot re-grant it.
If stock committed before the actor save, replay restores its current-home draw
address and issued custody from the durable receipt without adding goods.
If ordinary orphan reconciliation already returned that pending issue, drawing
skips all settled generations and spends the same generated stock once again.
Later rebuilds, home or employer changes retain a `requires-freight-or-review` flag rather
than granting another correction. Current population reconciliation preserves
retained pilots' employer/home and settles outgoing custody before minting a
different replacement identity; it does not silently reassign their equipment.

Fresh genesis still grants each new pilot one complete issue plus two local spares
at that pilot's home. Genuine losses continue to require actual manufacturing,
procurement or freight. The correction neither relaxes reserve protection nor
provides a recurring reserve refill.
Ordinary genesis fulfills a recorded missed growth entitlement under its original
receipt; the recovery pass sees that pending credit and cannot grant it again.
If the pilot already drew its complete fit before that entitlement was recorded,
only its two spare fits are generated.
A saved growth flag cannot mint a new entitlement after an employer move, loss,
or unresolved custody history.

Population startup keeps its prepared identities private until stock initialization
and the remaining startup steps complete. A returned stock-flush failure leaves
that step pending; a later pass retries the same population without repeating
mining setup. Recursive startup and population reads cannot bypass the fence.

Fulfilled replacement orders credit the equipment they previously debited from faction custody
at their actual delivery station. That transfer is not a manufacturing receipt or a new market
purchase. New supply comes from input-consuming manufacture, a funded market order and physical
collection, or a delivered freight transfer.
Credits have durable operation identities, including retries after a crash between stock settlement
and saving the demand. Transfers debit their source at departure and credit the destination only
after delivery; a lost transfer stays lost. Reserving, issuing, cancelling, returning and losing a
fit all retain their settlement identity. Each corporation's local inventory and settlement records
share one SQLite row in the existing corporation-stock table.

Physical cleanup saves the surviving ship's damage, module condition and loaded ammunition.
Materialization restores those values before broadcasting the ship. Destroyed drones reduce the
remaining bay and cannot be relaunched out of nothing. At a supported home base, damaged survivors
wait five minutes for base repair. Rearming consumes missing ammunition and drones from that
station's stock. A ship retains its damage while repair or rearming is unavailable. An ordinary
route endpoint can supply ammunition but is not automatically a repair base.
A rearmed survivor can return home while still damaged, rather than becoming stranded at that endpoint.

When local rearming stock is short, the existing replacement-supply pipeline requests a complete
kit. This can procure more than the survivor needs; the remaining hull and fittings stay in local
stock. Automatic faction-shipyard and smuggler hull grants are suppressed while finite corporation
stock is enabled. The former unlimited pirate supplier and free public-seed intake cannot create
new private stock; already paid or withdrawn pending handoffs still settle once. Unsupported recipes
or absent offers leave a visible shortage and may ground a pilot.

The cost is quieter space when supplies run out, initial migration work, and durable settlement
records that grow with activity. Each corporation retains its latest 1,000 detailed local receipts;
operation identities remain after receipts age out so an old delivery cannot be credited again.
No player inventory, market reseed or client-cache changes are required.

The implementation is covered by stock, recovery and world-departure tests, including a real
gameStore restart during transfer settlement. This is not a live play-test.

The sections below are historical and describe the earlier implementation. Where they describe a
shared per-hull reserve, unlimited supply or stock added by migration, the finite-deployment rules
above supersede them.

## What it replaces

Nothing owned anything. A living-universe pilot carried three counters — `tripsCompleted`, `losses`,
`replacementCount` — and a destroyed ship incremented a number while an identical hull appeared. A
pilot that lost a Machariel undocked in a Machariel. There was no scarcity anywhere in the loop, so
the economy above it had no customer: manufacturing produced into nothing, and mined ore had no
destination.

## The decision behind it

Clogs settled this on 2026-08-29.
Three options were measured; **Option C won: the corporation owns the ships and blueprints, a pilot
is issued one and returns or loses it, and a pilot owns nothing personally.**

The thing Option C gives up, recorded so nobody reopens it by accident: **"my ship" is never a thing
in the world.** If salvage, contracts or loot with a pilot's name on it ever matter, this is the
option that has to be undone rather than extended. That was chosen knowingly.

## The unit is a corporation's stock, not a pilot's inventory

This is what keeps the table small. Dhaginator's `law33_asset_instances` is a row per hull, module,
rig, charge, drone and cargo stack, each owned by a named pilot. Here it is **one row per
(corporation, hull)** carrying three numbers:

| Field | What it answers |
| --- | --- |
| `onHand` | Hulls on the shelf, available to be drawn |
| `issued` | Hulls out with a pilot, still corporation property |
| `lost` | Hulls destroyed, gone for good |

A world of 400 pilots is a few hundred rows rather than tens of thousands. `deficits` is a fourth
number and is described below.

`server/src/space/npc/ambientTraffic/livingCorporationStock.js` owns the table
`livingCorporationStock`, classified `in-space` in `tableOwnership.js`, role `world` in
`persistenceRoles.js`, and SQLite-backed like every other runtime table.

## A loss is not a return

The two paths differ in exactly one way, and it is the whole reason a corporation can run out:

- A **returned** hull leaves `issued` and goes back to `onHand`. It can be drawn again.
- A **lost** hull leaves `issued` and increments `lost`. It does not come back.

## The draw, and the refusal

A pilot asks its corporation for a hull and **the answer can be no.** Two ways to be refused:

- `STOCK_NOT_HELD` — this corporation has never held this hull.
- `STOCK_EMPTY` — it holds it and is out of them.
- `PILOT_SKILL_TIER_TOO_LOW` — the pilot has not earned it.

The tier check uses `roleTaxonomy.skillTierRank`, which returns -1 for an undeclared tier. **The
requirement is read off the doctrine, not off a pilot.** That distinction is load-bearing and was a
bug during the build: a role's pilots are deliberately spread across the tiers, so taking the
requirement from whichever pilot was stocked first refused hulls to the greener pilots flying the
same fit — three of forty, on a forty-pilot population. All 240 doctrines authored before the
`skillTier` axis existed declare nothing, which is what keeps them drawable by anybody.

### What a refusal actually does

In order, on losing a ship:

1. Ask for the hull the pilot is entitled to. Granted — it flies its own fit again.
2. Refused — **drop to the fallback fit and ask for that.** This is the trigger the fallback fit was
   built for; `2026-08-29-no-pilot-has-a-fallback-fit` recorded that the stock check would replace
   its trip countdown, and it has.
3. Refused again, or no fallback declared — the hull is issued anyway and the shortfall is receipted
   as a **deficit**.

Step 3 is a floor, and it is deliberate. The alternative is a route that stops running, and nothing
in the tree produces hulls into corporation stock on its own schedule yet. A deficit is counted and
receipted rather than passing silently, so "how often was the ledger's no overridden" is a query
rather than a guess. Grounding the pilot until stock arrives is the truer economy and is filed
separately — it needs the departure path to be able to refuse, which is a change to the flight
machine rather than to the ledger.

**Recovery is a stock question too.** With the ledger on, a pilot flying its fallback keeps flying it
until its corporation can actually supply its own hull again, at which point the fallback goes back on
the shelf. With the ledger off, the old fixed trip countdown is unchanged.

## Receipts

Every hull movement writes a row naming the **authority** that moved it and the **reason**. The
decision item records receipt discipline as not in question under any of the three ownership options,
so it shipped with the ledger rather than after it. Kinds are `genesis`, `production`, `draw`,
`return`, `loss` and `deficit`, and the ring is bounded by
`livingUniverseCorporationStockReceiptMaxRows` (20,000) because a busy world writes one per loss.

A refused draw writes **no** receipt, because nothing moved. A genesis pass that granted nothing
likewise writes none — otherwise every restart would read as a production run.

## Where hulls come from

Two authorities credit stock:

- **Genesis**, at `livingUniverseRuntime.initialize()`.
- **The living economy**, when a replacement demand it raised is fulfilled. That is the credit half of
  the loop: a loss debits stock in `livingUniverseRuntime` and production credits it in
  `livingEconomyRuntime`. It latches on `stockCreditedAtMs` on the demand, the same idiom the value
  accounting beside it uses, so a demand cannot be credited twice across a restart.

This is what gives manufacturing a customer for the first time.

## Migrating a played world

**There is nothing for an operator to run.** Genesis reads what the population is *already* flying and
makes the ledger agree with it: every hull a pilot holds becomes owned by that pilot's corporation,
issued to that pilot, and receipted as genesis, plus a reserve of
`livingUniverseCorporationStockReserveDepth` (default 2) spare hulls per corporation per hull type.

Idempotency is keyed on the **actor**, not on a global flag — `actor.stockDrawn` records that a pilot
is holding corporation property and persists with the actor. So a restart grants nothing, and a
population resize stocks and issues only the pilots it minted. Both are pinned by tests.

Downgrading costs the ledger and nothing else: the actor counters it was built beside are untouched,
and with `livingUniverseCorporationStockEnabled` false the replacement path is exactly what it was.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `livingUniverseCorporationStockEnabled` | `true` | Off, a lost ship is replaced out of nothing |
| `livingUniverseCorporationStockReserveDepth` | `2` | Spare hulls genesis stocks per corporation per hull |
| `livingUniverseCorporationStockReceiptMaxRows` | `20000` | Receipt ring size |

## What it costs to watch

Five counters on the living-universe metrics, and the one worth watching is `stockRefusals` — the
number of times a corporation could not supply a pilot the hull it was entitled to. That is the
shortage the economy is meant to answer. `stockDeficits` is the subset where the pilot had no fallback
either and flew anyway.

## Tests

`server/tests/livingCorporationStock.test.js` is the ledger's own arithmetic against a scratch
repository, in the fast lane — the refusals, that a loss is not a return, receipt discipline, the
bounded ring and genesis idempotency.

`server/tests/livingCorporationStockRuntime.test.js` is the wiring, in the world lane: that a real
population gets stocked and issued, that genesis is idempotent across a restart and a resize, that
losing a ship debits the corporation that owned it, and that running a corporation dry produces a
refusal an operator can see.

## A refused pilot waits for a hull instead of flying an imaginary one (2026-08-29)

The ledger shipped able to answer no, and nothing happened after the no. If a corporation had no
hull and the pilot had no fallback fit to drop to, the hull was **issued anyway** and the shortfall
receipted as a `deficit`. That floor was deliberate — nothing in the tree stocks hulls on its own
schedule, so a final refusal would idle a route indefinitely — but it meant the scarcity was real in
the ledger and invisible in space. And because none of the 240 authored doctrines declares a
fallback fit, on a played world *every* unsuppliable loss reached that branch.

`livingUniverseCorporationStockGroundUnsuppliedPilots` turns the floor off. With it on,
`issueReplacementHull` returns `grounded` instead of taking the deficit: the pilot is marked
`awaitingStockShipTypeID`, holds no hull, and its flight waits at the next station it reaches,
retrying the draw every replacement interval until the corporation can supply one.

### Where the hold went, and why not where the item said

The item that asked for this named `scheduleVirtualDeparture` and flagged the risk: whether its
callers tolerate it declining. They were never asked. The hold is a fourth entry in the list of
station holds `tickVirtual` already runs at `PHASE.DOCKED`, beside the three the living economy
owns — so no existing caller changed, no function grew a new failure mode, and the idiom is the one
`shouldHoldReplacementFlight` already proved.

It wakes on `getVirtualReplacementMs()` rather than on the economy watchdog, because it is the only
hold that can last indefinitely and a hull arriving is a faster event than a freight job being
planned. The retry happens *inside* the hold predicate, so a flight leaves on the pulse its stock
arrives rather than on the one after.

### What it does not do

**The leg the pilot was already flying finishes.** A loss happens in transit; the flight is repaired
with a replacement delay and carries on to its destination, and the grounding bites at the next
departure. Unwinding a virtual flight mid-transit is a much larger change than this gate is worth,
and the wart is bounded at one leg.

**Nothing has watched this on a live world.** Every case is a unit test against an emptied shelf. A
population where one corporation runs dry for hours is a thing to observe with the gate on before it
becomes anybody's default — which is exactly what the gate is for.

### Settings and counters

| Setting | Default | What it does |
| --- | --- | --- |
| `livingUniverseCorporationStockGroundUnsuppliedPilots` | `false` | On, an unsuppliable pilot waits instead of flying a deficit hull |

Three counters: `stockGroundedPilots` (pilots that started waiting), `stockGroundedPilotsReleased`
(pilots a delivery put back in a hull) and `stockGroundedFlightHolds` (departures declined). With the
gate off all three stay zero and `stockDeficits` behaves exactly as before.

### Tests

`server/tests/livingCorporationStockGrounding.test.js`, seven cases in the world lane. The first
proves the gate off changes nothing. The last that matters drives the real `tickVirtual` on a docked
flight and asserts both halves — that it does not undock with a grounded pilot, and that it does
undock once the hull is credited. A hold that never released would pass the first half alone.
