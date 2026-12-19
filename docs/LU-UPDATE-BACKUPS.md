# LU data backups: backup, list, verify, restore

`node tools/lu-update.js` takes, lists, checks and restores full backups of an install's data:
world and characters, market, settings, certificates, images, chat and LU records. It is the
first part of the update framework in [the b23 spec](specs/b23-update-backup-restore-SPEC.md)
(packages P2 and P3); `update` is [LU-UPDATE-UPDATE.md](LU-UPDATE-UPDATE.md). One Node tool for Windows and Linux; it needs no
`node_modules`.

```bash
node tools/lu-update.js backup [--label "before patch"] [--with-logs]
node tools/lu-update.js list                               # size = the whole folder on disk
node tools/lu-update.js verify [<backup name or folder>]   # default: the newest
node tools/lu-update.js backup-folder [<folder> | --off]   # optional second copy
node tools/lu-update.js restore <backup name or folder> [--yes]
node tools/lu-update.js status [--json]                    # unfinished run, backup size, free space
node tools/lu-update.js prune --unfinished [--yes]         # remove unfinished backup folders
node tools/lu-update.js recover                            # finish a cut-off restore
```

A command that changed nothing leaves no empty `_backup/` folder behind. Reading a world or market
file can still leave SQLite's empty `-wal`/`-shm` side files next to it; they hold nothing and are
left alone, because removing side files next to a database that something may open is riskier.

Stop the game server and the market server first. The tool refuses while any of their ports
answers or the world holds a live lease, and says how long to wait after a crash.

## Where backups go

`_backup/lu-data/<YYYY-MM-DD_HHMMSS>-<kind>/` inside the install (kind `manual`, `pre-update` or
`pre-restore`). **Deleting the install, or a disk failure, deletes these backups too.** Set a
second folder, ideally on another drive, with `backup-folder <folder>`; every backup is then also
copied there and checked. The setting is kept in `_local/lu-update/settings.json`.

## What a backup folder holds

- `data/`: the files, in the same layout as the install. SQLite files (world, market) are copied
  with `VACUUM INTO`, so changes still in a `-wal` file are included; `-wal`/`-shm` are never
  copied on their own. `VACUUM INTO` writes a compacted copy without free pages, so a world or
  market put back by `restore` or `undo-update` is often much smaller than before (real test:
  market 293 MB + 34 MB `-wal` before, 130 MB after). That is expected; `verify` checks that
  each copy matches its checksum, opens and has its tables.
- `manifest.json`, **written last**. It lists every file with its size, SHA-256 and copy method,
  links with their target (links are recorded, never followed or copied), what was left out on
  purpose, the install shape, EveJS and LU versions, and the reference-data fingerprint. A folder
  without a finished manifest is an unfinished backup and is never restored from.
- `verify.json`: the result of the last `verify`.

Each SQLite copy passes `PRAGMA quick_check` and keeps every table of the original before the
manifest is written. The tool holds the world's exclusive `maintenance` lease while it copies,
and marks that lease released inside the copy, so a restored world does not report "store in
use".

For an install with a Market database, the tool also holds a SQLite write lock on the selected
Market file until it publishes the manifest. A busy writer or an unsafe configured path stops the
backup. A WAL database can briefly have `-wal` and `-shm` files during the lock. This protects the
copies from new writes while they are taken. Pending trades still need the game's normal recovery.

## Pruning

The keep rule (owner decision, 14 Nov 2026):

- The current update's `pre-update` backup is pinned until `confirm-update`. A pinned backup
  is never removed and does not take one of the places below.
- A `pre-update` backup that is pinned while no update waits for `confirm-update` was left by an
  update or undo that did not finish (for example an update killed after its backup was pinned,
  before it recorded itself). `status` names it with its size; `recover`, `confirm-update` and
  the next update unpin it, name it on screen and in `_backup/lu-data/update.log`, and from then
  on it counts under the rule below. Unpinning deletes nothing.
- After a backup, a restore, an update, `undo-update` and `confirm-update`, the tool keeps the
  2 newest unpinned `pre-update` and the 2 newest `pre-restore` (before undo or restore) backups.
  The backup a restore or undo goes back to is protected only while that run restores from it;
  `undo-update` then unpins it and applies the rule again, so 2 stay, not 3. If 2 newer unpinned
  `pre-update` backups exist (an undo to an older update), the backup the undo came from is the one
  removed, named on screen; nothing unique is lost, because its data is what the install now holds.
- Manual backups are never removed. Neither are the newest verified backup and unfinished folders.
- Every removal is printed with its name and size, and appended to `_backup/lu-data/update.log`.
  During an update the lines also go to that update's own `update.log`. Nothing is removed
  silently.
- The second backup folder follows the same rule after each copy that reached it, counting only
  backups whose manifest names this install (several installs may share one second folder). Its removals
  are printed, logged in its own `update.log` and in `_backup/lu-data/update.log`.

A folder it cannot remove (a locked file) is only a warning: its `manifest.json` is deleted
first, so the leftover counts as unfinished, and the new backup is always kept.

`status` and the update plan show the size of `_backup/lu-data/` and the free disk space. When
the backups use more than half of the free space they warn and name the backups the keep rule
removes next.

Unfinished folders (a backup cut off by a kill or power cut) are never removed automatically.
`prune --unfinished` lists each one in both folders with its size and asks y/n (`--yes` for
scripts); it only looks at folders named like the tool's backups, and refuses while a restore or
update is unfinished. Leftovers in the second folder are only named, never removed: another
install may still be writing them.

The manifest records the world-data level read from the world copy itself
(`tools/lu-update/worldLevel.js`, package P4; `null` when that is not installed) and, separately,
the level in `config/lu-version.json` as `stampWorldDataLevel`.

## Restore

`restore` puts a backup's data back. Afterwards the install's data equals the backup: files
changed since are replaced, and data files the backup does not have are removed. The order:

1. Check the backup (every hash, every database). A damaged or unfinished backup is refused.
2. Refuse a backup made with other EveJS or LU versions than the installed ones. Going back to an
   older version is `undo-update` ([LU-UPDATE-UPDATE.md](LU-UPDATE-UPDATE.md)) or a pre-update backup with its program files.
3. Servers stopped, disk space, no link in any path it would write to (it never writes through a
   link), the world's maintenance lease.
4. A safety backup of the current data (`pre-restore`), so the restore itself can be undone.
5. Copy the backup beside the install (`_backup/lu-data/.restore-<id>/new/`) and check it,
   including the world-data level: a world newer than this code is refused.
6. Move each current file aside (`.../old/`) and the copy into place, then check every file.
7. Only then delete the old files.

Any failure before step 7 puts every file back and says nothing was changed. If even that fails,
the tool stops, keeps everything, and names `recover` and the safety backup.

**Cut off half-way** (power cut, killed process): `_backup/lu-data/.lu-update-state.json` stays
behind. While it exists, new backups and restores refuse, and the **server refuses to start**
(it prints why). `status` reports it; `recover` finishes it: before the swap it cleans up, during
the swap it puts the old files back, after the swap it completes the restore.

## Server-start guard

`server/index.js` calls `server/src/_secondary/luUpdateGuard.js` before the store opens. It
refuses to start while a restore or update is unfinished, and on a saved world it cannot prove compatible: data level or save format newer than the code, changed or missing migration receipts, an unreadable or incompatible NPC population, or a world that still needs `migrate`. After a fast-class update it also refuses a world that differs from the one the update verified. Without `tools/lu-update/guard.js` the server starts as before; an error in the check itself refuses the start (fail closed). Full list: LU-UPDATE-UPDATE.md and LU-WORLD-MIGRATIONS.md. No launcher
is changed.

## For the next packages (P3, P5)

`tools/lu-update/backup.js` exports `createBackup`, `readManifest`, `verifyBackup`,
`listBackups`, `pruneBackups`, `pruneInstall`, `pruneUnfinished`, `removalLines`, `spaceReport`, `setPinned`, `resolveBackup`, `acquireRunLock` and
`acquireMaintenanceLease`. A caller that holds the run lock and lease for a longer run passes
them in as `runLock` and `lease`. The run lock is `_backup/lu-data/.run.lock`.

`tools/lu-update/restore.js` exports `restoreBackup` (its `allowProgramMismatch` and
`safetyBackup: false` options are for undo-update), `recoverInterruptedRun` and `getStatus`.
`tools/lu-update/state.js` owns the state file (`readState`, `writeState`, `clearState`), which
an update run uses the same way. `tools/lu-update/guard.js` exports `checkServerStart`.
