# LU Standard Market tools

The LU Standard Market is the sealed market file every LU install or reset starts from
(`internal-docs/standard-market/README.md`). A new version is the previous sealed file plus reviewed,
owner-approved lines. It is made on a COPY, never on a played world.

## add-seed-lines.js

Adds NPC seed sell lines through the market daemon's own RPC (`GetSeedStocks`, `AdjustSeedStocks`).
It never opens a database file.

```bash
node tools/standard-market/add-seed-lines.js tools/standard-market/v2-citadel-cores.json --port <scratch port>           # dry run
node tools/standard-market/add-seed-lines.js tools/standard-market/v2-citadel-cores.json --port <scratch port> --write   # apply
```

- The data file names items by name. They resolve against the static `itemTypes` table, and the price is the
  SDE base price times `priceFactor`.
- **A missing line** is created with `allow_create` + `create_only`. A re-run therefore changes nothing.
- **A line with 0 units** (an empty preset row) is filled to the quantity at the new price. If this version
  already filled it once and players bought it out since, the daemon skips the repeated `adjustment_id` and the
  line is kept empty (reported as `keep ... sold out since`), not refilled and not an error. The dry run cannot
  see this in advance: it may list such a sold-out line as `fill`, and the `--write` run then keeps it.
- **A line that already has units** is never changed, so a re-run never refills a sold-down line. The 48 h NPC
  restock does the refills.
- Every adjustment has a fixed `adjustment_id` (`sm-<version>:<station>:<type>`).
- After `--write`, the tool reads the lines back and fails if any line is not at its planned quantity.
- **Safety:** `--port` has no default and only a loopback daemon is accepted.
- **Stop the game server first.** The tool does NOT check this. It is a step in the install runbook: market daemon
  up, game server down, install backup taken.
- **Two uses** (owner decision 17 Nov 2026):
  1. Making the next Standard Market version: the scratch daemon on a COPY of the sealed file.
  2. The owner's current world at an install: its own daemon, server stopped, after the install backup.

### v2-citadel-cores.json (owner-approved 17 Nov 2026)

The 8 Upwell Quantum Cores at EVERY regional hub of the LU economy catalog: 10 of each medium, 3 of each large and
1 of each XL core, at 1.25 x the SDE base price (`internal-docs/standard-market/PROPOSAL-v2-citadel-cores-20261117.md`,
owner decisions at the end).

- **The station list is generated**, so it is fixed and reviewable:
  `node tools/standard-market/list-regional-hubs.js tools/standard-market/v2-citadel-cores.json --write`.
  It reads only the static reference data, through a throwaway scratch store; no world or market database.
  Until it has run, `add-seed-lines.js` refuses the file.
- **The 48 h NPC restock (b22 R2) refills the cores** like any seed line below its starting quantity. No code is
  needed (`server/tests/standardMarketCoreRestock.test.js` pins it).
  - The refill price is anchored on the SDE base price. With no player or faction offers it walks up to 10 % per
    refill inside 0.8-1.25 x that price, so it starts at the top of the band and can drift down to 0.8 x.
  - It always stays above the best player or faction offer.
- The LU Installer seals v2 after LU Market review and the owner's OK. The same file is then applied once to the
  owner's current world at the next install.

### v3-pi-command-centers.json (OWNER ORDER 12, 22 Nov 2026)

The seed had no Planetary Interaction command centers, so players could not start PI. v3 adds the 8 published
command centers (Barren, Gas, Ice, Lava, Oceanic, Plasma, Storm, Temperate; one type per planet type) at the same 37
regional hubs as v2, 10 of each, at 1.25 x the SDE base price (90,000 ISK -> 112,500 ISK): 296 lines, 2,960 units.

- The Limited ... Elite command center types in the item table are unpublished legacy types; a placed center is
  upgraded with the Command Center Upgrades skill, so there are no tiers to sell.
- The station list is copied unchanged from `v2-citadel-cores.json`.
- The 48 h NPC restock refills them like the cores.
- The owner's played world gets the same lines once, at an install, with this tool through its own daemon (server
  stopped, install backup first); the dry run must plan only creates.

Tests: `node --test tools/standard-market/add-seed-lines.test.js` (a fake daemon; one row checks the data file
against the real item table when the reference data is linked).

## v4-fresh (17 Dec 2026): a clean build, not a copy of a played market

v1-v3 are the owner's played b20.2 market, stripped. v4-fresh is built from scratch for NEW worlds with no play history
(pipeline, pinned inputs and checks: `internal-docs/standard-market/v4-fresh/MANIFEST.md`). It uses this tool exactly as v2/v3 do
(`v2-citadel-cores.json` + `v3-pi-command-centers.json`, 592 lines through a scratch daemon) as step 8 of the build.
The file carries NO starter-shop rows: a new world records its 2,445-row shop at first boot. Start stock: 8 minerals at 783 stations.

## Shipping the sealed Standard Market (v4-fresh)

- The sealed `market.sqlite` (about 122 MB) is NOT in git (GitHub's 100 MB limit; `.gitignore` blocks the folder). It rides inside
  release packages at `externalservices/market-server/standard-market/` with a one-line `SHA256SUMS`.
- Build a package with `node tools/lu-update/make-package.js --source <checkout> --commit <sha> --out <new folder> --release <yymmdd.n>
  --bundle <n> --standard-market <seal folder> --expect-sha <pinned sha>`. A missing file, a wrong SHA or a policy without
  `requireStandardMarket` is RED and builds nothing. `update` and `install` refuse such a package too.
- A start with no market file copies the sealed file in only when its SHA matches (`EnsureMarketServer.ps1` on Windows,
  `node tools/lu-update/standardMarket.js install --root <install>` for the Linux launcher, see `linux/`); otherwise it stops
  with a plain message. LU never builds a Jita seed. An existing market file is never replaced.
- GitHub release asset: `node tools/standard-market/make-release-asset.js --standard-market <seal folder> --out <new folder>`
  writes `market.sqlite.zst` + two one-line files `market.sqlite.zst.sha256` and `market.sqlite.sha256` and proves the round trip.
  Verify: Linux `sha256sum -c market.sqlite.zst.sha256`; Windows `(Get-FileHash market.sqlite.zst -Algorithm SHA256).Hash` must equal the first token of that file
  (same for the raw file after `zstd -d`). Nothing is uploaded by the script.
- Tests: `node --test server/tests/luStandardMarketPackaging.test.js` (fixture file + its own SHA; the real seal is never used).

## Known issues
- Windows stock updater (`UpdateEveJS.bat` / `Update-EvEJS.ps1`): its keep glob (`**/*.sqlite`) keeps every SQLite file, so it never installs or
  replaces the carry file. Only `tools/lu-update` knows the carry file is a program file. On Windows a fresh install carries the file; an update
  through the stock updater does not refresh it (the file is only used when no market file exists). Not fixed here.
