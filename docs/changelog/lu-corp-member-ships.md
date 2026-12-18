# LU Corp members buy their ships

How LU Corp's NPC members pay for the ship kits the corp builds for them, and how their debt to the
corp is repaid. The code is under `server/src/_secondary/playerCorporations/`. Ported from the
Dynamic Corp mod (corp economy step 3), without its cross-training and cash budget steps.

## Buying the kit

- **What is bought.** The whole kit a member takes from the corp hangar for a ship order: hull,
  modules, charges, drones and cargo (`ships/kitTaker.js`). A refit pays only for what it adds.
  Nothing comes back for what goes back to the corp.
- **The price is cost** (`market/memberPrices.js`): each item's blueprint materials at market value
  (the 30-day average seen, else the last bid, else the catalog price) over the units a run makes,
  plus the wage paid per unit built over the last 7 days (`/buildWages/<corpID>`, recorded at each
  manufacturing job's wage). An item with no blueprint or with unvalued materials costs its own
  value. One with no value at all is issued free and shown as "unpriced". Blueprint ME is ignored,
  so a built item's price is an upper bound by up to about 10%.
- **The wallet pays first.** Only while the member holds nothing in the member ledger but its kit or
  an op: sale-run proceeds and the reprocessing tax pass through the wallet while their work holds
  it. A member that runs PI keeps back its last 7 days of PI costs (the `raw:pi-` entries of its
  wallet journal) and any setup or change fee still open on its colonies, so a kit never takes the
  money its colonies need. The rest is a loan.
- **One debt per member, capped at 1 bil ISK.** It sits on the member's wallet row
  (`playerCorpWallet.js` `debt`), so balance, debt and what the corp is owed change in one row write.
  Only a member with no ship it can fly when the kit is charged has what would pass the cap written
  off, whatever the order: one that lost its ship while an upgrade waited is shipless too.
- **Over the cap.** An upgrade or second ship waits (`DEBT_CAP`, "would take its debt over the
  cap"). A member with no ship gets the cheapest step of its ladder that does its job. An order
  already paid for is never dropped or re-priced. The order check counts what the charge may take from
  the wallet, its balance less the PI reserve; only a member ledger hold (a sale run) is left out, so
  such a member can take a kit it cannot pay for yet, and so can one whose debt or PI costs rose after
  the take: that charge is refused (`PLAYER_CORP_DEBT_CAP`), nothing is written off, and the taken ship
  waits on its order until a later docked review charges it, once the hold clears or the debt falls.
  The wait is not a failed review: its pickup settles, the rest of the review runs, nothing is taken
  again, and the warning is logged once per order. A new ship that has waited a day goes back to the
  corp and its order closes, so a kit never stays out of stock; a refit keeps waiting. A waiting ship
  that is gone before it is charged closes its order, and a new one is placed. A kicked member's
  waiting ship goes back to the corp with its other ships.
- **Only active NPC members of the charging corp pay.** Real players and My Crew pilots have no member
  row and are never charged. A debt is the corp's that lent it: a purchase for another corp starts a
  fresh debt, and that corp's payments repay nothing of the old one.

## Repaying

- **Every corp payment to the member repays the debt first**, all of it until the debt is paid: job
  wages (`jobs/wages.js`, including an owed wage settled later), op profit shares
  (`playerCorpOps.js`), the ore buyback and SRP. Only the incoming amount repays, never the balance
  already held. Bounties are the member's own. The wallet entry keeps the whole amount and notes what
  repaid the debt.
- **SRP covers bought ships.** The payout repays the debt first. A lost bought hull is the member's,
  so it is no longer a corp hull cost. A kit charged 0 ISK (all unpriced, or a take from before kits
  were bought) is not a bought hull: its loss is the corp's cost and files no SRP claim.
- **Collecting.** What the wallets owe the corp (paid purchases, repayments) goes to the master wallet
  in one batch per member and corp (`playerCorpPurchases.js`). The batch is pinned on the wallet row
  before it moves, credited to the master wallet and cleared. A crash replays the same
  batch. A batch whose credit fails is parked and tried again 5 minutes later, while the member's
  other corps are still collected. A boot sweep collects every member that owes.
- **LU command IDs.** LU's wallet authority answers a command ID with its first answer for ever,
  refusals too. A batch the corp wallet refused is credited again under
  `attemptCommandID(batchKey, attempt)`. A credit that threw, or answered anything but ok or a
  definite refusal, may have landed: it keeps its ID and the log says "fund move of N ISK unsure".
- **Member payments.** What members pay raises the master wallet, so the reserve and the blueprint
  fund see it. The Finance page's "member payments, 7 days" is summed from the member wallet rows
  (wallet payments for kits and supplies, and repayments), not from a separate ledger.
- **Loans and write-offs** are neither income nor cost.

## Safe takes

- A take pins what the member owned at the station before anything moves (loose items, and for a
  refit what the ship carried) on the order, and charges only what came from the corp. Every retry
  prices the same.
- The taken ship is recorded on the order before the charge and on the bought line, so a take whose
  hangar row never landed (a refused charge, a failed save, a crash) is finished by the next docked
  review, never taken again. A ship that is gone closes the order with a warning.
- LU's own restart recovery (a fitted hull of the kit's type in the member's hangar that is not on
  its row) answers with the same station, contents and pinned snapshot, so the kit is priced as an
  uncut take would be. With no pin, the take began before kits were bought and is not charged.
- A new-ship take that fails part way hands back what it took from the corp.
- Ships on the member's row are never taken as a kit's hull.

## The backup ship

- **On an upgrade** a member keeps its best other career ship as a backup (among equals the one it
  was flying, then the newest) and returns the rest, so it holds at most one backup. A later upgrade
  gives the older backup back. Nothing is charged or credited for it.
- **Worked out, not stored.** The backup is the best-ranked real career ship after the member's main
  one, read from the hangar row each time. Only a ship of a step of its own ladder can be the backup:
  an old ship of another career goes back on the upgrade. A backup flying after a loss is the member's ship again.
- **After a loss** the pod lands and the member flies the backup while the replacement comes: an
  upgrade order back to the step it held (a held step counts on the fit's skills alone, as for a
  grounded member), a new loan on its debt, or waiting at the debt cap.
- **Not every ladder.** A Miner ladder with several fits a step, a Hauler pilot's ships and branch
  ships keep their own returns.
- **Returning a ship is owner-safe and idempotent.** A ship already back in a corp office moves
  nothing, and a ship another pilot owns is never touched. A member's row drops ships it took and no
  longer owns before the backup is picked, and before a landed pod picks its ship.

## Supplies

- **Members buy their supplies too:** the reloads and other consumables the corp hands them after
  their kit (`jobs/ammoUse.js`, the Consumables division), at the same cost and on the same wallet
  then loan rules, under the same 1 bil cap. Only the load drawn for a ratting work window is charged,
  to the member that flew it. A fleet op's or roam's fight draws (`onFight`) are not charged, nor is
  the docked rearm of an issued hull. Only active NPC members of the corp pay.
- **Charged once, for what was taken.** Each draw event is saved with `charge: true` before stock is
  taken. Only the draws actually taken are charged, once, under `buy:ammo:<corpID>:<event>`. Events
  from before the update have no `charge` and are never charged.
- **A refused charge** is tried again when the window is replayed, and when the planner reads the use
  (`usage()`) at most every 10 minutes per event; the buy dedupes on its key. An event whose charge keeps being refused is kept up
  to 30 days, then dropped. The buy carries the draw's time: the wallet remembers each supply key's
  time and the latest time of a key cut from its list, so a retry whose key is no longer remembered,
  for a draw no later than that, is settled uncharged rather than charged twice.
- **Durable first.** The wallet buy is handed to the save journal (the members table's non-blocking
  handoff fence, `store.handoffWallets`) before the event is marked charged in the planning table.
  A pending answer leaves the event uncharged; the next try buys again under the same key (a
  duplicate), fences again and then marks it charged. The game thread never waits on a flush.
- **Own lists.** Supply buys keep their own keys (the last 200) and daily totals (8 days) on the debt,
  and are not journaled, so frequent reloads never push kit purchases or repayments out of the
  member's lists. They start no collect of their own: the next wage, buyback or kit collect, or a
  sweep every 30 minutes, takes them to the corp in one batch. The sweep collects only the members
  whose supplies took ISK since the last one (a collect that fails stays for the next sweep) (kept in memory; the boot sweep, which reads every member,
  covers what a restart loses).
- **Without purchases** (they failed to start), supplies are handed out free, and the log says so once.

## The window

- Member figures: "Owes the corp".
- Fits & ships: the backup ship is marked "Backup"; a "Bought from the corp" card (owed, written off,
  paid back in 7 days, supplies bought in 7 days,
  the last five purchases).
- Finance: a "Member debt" card (owed and by how many members, paid back and written off, member
  payments in 7 days).

## Existing worlds

- Ships issued before the update are never charged, and members keep them with no debt.
- An order placed before the update but taken after it is charged.

## Rows

- The debt rides on the member wallet row (`playerCorpMembers` `wallets`, one row per member): the last
  20 purchases, the last 200 purchase keys, the last 200 supply keys and 8 daily supply totals, and the
  pending entries, which the next collect takes (a kit, wage or buyback at once, supplies within 30
  minutes). A
  pending list is never cut: past 500 entries the oldest two of one corp fold into one.
- `/buildWages/<corpID>` is one row per corp in `playerCorpPlanning`'s per-corp list. It holds only the
  types built in the last 7 days, each with at most 50 samples that carry their job key (about 3 KB a
  type at most); every write drops older samples and types left with none. LU's row split has no
  nested rows for this table, so a manufacturing wage still rewrites the corp's whole row.

## Files and tests

- New: `playerCorpPurchases.js`, `market/memberPrices.js`. Changed: `playerCorpWallet.js`,
  `playerCorpMemberShips.js`, `playerCorpMemberService.js`, `playerCorpPrograms.js` (SRP),
  `playerCorpSimulation.js` (buyback), `ships/kitTaker.js`, `jobs/wages.js`, `jobs/industryWorker.js`,
  `jobs/jobBoard.js`, `playerCorpOps.js` (op shares), `planner/planningRuntime.js`,
  `wiring.js`, `luCommand/client/corpWindow.py`, and `gameStore/sqliteStore.js` (`buildWages`).
- Supplies: `jobs/ammoUse.js` (`onDrawn`), `playerCorpPurchases.js` (`buySupplies`) and
  `playerCorpWallet.js` (`supplies`, `supplyKeys`).
- Tests: `playerCorpAmmoUse`, `playerCorpMemberDebt`, `playerCorpMemberPrices`, `playerCorpBackupShip`, `playerCorpMinerVariants`,
  `playerCorpShipPickups`, `playerCorpShipOrders`, `playerCorpWages`,
  `playerCorpHullLoss`, `playerCorpKitsOnQueue`, `playerCorpPlanningRows`, `playerCorpMultiPlayerCorp` (two players in one corp, a player who changes
  corp) and the window check.

## Still open

- If fitting fails after some modules are already in slots, before any charge, a retry can draw a
  second module set. Corp modules go to the member; no ISK is created or lost.
- A kicked member's debt is ignored; its ships go back to the corp as before.
