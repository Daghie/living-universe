# Retiring the NPC world

The territorial rework changed what a corporation's home is, where its pilots live and which hulls
it holds. None of that reaches a world whose population was minted under the old rules — the
persisted actors and flights are re-adopted on boot, so an existing world keeps the shape it was
built with. The decision was to **retire the NPC population rather than relocate it**, and let the
next boot mint a new one under the new rules.

That is a deletion in a played world, which is the one operation nobody gets to review afterwards.
So the workflow is built to refuse. Every gate below is something the tool checks itself; none of
them is a step you promise you did.

**Players keep everything.** Characters, corporations, wallets, market orders, industry jobs,
killmails, bookmarks and every item in every hangar are out of scope and are named as preserved in
the tool's own output. Player-hired crews are the exception that needs work rather than an
exception to the rule: they are retired, and the settlement that retires them hands back the cargo,
the ships and the money first.

**You will need to rehire your crews afterwards.** That is the cost of this change, and it is the
one thing a player notices.

### Startup refuses an obsolete population

An existing population with an old revision or territory version refuses startup.
It is not deleted or migrated automatically. Revision 19 changes freight fleet
composition and removes population filler, so use this reset workflow before
starting an older world with the new code.

The reset settles hired crews, clears NPC stock and physical residue, and records
its backup checks. Unsupplied pilots remain grounded under the finite-supply rules.
A newly created world starts with the current fleet plan without needing a reset.

---

## The short version

From the repository root, [ResetNPCWorld.bat](../ResetNPCWorld.bat) opens the same workflow as a guided Windows wizard.
It can inspect the current seed, settle crews, run a population-only preflight, or execute either
the population reset or the wider economy reset. Pass a database path as its first argument when
you are targeting a different world. It never starts or stops the servers, and does not delete
anything until the preflight passes and you type the activation phrase.

The .bat is only a launcher — it finds Node, checks the save file is there, and runs
`reset-npc-world.js wizard --menu`. The menu, the four-step ordering and the backup policy are all
in `tools/living-universe/resetWizard.js`, so the same guided workflow runs anywhere Node does:

```
node tools/living-universe/reset-npc-world.js wizard --menu
```

`wizard` without `--menu` is the four steps once, for a run that is not being driven from the menu.

It does take backups. `lu-backups/`, beside the .bat and ignored by git, holds the newest five,
each with a sidecar `.json` naming the world it came from; the wizard offers to take one, to use a
file you already have, or to go without, and `--no-backup` turns the three backup gates into
warnings. Menu options 6, 7 and 8 take, list and put back a backup outside a reset entirely.

**Order matters, and the wizard's order is deliberate.** Crew settlement comes *before* the backup,
because settling moves ISK and cargo — and even the preview boots the game store, which flushes its
cache on the way out. A backup taken before that step is older than the save file by the time the
gates run, and the wizard dies on `BACKUP_STALE` holding a backup it took itself thirty seconds
earlier. Backing up last makes that unreachable rather than merely unlikely.

```
# 1. Stop the server.
# 2. Look at what would happen. Read-only; changes nothing.
node tools/living-universe/reset-npc-world.js inventory

# 3. Settle every hired crew. Returns cargo, ships and owed ISK.
node tools/living-universe/reset-npc-world.js settle --dry-run
node tools/living-universe/reset-npc-world.js settle

# 4. Back up, after the settlement and not before it.
node tools/living-universe/reset-npc-world.js backup
BACKUP=$(node tools/living-universe/reset-npc-world.js backups --latest-path)

# 5. Check every gate at once.
node tools/living-universe/reset-npc-world.js preflight \
  --backup "$BACKUP" --activate "retire the npc world"

# 6. Do it.
node tools/living-universe/reset-npc-world.js execute \
  --backup "$BACKUP" --activate "retire the npc world"

# 7. Start the server. The new population is minted on boot.

# Changed your mind afterwards:
node tools/living-universe/reset-npc-world.js backups
node tools/living-universe/reset-npc-world.js restore --yes   # newest, or --from <file>
```

On a world you do not mind losing, `--no-backup` replaces `--backup <path>` on steps 5 and 6. The
backup checks still run and still report; they stop refusing. The run's audit record says
`backupSkipped: true`, so a reset that went ahead without a safety net says so afterwards.

`restore` takes a `before-restore-` copy of the world it is about to replace before it replaces it,
so changing your mind twice costs nothing. It also deletes the `-wal` and `-shm` files beside the
database, which is the step a hand-rolled restore forgets: leave them and SQLite replays the old
world's tail over the restored file. Retention is per kind — five backups and five safety copies —
so one restore cannot quietly evict four deliberate backups.

---

## What it clears, and what it does not

Two scopes. `population` is the default and is what the rework needs.

| Scope | Cleared | Why |
| --- | --- | --- |
| `population` | `npcRuntimeState`'s `livingUniverse*` documents | The persisted population: actors, flights, encounters, meta. |
| `population` | `livingCorporationStock` | Hulls issued, on hand and lost, plus the deployment genesis plan. |
| `population` | `npcEntities`, `npcModules`, `npcRuntimeControllers`, `npcCargo`, `npcWrecks`, `npcWreckItems` | Physical residue on grid belonging to pilots that will not exist. |
| `economy` | `npcRuntimeState`'s `livingEconomy*` documents, `livingEconomyEventJournal` | The living economy's own runtime record. |

`economy` is opt-in (`--scope economy`) because an economy wipe discards NPC production history a
player may have been trading against. A population-only reset leaves the economy's rows referring
to flight IDs that no longer exist; those rows are re-derived rather than repaired, and the economy
recovers on its own. Take the wider scope when you want a clean economic slate, not by default.

`inventory` prints the preserved list beside the cleared list, every run, so the tables that are
spared are visible rather than merely absent from the other list.

### The two genesis grants behave differently, on purpose

Both are "one-time initial stock", and the reset has to leave each of them able to run exactly once
and no more.

- **The hull stock ledger's deployment genesis** keeps its plan as a row *inside* the ledger. The
  reset clears the ledger, so the plan goes with it and genesis re-runs once against the new
  population. That is the intent.
- **The blueprint library's genesis** is exactly-once against itemStore's idempotent-grant receipt
  ledger, which the reset does **not** touch. A post-reset boot finds its receipts and mints
  nothing.

So the reset checks both halves of the blueprint invariant and refuses on either failure:

| Receipts | Originals | Verdict |
| --- | --- | --- |
| present | present | Fine. Genesis will find its receipts and grant nothing. |
| absent | absent | Fine. This world has never been seeded; the first grant is still ahead of it. |
| absent | **present** | **Blocked.** The next boot would grant a second library on top of the one already in those hangars. |
| **present** | absent | **Blocked.** Genesis is convinced it has run and would never restore the missing library. |

The receipt ledger is a **row group** — `__evejsInventoryGrantReceipts` plus a separator plus the
URL-encoded receipt key, one row per corporation. Reading the parent row alone answers `{}`, which
reports a world with a full library as one that has never been seeded. That is the wrong answer in
the one direction that matters, because it is the answer that lets the reset proceed into a double
grant.

---

## The gates

`preflight` runs all of them and reports all of them, rather than stopping at the first. Six
blockers discovered one run at a time is a list nobody reads.

| Blocker | What it means | What to do |
| --- | --- | --- |
| `SERVER_RUNNING` | A process holds a live persistence lease. | Stop the server. An `active` row with an *expired* lease is a crash, not a running server, and does not block. A lease held by `maintenance` alone is another maintenance tool, not the game — `settle` used to leave one behind for its full 30 seconds and the next step read it as a running server; it now releases the lease before it returns. |
| `BACKUP_MISSING` | No `--backup`, or the file is not there, or it is empty. A folder is not a file, and pointing the flag at one lands here. | Run `backup` and let the tool take it — or pass `--no-backup` to accept the risk. |
| `BACKUP_STALE` | The backup is older than the world it protects — newest of `.sqlite`, `-wal` and `-shm`, so a backup taken before the last checkpoint counts as stale. | Take a fresh one. |
| `RESTORE_UNTESTED` | The backup did not open as a database, or holds none of the tables the reset clears. | The rehearsal copies the backup, opens it and counts those tables. A backup of a different database fails here rather than after the world is gone. |

The three backup blockers are the only ones `--no-backup` downgrades to warnings. Everything below
this line refuses either way.
| `OWNERSHIP_AMBIGUOUS` | A record could not be classified as a player's or an NPC's. | Resolve it. See below. |
| `SETTLEMENT_NOT_RUN` | Crew contracts are still open. | Run `settle`. |
| `SETTLEMENT_INCOMPLETE` | A crew is holding cargo mid-flight, so there is no settled location to return it to. | Recall the crew and let the haul finish, or cancel the reservation. |
| `GENESIS_RECEIPTS_MISSING` | The blueprint grant would replay, or would never run. | See the table above. |
| `SUPPLY_UNPROVEN` | The new population would be minted into a world with no supported fallback fit and no grounding for unsupplied pilots (grounding follows corporation stock; there is no setting for it). | Turn on fallback fits, or pass `--allow-unsupplied` to accept grounded pilots. |
| `ACTIVATION_MISSING` | `--activate "retire the npc world"`, typed out. | Type it. A flag that could sit in a shell history is not an activation. |

### Ambiguity is a blocker, not a warning

A synthetic pilot is not a `characters` row; it is an identity derived from an actor number inside
the range the V24 client accepts as a generation-3 character owner — 2,120,000,000 upward, with a
small legacy band at 2,140,000,001. Player characters this server creates sit four orders of
magnitude below that.

The classifier does not assume that gap holds. An identifier in **neither** range is reported
ambiguous and stops the run. That is what turns "the ranges are disjoint" from an assumption the
code was written under into something every run proves before it deletes anything. The same rule
covers crew contracts: one naming no owner, or an owner outside the player range, is ambiguous
rather than abandoned.

---

## Settling the crews

`settle` is the only command that boots the game store, and it does so as a `maintenance` owner so
a running world's `world` owner refuses it rather than races it. `execute` is the opposite: it
opens the SQLite file directly with no store in the process at all, because a warm store cache over
rows something else is deleting is how a "successful" run leaves half a world behind.

The handoff between them needs no file. `execute` reads the contract table itself and blocks while
a live contract remains, so *"the settlement ran"* is something it checks rather than something it
is told.

Per contract, in this order — cargo, then ships, then money, then the contract:

1. **Cargo.** Delivered loads not yet settled are reconciled back to their owner through custody's
   own return path. Anything still open afterwards is reported, never forced.
2. **Ships.** A crew flies its own hulls, minted against synthetic identities; a hull the *player*
   owns only reaches a crew through `runtimeShipItemID`, and that is the one released.
3. **Money.** The unconsumed loss escrow plus the unspent contract balance, credited with an
   idempotency key derived from the contract ID — so a retried settlement pays once.
4. **The contract**, archived with the settlement record attached, so the audit outlives the crew.

The order is chosen for what a failure leaves behind. A contract still open with its cargo returned
is recoverable by hand; a closed contract whose cargo is still in escrow is a support ticket. A
failure at any step leaves the contract open and the money where it was.

`--dry-run` reports the whole settlement and applies none of it.

---

## Recovering

The backup. That is the whole answer, and it is why three of the gates are about it — and why a run
launched with `--no-backup` has no recovery at all. `execute`
performs its deletes inside a single transaction, so a crash mid-run leaves the world as it was
rather than half-retired — but a run that *completed* and should not have is recovered by putting
the backup back, and by nothing else:

```
node tools/living-universe/reset-npc-world.js backups
node tools/living-universe/reset-npc-world.js restore --from lu-backups/world-....sqlite --yes
```

`restore` refuses outright while anything holds a live persistence lease. Unlike the backup gates
this one has no override, because overwriting the file under a running server does not produce an
out-of-date world, it produces a corrupt one.

Every completed run writes `_local/world-reset/reset-<timestamp>.json`: the scope, the row counts
per table, the backup it ran against and what the settlement returned.

---

## Where the code is

| File | What it is |
| --- | --- |
| `ResetNPCWorld.bat` | A launcher, 85 lines: find Node, check the save file, run the wizard. No decisions. |
| `server/src/space/npc/ambientTraffic/livingWorldReset.js` | Every decision: classification, settlement planning, the gates. Takes its whole backend through `deps` and opens no database. |
| `tools/living-universe/reset-npc-world.js` | The adapters that know which file was opened, and the command line. |
| `tools/living-universe/resetWizard.js` | The guided workflow: the menu, the step ordering and the backup policy. Knows nothing about terminals, so it is testable. |
| `tools/living-universe/backupStore.js` | The backup folder behind one seam — take, list, prune, verify. |
| `tools/living-universe/worldFilePolicy.js` | One answer to "is this a real world file, and may it live there". |
| `server/tests/livingWorldReset.test.js` | The decisions, in the fast lane, against fakes. |
| `server/tests/worldResetWizard.test.js` | The step ordering, the backup policy and the menu mapping, against scripted answers. |
| `server/tests/worldResetBackupStore.test.js` | Taking, listing, pruning and putting back a backup, against scratch worlds. |
| `server/scripts/verifyLivingUniverseWorldReset.js` | The plumbing, against real disposable SQLite worlds. |

---

## Validating territorial hunting in play

The reset is half the work. The other half is proving the world it produces is better to *play*,
which is a thing a person does at a client and not something a test lane can answer. Simulated
success and playable behaviour are different claims, and only the second one is the point.

**Run this after a reset, on a world you are willing to lose, with a backup.** Record what actually
happened, including the times — an encounter that takes forty minutes is a finding, not a failure,
but only if it is written down.

### Getting there

1. Open LU Monitor and read the territorial activity reports. Pick an area that is **active**
   (recent sightings, attacks or losses) **and supplied** (its corporations are holding hulls, not
   running deficits). Historical activity is not a promise of a fight on arrival; that is the point
   of using the reports rather than a guess.
2. Fly there deliberately. Stay observable, and offer plausible prey — a hull worth attacking, on a
   route worth watching.

### The hunt, traced end to end

For each of these, record **when it started, when it happened, and how long it took**:

3. A scout acquires you. Does its search look like a search, or like the server telling it where
   you are?
4. It stalks rather than immediately engaging.
5. Backup is called, and **travels from where it actually was** — through the intermediate gates,
   not by appearing.
6. Tackle lands.

Repeat the whole sequence with an **NPC** as the prey rather than yourself, and watch it from
outside. A hunt that only works when a player is the target is a hunt that is reading the player's
session.

### The parts that are meant to fail

7. **Lost contact.** Break away and stay broken away. Does the hunt end, or does it re-acquire you
   from nothing?
8. **A private safe location.** Sit somewhere that requires probing. Are you found by probes, or by
   knowledge?
9. **Off-route pursuit.** Leave the route you were on. Does the pursuit follow, and does it stop
   somewhere sensible?
10. **Highsec.** Enter it. Every chase ends.
11. **Regroup and retry.** After an unfavourable engagement, do survivors break contact, regroup
    nearby, and retry only when fresh evidence and confirmed support make the odds credible? Record
    the retry decision and its justification.
12. **Finite losses, depletion, resupply.** Kill enough of them. Does the pressure stop because
    they ran out of hulls, and does it come back only after a genuine resupply?
13. **A hauler route under attack.** Attack one, then watch the next departure from that route: it
    should be escorted, delayed, or both.
14. **A restart mid-journey.** Catch a reinforcement at an intermediate gate and restart the server
    while it is travelling. It should resume from where it was.

### What to record

- Elapsed hunt and travel times, real ones.
- **Why a response was declined**, every time one was. A pirate group that looks at you and goes
  home is the system working, but only if the reason is legible.
- Idle and active scheduler work, queue depths, physical materialization counts and fleet tick cost,
  **against the pre-reset baseline**. The virtual simulation and the existing physical caps stay;
  the question is whether the new behaviour costs more than the old.

**There is no universal encounter-time promise, and this protocol is not asking for one.** "You will
be attacked within N minutes" is not a property this world has. What it should have is: when it
happens, it happened for reasons you can trace afterwards.

### Before and after

Run the lanes and report standing failures separately from anything this work caused:

```
npm --prefix server test
npm --prefix server run test:world
npm --prefix server run test:all
node tools/xeve-port/verify-isolated.js --working-tree --filter WorldReset
```
