# Install and updates

What installing LU does, what it keeps, and why moving to a new version takes work.

For files and code, see the [technical page](../technical/71-install-and-updates.md).

**LU needs a new world. A world already played in plain EveJS cannot be taken over yet; the server stops and leaves it unchanged. Planned for 1.0.4.1.**
(This is about worlds of plain EveJS; a world that already runs LU is not affected.)

A release on a newer EveJS version (1.0.3 moves to 261223.2) is not installed over the old folder: the world moves to
a new folder and the game data is built again with your EVE client. The steps are below.

## Windows 11: check Smart App Control first

Look at **Windows Security > App & browser control > Smart App Control** before you install.

**If it is On, LU may not run:** Windows blocks the setup and start files of the download, with no **Run anyway**, and it can block our unsigned market program, sometimes only later, even after it has run.

- At the setup and start files Windows says: "Smart App Control blocked a file that may be unsafe", "This file was blocked because files of this type from the internet can be dangerous."
- At the market program Windows says "... was blocked by your organization's Device Guard policy. Contact your support person for more info.", or "Part of this app has been blocked" with "we can't confirm who published market-server.exe that the app tried to load." The cause is that no publisher has signed the program.
- Unblocking the ZIP is not enough.

That alone does not mean a virus was found. Leave Smart App Control on, do not use LU on that PC, and tell us.

## Windows: LU does not start

- **A file or the market program is blocked:** see Smart App Control above. When Windows blocks the market program, LU itself says "The market service did not start: no market-server process after 30 seconds. Its message stands in the LU Market tab."
- **The market was ended in Task Manager, or the PC lost power:** wait up to 10 minutes at the next start. The market window counts down and the market starts by itself; nothing is lost.
- **"The world is active in another instance":** stop LU with Ctrl+C in the server window and wait until it has ended. If you closed the window with the X while other Terminal windows were open, LU can go on running without a window: a new start then waits about two minutes and says that the world is active in another instance. Close all other Terminal windows too: that ends LU as well. If that does not help: Ctrl+Shift+Esc, search for node, choose Node.js JavaScript Runtime, End task. This also ends other Node programs on your PC. Then start LU once and wait: like after a crash, the world is checked by itself.

## Move a 1.0.2 world into the new folder

The move has been tried on Linux in our own tests, and once on a real Windows 11 test PC with an earlier build of this version, its ZIP unpacked by hand, and a new, small 1.0.2 world: it finished, the moved world started twice with a clean world check, and the update was confirmed. The way with the `install` command has not been run on Windows yet. It has not been tried on a world someone had played in, and the game itself was not started there. The release page says what we have tried ourselves.

Your old folder is only read. A 1.0.2 world is converted once on the way, and the 1.0.2 server and updater refuse it afterwards: the way back is the old folder.

**Before you start:**
- **Was the old folder used after the copy? What was played there since is not in the new folder.** Used means played, its server or market started, or a backup made there with the LU tool. The same command then refuses, writes nothing and says so; your later play is safe in the old folder. To bring it over, set up ANOTHER new, empty LU folder (Setup, no start) and move into that one.
- After a finished move, do not delete the first new folder: what you played there is only there. The two worlds cannot be joined; choose the one you go on with. If you only started or backed up the old folder, just play on in the new one.
- Keep the old folder until you have played in the new one for some days. Never copy the new save, market file or settings back into it, and never run both folders at once.
- With the V0nCleef Linux launcher, wait until it supports EveJS 261223.2.

The commands below are typed in a command window opened in the new folder (Windows: type `cmd` in the folder's address bar and press Enter; Linux: right click, "Open terminal here").

1. The old folder must have LU 1.0.2. Close the game, the server and the market.
2. Put the new LU into a new folder beside the old one and run Setup there (`SetupEveJS.bat` on Windows), with the same EVE client and market choice. Do not start the server yet. The EveJS Linux Setup v1.24.3 or newer, started with `--lu-tag v261229.3`, does all of this in one run. With another Linux setup also run `node tools/lu-update.js build-market` (needs Rust), and do not run "Prepare/Verify Runtime Compatibility" yet: it needs the market file that step 4 brings.
3. Look first, in the new folder: `node tools/lu-update.js move-world --from "<old folder>" --dry-run`. It changes nothing and shows what moves, the space and time needed, and every problem it finds.
4. Run the same line without `--dry-run`, answer `y` and wait for "Done: your world is in the new folder."
5. Only on Linux with a setup older than v1.24.3: now run its "Prepare/Verify Runtime Compatibility" once.
6. Start the server once and do not log in. After "EveJS Elysian is running!" wait for the line with "TIDI autoscaler" (if "The updated world is not checked yet" stands above it, wait for "the updated world is checked and ready"). Stop the server the normal way and run `node tools/lu-update.js confirm-update` in this folder: it must say "Update confirmed." Then start the server and the game and check your ISK, ships and market orders.

- What moves: the save, the market, images, chat, ship skins and the LU settings. EveJS settings you changed in other `config` files are listed; set them again by hand.
- Stopped halfway: do not use the old folder first (no play, no start, no backup there); run the same line again. It may ask you to answer `y` again or to wait up to 10 minutes. Until it is finished the new folder's server does not start.
- Do not start the new folder's server before you see "Done": without your world it would begin a new one, and the move never overwrites a world. Did it happen? Set up another new, empty LU folder and move into that one.
- To play in the old folder again, the game client needs the old folder's certificate: on Windows run `SetupEveJS.bat -Only certs,client-offline` there first; on Linux just start it, the launcher of the EveJS Linux Setup v1.24.3 does this by itself.
- Free space: about four times the size of your save and market, plus the new folder; the dry run says it exactly.
- If you set `EVEJS_MOON_WORLD_SEED` yourself, set the same value before Setup in the new folder. Docker installations are not covered.

## What an install does

An install is a manual job done while the game server and market are stopped. Nothing updates on a schedule.

**In order:**
1. A verified backup is made.
2. The reviewed server files, libraries and matching market service go in.
3. **The market is backed up, then replaced with the LU market seed.**
4. The LU launcher helper is applied.
5. Your world and settings stay as they are.

These steps describe a first install or a market reset. An update with the update tool (see below) keeps your market, with its orders and price history, next to your world and settings.

The world is not replaced with a test world's pilots or progress.

## The market rule

**The LU Standard Market.** Since 8 Nov 2026 every LU install or market reset uses the latest **LU Standard Market** version, after backing up the old market. No newly generated seed is used. Keeping the world therefore does not mean keeping the market's old orders or price history. Bundle 29 brought **v2**: the same market plus the Upwell Quantum Cores that Upwell structures (citadels, refineries and engineering complexes) need, for sale at every regional hub (10 each for medium, 3 for large, 1 for extra-large structures). Installs and market resets made after 22 Nov 2026 use **v3**: v2 plus the 8 Planetary Interaction command centers (one per planet type), 10 of each at every regional hub for 112,500 ISK, so players can start PI.

An update with the update tool is neither an install nor a market reset: it keeps the market as it is and adds no cores or command centers. The v2 core lines (`v2-citadel-cores.json`) and the v3 command center lines (`v3-pi-command-centers.json`) can each be added once to a kept market with `tools/standard-market/add-seed-lines.js`, with the market running, the game server stopped and after a backup ([how](../../../tools/standard-market/README.md)). A second run changes nothing.

**Where the Standard Market comes from.** Every LU release carries the sealed Standard Market file with its checksum. A first start with no market copies it in after checking the checksum; an existing market is never replaced. An update replaces only the carried file, never your market.
- **v1 (sealed 8 Nov 2026):** the market the owner approved in game on 7 Nov 2026: the earlier b20.2 market, run on the bundle 21 code. It holds stock only, with no open orders: 78,230 stocked sell lines in 37 regions, of which 73,041 are skillbooks and 5,189 are other goods, plus the starter shops.
- It is a sealed, read-only file with a published checksum and a count list. Each change the owner approves becomes a new version with a change-log entry.
- **v2 (bundle 29):** v1 plus the 8 Upwell Quantum Cores for sale at every regional hub (10 of each medium, 3 of each large, 1 of each extra-large core). The 48-hour NPC restock refills them.
- **v3 (sealed 22 Nov 2026):** v2 plus the 8 Planetary Interaction command centers (Barren, Gas, Ice, Lava, Oceanic, Plasma, Storm, Temperate) at the same 37 regional hubs, 10 of each at 112,500 ISK (1.25 x base price): 296 lines, 2,960 units. The 48-hour NPC restock refills them. Like v1 it keeps the starter-shop marker, so a brand-new world can start on it too. Checksum (SHA-256) `ddc8f30312e9ec7bba3a68af33356b893ac52d162fba30b09766e876abb0dbb7`. The owner's played world got the same 296 lines once at the bundle 30 install on 22 Nov 2026 (create-only). [Details](../technical/23-market.md#lu-standard-market-v3-sealed-22-nov-2026).
- **Fresh worlds:** since bundle 22 v1 also works for a brand-new world: the market server recognises v1's starter-shop marker. The starter shop is only recorded when local pricing (`livingEconomyLocalPricing`) is not off; its default is auto. The owner's world was started fresh on v1 with bundle 22 on 9 Nov 2026.

**Rolling back saves** (since bundle 22, installed 9 Nov 2026). Saves are now written off the game thread. The tested way back to the old save path is to set both `EVEJS_PERSISTENCE_DIRECT=0` and `EVEJS_DURABLE_FENCE_QUEUE=0`. Going back to bundle 21 code also needs the backup made before the install, because capsule recovery records now live in a new table that older code does not read.

## The game folders

There are two owner game folders with different roles:
- **The current play folder** is what gets updated.
- **The older preserved folder** stays separate and untouched. It is not a scratch or test area.

## After installing

The next start should load your kept world and start LU normally. An install record shows that files went in. It does not show that the game launched.

**Launcher helper.** Every LU install now also applies the LU launcher helper, as a standing owner rule. It was swapped into the b20.1 install on 6 Nov 2026, so the Linux launcher's older check should no longer refuse LU. **Unverified** here: this page did not start the launcher.

## Updating

**A new LU version** needs a release that matches your EveJS version. The general installer refuses to install over an existing install, and refuses if the base files differ from what it expects. The owner's installs use a separately reviewed process, not the old public commands. Every new install still follows the market rule.

**Step by step for your own setup:** [one command path](../../LU-UPDATE-HOWTO.md) (download, dry run, update, confirm, undo, recover, backups, times).

**The update and backup tool.** `node tools/lu-update.js` works the same on Windows and Linux. Stop the servers first; the tool refuses while a server or the market is running.

| Command | What it does |
| --- | --- |
| `backup` | Copies world, characters, market, settings and certificates into `_backup/lu-data/`. `backup-folder <folder>` adds a second copy elsewhere. |
| `list`, `verify` | Show the backups and re-check one (the newest by default). |
| `restore <backup>` | Backs up the current data first, then swaps the backup in. Any failure puts every file back. |
| `update --install <install>` | Run from the new release. Backs everything up, swaps the program files and keeps your world, market and settings. A failure puts every file back. With `--dry-run` it only shows the plan and changes nothing in your install folder (1.0.2): it reads private copies of the databases, and if the disk is too full for them it says what it could not check. (The dry runs of `hot-apply` and `migrate` still open your world.) A setting you changed by hand is kept even if the new version no longer uses it. |
| `undo-update` | Goes back to before the last update. After every update, start the Game server once, then run `confirm-update`: it checks the upgraded save and releases the pre-update backup once that start went fine. Until then the backup stays, and a failed start blocks the next update (retry the start, or run `undo-update`). |
| `moon-pack` | Makes the moon composition pack when the install has none, as EveJS's Setup does. Without it, moon probes, refineries and the Metenox see no moon ores. An update makes a missing pack by itself (since bundle 26). |
| `status`, `recover` | Report and finish a restore or update that was cut off. A restore or update that was cut off keeps the server from starting until `recover` finishes it. `status` also shows how much space the backups use and how much disk is free. |
| `prune --unfinished` | Lists backup folders left behind by a cut-off backup, with their size, and asks before removing them. |

**Which backups are kept.** The backup made before an update stays until you run `confirm-update`. After that the tool keeps the 2 newest backups made before an update and the 2 newest made before an undo or restore. Backups you made yourself are never removed. If an update was cut off right after its backup, that backup would stay pinned with no update waiting: `status` names it, and `recover`, `confirm-update` or the next update unpin it so the rule above counts it. Every removal is shown by name and size on screen and written to `_backup/lu-data/update.log`. The update plan shows the backup size and the free disk space first.

**Going back after bundle 29.** Do not start bundle 28 on a world saved by bundle 29: it would quietly reset the faction economy and the AI pilot population. Bundle 29 stores both saves differently; bundle 28 does not refuse them, but loads old or default data and its next save overwrites the bundle 29 rows. To go back, use the update tool's undo (`node tools/lu-update.js undo-update`), which restores the pre-update backup (`_backup/lu-data/<date>-pre-update`). Keep that backup until you are sure: `confirm-update` releases it, and after that it stays only while it is one of the 2 newest pre-update backups.

The first start after an update may be slow: if the AI pilots need more than two minutes, the update is checked once they are up (the game can stand still while it is checked: about a minute on a normal PC, several minutes on a very slow one, and more than once), and if you stop the server before that, nothing is undone and the next start checks it. But a quick update that is still not checked after 15 minutes (or 3 times your last start) and is then stopped is undone, and what you played is in the safety backup. On a very slow PC a save that hangs for over a minute counts as an error, and an error undoes a quick update that is not confirmed yet.

**The market program after an update.** The update never builds the market program itself. From 1.0.2 the public release carries a ready-built one for Linux (64-bit PC, glibc 2.34 or newer): the update installs it when the market sources changed, or when the program in your folder is missing or not verified for that folder (never built, built by hand, folder copied or moved). A program that is already verified is left alone. V0nCleef's launcher accepts the ready-built program at once; the Linux launcher (`evejs-linux-launcher.sh`) accepts it when its `market-builds` cache already existed, and in a new, copied or moved folder it still asks for Prepare/Verify Runtime Compatibility as before (to be improved in a later version). Where no ready-built program goes in (Windows, another system, a damaged file) and the program needs rebuilding, for example after a change of the market server's sources or, on Linux, a move to a newer EveJS version (the Linux launcher only starts a market program built for that version), the plan and the end of the update say "The market program must be rebuilt" and say what to do on your system. `status` keeps saying `Market program out of date` until it is rebuilt, also after `undo-update`. On Linux, run the rebuild command shown by `status`. It uses the installed compatibility helper when present and Cargo otherwise. On Windows, the next server start rebuilds it by itself (Rust is needed and it takes minutes). An old program does not start unnoticed: the Linux launcher refuses to start the market without a matching build, and the Windows start rebuilds when its build no longer matches the sources.

**A new EveJS version** needs LU to be carried across first:
1. Take the real upstream release as an exact base.
2. Merge LU into it and fix real behaviour changes.
3. Check the result on disposable worlds.
4. Build a matching release.

Ignoring a version refusal does not make the two compatible.

**Why this costs so much.** EveJS ships whole releases, not small patches, so LU's edits to its code must be reconciled every time. Changes scattered through the engine need the most review, and features kept in their own LU services need the least. This is why developers keep edits to stock code small.

## Repair and uninstall

These apply to the general installer.

- **Repair** restores LU's own server files and discards edits to them. It keeps your LU settings file, and recreates it only if missing. Repair also writes a message naming every file it replaced because it did not match the installed state, and every file it put back at the shipped defaults because it was missing. Settings files that exist are left alone. The install's saved state is kept in the game folder under the local patch folder (`_local/x-eve-patch`).
- **Uninstall** checks the release and backups, restores the original files and removes what LU added.

**Neither one rewinds your world or brings back an old market.** For that you need the backup from before the install.

## Compared with real EVE

**Different:** LU is a server its owner maintains. Real EVE players never install server code or choose when a market is replaced.

**Not compared:** real EVE's update process is not covered by this guide's primer.

## Known gaps

- **Edited settings can fail verification.** The general installer's verify step can refuse after you keep or edit your own LU settings file, even though its docs say this cannot happen. Your settings are not lost. Read from the code, not reproduced.
- **The public package is out of date.** The checked-in package still says LU 0.3.0 for EveJS 0.12.6, while the current code uses EveJS 261223.2. It is no guide to the current install.
- **The general installer does not follow the market rule.** It handles source files only and refuses database paths. The full backup and market replacement are a separate owner procedure.

## Not confirmed

**Unverified:** the live state of either game folder, private settings, what exactly survives inside the market seed, and any current run of these tools. No game folder or database was opened for this page. Second-pass tests ran on 6 Nov 2026 on the code under test, as documentation evidence only. The installer check that refuses edited settings was **not run**: this machine has no Go toolchain.

## See also

- [Market](23-market.md)
- [Saves and world reset](61-saves-and-world-reset.md)
- [What LU adds](01-LU-overview.md)
