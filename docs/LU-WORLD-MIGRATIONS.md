# Preserving the living world across updates

LU owns save compatibility, migrations, backups, recovery and first-start confirmation.
The same Node tools work from a terminal or an adapter in another launcher. A launcher
does not need to understand NPC, corporation or market schemas.

An update must keep the existing universe: characters and skills, NPC identities and
careers, every corporation and faction, edited fits and plans, wallets and assets,
stockpiles and blueprints, training and work queues, journeys, contracts, reservations,
orders, partial fills, escrow, receipts, territory and history. Unknown tables and
extension fields are protected too. A reset is a separate operator operation; it is
never a compatibility fallback.

## Compatibility baseline

The initial LU 1.0 compatibility baseline implemented here is world-data level **1**,
population policy **21**, territory **1**, NPC storage **6**, row layout **2**, and
world/market writer-fencing protocol **1**. This is a saved-data contract, not a claim
that the current development tree is a released 1.0 package.

`server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json` is the current
runtime/release authority. Historical codecs and named migration contracts are frozen.
The runtime and offline tools use the same authoritative split-save selection and
validation, including cold rows and incomplete-save detection.

Supported paths in this baseline:

| Saved world | Result |
| --- | --- |
| Legacy Game database with population 21, territory 1 and storage 1 through 5 | Normalize the population on a private copy before converting to the shared Game schema |
| Population 21, territory 1, storage 6/layout 2 | Validate and establish migration receipts and identity; preserve progress |
| Shared Game database carrying an older population layout | Requires a supported legacy installation with its verified paired rollback, or a migration authored for that exact typed layout |
| A genuinely new world, without existing custody/history | Initialize this baseline before first genesis |
| Revision 17 prototype/imported world, missing territory contract, newer or unknown policy | Refuse unchanged; requires its own authored preserving policy migration |
| Torn, unreadable or coercion-requiring population; missing population beside stock history | Refuse; repair or restore a matching verified checkpoint |
| Historical market binaries without the writer protocol | Refuse the preserving update until a supported fenced baseline is installed |

There is deliberately no invented revision-17-to-21 conversion. Raising a version number,
rebuilding the population, or keeping only player tables would not preserve that world.
Release numbers alone cannot establish compatibility. Supported skipped releases follow
every required named contract edge; an absent edge refuses before program replacement.

## Operators

Stop the game server, market daemon and maintenance/seed programs first.
For a standard Docker Compose install, use the [LU data maintenance profile](LU-DOCKER-MAINTENANCE.md).

For a numbered package, use the existing full-tree updater:

```text
node <new-release>/tools/lu-update.js update --install <existing-install> --dry-run
node <new-release>/tools/lu-update.js update --install <existing-install> --yes
```

To bring a world from an older LU folder into a new one, do not copy files and run `migrate` by hand: use
[`move-world`](LU-UPDATE-UPDATE.md#move-a-world-to-a-new-folder), which does both and can be stopped at any point.

For a source checkout whose program files have already been updated, migrate its saves
with LU itself. The startup guard refuses an incompatible existing world until this runs:

```text
node tools/lu-update.js migrate --dry-run
node tools/lu-update.js migrate --yes
```

The order is: stop the servers, `migrate`, then Setup or `CreateDatabase`, then the start. Until `migrate`
has run, every program of this release that would write to a world of an older LU level refuses with
that same instruction and leaves the save as it was (`server/src/_secondary/luWorldLevelGate.js`): the
start, Setup, `CreateDatabase`, `refresh-static-data`, `ResetNPCWorld`, the maintenance tools and the
Config Editor. That keeps the backup `migrate` makes the world as the older release left it.

`--dry-run` inspects compatibility and shows the plan without modifying the installation.
The apply operation takes and verifies a pinned full backup, then rehearses both databases
from that single checkpoint before changing the played stores. The world is read in full three times: before the backup,
on the raised trial copy, and in the transaction of the last write. Both later reads must equal the first row for row. A
step that declares `preservation` is compared by meaning, before and after every step. All locks are renewed during
these reads; a run that loses one stops and changes nothing. Linked/external mutable
data, unreadable persistent folders, queued persistence operations, active writers and
unfenced historical market binaries refuse rather than produce a partial backup claim.
During a legacy-to-shared Game conversion, LU verifies the logical population and all
other legacy rows around any required population rewrite. It checks the population again
after the shared converter verifies the paired Market. The pinned backup retains the
original layout, and the numbered world step records its receipt in the installed save.
Native market builds must advertise the protocol; the Windows core starter can build
missing binaries from the fenced sources before serving. LU also owns a native build
command on Windows and Linux, with a source/binary hash receipt and capability check:

```text
node tools/lu-update.js build-market --install <existing-install>
```

Rust/Cargo is required. Bare native Linux modification times are not build evidence.
LU recognizes the published v1.20 Linux helper cache format and verifies its actual
binary; a different launcher cache format is not silently treated as equivalent. Such
an install can use the core native build command instead. An unrelated external/custom
binary is not covered by this guarantee.

The installed Node writer must also have the journal-aware ownership admission hook.
Data-format compatibility alone does not make a pre-protocol program safe to update.
Automatic package adoption from an unfenced historical program is not supplied here:
the tool keeps that code/save pair usable and refuses. It needs an authored offline
adoption path with all legacy processes stopped, or a matching verified release/backup.
Rebuilding old sources alone does not add the new protocol. Updated source checkouts
with the current admission hooks can use `migrate` for the supported data formats above.

An offline result has `phase: "awaiting-first-start"` and `ready: false`. Start LU normally.
Only the real bound game listener, after LU initialization and durable boot saves complete,
can publish the matching readiness receipt. Disabled, capped, fallback or failed LU startup
does not confirm the upgrade. Then:

```text
node tools/lu-update.js confirm-update
```

Confirmation checks the exact update nonce, installed package/code fingerprint, world
identity/path, contract and verified backup binding. A stale or copied receipt cannot
confirm a different update. Until confirmation the rollback stays pinned and old dependencies
stay available. The updated market build must also verify before confirmation.
Another update cannot silently confirm or unpin it.

The world stores both its offline upgrade lineage and a post-boot witness written through
the normal runtime owner and acknowledged persistence journal. Restoring a pre-boot checkpoint
invalidates a newer ready JSON file. A process started before the challenge cannot publish
readiness by reading newly replaced code from disk. Interrupted confirmation cleanup resumes
with the same `confirm-update` command.

For an interruption, run `node tools/lu-update.js recover`. Before commit it restores the
matching program and all inventoried persistent files/stores; after commit it finishes
housekeeping. The game and market writers refuse an unfinished LU journal. To undo a
committed update explicitly, use `undo-update`; progress made since that backup is replaced,
with the existing safety-backup behavior. Use `undo-migration --backup <name> --yes` to undo
a committed data-only migration and close its pending confirmation. A forcibly killed writer can retain its lease
until expiry; ordinary market shutdown drains/releases its owner.

Seed builders now refuse existing database targets. A failed new build may leave an incomplete
new database for explicit operator recovery; it must never replace an established market.

Belt ore follows the owner's 28 Nov 2026 ore distribution (decision 4 Dec 2026): the first
boot on a world whose `/beltGenerationsKept` marker is version 1 or missing redraws every
ordinary belt once and writes version 2; version 2 keeps the generation, and normal
documented downtime refill still applies. A due redraw is deferred, never cancelled, while a
saved extraction or an unpaid paid Corp cycle still needs the old belt state; it retries on a
later startup. Missing historical generations cannot be reconstructed from a version stamp.
Corporation stock retains its original genesis time when startup rechecks the ledger.

## Shared interface and migration authors

`tools/lu-update/update.js` exposes `updateInstall`, `migrateSavedWorld`, `recover`,
`undoUpdate`, `confirmUpdate` and `buildMarket`. CLI callers can use `migrate --yes --json` or
`update ... --yes --json` for a single structured result and stable refusal codes.
Recovery also supports `recover --json`. Adapters display these results and invoke the
tools. Schema logic remains inside LU.

World steps are ordered `tools/lu-update/migrations/NNNN-name.js` (one today: `0001`); market steps would live in
`tools/lu-update/market-steps/` (none ship today). Their content hashes are durable receipts. A changed/missing applied
step refuses, and a completed step is not replayed. Old unhashed receipts remain visible
as legacy evidence, not retroactively certified history.

Each step runs inside its receipt/version transaction. Before commit, the auditor discovers
every SQL table and compares schemas, row identities and values, including exact SQLite
integers, blobs and lossless JSON numbers. Only exact migration bookkeeping and the current
maintenance owner's renewable fields are normalized. Outbox entries must already be drained.

A representation change needs an explicitly approved independent logical projection that
covers every field it owns. Unowned rows remain strict. This baseline preserves the SQL
schema of gameplay tables and rejects steps declaring SQL schema transitions. Supporting
that kind of change requires independent proof of complete table semantics and verification
across the full upgrade chain. The initial storage migration preserves the complete decoded NPC state,
opaque metadata and untouched legacy blob, while every other table remains strict. Future
gameplay-policy transformations need a reviewed preserving adapter and real populated-save
evidence; changing a declared contract is not sufficient proof.

Migration code must restrict writes to its supplied database transaction. It must not commit
that transaction, write external files, mint replacement populations, invoke reset tools,
settle work again, or advance simulation time. The coordinator records rollback coverage
before applying changes, fences every inventoried SQLite store, validates the actual target,
and compares the complete result against the original fenced checkpoint. On schema 35,
the startup guard verifies migration history and reads the saved population while existing
sovereignty claims and custody remain in their normal GameStore domains.

Release checks must exercise every supported source contract and skipped path, replay,
interruption/recovery, conservation of ownership/balances/custody/progress, and a second real
startup. Add migration coverage whenever a persistent contract changes. A representative
post-upgrade in-game playtest remains part of release acceptance; offline validation and
an open TCP port alone are not that playtest.
