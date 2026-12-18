# Living Universe on EVE.js 0.12.7

`PENDING`, 2026-09-03. `git merge upstream`, 123 files, 8 conflicts.

The first upstream release carried across by merge rather than by hand. `docs/PORTING.md` predicted
this would work — `main` begins at `stock-0.12.6`, one commit of pristine EVE.js with the whole port
on top of it, so git has all three sides it needs — and it did. The 0.12.3.1 → 0.12.6 port took
weeks of per-file diff3. This one was eight conflict hunks.

## What upstream changed

123 files, and the parts that touch Living Universe directly:

| Area | What moved |
| --- | --- |
| `space/runtime.js` | `isTargetLockRangeValid` became `getTargetLockRangeDecision`, returning `{ desiredRange, actualDistance, projected }` instead of a boolean. |
| `space/npc/nativeNpcService.js` | New `shouldSuppressNativeNpcSlimName` — a slim name equal to its canonical type name is suppressed so the client localizes it. |
| `services/market/marketProxyService.js` | The buyer escrow record is read once and hoisted rather than fetched twice. |
| `space/combat/killmailTracker.js` | Relocated wholesale. No semantic change to the block LU owns. |
| `services/config/configService.js` | New `resolveSessionCharacterID` in `_shared/sessionIdentity`. |
| `space/npc/npcBehaviorLoop.js` | Now reads `config` directly. |
| `tools/` | Content packs, a mission-reset tool, and a `dungeonClientContent` static table. |

## The eight conflicts

Six were mechanical — two sides adding different things next to each other, resolved by taking
both. Two were real.

### The target-lock range decision

Upstream refactored the boolean into a structured decision. Living Universe had added an option to
the same method: `useLiveRange` skips the command-time projection for the per-tick maintenance
sweep, which is where it cost 96 of the tick profile's 130 seconds —
[the numbers](fleet-tick-profile.md).

Resolved by keeping upstream's shape and threading LU's option through it. `getTargetLockRangeDecision`
takes a fourth `options` argument; when `useLiveRange` is set it reports `projected: false` and the
live surface distance, and `isTargetLockRangeValid` forwards its own options down. Acquisition
(`addTarget`, `finalizeTargetLock`, an Auto Targeting System) still pays for the projection, which
is where it was always earning its cost.

### The market's NPC counterparty

Upstream guards the player-escrow path with `isSeedBuyOrder`. Living Universe widened that to
`npcCounterpartyOrder` — seed orders *or* living-economy ones, because the living economy places
buy orders no player holds escrow against. The wider guard is kept, over upstream's hoisted
`buyerEscrowRecord`.

## Line endings

The guard was bypassed for the merge commit, and that is the only time it should be.

Upstream re-ended 123 files in this release — `killmailTracker.js` went pure CRLF to pure LF,
`database-creator.js` the same, `postWarpDemotion.js` the other way. The guard measures against
`HEAD`, so it reads every one of those as a flatten and its automatic repair rewrites upstream's
bytes back into Living Universe's conventions. That is the wrong answer for a vendor merge: the
whole point is to take upstream's file.

What was done instead, on all eight hand-resolved files: check against **both** parents with
`--rev`, and use `restore-eol.js` against each in turn so every unchanged line keeps the ending of
whichever parent contributed it. `runtime.js` keeps LU's 33 LF-only lines inside an otherwise pure
CRLF upstream file; `killmailTracker.js` keeps LU's 208 in an upstream file that is otherwise pure
LF. Neither reading is a flatten, and neither would have survived the automatic repair.

## What is not done

`dungeonClientContent` is a static table new in 0.12.7. It is classified in `tableOwnership.js`
because upstream classified it, but it is not in a game database generated for 0.12.6, so
`tableOwnershipGuard.test.js` fails its no-stale sweep until the database is rebuilt. That is the
one failing case in the fast lane; the other 1,610 pass, as do all 349 panel cases.
