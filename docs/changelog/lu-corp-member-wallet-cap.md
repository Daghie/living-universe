# LU Corp member wallet cap

LU Corp's NPC members earned far more than they could ever spend, so ISK piled up in their wallets
and left the corp. The corp now pays a member only while its wallet is under a cap. The code is
`server/src/_secondary/playerCorporations/playerCorpWalletCap.js` and the pay paths that ask it.
Ported from the Dynamic Corp mod (member wallet cap, steps 1 and 2).

## The cap

- **Twice the dearest ship and fit the member can fly**, priced at cost as the member would buy it
  from the corp (`playerCorpPurchases.js`, [member ships](lu-corp-member-ships.md)). The rungs
  looked at are those the member could be issued: its career ladder (a Hauler pilot's own ships) and
  its branch ladders, open and with a fit. "Can fly" is the ship-order test: its skills fly the fit
  and the fit goes online.
- **A fresh recruit** that flies none of them gets the cheapest rung of its own ladder.
- **Worked out at the member's ship review and on a career change, never on a view or a payment.**
  Rungs are tried dearest first and a rung's price is kept 15 minutes for the whole corp. The figure
  is saved on the member row (`walletCap`) and rewritten only when it changes: an unchanged hourly
  rescan writes nothing. While the market has not answered for a price, nothing is saved and the
  member is tried again a minute later, up to five times.
- **Per corp.** The saved figure names its corp; a member that changes corp has no cap in the new
  one until its next review there.

## The gate

Every path that pays a member from the corp asks the gate once, before its corp debit, and saves
the answer on its own record, so a restart or retry never asks again and never changes it.

- **Under the cap: paid in full**, even when this payment takes the wallet over it.
- **At or over: nothing moves.** Debt does not lower the cap, so a member over it that owes the corp
  is not paid either.
- **No cap known (nothing priced) or the row or wallet unreadable: paid**, logged once per member
  and hour (`[walletCap]`).
- **No member row in the paying corp: not paid.** Real players and My Crew pilots have no member
  row; paths that pay them too (op shares) hold only at the cap.

| Path | Held at the cap | Where the decision is kept |
|---|---|---|
| Job wage | No wage; nothing owed, nothing debited | `/wagesHeld/<corpID>` mark under the job key; a paid wage has its owed record |
| Ore buyback | Ore stocked in the corp hangar unpaid ("stocked unpaid in the corp hangar") | The window's buyback, fenced before the debit |
| SRP | Claim closes "kept: wallet at cap", unpaid | The claim, fenced before the debit |
| Reprocessing tax | The member pays the tax itself; one that cannot is passed over | The reprocessing intent |
| Op profit share | Share stays in the Master Wallet (`heldAtCap`) | The op's payment plan, saved before any payout |

Not gated: the join bonus, refunds and reversals, market sales, simulated income, stock EveJS flows,
legacy op shares (paid from the op's own bounties) and anything planned before the update.

## The window

- Member page: a **Wallet cap** figure beside the wallet (warning colour at the cap) and an
  **At cap: pay held** chip.
- Fits & ships: the fit that sets the cap is marked **CAP**, with a line naming the hull.
- Finance: **Members at wallet cap: N**.

## Files and tests

- New: `playerCorpWalletCap.js`. Changed: `playerCorpMemberShips.js`, `playerCorpMemberService.js`,
  `members/memberDetail.js`, `playerCorpPurchases.js`, `market/memberPrices.js`,
  `market/realMarket.js`, `careers/corpLadders.js`, `playerCorpMemberStore.js`,
  `playerCorpWallet.js`, `jobs/wages.js`, `jobs/industryWorker.js`, `jobs/reprocessForJobs.js`,
  `playerCorpSimulation.js`, `playerCorpPrograms.js`, `playerCorpOps.js`,
  `planner/planningRuntime.js`, `wiring.js`, `luCommand/client/corpWindow.py`, and
  `gameStore/sqliteStore.js` (`wagesHeld`).
- Tests: `playerCorpWalletCap` (figure, gate, wages, SRP, reprocessing, two players, a corp
  change), `playerCorpSimulation` (buyback), `playerCorpCombatOps` (op shares) and the window check.
