# LU version stamp and world-data level

Part of the LU update framework (b23 spec `docs/specs/b23-update-backup-restore-SPEC.md`,
package P4). The `update` command is [LU-UPDATE-UPDATE.md](LU-UPDATE-UPDATE.md); this page covers the pieces it and
the server-start guard build on.

## `config/lu-version.json`

```json
{ "format": 1, "luRelease": "261114.1", "bundle": 23,
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "evejsVersion": "261108.1", "worldDataLevel": 0 }
```

For a numbered release, run `stamp.js write` from the exact staged release tree with the
assigned LU release name, positive bundle number and full source commit SHA. The script reads
`evejsVersion` from `config/version.json` and derives `worldDataLevel` from the migration steps
in that tree. `stamp.js show` prints the result. [Release instructions](RELEASING.md#3-build-the-overlay)

The full-tree release carries this file for the existing updater. The Go overlay installer
uses the same file. It checks the packaged bytes, writes the stamp during installation,
and removes it on uninstall. For an overlay installation, use the matching package to
repair or uninstall it.

- **No stamp** counts as bundle 0. Older packages and unnumbered dev snapshots can still be
  installed without one. An eligible existing install gets its stamp on a successful update
  from a stamped release.
- **Comparing:** `YYMMDD.N` compares the date number, then N; `x.y.z` compares each part as a
  number. Two releases in different formats are compared by `bundle`.
- An update is refused for a package with no stamp, another EveJS version, an older release, or
  a world above the package's `worldDataLevel`. The same `luRelease` is a repair, so each release
  name belongs to exactly one bundle.
- **A release on a newer EveJS does not update an older EveJS install in place** (rule of 5 Dec 2026,
  replacing the old exception). The `update` command only targets the last-updated LU folder or a
  new named folder whose `config/version.json` holds the EveJS version of the release (read from the release's own `config/version.json`);
  any other target is refused (exit 2, nothing changed) and the message says what to name. An older
  EveJS is still refused. See [LU-UPDATE-UPDATE.md](LU-UPDATE-UPDATE.md). Never run the update tool
  from the 261126.2 play folder: its older updater still allows the forward update in place.
- The installed EveJS version is `config/version.json`, not the stamp: a stock EveJS update
  replaces that file but not the stamp. A stamp that disagrees is reported, and the update
  rewrites it.

## World-data level

One whole number per LU release, kept in the world in table `_lu_world_level` (one row); the
steps that ran are in `_lu_world_steps`. A world without them is level 0. The code's level is the
highest step level in `tools/lu-update/migrations/` (2 today: step `0002-evejs-261223-store`).
Level 2 means that the world belongs to LU on EveJS 261223.2, which changes the saved medal books
at its first start: the server start and the update tool of LU 1.0.2 refuse such a world. Its other tools
(`CreateDatabase`, `ResetNPCWorld`, vacuum, Config Editor) do not check the level and would write to it. So never
put 1.0.2 back into the same folder on this save: use the old folder, or restore the backup made before the migration.

- `checkWorldLevel({ dbPath })` opens the world read-only and refuses a world above the code's
  level. The server-start guard (package P3) calls it.
- `runMigrations({ dbPath, dryRun })` runs the pending steps in order, each once, each in its own
  transaction. `dryRun` rehearses them on a `VACUUM INTO` copy and deletes it; the world is only
  read. Run it only with the server stopped.
- Step format: [tools/lu-update/migrations/README.md](../tools/lu-update/migrations/README.md).
