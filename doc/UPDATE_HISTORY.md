# Historical EVE.js release notes and migrations

For current setup and update steps, see [Updating EVE.js](UPDATING.md).
The procedures below record how earlier releases were shipped and migrated.

Everything your server remembers — accounts, characters, ships, wallets, uploaded
portraits, and market state — is kept separately from the program files.
Keep that data when replacing the program files. A client build upgrade also
regenerates the static game tables from the matching SDE.

## How to update

Each release serves exactly one EVE client build; this one serves build
`3724492`. Its game tables come from CCP's newest SDE, archive `3720952`, which
the database setup extracts as the build 3724492 SDE. When a release moves to a new build you need a copy of that build,
and the game tables (item types, Dogma, stations, missions, site layouts and so
on) are generated again from it. Your save, installed content packs and settings
are kept either way.

### With the updater (most players)

1. If the release serves a different client build from the one you play, make a
   complete copy of the new build first, as described in
   [Before you start](SETUP.md#before-you-start). Keep the old copy until the new
   one works.
2. Close the server window and the market server window, and close the client.
3. Download the release zip and run `UpdateEveJS.bat`. Pick your EvEJS folder and
   the zip.
4. When the release needs a different client build, the window says so in red
   under **New EVE client copy**. Click **Browse...** and choose your copy of the
   new build. **Update now** refuses to start without it, and nothing is changed.
   For other updates, leave that box empty.
5. Click **Update now**. After copying the new program files, the updater:
   - reinstalls the server packages when they changed;
   - sets up the new client copy with the same steps as setup: the network
     containment patch, `start.ini`, certificate trust, and saving it as the
     client the launchers use;
   - checks the game tables and, when they are for another build or an older
     setup, rebuilds them from your client and the matching CCP SDE. The first
     rebuild for a build downloads about 100 MB and takes several minutes.

   On Docker it also exports the client records, rebuilds the image, refreshes the
   tables in the `evejs-data` volume and starts the stack.
6. If any of those steps did not finish, the window lists them and keeps the
   backup folder. Do those steps before you start the server; each message says
   how.
7. Start the server. It installs the content packs from `content-packs` on its
   first start and logs a line such as
   `[ContentPacks] updated 16 content pack(s): ...`. Log in and check your
   characters before you delete the backup folder or the old client copy.

The console form is
`powershell -File tools\Updater\Update-EvEJS.ps1 -NoGui -ZipPath <zip> -ClientPath <new client copy>`.
See [the updater README](../tools/Updater/README.md).

### By hand, or into a new folder

Follow [Updating by hand](#updating-by-hand). After copying your data into the
new folder, run `SetupEveJS.bat` there before the first start. Setup checks each
step and rebuilds the game tables only when they are out of date. For a new
client build, pass the new copy: `SetupEveJS.bat -Mode native -ClientPath "<new client copy>"`.

### From a Git checkout (developers)

The updater refuses a Git checkout. Use these steps instead, from the repository
root:

1. Stop the server and the market server.
2. `git pull`.
3. If `package-lock.json` or `server/package-lock.json` changed, run `npm ci` and
   `npm --prefix server ci`.
4. If the client build changed, run
   `.\SetupEveJS.bat -Mode native -ClientPath "<new client copy>"` to set up the
   new copy.
5. Rebuild the game tables with `tools\DatabaseCreator\CreateDatabase.bat /force`.
   It reads the client from your launcher configuration. Replaced tables are
   backed up under `_local\backups\static-data-<build>-<time>\`, and the save and
   installed content packs are kept. Running `.\SetupEveJS.bat -Mode native`
   instead rebuilds only when the tables are out of date.
6. Start the server and check the `[ContentPacks]` and `[GameStore]` lines in the
   log.

## Notes for this release

The updater does the following for you; a Git checkout or a by-hand update
does it with the steps above. For this release, stop the server and run
`tools\DatabaseCreator\CreateDatabase.bat /force` once on Windows, or
`docker compose run --rm --no-deps maintenance refresh-static-data --force`
for Docker. Both use the matching client-record bundle, CCP SDE and retained
overrides. Windows can extract the records from the configured client; Docker
reads the exported build folder under `_local/client-records`.
This one force run includes all catalogues described below. It does not repeat
the separate, one-time conversion of a legacy SQLite save.

Sleeper blue loot is now fixed per hull, and the C5/C6 escalation ships are new
NPC profiles. Both are generated tables, so the same force run brings them to an
existing store.

Persistence shutdown now processes queued worker-close acknowledgments before
declaring a timeout, and gives a busy SQLite worker up to ten seconds to close.
It still reports missing acknowledgments and close errors. This requires no
table regeneration or save conversion; rebuild/restart the server to use it.

Opening an already current SQLite persistence schema now uses a read-only
inspection before requesting any migration lock. This lets the persistence
worker attach while the main connection has a long write transaction. Missing
or legacy schemas still migrate under the existing serialized write lock.
This fix also needs only a server rebuild/restart, with no data conversion.

Worker shutdown also refreshes its count of unreported failures after queued
notifications arrive during close. An already reconciled operation no longer
causes a stale synthetic shutdown failure; unresolved operations and timeouts
continue to fail shutdown. This likewise requires no table regeneration.

A dungeon site save now rewrites only the parts of the site that changed. Most
of a site is its fixed layout, which no longer gets written again each time a
rock is mined or a timer moves. The first time the updated server opens a shared
SQLite save, it adds a `subtree_digests` column to `dungeon_instances` and
rebuilds the dungeon views and triggers. Existing sites are kept, and each one
is written in full once, on its next save. No migration, reset or table
regeneration is needed. An older server can still open the save; its saves
write every part, and the next save by this release writes each site in full
again.

The mining ledger now saves each extraction as its own row. Before, every pilot's
and every structure's whole 90-day history was one row, so each mining cycle
rewrote that history; with a lot of retained mining this stalled the server for
a second or more per save. The first time the updated server opens a shared
SQLite save, it adds the `mining_ledger_events` and `mining_observer_headers`
tables and rebuilds the mining ledger views and triggers. When the ledger is
first loaded, its existing history moves into the new rows, and each pilot's
lifetime ore total for career goals takes in any retained ore it had not counted
yet. History, structure ledgers and career totals are kept. No migration, reset
or table regeneration is needed. An older server does not show mining history
recorded by this release, so keep a backup of `gamestore.sqlite` if you may go
back.

A save row the shared schema refuses no longer stops the server from saving.
Before, the whole batch stayed queued: its table never saved again, and the
next start failed while replaying it. Now the rest of the batch is saved, and
each refused row is kept in the `_persistence_rejected_rows` table with its
error, and logged as a `save refused` error in `_local/logs`. A refused row
means some code wrote a value it should not have, so please report the log
line. A save that an older server left stuck in its queue is replayed the same
way on the first start, and the server starts. No migration or reset is needed;
the table is created the first time a row is refused.

A table that is written more often than every two seconds is now saved at least
every 10 seconds while the writes continue. Before, each write pushed its save
back, so a busy table could stay unsaved until play stopped.

Source checkouts and releases now use the same explicit setup input list. Old
`staticTables` or `setupInputs/authored` directories are never fallback inputs,
even when release profile metadata is absent. Keep historical evidence for
review; register approved authoring explicitly instead of copying a table there.
This does not change the save format or require a new migration.

Client record exports now include `grouprewards` and `typedogma`, using the
installed client's native loaders. Before a Docker/Linux force regeneration,
export the records again on Windows with this release's
`CreateDatabase.bat --export-client-records --client-root "<EVE shared cache>"`
and copy the new build-stamped bundle. Older bundles fail with the re-export
instruction. Native Windows setup can re-extract through its configured client
root. This extractor extension alone does not change generated tables or saves.

Setup schema 34 adds the optional `generatedPackWormholeSites` catalogue:
48 native Sleeper layouts selected by the existing wormhole families. Run
`CreateDatabase.bat /force` once (Docker: `maintenance refresh-static-data --force`)
with matching client records and SDE. The catalogue contains client facts;
encounters, hacking, loot and class selection remain retained authoring.
Generating this catalogue does not install sites or migrate saved progress.
Wormhole-site 1.3.0 uses these references in place of the old full layout snapshot.
The reviewed 1.2.1-to-1.3.0 upgrade preserves active wave and hacking progress
when the rest of the site's identity, placement and admission policy is unchanged.

Wormhole pack maintenance now uses
`node scripts/ContentPacks/build-wormhole-sites-pack.js --previous-pack <pack>
--data-dir <generated data> --version <new version> --apply`.
It retains all four spawn profiles, verifies the ore cross-pack selections and
rebinds existing encounter, hacking and loot authoring to generated native facts.
Old compiled-overlay options are rejected. Materialized offline analysis requires
an explicit `--output`; it is not the normal pack representation.

The same force run retains the schema 33 `generatedPackSecurityMissions` catalogue:
native BasicKill mission records, localization and compiled client layouts.
Run the same `CreateDatabase.bat /force` (Docker: `refresh-static-data --force`)
once when updating older generated data. The current client-record bundle already
contains the required inputs; another extraction is unnecessary if it is current.
This adds no playable mission and changes no save format. The five Security 1.2.0
packs now select these generated facts for their 975 existing aliases, retaining
their encounters, payouts, loot and captured scenes. Their cached native snapshots
are removed from the shipping folder. Conditional scenery metadata follows the
current client flags; no activation events or replacement NPC rosters are inferred.

The engine now accepts Security packs with generated native references. It checks
their matching build and source digests, resolves the generated facts, and runs
the existing mission admission checks before installing an alias. Missing or
mismatched facts use the same force-generation instruction above; this adds no
save migration. Maintainers rebuild an existing Security pack with
`build-security-missions-pack.js --previous-pack <pack> --data-dir <generated data>
--version <new version>` (`--apply` writes the new immutable artifact). This path
retains encounter, loot, reward and captured-scene authoring. It generates no NPC
rosters or activation events. The older source/research options remain offline
analysis and are not the maintenance workflow.

The same force run retains the optional `generatedPackHomefront` catalogue
introduced in schema 32, containing
24 native layouts, current group rewards, type Dogma and component facts, plus
current SDE system/faction/security facts for the existing empire-selection rule.
Run `CreateDatabase.bat /force` once (Docker maintenance:
`refresh-static-data --force`) with the updated record bundle. This regenerates
static data and needs no save conversion. Homefront 1.1.0 now selects these native
facts and retains all existing encounter, reward-selection, stock, timing and
room/gate policy. An earlier schema-32 catalogue without the system facts also
needs this force rebuild. Generating the catalogue alone admits no new sites.
The exact reviewed 1.0.5 -> 1.1.0 conversion preserves already-admitted frozen
site definitions and earned state; unrelated placement or policy changes retain
the normal reconciliation rules.

Maintainer family compilers now select the record bundle's build for native
geometry, source tags, layout fingerprints and population-catalog validation.
A conflicting target manifest or requested build fails before compilation.
Current setup generates all 204 selected pirate relic/data layouts in the
optional `generatedPackPirateExploration` namespace, plus 176 combat-anomaly
native layouts in `generatedPackCombatAnomalies` and 22 rogue-drone anomaly
layouts in `generatedPackDroneAnomalies`, plus 50 optional DED layouts in
`generatedPackDedRatedSites`, 32 optional booster layouts in
`generatedPackBoosterProduction` and 20 optional ghost layouts in
`generatedPackGhostSites`. Booster and ghost catalogues preserve client records,
objects, containers, anchors, guards and gate restrictions without generating
NPC composition, response timers, hazards or gate routes. Booster 1.2.0 now selects
the generated booster layouts and retains all 90 plans, 1,538 NPC entries,
321 container selections and gate/room/hacking/loot policy from full 1.1.1.
Ghost 1.2.0 now selects
the generated ghost layouts and retains all 20 response plans, timer/hazard
rules, 90 cache selections and hacking/loot policy from full 1.1.0. Installed
historical artifacts remain immutable and available for rollback.

Both maintainer builders take `--data-dir` and `--previous-pack` and preserve
complete retained authoring; old compiled-overlay options fail with instructions.
Missing or mismatched native layouts fail preflight before installation
writes. No additional table regeneration or save conversion is needed when
schema 32 is already installed. The engine recognizes only the exact reviewed
booster 1.1.1 to 1.2.0 and ghost 1.1.0 to 1.2.0 effective runtime
fingerprints, with every placement/admission field still required to agree.
Unknown changes receive no exemption.

Owned ghost response fleets now use durable NPC records. Older transient
responses recover only recorded survivors from complete frozen-plan, countdown,
settled-effect and identity evidence. An interrupted repair reuses committed
births; incomplete records are held for repair. The journal preserves original
evidence and identifies health/pose absent from the legacy save. Hidden/visible
phase times, completed hacks, remaining cache loot and earned kills are kept.
This uses the existing save schema and needs no reset.

Owned booster facility/lab NPCs, including sentries, now use the existing
durable actor tables. Old transient survivors recover only with complete
frozen encounter, earned room activation and saved identity evidence. A
reinforcement also requires its recorded prerequisite clear. Incomplete records
or unknown old nonblocking-sentry survival hold the site for repair without
resetting rooms, kills, hacks or loot. The recovery journal keeps original
membership and marks health/pose that the old runtime never saved. This requires
a server rebuild/restart, with no database reset or additional migration.

DED generation preserves native rooms, objects,
anchors, objectives, gate geometry and resolved restriction lists. It excludes
inferred room state and gate destinations; those choices remain in retained
authoring. It refuses missing referenced client type lists. DED 1.1.0 selects
these generated layouts and preserves all 191 encounter plans. These native catalogues preserve
raw records, geometry, anchors and unsupported-semantics audits without
generating NPC composition or encounter plans. Drone facts remain optional;
drone 1.5.0 selects these generated layouts and retains all 119 encounter plans.
Run `CreateDatabase.bat /force` (Docker maintenance: `refresh-static-data --force`)
once to upgrade an older extraction schema; no save conversion is needed.
The engine also accepts `dungeon.generated-ded-rated-site-bindings.v1` against
generated native facts. The DED maintainer builder now requires normal generated data
and a previous immutable pack's retained authoring; it refuses old overlay
options and never regenerates encounter composition. The shipping folder now
carries native-reference DED 1.1.0 in place of full 1.0.2. Installed historical
versions stay immutable and available for rollback. Stores already at the
current extraction schema need no additional regeneration or save conversion.
New DED NPC births now use the existing durable native-actor tables. The
reviewed full-1.0.2 to reference-1.1.0 content-hash pairs retain earned rooms,
gates, frozen authoring and encounter membership under unchanged placement and
admission. Qualified old transient survivors recover from their saved identities;
missing activation/authoring or unknown nonblocking-actor survival holds the
instance for repair. It never resets the whole encounter to manufacture missing
evidence. Old transient health and pose were not saved and remain an explicit
recovery limitation. This uses the existing journal/table formats and needs no
additional database migration or force generation.
The engine can now read `dungeon.generated-drone-anomaly-bindings.v1` from
schema-29 native facts. The drone builder requires `--data-dir <generated data>`
and `--previous-pack <retained pack>`; it preserves all retained fields and
refuses changed selection, mismatched builds or incomplete native data. It no
longer takes a compiled overlay or runs a population fallback. The shipping
folder now carries native-reference 1.5.0 in place of full 1.4.0; installed
historical versions remain immutable and available for rollback. Schema 31
needs no additional regeneration or save conversion for this reader.
The engine also recognizes the exact reviewed drone 1.4.0 to 1.5.0 template
hash pairs. It retains earned instances only when selection, placement and
admission still agree. Completed waves, frozen authoring and qualified survivor
identities are verified across cold owners on Windows and Linux.
Combat 1.5.1 now selects these
generated layouts and retains all 973 encounter plans as explicit authoring.
The engine now also reads `dungeon.generated-combat-anomaly-bindings.v1`.
These references pin the complete native record and retained authoring by digest;
missing or mismatched records fail preflight before installation writes. Schema
31 needs no further regeneration for this reader. The combat builder uses
`--data-dir <generated data>` and `--previous-pack <retained pack>`; it preserves
the previous authoring rather than running a population fallback. The shipped
full combat 1.4.4 file is replaced by 1.5.1 in the shipping folder. Installed
historical versions stay immutable and available for rollback. All 176 complete
policy views and every spawn profile are preserved. Exact audited engine hashes
retain active instances when admission, position and spawn policy agree.
Newly spawned combat and drone anomaly defenders now use durable native NPC records.
Completed waves, killed defenders and surviving actor IDs can therefore survive
an ordinary owner restart. Earlier versions spawned these actors transiently;
their missing records made an unfinished wave replay after restart. Qualified
legacy waves now restore only recorded survivors, with their saved ship types
and frozen spawn entries. Original membership stays in a recovery journal;
durable survivor births are reused if the encounter checkpoint must be retried.
The old runtime did not save health or live position, so these legacy actors
resume at their frozen spawn positions with native initial health. Missing or
conflicting identities, missing durable records and uncertain nonblocking actors
stop recovery without clearing the wave or respawning the full plan. The error
`COMBAT_SAVED_WAVE_REPAIR_REQUIRED` identifies those runtime-data gaps; a static
table force rebuild cannot reconstruct missing runtime evidence. Completed waves
and fresh durable encounters keep their normal behavior.
No table regeneration or save-format conversion is required for the persistence
fix. Existing completed-wave records are retained. For drone legacy saves, all
469 retained spawn entries resolve to native profiles; 111 of 119 plan shapes
qualify for survivor recovery. Eight contain nonblocking actors whose former
saved state cannot establish their death outcome; uncertain unfinished waves
hold for repair without replay or plan removal.
Run the ordinary
`CreateDatabase.bat /force` or Docker maintenance force command once; an older
schema stops startup with that instruction. No save conversion is needed.
Packs still own site admission. Pirate exploration 1.1.0 now selects these
generated layouts instead of shipping full native template copies.

Server startup now checks generated static data before importing world services
or opening a persistence owner. Missing tables and stale setup schemas stop
with the same force-rebuild instruction before SQLite or logs are created.
Existing save compatibility/conversion errors are still checked first.

The engine also understands `dungeon.generated-pirate-exploration-bindings.v1`.
These references select layouts from schema 27 and retain policy overrides by
stable object ID. A policy digest prevents changed generator defaults from
silently replacing existing authoring. Missing layouts, mismatched builds and
policy/audit failures stop preflight before installation writes. Schema-27
worlds need no further regeneration or save conversion for this reader.
The shipped pirate 1.0.0 file is replaced by 1.1.0; installed historical
versions remain immutable. All 204 complete policy views are retained.
For this audited publication, exact old/new engine fingerprints preserve active
instances when template selection, placement and spawn policy agree. This
includes baseline data/relic slots that select pirate-pack templates. Earned
hacking receipts, failure counts, frozen layouts and cargo survive restart;
emptied and removed cans stay absent. Changed content, eligibility or placement
still follows normal replacement. No save conversion is needed.

`EVEJS_CLIENT_RECORDS_ROOT` must contain the build directory, for example
`<root>/3724492/records.json` (the client build, not the SDE build). For direct `docker run` maintenance commands,
pass `maintenance refresh-static-data --force` after the image name; Compose's
maintenance service supplies the first command for you.

NPC profiles with an explicitly selected corporation now derive its faction
from the matching SDE even when their hull and presentation are authored.
Those authored bindings and corporation-less ownership choices are preserved;
the 57 redundant faction values have moved out of the retained seed.

Ore pack rebuilds now require matching generated item-type and dungeon
catalogues, and stamp the SDE build actually used. Native facts come from those
catalogues and the compiled raw record; retained defenders remain active and
uncompiled rows remain unchanged with their IDs listed in provenance. Use
`--data-dir <generated data>` when building against a disposable store. The
builder produces an immutable candidate; it does not replace shipped packs.

Setup schema 26 retains all compiled resource layouts in generated data: 28 base
ice/hidden-belt layouts and 198 optional ore/gas layouts for build 3698585. Run
the ordinary `CreateDatabase.bat /force` or Docker maintenance force command
once; an older schema stops startup with that instruction. No save conversion
is needed for this change.

Packs declaring `dungeon.generated-resource-bindings.v1` can now carry native
dungeon references and retained encounter/presentation authoring. Loading joins
their layouts and catalogue facts from generated data. Unselected layouts are
not admitted as sites. Missing or mismatched generated layouts stop preflight
before installation writes and point to the same force rebuild. The ore builder
supports `--native-bindings` for this format; existing full packs remain
supported. The shipped ore pack is now 1.3.0 with 124 native references and all
81 unresolved rows preserved. Startup upgrades the older official ore pack after
the ordinary force rebuild; balances and saved world state stay put.
The old full ore 1.1.0 file is no longer shipped. Developer ore builds default
to references; `--materialize` produces a separate full candidate for analysis.

For the exact ore 1.1.0-to-1.3.0 publication, 81 complete retained template bodies
are unchanged. Their verified receipt fingerprints now preserve an active
instance's progress when admission still selects the same template and placement.
The 118 compiled native representations are excluded from that exception: the
new client includes actual ore type/stock/position changes. Different content,
placement or eligibility still follows ordinary replacement/removal. The ledger
contains fingerprints, not another copy of old native layouts.

Maintainer family-manifest tools now take their build from the client-record
index, accept `--source-root`, and derive matching resource exclusions instead
of using the old 3475087 index on newer bundles. An explicit exclusion manifest
must have the same build. Historical count checks remain for historical input;
reviewed family selections remain checked on every build. This tool repair
does not change the generated schema, installed packs or normal setup steps.

Schema 24 adds SDE gas names to the 74 generated gas layouts. The shipped gas
pack 1.2.0 carries references and retained authoring instead of a second native
snapshot. Its builder reads normal generated data by default (`--data-dir` for
a disposable store); a separate compiler overlay is optional. All 74 selections,
nine defender plans and spawn profiles remain. Older engines refuse the new
`dungeon.generated-gas-type-names.v1` capability. Run the same ordinary force
command before starting this version; no save migration is required.

The reviewed gas 1.0.0-to-1.2.0 upgrade also preserves active-site identity and
earned progress through exact historical/current template fingerprints. Only
source labels, redundant resource metadata and coordinate rounding changed in
the hashed encounter fields. This exception does not admit unknown fingerprints,
changed placement, future content or expired sites. Existing spawn provenance
remains truthful rather than being rewritten to the new receipt.

Schema 25 additionally retains the 40 compiled mining-mission layouts and their
source-derived target manifest as optional generated data. Normal force setup
selects them using the mission catalogue generated in the same run; it does not
need an older store or a separate manifest/compiler invocation. The mining pack
builder now reads those tables by default (`--data-dir` for a disposable store).
Explicit overlays/manifests remain analysis inputs and must match both native
build and complete template selection. Schema 26 also generates the 45 selected
mission names. Mining pack 1.3.0 keeps all 40 native references and captured
briefings, setup, rewards and encounters, replacing the full 1.0.0 snapshot in
fresh releases. It declares `dungeon.generated-mining-mission-bindings.v1`;
older engines refuse it. Loading joins the native layouts/objectives/names
before admission and installation writes. Missing or inconsistent data points
to the ordinary force rebuild. No mining site is admitted without the pack.
The builder defaults to references; `--materialize` produces a full analysis
candidate. Existing full packs remain supported. Run the ordinary force command
before startup; no save migration is required.

Developer content builders and Security audits now read NPC profiles from the
configured generated game tables. Generate those tables from matching inputs
with `tools\DatabaseCreator\CreateDatabase.bat /force` before running these tools;
they no longer substitute the historical repository NPC snapshot. This reader
change does not alter encounter authoring or installed pack contents.

Career authoring tools also use the configured generated mission, agent, dungeon
and item-type tables. The resource evidence extractor's `--data-root` now applies
to its native objective threshold as well as its Dogma input. Captured release
layouts remain explicit pack inputs; native catalogue facts may change when
regenerating for a newer client.

The initial Career site builder now promotes unowned metadata-only catalogue
rows into authored encounters, supports current coordinate arrays as well as
older vector objects, and checks generated client/SDE and declared layout
builds. It records its own source builds instead of inheriting AIR pack stamps.
Use `--output <candidate.json>` for review; an existing output is never replaced.
The captured-scene release pipeline remains the source for released captures.

Direct table patch commands are retired: dungeon compiler `install --pack` and
production-policy `--apply` now point to the common force workflow. Stop the
server and use `CreateDatabase.bat /force`, or Docker maintenance
`refresh-static-data --force`, for generated tables. Optional compiled encounter
packs still use `tools/ContentPacks/index.js install`. Production-policy `--check`
is read-only and follows the configured generated data directory.

Scene-site discovery now skips metadata-only catalogue rows before creating a
runtime instance. This prevents a sensor-state listing failure after the force
rebuild. Existing accepted instances and catalogue metadata remain intact.

Developer mission, agent and NPC evidence readers now follow the configured
generated tables. AIR evidence references support data roots outside the
checkout. NPC loot-routing `--fix` no longer patches profiles; edit retained NPC
authoring and use the normal force rebuild. Its exported audit API can still
produce in-memory proposals with `write: false`. Parity report output cannot
replace generated tables.

Blood-Stained Stars now reads arc membership and branches from generated mission
and agent tables. Captured cargo, gifts, locations, rewards and presentation
remain supplements; cached native rows no longer replace current catalogue facts
or fill missing generated identities. Keep the same captured content pack and
save. Restart after the normal matching-input force rebuild.

AIR pack rebuilds now use the retained `airCapturedAuthoring.json` input and the
matching generated client/SDE catalogue. Use `--version <new-version> --output
<candidate.json>`; the old donor checkout is unnecessary for this path. This
preserves the later wire, camera, placement and choreography corrections that a
donor-only rebuild omitted. Fabricator pack builds also require an explicit
version and accept a candidate output path. Neither builder replaces an existing
immutable publication or changes the shipped packs automatically.

## Upgrade an existing SQLite save

Existing schema 35 saves need only a normal restart. The server adds Faction
Warfare membership warnings, I-Hub state, LP tax snapshots, complex
replacement deadlines, and Crimewatch consequences for Incursion repairs in
place. Occupation, membership, reward progress, and existing repair receipts
are retained.

Empire Faction Warfare Complexes 1.0.1 supplies the regular complex spawn and reward
rules.
[Faction Warfare occupation](https://github.com/rrfarmer/EveOffline/blob/main/doc/FACTION_WARFARE_OCCUPATION.md)

### Older legacy SQLite saves

`SetupEveJS.bat` and the setup window do this for you, on a native or a Docker
install. Their "Game save format" step runs before the game database step,
converts an old save with `tools\Maintenance\upgrade-legacy-save.js`, and moves
the original `gamestore.sqlite` and its `-wal`, `-shm` and `-journal` files,
unchanged, into a `backup-<date>-pre-shared-schema` folder next to the save:
`_local\gameStore\` on a native install, `/var/lib/evejs/gameStore/` in the
Docker data volume. If the conversion fails, the original save stays where it
was. To run only this step: `SetupEveJS.bat -Only save-upgrade`.

On a native install, keep the server stopped while it runs. With Docker, setup
first updates the image, then stops the `server` and `market` containers; the
"Backend services" step starts them again. Without setup, the same Docker
upgrade is:

```bash
docker compose build init
docker compose stop server market
docker compose run --rm --no-deps maintenance upgrade-save
docker compose up --detach
```

Saves from before the 10 trillion ISK wallet limit can hold wallet journal lines
with amounts too large for the new format. The conversion leaves those lines
out, and lowers the old copy of the balance kept on a character record to the
wallet limit. It lists each change it made. Wallet balances are not changed, and
the backup keeps the original lines.

Saves from 261115.2 and older can hold drones left in space without a pilot
(after a warp, dock, jump, logoff or lost ship) that were saved still following
their last order, often heading to a point 1e17 m away. Such a drone flew off at
full speed after every restart, out of reach. The conversion removes every drone
and fighter in space that has no pilot and reports how many it removed; the
backup keeps them. Target points that far away no longer fail the conversion
with "items differs after conversion".

The same step then saves each dungeon site in the save that has no part
fingerprints yet (`dungeon_instances.subtree_digests`). A converted save has
none, and a save from a server before those fingerprints has some without them.
The server rewrites such a site in full the first time it saves it, about 10 ms
each, and saving thousands at once during the first start held the database
long enough for the scheduler to time out and stop startup. The step saves them
in batches of 200 with the same content, about 10 seconds per 1,000 sites, so
the first start is quick. It also runs on a save that is already in the current
format, and refuses to run while the server holds the save. To run it alone:
`node tools\Maintenance\upgrade-legacy-save.js` (or
`docker compose run --rm --no-deps maintenance upgrade-save`).

To convert by hand instead, follow the steps below.

Startup checks the game database before loading the world. A legacy SQLite save
stops startup and prints the manual conversion command for that save. With Eve.js
stopped, run the command and wait for verification to finish. Move the original
`gamestore.sqlite` and any adjacent `-wal`, `-shm` or `-journal` files together
into a backup directory.
Install the converted file as `gamestore.sqlite` at the original path, then start
Eve.js again. [Shared game schema](SHARED_GAME_SCHEMA.md#shared-schema)

For Docker Compose, run the printed `node` command inside a one-off `server`
container. For the default volume paths, the commands are shown below.

```bash
docker compose stop server
docker compose run --rm --no-deps server node /app/server/src/gameStore/migrateSharedStore.js /var/lib/evejs/gameStore/gamestore.sqlite /var/lib/evejs/gameStore/gamestore.shared.sqlite
```

Back up the original and install the converted file in the same volume before
starting the service again. Keep the separate Rust market database with the world.

When regenerating static tables in the same maintenance window, install the
converted save first. A native Windows setup can then run
`tools\DatabaseCreator\CreateDatabase.bat /force --client-root "<matching EVE cache>"`.
For Docker, export the matching client records from Windows as shown in
[manual Docker setup](SETUP.md#manual-docker-setup), mount that export, and run
`docker compose run --rm --no-deps maintenance refresh-static-data --force`.
The force run rebuilds the generated game tables and keeps the converted save.
This setup revision adds client datasets for dungeon objectives,
environment anchors, epic arc links, clone grades, graphic IDs, and solar-system
content and scanning contracts. It generates
the mission catalogue, Alpha skill caps, and station and structure locator
mappings and wormhole environment records from the matching client. Probe and
launcher definitions, their charge compatibility, and supported wormhole code
properties now follow the matching SDE. The catalogue includes the Academy
probe and launcher; Academy charges require an Academy module, and core
launchers no longer advertise combat probes that exceed their capacity.
Re-export client records with this release even if the build number matches:
the bundle now includes `probe-contracts.json` and `skinr-contracts.json` and preserves native float
precision. Scanning constants and formation vectors come from the matching
client code and geometry library. Windows setup can extract them directly;
Docker consumes the same export.
SKINR skill increments and run, job and listing defaults are also extracted
from the matching client code. The saved-design base budget and economy
rates remain separate retained server inputs.
It also regenerates NPC profile facts and
capital encounter manifests, including their referenced item properties and
Dogma, from the matching SDE. Capital encounter choices remain an explicit
server policy. It regenerates common
Dogma behavior projections from the matching SDE, retaining the existing
server settings and command identifiers. If Docker reports a different dataset list, rerun the
record export on Windows and copy the refreshed export to the Docker host.
Native Windows setup can read the new records directly from the matching
client cache during the force run. Check the build and `clientStaticExtraction`
in the store's `manifest.json` after startup.

Setup also generates moon mining beacon positions from the matching client,
NPC faction standings from explicit server assumptions plus SDE corporation
relations, and insurance quotes from SDE hull base values. Moon survey
compositions retain their synthetic, stable-seed generator. Fresh storefronts
start without New Eden Store, SKINR catalogue or EverMarks offers. A force
refresh keeps existing operator-owned store edits, saved purchases and player
listings, and does not replace an existing moon-composition world.

Before replacing static tables, force refresh also retains immutable SKINR
layouts referenced by an existing save. It reads the installed catalogue first,
then that world's `backups/static-data-*` catalogues if an earlier refresh
already removed it. Only missing, save-referenced layouts are added to SQLite;
licences, purchase receipts, balances and stock stay unchanged. Keep those
static-data backups until the upgrade is verified. If a referenced layout is
unavailable, refresh stops before replacing tables and names the missing hash.
Restore that world's previous catalogue or backup and rerun `/force`.
Subsequent runs leave the retained layouts unchanged. Fresh saves still start
with empty storefronts. New catalogue entries retain their immutable previews
in the save when seeded, so later source retirement cannot break a purchase.

This setup revision also removes 182 rounded NPC chase-speed copies. Force
refresh uses the matching SDE's full-precision values instead (at most half a
meter per second different). Explicit passive-hauler speed policy remains.
Zero chase-duration chances now remain zero rather than taking the missing-value
fallback; six seed workarounds have been removed without changing their output.

Wormhole static-code selections and wandering spawn/count recipes now live in
the owner-approved `wormholes.json` server policy. Force refresh expands them
with current client system classes, geometry and matching SDE type properties.
Existing selections, slot order and spawn counts are preserved, including
Thera's repeated codes. The old generated wormhole snapshot is no longer an
input. Edit the explicit policy for intentional selection changes and rerun
normal force refresh.

Resource/mining compiler commands now take their build from the selected
first-party export's `records.json`. An explicit build override must match.
This removes the old environment-variable requirement for current exports and
prevents applying an older build's target counts or source stamps by accident.

Gas pack maintainers now rebuild from matching generated layouts and item
types plus `gasSiteEncounters.json`. An explicit client overlay remains supported
for analysis. The nine retained defender plans no
longer depend on an old base snapshot. A mismatched client/SDE build stops the
pack build. This builder repair does not replace an installed pack by itself;
normal immutable pack versioning still applies.

Mining pack rebuilds now use an explicit matching `--client-overlay` and
`--manifest`, generated client/SDE companion tables, and
`miningMissionAuthoring.json`. Captured mission setup, rewards and presentation
are retained. The removed pre-extraction base is no longer needed; an explicit
`--authored-base` can still supply candidate authoring. Rebuild immutable packs
under a new version as before.

NPC scheduling now uses the same server group rule during import and setup,
with explicit per-profile exceptions. The rebuilt intervals are unchanged for
the current build; no save migration is required.

Native-backed NPC profiles now derive their selected corporation's faction
from the matching SDE. The 2,186 removed identity-manifest copies all match the
current affiliations, so this changes no current encounter ownership. A later
corporation-affiliation change will flow through the normal force rebuild.

Dungeon setup now reads retained authoring from
`tools/DatabaseCreator/setupInputs/seeds/dungeonAuthority.json`, the same file
in native checkouts and releases. The old full table is no longer a setup input.
This input move preserves all remaining encounter definitions. The TQ mission
installer now writes this retained input, with backups, rather than patching the
old snapshot and generated runtime table. After installing captured authoring,
stop the server, run `/force`, and restart. The composer reads generated tables
from the configured store; generate them first if they are missing. Pack ownership
extractors also write canonical authoring. Their `--sync-local` option now runs
the force maintenance generator, so stop the server and provide matching inputs
first; it no longer copies JSON directly into the running installation.

This revision removes the old generic dungeon populations and community-only
site families, as requested by the owner. A native catalogue entry without a
native or authored encounter plan remains available as metadata but cannot
spawn a new instance. Native compiled content and installed authored packs
remain available. Force refresh preserves existing saved instances.
Dungeon template names, classifications, objectives, environments and resource
references now regenerate from matching client records. The old cached values
are no longer inputs. Use the normal `CreateDatabase.bat /force` or Docker
maintenance force refresh before starting this release.

NPC fitting, loot and encounter tables are also regenerated from explicit
server policy and validated against current SDE types and systems. The
existing ordered selections and tuning values are preserved. Triglavian and
Drifter lists derive Pochven membership and exclusions from current records;
the observatory selections remain an explicit server policy. Developer NPC
snapshot importers and the one-time Sleeper patch no longer write tables.
Edit the documented setup policies and seeds, then use normal force refresh.

Station docking fields now regenerate from matching client locators and SDE
station centers. All optional station rotations supplied by the client are
used; other stations retain their asset defaults. The legacy placement
snapshot is no longer an input. Station and structure locator vectors also
retain native precision. Run force refresh to install these projections;
the existing client-record bundle already contains the needed raw records.

SKINR economy rates and fees now come from the versioned `skinrEconomy.json`
override. Existing values and the fee-quote version are preserved. Generated
sequencing tables are outputs, so editing them is no longer a way to supply
rates to setup. Edit the documented policy and run normal force regeneration.
Client records supply the matching tier and skill rules.

Fresh installations create the shared SQLite schema automatically and load the
normal starter data on first startup.

## Updating to a release for a newer client build

This release targets EVE 24.02 build `3724492`. Prepare a matching client copy
using [the setup guide](SETUP.md#before-you-start). A copy prepared for
`3396210`, `3693310` or `3698585` needs to be replaced with a copy of the matching build.

When CCP has published no SDE for the release's build, the database setup downloads
CCP's newest archive and extracts it as that build's SDE (its `_sde.jsonl` keeps
the archive's own number as `archiveBuildNumber`). Everything generated is stamped
with the release build. The first run for 3724492 downloads the 3720952 archive
again unless it is already in `_local\downloads\sde`. The content packs that bind
to generated facts ship as new versions for 3724492; the updater replaces them.
On the first start with them, the active sites those packs placed (anomalies, signatures,
Homefront and similar) are replaced with fresh ones; progress inside a site you were part-way
through is not kept. Characters, items and the rest of the save are unchanged.

A release for a new client build changes the game tables generated from the SDE: item
types, dogma, ships, skills, stations, solar systems and so on. Your store keeps the ones
it was made with, so after the update it would serve the old build's tables to the new
client. The updater asks for a copy of the new build, sets it up, checks the
generated tables and runs the rebuild if needed; see [How to update](#how-to-update).
Server startup validates the installed tables and reports how to repair missing
or mismatched data.

- To refresh by hand on Windows, stop the server and run
  `tools\DatabaseCreator\CreateDatabase.bat /force --client-root "<matching EVE cache>"`.
  In Docker, [export the matching client records](SETUP.md#manual-docker-setup)
  and run `docker compose run --rm --no-deps maintenance refresh-static-data --force`.
- The maintenance command backs up replaced tables under
  `_local\backups\static-data-<old build>-<time>\`. The SQLite save and installed
  content packs are preserved. Use `--dry-run` to preview the replacements
  or `--check` to inspect the current store.
- Close the old client and stop the native server if it is running. Open
  `SetupEveJSGui.bat`, select your backend and **Play on this PC**, and browse
  to the new client copy. Select **Install** after the checks pass. To go back,
  install the previous release and restore the tables from the backup folder.
- Item rows copy a few type fields (group, mass, volume, radius, name) when an item is
  created, and 134 types change one of them in 24.02. The refresh does not rewrite those
  copies yet; see `BUILD_3693310_MIGRATION.md`.
- On the first start after the update the NPC corporation records are rebuilt once from the
  new tables (seed version 3). 28 NPC corporation rows change in 24.02, among them the
  Intaki corporations 1000144 to 1000147, which move to Caldari State. Player corporations are
  not touched.
- The achievement catalogue is replaced by the 24.02 one (219 achievements, the Career Program, 148 titles).
  Existing progress, reached milestones and claimed rewards are kept; new achievements start at zero. ISK rewards
  are new. See `ACHIEVEMENTS.md`.
- The shipped agent table gains 29 agents the SDE lists, and the agent list the client
  receives (`agentMgr.GetAgents`) now matches Tranquility's, which leaves out Society of
  Conscious Thought, Jove and CONCORD agents, tutorial agents and level 6 agents. Both
  arrive with the release and need nothing from you.

Corporation votes now count the shares each voter holds at the vote's deadline,
and the `corporationVotes` table records the weights and the result on a case
once its deadline passes. When the updated server first loads that table, it
marks each stored case once: a vote that had already ended keeps the weights it
was stored with and the result it showed before the update, and a vote still
running is counted at its deadline. On a shared SQLite save the server adds
three columns to `corporation_vote_cases` (`weights_at_deadline`,
`weights_final`, `result_option_id`) the first time it opens the save, and
keeps the existing vote cases. No migration, reset or database rebuild is
needed.

Sovereignty Hub workforce transfers now follow CCP's rules. An importing Hub
receives workforce only from a source Hub that is set to export to it, that
belongs to the same alliance, and that it can reach by stargate through Hubs
set to transit. It receives the amount the exporter is set to, up to what that
system harvests, from at most three sources. Before this update an importing
Hub drew up to 1,000 from each listed source, whatever the source was set to.
After updating, check any Hub that imports workforce: if a source shows no
workforce, open the source Hub and set it to export to the importing system.
Only the owning corporation's CEO or a Station Manager can change these
settings. Saved settings are kept; no migration, reset or database rebuild is
needed.

A Tevis Jak mission (agent 3019369, The Blood-Stained Stars) offered or accepted
before 2026-11-09 can hold a return location of 0, and opening Tevis's conversation
then shows a blank window. Missions offered since then are correct. To fix a saved
one, stop the server and run
`tools\Maintenance\ResetMissions.bat -CharacterID <character ID> -AgentID 3019369`.
Tevis offers the mission again; arc progress is kept.

Observatory Flashpoints add the runtime table `observatoryFlashpointReplay`.
It is created automatically; no database rebuild or manual migration is needed.
Back it up with `dungeonRuntimeState`, `items`, `characters`, `corporationRuntime`
and `walletAuthorityState`. The receipts preserve completed payouts, physical
loot and diagram exchanges across retries and restarts. Do not delete them to
replenish rewards. Encounter behavior targets the supported June 16, 2026
snapshot; see [the encounter notes](https://github.com/rrfarmer/EveOffline/blob/main/doc/observatory-flashpoint.md) for sources and
explicit reconstruction choices.

Assembled drones now retain combat, ECM and repair cycle deadlines in the optional
`items.droneState` field, so recalling and relaunching them preserves the remaining
cooldown. Existing drones begin retaining this state after their first cycle on
the updated server. Repackaging clears it. No migration, reset or database rebuild
is needed.

Security missions at levels 2–5 now quote provisional standing gains and decline
losses (agent standing 0.014, 0.020, 0.028 and 0.036 per level) in place of a
projection that could promise +56% at level 5. Offers and accepted missions saved
before the update keep their old quotes, including inflated decline losses. Stop the
server and run `tools\Maintenance\ResetActiveMissions.bat` to clear current offers
and accepted missions before playing on, or turn in and decline them knowing the
old values apply. A repeated decline, and an accepted mission that expires, now cost
standing once. Anomic (burner) missions are offered at level 4 and cost nothing to
decline, quit or let expire; saved level 5 Anomic missions keep working. Every 16
qualifying completions at one faction and level now bring a storyline offer, which
can be declined for free. Security packs 4 and 5 ship as 1.2.1. On a shared SQLite
save the server adds a `storyline_agent_id` column to
`mission_reward_finalizations` the first time it opens the save.

Blood Stained Stars 1.4.0 applies retail corrections to nine captured missions
(objectives, actor lifetimes, agent messages and Recovery's relic hack, which can
now be retried without losing the mission item) and gives all four Our Man Dagan
commanders a location for dialogue and journal warps. It installs on the next server
start. Sites already materialized keep their saved population; new sites use the
corrections. No reset or migration is needed.

A shared mission turn-in now divides the epic arc faction bonus and other mission
standing bonuses among the fleet, as it already did agent and corporation gains.
A storyline mission's faction standing now goes whole to the completing pilot
(see `FLEET_SHARES.md`). Turn-ins made before the update are not changed.

Blood Stained Stars 1.3.0 makes the remaining uncaptured missions playable:
Tracking the Queen parts 1 and 3, and the Gallente, Minmatar and Amarr Our Man
Dagan. It installs on the next server start; captured scenes are unchanged.
No reset or migration is needed.

Blood Stained Stars 1.2.0 makes Royal Jelly (mission 14138) playable, which
lets characters continue past mission 21. It installs on the next server start
and changes no other scene. A character already holding the Royal Jelly offer
can accept it after the restart. No reset or migration is needed.

Blood Stained Stars 1.1.0 extends the optional mission pack while retaining its
original phase-one scenes. Restart the server and reconnect after updating.
The added NPC cargo handovers retain delivery intents in the existing dungeon
instance state and permanent inventory custody receipts. Preserve dungeon and
inventory state together in backups; do not delete receipts to repeat a delivery.
Scene ticks recover interrupted handovers. No reset or manual migration is needed.

Starter schools 31-38 now carry the client's own school corporations, and each
school's station is that corporation's school station (for example, Royal Amarr
Institute in Emrayur). The shipped `characterCreationSchools` table refreshes an
existing store on start; no database rebuild is needed. New pilots join the
corrected school corporation. Existing characters keep their corporation, but
their school fallback home station follows the corrected table.

CRAB beacons now retain an `encounter` under their existing
`customInfo.evejsMobileAnalysisBeacon` state, plus permanent reward/drop receipts
in `items` and durable wave members in the existing native NPC tables. Back up
`items`, `npcEntities`, `npcModules`, `npcCargo` and `npcRuntimeControllers`
together. Do not delete grant receipts to replenish rewards. Existing linked
beacons start their missing encounter when their scene loads, without credit
for time offline. Beacon expiry now belongs to this runtime: the inventory row's
generic `expiresAtMs` is null, while the existing custom-info deadline remains
authoritative. This permits earned loot to drop before the beacon is removed.
No database reset or static-table rebuild is needed.

New CRAB links also charge signal interference. During payment, a versioned
`linkPayment` undo journal in the beacon's existing custom-info record holds the
previous character-energy and system-interference rows. The game authority
recovers unfinished payments at startup, on scene load, or before a later link;
a fully committed link retains its charges. Preserve `items`,
`characterEnergyState` and `solarSystemInterferenceState` together in backups.
Existing running links keep their state; the new interference costs apply when
starting a new link. No new table or manual migration is required.

Restart the server and reconnect the client after the CRAB meter correction so
both cached resource states receive the corrected floating-point payloads.
New CEQ states recharge at the extracted client's default of 4.4 per hour;
previously stored recharge policies remain valid. Wave members now retain an
`arrivalPending` flag inside the existing beacon encounter. Failed arrivals
reuse their durable native NPC birth; no data reset is needed.

Jump clones now retain the active body's name in `characters.activeJumpCloneName`
and refresh cached augmentations after a jump. Existing records need no migration;
an absent active name is treated as empty. Names already lost before this fix
must be entered again. Pod death clears the destroyed body's name.
Swapping clones within the same NPC station or Upwell structure preserves the
existing remote-jump cooldown, including when it is already active. Only jumps
to a different location (or a ship clone bay) start a new cooldown.

Phase 8 OCF fatal outcomes add death positions and commit ordinals to the existing
`npcEntities.incursionOutcomes` journal, with event references in the encounter's
retirements. No database rebuild is needed. Preserve this journal alongside
`incursionReplay` when restoring backups; older deaths without these facts must
not be treated as proof of a physical civilian drop.
OCF civilian drops also retain their plan and acknowledgements under
`dungeonRuntimeState` spawn state `incursionCivilianDrops`, using the existing
permanent item grant receipts for the hull and cargo. Back up these records with
`items`, `npcEntities` and `incursionReplay`; do not delete receipts to replenish
spent drops. Existing installations need no reset or static-table rebuild.

War declarations now retain their operation in `corporationRuntime.warDeclarations`,
with matching bill/war creation keys and wallet adjustment receipts. Existing
tables are extended automatically; no database rebuild or reset is needed.
Preserve these records together when restoring backups so interrupted fees,
bills and wars can recover without a second payment. See
[war declarations and recovery](https://github.com/rrfarmer/EveOffline/blob/main/doc/WAR_DECLARATIONS.md) for the optional peace-treaty
switch and focused tests.

Fleets now share NPC bounties and mission rewards. A mission reward settlement now
stores each recipient's share and any leg it skipped, and a settlement left
unfinished by an older version still settles as it was prepared. Keep bounty pending
and settlement records with mission state in backups. Restart after updating. No
database rebuild, mission reset or content-pack reinstall is needed. See
[Fleet shares](https://github.com/rrfarmer/EveOffline/blob/main/doc/FLEET_SHARES.md).

Agent mission ISK and NPC bounties earned in a Safe Security (Exordium) system now
pay CONCORD's 20% Safe Security tax. Mission reward settlements store the security
tax they locked in, and pending bounty payouts store the tax per kill. A settlement
or bounty payout stored by an older version pays as it was quoted. Restart after
updating. No database rebuild or reset is needed.

`config/gameplay.json` now accepts `missions.missionStandingGainMultiplier`
(environment override: `EVEJS_MISSION_STANDING_GAIN_MULTIPLIER`). Its default `1`
keeps mission standing gains as they are. Any non-negative value scales every
standing gain a mission makes, including a fleet sharer's part and derived gains;
`0` makes none. Standing losses, and standing changes from anything other than
missions, are unchanged. Config initialization supplies the default for older
files. Restart the server after editing it. No database migration is needed.

Career pack 1.4.1 now contains all 180 career missions, 20 chains and 100 agent
bindings as well as 93 sites. Normal startup installs the newest bundled pack;
restart after updating. Older site-only pack versions remain immutable. No
static-table rebuild or character reset is needed. Active older lessons update
their predicates while retaining kills, actors, loot and receipts. Previously
closed sites and already paid rewards stay closed/paid. Existing offers retain
their stored reward amounts; new offers use corrected capture precedence.

Keep `characters.careerPendingEwarEvents`, dungeon `spawnState.careerLesson`,
mission sequences and inventory custody receipts together in backups. These
fields extend existing owners; there is no new database directory. The twelve
uncaptured racial AIR BPC outcomes use a documented provisional one-run ME0/TE0
copy until exact retail metadata is recovered. See [career rewards](https://github.com/rrfarmer/EveOffline/blob/main/doc/AIR_CAREER_REWARDS.md).
Pending AIR wallet claims retain their permanent economic keys across the
native journal-type correction. Exact pre-fix type-3 receipts are reused, with
no journal rewrite or second payment; no manual claim or wallet reset is needed.

Visions scene pack 1.0.4 and Fractured Legacy 1.0.2 include timed holograms, companion movement/effects,
native-described purging and proximity mines. New instances require
`epic-scene-actions-v1`; existing frozen layouts keep their old scene policy.
The new releases also require `epic-cinematic-warp-v1` or
`epic-branch-effects-v1`. Captured holograms retain their native warp profiles;
transmit effects use durable simulation milestones. Older orphaned mine
commands recover through the existing hazard index before admission or purge.
Fractured milestones, finite effects and departure use native scene time; newly accepted mine losses
retain wall-clock timestamps for insurance eligibility.
Visions 1.0.3 combines the Caldari progress/combat policy from main with the
captured cinematic release. New room clocks follow the scene's simulation time
across maintenance/combat callbacks and preserve durable progress on recovery.
Accepted older instances keep their frozen policy; no mission reset is needed.
Visions 1.0.4 additionally uses captured Caldari rescue/protection/destroy timers
of 240/90/300 seconds and the captured protection bonus failure count 2 (one loss
allowed). Only new attempts admit these values; already accepted missions keep
their saved rules. The prior 1.0.3 release is an immutable compatibility fixture.
Visions 1.0.5 makes Intaki Liberation finishable: the Executive Defense Cannon is immune to damage, as on
Tranquility, so a paid sensor dampener cycle on it removes it (standing in for the Federation Erebus shot) and
releases the haulers. It also names client build 3693310.
The 1.0.4 release moved to `tools/VisionsOfGreatness/fixtures/releases/`.
Visions 1.0.6 retains the 1.0.5 gameplay predicates, restores captured named NPC
objective groups for fleet counting and target selection, and consistently targets
the supported client build 3698585 in its manifest, native policy and description. Historical
1.0.5 bytes remain unchanged under `tools/VisionsOfGreatness/fixtures/releases/`;
its builder keeps the original build-3693310 identity after native-data updates.
The server also restores the Pator, Golgothan and Intaki objective feeds for
already accepted private missions, retaining live actor identities and attended
timer progress. No mission reset is required. Caldari gate refusals now give
rescue/briefing guidance; the Revelation repair instruction belongs only to its
Golgothan gate. Existing scripted outcomes and economic rewards are retained.
Career 1.4.1 corrects new repair-target health without resetting existing actors.
Back up dungeon `spawnState.epicSceneActions`, `fracturedLegacyActions` and
`siteHazardOutcomes` alongside existing mission/actor/custody state. They extend
the existing dungeon owner and require no new data directory or rebuild.
Four epic AIR UUID corrections retain legacy aliases and paid claim custody.
Complete-arc credit also reads the existing durable terminal mission record;
no achievement or claim reset is needed. See [the follow-up report](https://github.com/rrfarmer/EveOffline/blob/main/doc/RETAIL_PARITY_FOLLOWUP_2026-11-03.md).

The Stand now rejects a supplied-hull loss that occurred before its first
kill/fleet arrival, including an older death plan acknowledged later. Full
fleet defeat remains the survival alternative. This is a server predicate
correction using durable loss receipts; restart after updating. New receipts
record fleet-arrival eligibility when prepared, preserving event order under TiDi. It needs
no new pack version, static-table sync or reset of completed lessons.

Fractured Legacy now ships three captured scene templates in
`evejs.fractured-legacy`. Restart after updating; startup installs the pack.
Existing mission and agent identities remain authoritative, with no static-table
sync or character reset. Mining/hacking and stage progress remain in the existing
dungeon instance, and the Odysseus delivery uses permanent item-custody receipts.
Keep those with mission progress and inventory in backups. New reward offers and
settlement legs retain explicit blueprint research values; existing pending
rewards keep their stored values. See [the retail mission comparison](https://github.com/rrfarmer/EveOffline/blob/main/doc/RETAIL_MISSION_PARITY.md).
Previously accepted sites retain their stored layout snapshots; reconstructed
Fractured Legacy scenes apply to newly accepted missions.

Visions of Greatness now ships all eight missions and five agents through a
bundled missing-identity supplement, plus the `evejs.visions-of-greatness` scene
pack. Restart after updating; normal startup installs the pack. Existing static
catalogs retain precedence and need no rebuild or manual sync. The arc uses the
existing epic mission progress and 90-day replay records. Its supply openings
retain `visionsCrateOpenings` within `newEdenStoreRuntime`, together with permanent
atomic item-exchange receipts; preserve both owners when backing up/restoring.
Repair completion and platform hack outcomes remain with their dungeon instance.
No character reset is needed. See [the retail mission comparison](https://github.com/rrfarmer/EveOffline/blob/main/doc/RETAIL_MISSION_PARITY.md).

Security mission levels 1–5 now ship as five optional version-1.1.9 content
packs. Install the desired levels through the existing content-pack installer,
then restart; new mission offers use the installed content. Existing accepted
missions keep their stored snapshots. The base's observed mission definitions
retain their gameplay and gain client evidence, captured payout/setup metadata,
and mission 909's native room message. Keep normal backups; no new data layout
or character reset is required. See [the Security content catalogue](https://github.com/rrfarmer/EveOffline/blob/main/doc/security-missions/README.md).

Security rewards now consume installed mission payout data and captured quotes.
Existing offered/accepted missions retain their stored reward amounts. Optional
`rewards.tqOfferEvidence` records the source capture hash and line references;
keep it with mission state when backing up or restoring. Older saves need no
rebuild or mission reset. Restart after updating; new offers use the new reward
rules. Content packs remain a separate installation. See
[Security rewards](https://github.com/rrfarmer/EveOffline/blob/main/doc/SECURITY_MISSION_REWARDS.md).

Ordinary Security offers now keep `lastOfferedMissionIDByAgentID` in the existing
`missionRuntimeState` character record. Keep this field with mission state in
backups so relogging or journal pruning does not lose the previous offered ID.
Older saves migrate current offers and retained history on load, before journal
pruning; discarded history cannot be recovered. Restart after updating. No
database rebuild, mission reset or content-pack reinstall is needed for these
offer rules. See [Security mission offers](https://github.com/rrfarmer/EveOffline/blob/main/doc/SECURITY_MISSION_OFFERS.md).

`config/server.json` now accepts `development.qaStarterSystemPicker` (environment
override: `EVEJS_QA_STARTER_SYSTEM_PICKER`). Its default `false` stops the client
showing the "QA - Pick Starter System" dialog, so a new character from an account
with the QA role starts in the normal starter system. Set it to `true` to bring the
dialog back. The QA role and its slash commands are unchanged. Config initialization
adds the setting to older files. Restart the server after editing it. No database
migration is needed.

Career-agent progression now keeps `careerChainProgressByAgentID` in the existing
`missionRuntimeState` character record. Retained journal completions migrate on
load, before journal pruning; permanent completed-agent flags remain authoritative.
Keep that field with mission state in backups. Completed lessons and explicit
decline/quit outcomes survive journal retention and relog. Expired offers remain
resumable. Partial history already discarded by an older server cannot be recovered
without evidence; no completion or reward is fabricated. Restart the server after
updating; no database rebuild is required. See [retail capture work](https://github.com/rrfarmer/EveOffline/blob/main/doc/AIR_RETAIL_CAPTURE_PROGRESS.md).

`config/gameplay.json` now accepts `skinr.skinrDesignIterationMultiplier`
(environment override: `EVEJS_SKINR_DESIGN_ITERATION_MULTIPLIER`). Its default
`1` preserves the standard saved-design capacity. Values from `0` to `100`
scale only the earned Design Iteration bonus; base slots and Design Concepting
are unchanged. With both skills V, `2` gives 220 slots and `5` gives 505.
Fractional totals round down. Config initialization supplies the default for
older files. Restart the server and relog after editing it. Lowering the limit
retains existing designs and permits editing/deletion, but new saves/imports
require space below the new capacity. No database migration is needed.

SKINR design export/import adds `skinr/designs/` under the data root (normally
`_local/skinr/designs/`). The folder is created when first needed. Keep exported
`.skinr.json` files with your backups, and copy received files there before using
`/skinr import <filename.skinr.json>`. These version-one files contain design
recipes; importing creates a saved draft in the existing game store without
granting component rights or SKIN licenses. Existing drafts need no migration.
Restart the server after updating; relog if an imported design remains absent
from the client's cached saved-design list. See [the command guide](CommandGuide.txt).

`/skinr skins [target]`, `/skinr delete <SKIN hash> [target]` and
`/skinr delete confirm all [target]`
manage finished SKINR licenses separately from Studio saved designs. Deleting a
finished license preserves its Studio draft for editing and sequencing again.
Studio draft deletion has been removed from slash commands; use the Studio UI
to edit or delete saved designs.
Restart after updating to register the commands. Existing stores need no
migration. See [the command guide](CommandGuide.txt) for marketplace restrictions
and the effect on activated rights, copies and applied ship appearances.

Local Aura guidance adds its native UI flag to the offline server contract:
version 4, `local-supported-features`. For the 24.02 client the server serves only the
Aura-guidance flag (plus `academy_ships_enabled` while that setting is on); the achievement
and character-title flags are no longer read. Update both server program files and `tools/ClientSETUP`,
restart the server and fully restart the client. An old running server will fail
the updated Play gate until restarted. No world-data migration, AI credentials
or external service is required. See [local Aura guidance](https://github.com/rrfarmer/EveOffline/blob/main/doc/AURA_GUIDANCE.md).

Account license notices add versioned `licenseLifecycle` metadata within each
`newEdenStoreRuntime.accounts` record. Keep its pending outbox, stable revision,
expiry and training-rate history with account fulfillment receipts, characters,
skills, skill queues and scheduled jobs in backups/restores. Missing metadata is
initialized from the existing effective entitlement; no donor runtime import or
database rebuild is required. Pre-port unrecorded grant timing is unavailable.
See [license notices and historical training rates](https://github.com/rrfarmer/EveOffline/blob/main/doc/USER_LICENSE_NOTICES.md).

Local Project Discovery adds a versioned `characters.projectDiscovery` field on
first use. Keep it with the character when backing up or restoring progress:
it includes tutorial proofs/claim, XP/AK, remaining introductory bonuses and the
issued-task/submission receipt. The Coffee content port preserves old version-1
tasks and their 512px images/replies until replaced; new tasks use the 64-plot
768px corpus and daily admission policy. Keep `characters.discoveryWalletReceipts`,
the `projectDiscoveryState` budget, and account `rewardTokenReceipts`, tokens and
`campaignRedemptions` together when backing up/restoring pending rewards. These
fields are initialized lazily; do not reset progress or rebuild the database.
Previous in-memory placeholder progress cannot be reconstructed. ISK remains
off unless explicitly enabled. Authored images are generated from program data. See
[local Project Discovery](https://github.com/rrfarmer/EveOffline/blob/main/doc/PROJECT_DISCOVERY.md).

Faction Warfare occupation queries now project the existing `fwOpenReplay`
state and the two authored Command Operations placements. No database rebuild,
donor data import or occupation reset is required. Preserve `fwOpenReplay`,
`lpWallets`, `campaignTrailProgress`, `achievements` and character AIR progress
together when backing up or restoring pending completions. Existing receipt
identities remain valid; old completed complexes do not pay again. Restart the
server and client to refresh native FW state. See
[FW occupation and query scope](https://github.com/rrfarmer/EveOffline/blob/main/doc/FACTION_WARFARE_OCCUPATION.md).

AIR Career Program ships its authored catalog with program files;
no donor runtime import or static rebuild is needed. Preserve character
`careerProgramProgress` and `careerHackingEvidence`, account
`newEdenStoreRuntime.careerProgramClaims` and queued tokens/redemptions, and the
corresponding item, wallet, SP and scheduler receipts together. Mining adds
permanent `miningLedger.careerOreQuantities` totals, backfilled from retained
history before ordinary 90-day pruning. Keep these with mining receipts and
character progress. Hacking receipts depend on durable site/container identities;
back up `dungeonRuntimeState` and `identityState` consistently. New NPC ship
killmails retain internal `careerNpcShip` provenance; old unmarked kills are not
credited by inference. See [AIR career content](https://github.com/rrfarmer/EveOffline/blob/main/doc/AIR_CAREER_PROGRAM.md).

New AIR reward claims use direct earning-character delivery and add frozen
`goalSymbol`, `catalogVersion`, entries and destination to accepted claim intents.
Existing completed queue receipts and their tokens retain their previous meaning;
they are not converted or paid again. Physical crate openings add
`newEdenStoreRuntime.accounts[*].careerCrateOpenings`; retain it with inventory
idempotency/custody receipts, industry blueprint state and scheduled jobs.
ACP booster/expert inventory rows add `careerBoundCharacterID`, preserved through
stack splits and custody. Keep these additive fields in backups. Restart the
server to register recovery owners; no rebuild or reset is needed. See
[AIR reward delivery](https://github.com/rrfarmer/EveOffline/blob/main/doc/AIR_CAREER_REWARDS.md).

The AIR merge-review fixes respect licensed MCT capacity and paused queue saves.
Only a valid tutorial activation needing an occupied slot can pause another
character's training. Reward and crate recovery also recheck live cargo capacity
before uncommitted item grants and durably retain any home-hangar fallback in
the existing per-item destination fields. Existing payout receipts remain
authoritative. Restart after updating; no database rebuild or new table is needed.

Captured AIR identity corrections migrate `careerProgramProgress` to version 2.
Four formerly misassigned native goal IDs move by their stored mission metric,
as one batch, before the durable migration is published. Preserve source receipt
IDs, old account claim keys/tokens and new semantic claim metadata together;
changing or deleting only one side can reopen or misattribute an entitlement.
Ambiguous legacy progress is retained as an error for review, not guessed.

Career-agent content packs 1.3.8 and 1.3.9 add a captured mining scene and a
field-scoped salvage lesson correction. Startup imports shipped newer pack
versions; old immutable revisions remain available for rollback. New salvage
work is stored in `dungeonRuntimeState.instancesByID[*].spawnState.missionSalvageByContentKey`.
Back it up with content entity refs, inventory custody receipts and mission
state. Pending accepted salvage effects block removal of their own instance
until recovery settles them. No database rebuild or client gameplay edit is
required. See [the capture report](https://github.com/rrfarmer/EveOffline/blob/main/doc/AIR_RETAIL_CAPTURE_PROGRESS.md).

**Back up before updating to career-agent packs 1.3.10 and 1.3.11.** Before you
start the updated server, take a full backup of your data folder, program files
and content packs, all from the same moment. Starting it rewrites saved mining
and gas stock once, in place, and there is no reverse conversion. Restoring that
matching backup set is the only way back.

Career-agent pack 1.3.10 repairs Industry part 1 (dungeon 2023), shared by all
four empires. Versions 1.3.8/1.3.9 retained its asteroid stock but omitted ore
yield metadata, causing mining lasers to reject it. Restart to import 1.3.10.
The captured pocket now uses the runtime entry key with native room ID 15182.
When an existing instance loads, its duplicate room records are reconciled
durably; recorded mining depletion, content identities and mission progress
are preserved. No mission reset or database rebuild is required.

Career-agent pack 1.3.11 incorporates the full resource review corrections.
Restart to import it. Business 3 now completes after paid mining while retaining
the separate 333 Tritanium hand-in; Industry 9's ambush requires paid mining.
Prepared extractions, permanent custody receipts, depletion and trigger times
are retained together in `dungeonRuntimeState.instancesByID[*].spawnState.missionMining`
and the existing inventory receipt ledger. Back these up together. Recovery
finishes a committed grant without issuing it again, and pending receipts are
settled before their site can be removed.

`spawnState.retailResourceRevision` fences one-time captured-stock corrections;
existing depletion is translated from the previous original stock, rather than
refilling the resource. The gas training cloud retains its former environment
item identity and becomes a finite 100-unit resource. Its stock-version metadata
travels with the existing mining and dungeon records. Frozen known career hints
are upgraded without replacing unrelated encounter identities or receipts.
Explicit career scene room profiles now define the topology. Retired numeric
environment-room records and references are archived under instance metadata;
their configuration, history and canonical room progress are retained. No
database rebuild or mission reset is required.

Data/relic minigames add `spawnState.hackingContainers` to existing
`dungeonRuntimeState` instances. These records retain failure counts, terminal
container state, outcome receipts, prepared career evidence and effect-delivery
checkpoints. Homefront operation state in `homefrontReplay` adds
`hackOutcomeReceipts`. Preserve these tables with `identityState`, item custody
and character career evidence from the same backup generation. Fields are
created when needed; no data migration, static rebuild or reset is required.
Partial boards are transient and do not resume after restart. See
[hacking and archaeology](https://github.com/rrfarmer/EveOffline/blob/main/doc/HACKING.md).

Special hacking policies also retain Observatory's permanent server sealed state (3)
in the same journal. Item scope carries the authored seal/never-destroy/finale
flags; runtime hydration restores the terminal journal state before admission.
Keep item custody and dungeon state together when restoring backups. Existing
instances without a recorded seal retain their previous state; no historical
first failure is inferred into a seal during upgrade.
New materialized hacking sites freeze their authored container layout in
`spawnState.hackingContainerLayout` before creating containers or loot. Sites
with pre-existing content refs/outcomes retain the previous layout and keys,
so adopting curated content cannot regenerate an already resolved cache.
Ghost encounter state retains absolute phase deadlines and
`spawnState.siteExplosionClaims` records processed cache blasts. Sleeper cloud
position, private scope, ticks and expiry live in `hazardState.sleeperToxicCloud`.
These optional fields share the existing dungeon backup boundary.

Prepared hazard hits now live in `spawnState.siteHazardDamageEventsByID`, with
cloud tick target markers in `spawnState.siteHazardDamageTicksByID`. Each hit
retains its original hull identity, custody revision, damage and time until
health and any lethal consequences settle. The existing `items` receipt ledger
adds `site-hazard-damage` and `site-hazard-death-settled` operations; health and
its receipt commit together. Generic capsule deaths retain
`characters.durablePodDeathReceipts` placement/implant checkpoints. Preserve
these with dungeon state, items, characters, insurance, notifications and ship
kill counters from the same backup generation. Recovery runs before scene and
pilot activity, and failed delivery blocks removal of its source instance.
There is no new table, static rebuild or reset. Older explosion claims without
a prepared hit cannot reveal which ships were hit and are not replayed.

Additional AIR activity adapters retain `characters.careerActivityEvidence`:
bounded server-owned receipt identities and capped totals for accepted gameplay.
Keep this field with character progress and reward claims. It uses cents for
paid bounty evidence, milliseconds for applied EWAR time, and fixed-point HP/GJ
for measured combat effects; public AIR progress remains whole units. Metrics
stop growing at the largest supported goal and receipts are never evicted to
make an action count twice. The client cannot submit these counters.

Travel adapters add optional `characters.careerPendingGateArrival`, preserving
an accepted transition's ship/source/destination identity until item custody and
character progress agree. Version-two intents use the existing permanent
`items.__evejsInventoryGrantReceipts` ledger for atomic gate movement proof,
including after the original body moves or is destroyed. Keep these receipts
with character state; do not prune them independently. Prepared moves with no
accepted receipt cannot earn credit. Old version-one intents whose original
body/proof is already unavailable are retired without credit, preserving the
current capsule/clone and other gameplay. Distinct
region goals read retained `mapTelemetry` visits. New hacking receipts retain
system/security provenance; old metadata-poor receipts do not earn restricted
hacking goals. No existing AIR goal identities, earned points or claims change.

Mission progress retains `careerProgramMissionEvidence` inside each character's
`missionRuntimeState` entry, independently of the pruned mission journal. Native
player mail records `mail.careerPlayerMailSent`. Preserve these with character
progress, mission reward/standing receipts and account claims. Bounty and LP
adapters retain their existing settlement intents until AIR evidence commits;
back up the associated wallet/item receipts consistently. There is no static
rebuild, donor data import or reset of existing progress.

Combat adds character `careerFwEnlistment` history and frozen killmail
`careerFwFinalBlowCharacterID`, `careerFwFinalBlowFactionID`,
`careerFwVictimFactionID` and `careerFinalShipTypeID` provenance. The last field
records a validated drone controller hull without altering native killmail ship
attribution. Private Abyssal pockets retain `careerCombatOutcomes` until their
career consumer settles before cleanup. Preserve `dungeonRuntimeState`, killmail,
character and reward records consistently; old missing provenance is not guessed.

Measured combat effects add inventory-owned `items.__evejsCareerCombatOutcomes`.
Each accepted outcome and its affected persistent ship conditions share an
atomic item checkpoint. Keep this permanent source/acknowledgement ledger with
character activity evidence and reward/account receipts. It survives destruction
of the original ships and must not be pruned to make a cycle replayable. No SQL
schema rebuild is needed. A downgrade requires a complete consistent backup.

Login campaigns add optional `gameplay.json` setting `rewards.loginCampaigns`.
Existing files receive an empty default without changing the daily or Gallente
event schedules. Claims retain `loginCampaignProgress`, `campaignTokenSequence`
and owner-bound `campaignRedemptions` in each `newEdenStoreRuntime` account.
New campaign queue tokens retain their frozen `campaignGrant` identity. Preserve
this table together with `items`, `characters`, `industryBlueprintState`,
`lpWallets`, `characterExpertSystems`, `walletAuthorityState` and scheduler state when backing up. Campaign
wallet and SP/custody receipts must remain with their delivered rewards. There
is no donor runtime import or static database rebuild. See [campaigns](https://github.com/rrfarmer/EveOffline/blob/main/doc/LOGIN_CAMPAIGNS.md).

Character re-sculpt activations now retain an owner-bound fulfillment record in
`characters.resculptActivation`, with the corresponding consume receipt in
`items`. Keep both tables from the same backup generation. Startup recovers
pending activations through the durable scheduler. No static rebuild, donor
activation history or data reset is required.

NPC mining cargo now stores revision receipts and hidden removal tombstones in
the existing `npcCargo` table. The mining-owned `miningCargoCommits` table retains
extraction intents and the latest producer cycles. Preserve these tables with NPC
entity and mining state when backing up. They are created automatically; no
static-data rebuild or donor runtime import is needed.
Mined-ore wreck handoff intents live in `npcCargo.miningTransfers`; preserve them
with `npcWrecks` and `npcWreckItems`. Do not restore these legs from different
backup generations. The source NPC may remain disposable while its completed
ore wreck persists until normal expiry.

Auction contracts extend existing `contractRuntime` and `contractSettlements`
records with frozen fee terms and recoverable operations. Character wallets now
retain contract receipt identities separately from rolling journal history.
Keep these tables with item custody and corporation wallet state during backup
and restore. No database rebuild or donor runtime import is needed.

Freelance Projects now use a domain-owned `freelanceProjects` runtime table for
funded jobs, participant progress and settlement intents. It is created on demand;
no static rebuild or donor data import is needed. Keep it with character and
corporation wallet/custody data when backing up. Character wallet receipts now
retain freelance settlement identities separately from the rolling journal.

The achievement and character-title UI are now enabled by the server's narrow
local flag response. Update the program and ClientSETUP scripts together, restart
the server, then fully quit and relaunch the client through Play. The launcher
requires version 3 health with the two enabled flags; a stale server fails with
a restart message. No data reset, catalogue rebuild or client gameplay patch
is needed. See [in-game achievement testing](https://github.com/rrfarmer/EveOffline/blob/main/doc/ACHIEVEMENTS.md#in-game-testing).

Native achievements now retain stable completion receipts in the existing
`achievements` table. Ordinary dungeon instances may retain
`spawnState.achievementCompletionCharacterIDs` while earned progress retries;
successful Abyssal exits retain their canonical roster until credited.
`crimewatchRuntime` may contain `duelAchievement` intent rows, and new FW
killmails may contain server-only `achievementFwWinnerCharacterID` evidence.
Keep these runtime tables together during backup/restore. No data rebuild,
new static catalogue or client change is needed. See [achievement coverage](https://github.com/rrfarmer/EveOffline/blob/main/doc/ACHIEVEMENTS.md).

Fitted-item Trade now retains the original module identity in loaded-charge
return origins. New trades preserve this field through staging and cancellation
recovery. A historical fitted-charge origin without that identity stays pending
for inspection rather than choosing a different module in the same slot.
No reset or data rebuild is needed.

Asset safety now calculates automatic NPC destinations by solar-system distance
and security class. On service recovery, eligible undelivered records using the
old calculated fallback are updated in place. Delivered records, selected
destinations, delivery/recovery sagas, and explicit overrides are preserved.
New records store optional `nearestNPCStationInfoSource` provenance. Historical
overrides identical to the old calculation cannot be distinguished from that
calculation; unmatched historical overrides are retained. No reset or data
rebuild is needed.

Asset-safety wraps now register their 20-day deadlines with the existing durable
scheduler. Creation and GM timer changes queue reconciliation; startup recovers
pending collection/delivery work and overdue deadlines without a client fetch.
New completed deliveries store optional `deliveryNotificationStatus` in the same
record as their destination. Pending live cache invalidations are retried;
historical completed deliveries lacking this marker are not replayed. A crash
between socket send and its checkpoint can repeat the harmless invalidation.
No client acknowledgment or exactly-once socket delivery is assumed.

New corporation asset-safety collections retain their original supported
division flags. Their delivery keeps a corporation-owned wrap rather than
unpacking items into a station hangar. `collectionLegs[].destinationFlagID`
preserves each collection command, and `corporationDivisionVersion` records
the retained format. On recovery, an undelivered legacy flag36 collection is
repaired only when its saved source items and committed custody receipts prove
every original division and the items remain unchanged inside that wrap.
Repair has separate durable custody receipts and resumes after interruption.
Ambiguous origins remain pending for inspection; no division is guessed.
Existing unpacking delivery sagas keep their captured route, and already
released assets are never reclaimed. No reset or data rebuild is required.
Corporation access now requires Director/CEO authority. Corporation withdrawal
uses the user-approved emulator policy of charging the actor's active selected
corporation wallet division (default1000), with no personal-wallet or master
fallback on insufficient funds. This is an emulator policy, not captured TQ
payer parity. The recovery saga now stores the acting character separately from
the source owner, frozen payer corporation/division, and each destination owner;
older personal sagas retain their existing interpretation. Changing corporation,
authority or the selected division cancels pending work and refunds its original
division. Completed custody receipts settle before these new-action checks.
Corporate adjustment receipts commit with balance/journal in the existing wallet
authority's owner record (or corporationRuntime in compatibility mode) and are
retained per division as adjustmentReceipts. Reused keys cannot apply money twice;
the bounded receipt limit refuses new keys instead of evicting replay evidence.
Refunds opt into exact credit and remain pending if the wallet cannot accept the
full amount. No database rebuild is required.
Personal safety roots can also be recovered directly into an accessible local
office division of the actor's current corporation. The fee still comes from
the personal wallet; the destination corporation owns the recovered root and
all its contents. Pending operations retain their original destination owner
and recheck current membership/division access after awaiting payment and on
restart. No new client argument or stored schema change is needed.
Ordinary containers inside delivered personal or corporation safety wraps now
support nested recovery. New recovery sagas use schema3 and retain the immediate
`sourceLocationID` plus each leg's `sourcePath`, ordered from its immediate parent
out to the wrap. Parent identity, owner, location, flag, singleton state and
quantity are rechecked after payment and on restart. Existing schema1/2 sagas
keep their direct-root interpretation; no historical ancestry is invented.
Rollback first resolves its durable custody receipt, then requires unchanged
original ancestors and recovered contents before returning items and refunding
the original payer. Changed ancestry or contents leave compensation pending for
inspection rather than refunding while custody is unresolved. Partial-stack
compensation may return the split stack separately beside its source remainder.
No database reset or rebuild is required.
Unsupported corporate source flags, including controlled-structure cargo5,
remain in their existing custody and cause collection/handoff to fail. The
structure lifecycle keeps the structure pending instead of deleting those
items or assigning an invented hangar division.

SKINR adds immutable `shipSkinComponentAuthority` and
`shipSkinSequencingAuthority` tables and SQLite-backed
`shipSkinComponentRuntime` rights/receipts, `shipSkinDraftRuntime` designs,
`shipSkinSequencingRuntime` jobs and `shipSkinThirdPartyRuntime` output rights.
The latter also retains listings, escrow, transaction phases and fee audits.
Market policy is `shipSkinMarketAuthority`; optional server-authored component
offers are `shipSkinComponentListingAuthority` (empty by default). Both are
immutable installed reference tables, not donor runtime records. Ship inventory
rows may contain an optional owner-bound `skinrApplication` and its existing
inventory receipt ledger; transfer and packaging clear the application. Existing
characters and conventional SKINs require no destructive migration. New
applications also retain their inventory receipt key and the conventional-paint
preimage in receipt metadata. Retries finish interrupted cleanup only for that
exact application; older requests cannot clear a later paint. Existing rows
without these optional fields remain readable and need no migration. Conventional
ship appearance records add `appearanceRevision` on their next write, so two
paint changes in the same millisecond still have distinct identities.
Rebuild the immutable SKINR tables with `CreateDatabase.bat /force` as part of
the standard static-data update. The rebuild preserves conventional SKINs
and runtime rights in SQLite. See [SKINR.md](https://github.com/rrfarmer/EveOffline/blob/main/doc/SKINR.md) for catalogue provenance.

The bundled SKINR design store additionally installs `shipSkinStoreAuthority`
with all 1,674 reviewed designs. Run the same installer and restart after pulling
this update. The first reconciliation seeds finite store stock into existing
SQLite SKINR state. Existing characters, rights, drafts, jobs, listings and
receipts are retained. Re-running the installer or restarting does not restock
sold designs; no database rebuild or player-data reset is required.

| | [With the updater](#the-updater) | [By hand](#updating-by-hand) |
|---|---|---|
| What it is | `UpdateEveJS.bat`, one window | unpack the release yourself and copy your data across |
| Where it updates | your existing folder, in place | a new folder beside the old one |
| Certificates and launcher config | kept, because the folder does not change | left behind; the client setup has to be redone |
| Needs | Windows | anything |
| Use it when | almost always | you are moving to another PC, running a non-Windows Docker host, or the updater refuses the folder |

The updater is the recommended way and is what to tell people to use. The manual
path is not deprecated: it is the documented fallback, it is what to use for the
cases the updater deliberately will not handle, and it is worth knowing because
it is what the updater is doing for you.

- [The updater](#the-updater)
  - [Mandatory offline client migration](#mandatory-offline-client-migration-19-september-2026)
  - [Updating to a new release](#updating-to-a-new-release)
  - [Content packs](#content-packs)
  - [Server logs moved to `_local\logs`](#server-logs-moved-to-_locallogs)
  - [Old log archives are deleted after 7 days](#old-log-archives-are-deleted-after-7-days)
  - [Certificates moved to `_local\certs`](#certificates-moved-to-_localcerts)
  - [The client firewall blocks are recommended, not required](#the-client-firewall-blocks-are-recommended-not-required)
  - [Moon mining and the moon composition pack](#moon-mining-and-the-moon-composition-pack)
  - [The backup folder](#the-backup-folder)
  - [When something goes wrong](#when-something-goes-wrong)
- [What is kept and what is replaced](#what-is-kept-and-what-is-replaced)
- [Updating by hand](#updating-by-hand)
  - [By hand: native Windows](#by-hand-native-windows)
  - [By hand: Docker](#by-hand-docker)
  - [Older installations](#older-installations)


## Optional pause capture

`EVEJS_PAUSE_PROFILE=1` enables a temporary main-process CPU, GC and event-loop
capture. It writes new run folders under the data root's `logs/pause-profiles/`
directory; nothing is written there unless enabled. Existing runtime data needs
no migration. See [PAUSE_PROFILING.md](PAUSE_PROFILING.md) for the Windows capture
steps. `ProfileServer.bat` now starts both captures and automatically bundles
them with the ErrorReport in one ZIP. Lean ReleaseBuilder output includes the
launcher, counter script and profiling guide. The ordinary ErrorReport still
does not scan unrelated old capture folders.

## Server health log

The server now samples its own health once a second from start-up. GMs see it
with `/health` (see [CommandGuide.txt](CommandGuide.txt)). When the server
becomes degraded or stalled, and again when it recovers, it adds one line to
`logs/server-health.log` under the data root. The file rotates hourly like the
other logs and stays empty while the server is healthy. Existing runtime data
needs no migration.

`config/server.json` gains `development.serverHealthWindowEnabled` (default
`true`; environment override `EVEJS_SERVER_HEALTH_WINDOW`). Older files get it
filled in on the next start. While it is `true`, staff accounts receive the
in-game Server Health window at login and `/health` opens it; players never
receive it. Set it to `false` to send nothing extra at login.

Staff can start a close watch from the window or with `/health watch 15`: for
up to 60 minutes the server CPU-profiles itself and names the functions behind
each stall of 100 ms or more. Each capture adds a line to `logs/server-health.log`,
and stalls of 250 ms or more also save a `.cpuprofile` file in the new folder
`logs/tick-profiles` under the data root, which keeps its newest 100 files. The
watch is off unless started, ends by itself, and is not saved across restarts.
No setting or migration is needed.

## Planetary launch IDs

A planetary launch used to be given an ID counted up from 910000000000. The
game client is sent a launch's ID as a 32-bit number, which that does not fit,
so a pilot who had made a launch could not be sent their launch list at all.
Launch IDs are now counted up from 910000000.

Nothing needs doing by hand. The first time the server reads its planetary
data (`planetRuntimeState`) it gives each stored launch a new ID that fits and
keeps the old one on the launch as `legacyLaunchID`. The launch keeps its
container, its contents and its place in space, and the old ID still finds it.
No table is rebuilt.

## Corporation industry output in Corp Deliveries

A corporation industry job whose output was set to the plain "Corporation
Hangars" entry used to file its products under the corporation's office, where
no inventory window shows them. Output now goes to Corp Deliveries at the
station or structure.

Nothing needs doing by hand. When the server starts it moves any products that
were left under an office into Corp Deliveries at the same station or
structure, and it re-points jobs that are still running so they deliver there
too. The log line `office-filed corp deliveries repaired` says how many jobs
and items were moved; it only appears when something was. No table is rebuilt.

## Server nodegraphs and AIR resume

Character records gain optional saved graph/checkpoint, AIR operation, reward
intent and SP receipt fields. `walletAuthorityState` gains permanent nodegraph
pilot and corporation tax receipts. No database rebuild or new player table is
required. The skills table gains `_nodeGraphGrantReceipts` independently of
individual skill records, so extraction cannot erase reward receipts.
Keep characters, wallet authority, items and custody receipts, skills,
corporation runtime, dungeon runtime and
`scheduledJobs` together in backups. Do not delete completed receipts when
pruning stopped graph history. Production startup registers `nodegraph.delay`
and reconciles saved deadlines; changed graph definitions stop the affected root.
Unfinished wallet settlements have independent retry jobs and remain recoverable
after graph stop or skip. Preserve their frozen intents and permanent receipts.

The `evejs.air-tutorial` content pack carries private operation content and no
public spawn family. Normal content-pack installation installs it. Only derived
AIR placeholders can be replaced; an exact client overlay conflict refuses
installation. Existing tutorial eligibility, cinematic mode and skip remain
with their current owners. The AIR consumer implements chapters 1.1–1.5 and
2.1–2.5. Install pack version 1.0.3 for the authored camera targets' site visibility
and the sanitized actor/arrival contracts; older releases remain immutable. No static
database rebuild is needed. New character
AIR fields identify the owned mining instance and original wreck item IDs.
Its `dungeonRuntimeState.spawnState.airMining` stores extraction intents and
actor commands; `miningRockRemainingByID` stores depletion. Preserve those
with items and permanent custody receipts when backing up or restoring.
An interrupted ore grant reconciles before the site becomes playable again.

The optional AIR encounter journal also carries accepted ship/pod death plans,
original deadlines and home-clone/implant receipts. Preserve it together with
items, insurance, killmails, wallet receipts and scheduled jobs in backups.
Production startup resumes accepted losses offline, including after skip,
without killing the replacement hull or repeating settlement. See
[AIR combat](https://github.com/rrfarmer/EveOffline/blob/main/doc/AIR_COMBAT.md). Actual unmodified-client verification is still
required before advertising the complete tutorial as client-compatible.
Chapter 2.2 reuses the installed graph and this pack; no new static data or
database rebuild is needed. Its optional `authoredAirTutorial.economy` records
the original station/ship, prior market activity and original-item retirement
intents. Preserve this character state with permanent custody and wallet
receipts. A replay finishes the original Black Box retirement and interrupted
350,000 ISK settlement without consuming another item or paying twice. See
[AIR economy](https://github.com/rrfarmer/EveOffline/blob/main/doc/AIR_ECONOMY.md).
Fresh encounter and death/handoff have server implementations;
the pack is not evidence of a verified complete native-client tutorial. See
[server nodegraphs and AIR](https://github.com/rrfarmer/EveOffline/blob/main/doc/NODEGRAPH_EXECUTION.md).

Fresh AIR entry now adopts a native capsule from a docked rookie ship, retaining
the original hull and fitting in the hangar. Existing characters whose first
entry failed with `AIR_ENTRY_CAPSULE_REQUIRED` can retry by restarting the game
server and logging in at the station. This requires no player-data reset.

The cavalry follow-up corrects NPC hull types in native slim items and publishes
the authored retrieval/mining wreck IDs. Restart the game server; normal pack
installation selects bundled AIR 1.0.3. Existing saved roots acquire the public
`birth_station_id` and `birth_system_id` aliases on resume. Select the same
character to retry the current task, retaining its original deadlines, items,
checkpoints and receipts. No client patch or database regeneration is needed.

The market daemon now accepts immutable NPC-station metadata from the game
authority during order placement. A missing station catalog row commits with
the order; existing metadata, seed stock, prices and player orders stay intact.
This repairs AIR selling at a station omitted by a market seed preset. Rebuild
and restart the market executable (the native launcher compiles before serving)
or rebuild the Docker image and recreate its market/server containers. Do not
reseed the market for this update. The new capability is
`native-station-metadata-v1`; the additive metadata uses the existing `stations`
table and needs no database rebuild. See [AIR economy](https://github.com/rrfarmer/EveOffline/blob/main/doc/AIR_ECONOMY.md).

## PvP filament event catalog

The release adds the engine-owned static `clientPvpFilaments` table. Normal
startup/updater static synchronization installs the supported historical catalog
without rebuilding player/runtime tables. Manual installers install program
files and restart with normal startup synchronization; rebuilding player data
is unnecessary.
No current event is invented and QA schedules never activate production queues.
Fleet admission is transient, keys remain unconsumed, and arena matches/rewards
remain unavailable. See [PvP filament events and queue](https://github.com/rrfarmer/EveOffline/blob/main/doc/pvp-filament-events-and-queue.md).

## Tow objective component

The release adds the engine-owned static `clientTowComponents` table. Normal
startup/updater static synchronization installs its supported-build subset
without rebuilding runtime data. Build 3396210's original resource and matching
loader verify the two unpublished types; neither becomes player-deployable or
market content. Only explicit server encounter faction context permits native
admission. Relationships and that context remain transient, with no new SQLite
table, persistent deadline or restored towing state. Physical follow and scoring
remain unavailable. See [Tow objective component](https://github.com/rrfarmer/EveOffline/blob/main/doc/tow-objective-component.md).

## Breacher pods

The game store creates the additive ship-owned SQLite runtime table
`breacherPodDeaths` automatically. Existing ship rows gain a validated optional
`spaceState.breacherPodRuntime` budget/terminal-intent record; rows without it
remain compatible. Killmark records gain optional `awardIDs` for accepted death
receipts. Keep these records with characters, items, inventory custody receipts,
insurance operations, killmail event receipts, notifications and `scheduledJobs`
in backups. Retain completed receipts so an interrupted death cannot award or
settle twice. Startup reconciles accepted lethal intents even after capsule
handoff; nonlethal offline budgets pause rather than applying missed damage.
Debris retains its original expiry. No database rebuild or static-data import
is required; install program files only. See [Breacher pods](https://github.com/rrfarmer/EveOffline/blob/main/doc/breacher-pods.md).

## Mobile micro-jump component rules

The release adds the engine-owned static `clientMicroJumpComponents` table.
Normal startup and isolated-test preload reconcile the shipped subset from
`tools/DatabaseCreator/staticTables`; fresh database creation includes it.
No database rebuild or runtime-table migration is needed. Keep existing item
custody and mobile deployment metadata. Historical spool timestamps are retained
but are not resumed after restart; live spools belong to their owning scene.
Install the program files and shipped reference subset. See
[micro-jump-components.md](https://github.com/rrfarmer/EveOffline/blob/main/doc/micro-jump-components.md) for provenance, preserved
gameplay rules and remaining client verification.

## Generic ship-link components

The release adds the engine-owned static `clientShipLinkComponents` table.
Normal startup and isolated-test preload reconcile it from
`tools/DatabaseCreator/staticTables`; fresh database creation includes it.
No runtime table or player-data migration is needed. Keep the current skyhook
sovereignty records, inventory/custody receipts, notifications and scheduled
jobs together in backups. Analysis beacon records retain their existing format
and owner. Install program files and the shipped reference subset; never import
donor databases or world snapshots. See
[generic-ship-links.md](https://github.com/rrfarmer/EveOffline/blob/main/doc/generic-ship-links.md) for cross-build provenance and
remaining client verification.

## Home-station clone self-destruct

Character rows gain an optional `homeStationSelfDestruct` operation journal when
a docked medical-clone death is accepted. Missing fields mean no pending
operation; no table migration or database rebuild is required. Keep characters,
inventory custody receipts, notifications and `scheduledJobs` together in
backups. Startup and character selection resume pending transfers using their
original generation. Keep completed receipts as part of the character record.
Install program files only; never import donor runtime/player data. See
[home-station clone self-destruct](https://github.com/rrfarmer/EveOffline/blob/main/doc/home-station-clone-self-destruct.md).

## Warp bubble drag

Older servers added optional `spaceState.warpState.interdiction` metadata to
inventory ship rows for intercepted warps. The retail Destiny tick no longer
writes or reads it; rows that have it still load. No new table or database
rebuild is required. Keep the current inventory and character data in
backups. Install program files only; do not import donor databases. See
[warp bubble drag](https://github.com/rrfarmer/EveOffline/blob/main/doc/warp-bubble-drag.md).

## Ships saved in warp

A ship that is in warp when the server saves it is now stored stopped at the
point the warp lands, as if the warp had finished, and logs in there. A ship
still aligning had not left and is stored where it is. A warp into a private
site, or out of one, is stored where the ship is, with a
`spaceState.savedWarpLanding` record (the landing point and the destination
instance, room and site); at login the ship goes to the landing point with the
site's tracker when its pilot may be there, and stays where it is otherwise.

Older servers stored a warping ship with mode `WARP` and a
`spaceState.warpState`. Such a row is read the same way: a plain warp loads
stopped at `warpState.targetPoint`, a site warp keeps its destination in
`savedWarpLanding` for login, and the row is rewritten in the new form at its
next save. Before this, an interrupted plain warp logged in stopped at the point
in the middle of the warp where it was last saved. No table migration or
database rebuild is needed.

## Sovereignty structure self-destruct

TCU/Hub countdowns add nullable `selfDestructAt` and
`selfDestructGeneration` fields to existing structure rows. Recovery receipts
live in `structures._meta.structureSelfDestructs` and sovereignty system
`structureDestructionReceipts`; no new table or database rebuild is needed.
Old rows without these fields have no active countdown. Keep these tables,
`scheduledJobs`, inventory grant/custody receipts, asset safety and notifications
together in backups. Boot resumes accepted countdowns even without a pilot and
settles interrupted destruction using its existing generation and outputs.
Retain terminal receipts when a sovereignty mirror is removed. Install program
files only; never import donor player/runtime rows. See
[sovereignty structure self-destruct](https://github.com/rrfarmer/EveOffline/blob/main/doc/sovereignty-structure-self-destruct.md).

## Ship self-destruct

The game store creates the additive, ship-owned SQLite runtime table
`shipSelfDestructs` automatically. Keep its countdown/death records with
`scheduledJobs`, inventory custody receipts, insurance operations, character
state and killmail event receipts when restoring a backup. A missing live pilot
causes an unprepared countdown to cancel on restart; prepared destruction
settles the original death idempotently before completion. New killmail terminal
event receipts live in the existing table's metadata. Existing rows remain
compatible; no database rebuild or donor database import is required. See
[ship self-destruct](https://github.com/rrfarmer/EveOffline/blob/main/doc/ship-self-destruct.md).

## Skyhook reagent raids

Existing sovereignty skyhook rows acquire an additive schema-version-1 `raid`
record when their deployed parent is reconciled. The existing `items` table
holds the silo, raid container, reagent grants and durable custody receipts.
Keep these rows, receipts and `scheduledJobs` together when restoring a backup;
copying only stock or deleting a pending raid receipt can break recovery.
No database rebuild or donor runtime database import is required.

Startup reconciles pending theft settlements and cancels restored links without
their live pilot/scene. Parent generations prevent a replacement skyhook from
inheriting its predecessor's link. Permanent space objects with a null expiry
now survive inventory hydration and expiry cleanup; timed raid containers
retain their two-hour decay deadline after stock commits. See
[skyhook raids](https://github.com/rrfarmer/EveOffline/blob/main/doc/skyhook-raiding.md) for behavior and client verification limits.

## Customs inspection cases

The game store creates `customsInspectionCases` as a security-owned SQLite runtime
table when needed. It records gate arrival identity, law/officer/cargo snapshots,
native dialog decisions, deadlines, and recovery receipts. Existing
`contrabandPenalties` records remain compatible; new case settlements retain
completed receipt records so replay cannot charge the same arrival twice.
Keep both tables when upgrading or restoring a backup.

Detected inventory rows acquire an `inventoryCustodyRevision` on demand. The
inventory owner advances it with custody or quantity changes, in the same write
as the item mutation. Preserve these fields and the penalty's observed revision
and effective confiscation limit when restoring data. An unobserved revision
after interruption makes recovery leave that row untouched unless a committed
custody receipt proves the original removal already occurred. Existing untracked
items and legacy penalty records require no migration.

New installations enable `customsInspectionEnabled` by default. Inspections
require a real validated officer group in the arriving pilot's exact scene;
enabling the feature alone does not manufacture officers. The existing
`npcDefaultConcordStartupEnabled` switch controls the generated CPF gate groups
at the captured Maurasi and Muvolailen gates. The existing Jita formation is
preserved. No donor player data or installed world snapshot is imported.

`customsInspectionScanDelayMs` defaults to 3000 and
`customsInspectionPromptTimeoutSeconds` defaults to 60. The production durable
scheduler recovers unfinished sanctions, accepted confiscations, and dialog
deadlines before opening the game socket. Disabling new inspections does not
discard already persisted cases or their settlement receipts. See
[customs cases](https://github.com/rrfarmer/EveOffline/blob/main/doc/customs-inspection-cases.md) and
[officer authority](https://github.com/rrfarmer/EveOffline/blob/main/doc/customs-operator-authority.md) for behavior and source evidence.

## Gallente election replay migration

The election is opt-in. Fresh configuration has `events.campaignTrailEnabled`
and both `events.eventSchedules` entries disabled. Existing configuration is
preserved by the updater: if you used the prototype, review its enable flags and
set deliberate UTC start/end dates before restarting. The election and login
campaign can be enabled separately under the master switch. See
[event operations](https://github.com/rrfarmer/EveOffline/blob/main/doc/election/OPERATIONS_AND_ACCEPTANCE.md) for a complete example.

The store creates four SQLite runtime tables as needed: `campaignTrailProgress`
(candidate, challenges and claim receipts), `eventLifecycle` (final totals and
deadline acknowledgements), `fwOpenReplay` (FW capture and reward outbox), and
`homefrontReplay` (Homefront-owned completion and recovery records, shared with
the independent Homefront feature). Login reward history and redeem tokens stay
in `newEdenStoreRuntime`. Do not delete these records or reset dates to replay a
claimed season: that can destroy recovery evidence or allow duplicate rewards.

Stop the server and back up the complete configured data root, including
`gameStore/gamestore.sqlite`, its SQLite sidecars, the content-pack registry, and
configuration before upgrading or rolling back. Rollback must restore the code
and matching data/configuration backup together. Disabling an event stops new
progress; committed reward receipts remain recoverable and finalized earned
claims are retained. A new election needs a new season identity and migration.

The retired `evejs.homefront-aid` prototype pack is no longer shipped. If it is
installed, disable/remove it with the content-pack manager before startup; retain
`homefrontReplay` so already-earned prototype payouts can recover. No client
patch is required or supported. Existing Jita, Perimeter and Pakhshi scenery IDs
remain unchanged; this release adds temporary event markers only.


## The updater

### Mandatory offline client migration (19 September 2026)

Before the next client launch, every existing install must pass the new offline
gates. Stop the EveJS client and server, then run `SetupEveJS.bat -Only certs,client-offline`.
The client must be the separate EveJS copy: `start.ini` must say
`server = 127.0.0.1` and `cryptoPack = Placebo`. Setup refuses another install.
It checks that the ResFiles folder and both nonempty resource indexes exist, applies
the reviewed outbound-endpoint patches and verifies them, rotates the old CA,
and updates the client CA bundles and Windows CurrentUser trust.
Missing resources must come from a complete offline client copy. Play does not
download missing files, install trust or add firewall rules.
As of 31 October 2026, the resource check uses folder and index metadata only;
it no longer scans every indexed file during setup or launch.

The two outbound firewall blocks for the client are a recommended extra and not
part of the mandatory migration. `SetupEveJS.bat -Only firewall` adds them and
needs one UAC approval. See
[The client firewall blocks are recommended, not required](#the-client-firewall-blocks-are-recommended-not-required).

As of 20 September 2026, EveJS no longer serves feature flags. Update the server
and launcher together, restart the server, then quit and restart every client.
Play rejects the old flag-serving server. The removed `config/client-flags.json`
is no longer packaged or read; a stale copy on an existing install has no effect.
The `localChatAuthorityEnabled` setting and its globalConfig entry are removed.
The server deletes the old setting from `config\server.json` the first time it
starts. (Early 0.12.9 beta builds stopped instead with
`unknown setting "presence.localChatAuthorityEnabled"`; on those, delete that
one line from `config\server.json` by hand.) Client code defaults now apply,
including XMPP Local chat and default-off features listed in the
[client flag inventory](OFFLINE_CLIENT_FLAGS.md). This change needs
no additional firewall or certificate-store migration after the controls below
have been installed. Live verification of this revision is pending.

The native flag endpoint patch uses `https://localhost`. The earlier numeric
loopback patch failed initialization in the installed SDK. Play recognizes that
exact earlier hash and upgrades it directly to the verified localhost patch;
unexpected binary changes still stop launch. Releases must include
`launchdarkly_localhost_upgrade_recipe.json` as well as the original-build recipe.

The server now keeps separate DNS-only and numeric gateway leaf certificates.
This fixes the native gateway's TLS validation under the constrained CA. Server
startup generates a missing DNS leaf using the existing valid CA; Setup and Play
check both leaf pairs. After completing the CA migration, this compatibility fix
does not require another root certificate installation or player CA rotation.

The retired CA fingerprint is `BDAC54736BCC544A2C3DC77294905447FD856FD6`.
Its key was once committed. The installer removes that certificate and any
unconstrained `eve.js localhost CA` / `EvEJS Local` root from CurrentUser\\Root,
and removes retired copies from the client bundles. Its replacement is generated
per install, has a new private key, and has critical name constraints for the
intercepted DNS names and `127.0.0.1`. Leaves use an empty subject and a critical
subject-alt-name extension. The CA excludes all nonempty subject names because
Windows otherwise accepts unrelated CN-only certificates, including a second
common name appended after a permitted one. Both Windows SSL policy and OpenSSL
tests now reject those certificates while accepting the allowed SAN-only leaves.
No CA or private key ships in a release.
An existing unconstrained CA cannot be silently reused or rotated by server
startup: the installer must perform this migration first.

For the configured client, these commands install and then check the migration:

```bash
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tools\ClientSETUP\scripts\Install-EvEJSCerts.ps1 -RotateCa -ClientPath "D:\EVE Online - 3693310 - Copy\tq"
```

```bash
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tools\ClientSETUP\scripts\Install-EvEJSCerts.ps1 -CheckOnly -ClientPath "D:\EVE Online - 3693310 - Copy\tq"
```

Replace that client path on other machines. Run certificate installation in an
ordinary, visible PowerShell window as the Windows user who plays; CurrentUser
trust belongs to that user. Windows can show **Root Certificate Store** dialogs
for removing the old root and installing the replacement. Review and confirm
those changes, wait for the command to finish, then run `-CheckOnly`. A pending
dialog does not mean migration has passed. The check must
print `Certificate gate passed`. `SetupEveJS.bat -Status` must report the client
offline phase as `[ok]`. Play refuses to launch if that gate fails. The firewall
phase is recommended: it shows `[ok]` when the two blocks are active and `[todo]`
when they are not, and Play warns and starts without them. See
[The recommended firewall blocks](OFFLINE.md#the-recommended-firewall-blocks).

Players using a remote server must receive the host's **new public CA certificate** and
rerun their setup after the host rotates. Never copy the host's CA private key to
a player. Each client needs the same retired-root
removal, constrained-CA verification, endpoint patches, complete-resource check
and launch switches before reconnecting. The firewall blocks are recommended
there too. The local installer
refuses a remote `start.ini`; remote setup must enforce an equivalent identity check.
The firewall helper's `-RemoteServerAddress <literal-IP>` mode is the building
block for that integration: it verifies the exact server IP and Placebo in
`start.ini` and blocks both IPv4 and IPv6 ranges outside loopback and that one IP.
An allow rule cannot override an all-address block. Do not deploy the local
all-address block to a remote player.

Automated constraint tests use temporary CAs and verify allowed and forbidden
certificates in OpenSSL and Windows chain validation without importing any root.
The installed client's native `_ssl.pyd` (OpenSSL 1.1.1g) also passed eight
temporary certificate cases, including outside IPv6 and duplicate common names.
The separate LaunchDarkly library's TLS behavior and the complete login-to-quit
network proof still need the live procedure in [Offline operation](OFFLINE.md).

An EvEJS release is program files only. The release builder copies tracked
files, so a release zip contains no game database, no certificates, no installed
packages and no market database.

Doing the swap by hand means unpacking into a new folder and copying five or six
things across, getting every one of them right, and redoing the client setup
because the certificates were left behind. The updater does it in place instead:

1. Checks the zip is a real EvEJS release and that the target is a real
   installation.
2. Refuses to run while the server is running.
3. Unpacks the new release to a temporary folder, so nothing is touched until
   the whole release is known to be good.
4. Moves the old program files into a dated backup folder inside the
   installation. Files a new release no longer ships are removed this way rather
   than being left behind to confuse the next version.
5. Copies the new release in, leaving your settings files alone.
6. Reinstalls the server packages only if the new release changed them, and on
   Docker rebuilds the image and starts the stack.

Your world, your settings, your certificates and your launcher configuration all
stay where they are the whole time. None of them are copied or rewritten.

**If your installation has no `UpdateEveJS.bat`,** it predates the tool. Ask for
`EvEJS-Updater.zip`, unpack it anywhere — it does not have to go inside your EvEJS
folder — and run `UpdateEveJS.bat` from there. It works exactly the same way.

### Updating to a new release

1. Close the server window and the market server window. On Docker, the updater
   can stop the containers for you.
2. Download the new release zip. Do not unpack it.
3. Run `UpdateEveJS.bat`.
4. Check the folder at the top of the window is your installation. It fills
   itself in when you run it from inside one; otherwise use **Browse**.
5. Next to **The release zip you downloaded**, click **Browse** and pick the file
   you downloaded.
6. The window reports what it found, for example
   *0.12.6 to 0.12.7, native install, 107 files change, 16 new, 1 removed.*
   When the release serves a different EVE client build, it also asks for a copy
   of that build under **New EVE client copy**; see
   [How to update](#how-to-update).
7. Click **Preview** to see exactly what would be moved, kept and replaced
   without changing anything, or click **Update now** to do it.
8. Start the server again and log in before deleting the backup folder.

The updater will not install an older release over a newer one unless you tick
**Allow downgrade**. Reinstalling the version you already have is allowed and is
a reasonable way to repair a damaged installation.

Releases after 0.12.9 are numbered by build date, YYMMDD.n: 261018.1 is the first
build of 18 October 2026. The updater and the content packs treat every dated
release as newer than 0.12.9, so updating from 0.12.9 is a normal update.

### Content packs

The updater does not touch them. Every release ships its packs in the
`content-packs` folder and the server installs whatever is in there when it
starts, so an update brings the new packs with it and the next start puts them
in place. To run without one, delete its file from that folder. See
[Installing and removing content packs](CONTENT_PACKS.md).

### Server logs moved to `_local\logs`

The server now writes its logs and Node diagnostic reports to `_local\logs`
instead of `server\logs`, so nothing it writes while running lands among the
program files. (If `EVEJS_DATA_ROOT` is set, they go to its `logs` folder.) The
first time the new version starts, it moves everything in `server\logs` into
`_local\logs` and says so in the log. A file that `_local\logs` already has
under the same name is never overwritten: it stays in `server\logs`, the log
says how many were left, and you can delete or keep them as you like.

On Docker the logs are at `/var/lib/evejs/logs` in the container. The shipped
`compose.yaml` mounts the `evejs-logs` volume there, so the logs you already
have carry over. If you run your own compose file that mounts `evejs-logs` at
`/app/server/logs`, change that mount to `/var/lib/evejs/logs`.

To file an error report, `tools\ErrorReport\error-report.ps1` looks in the new
place first and falls back to `server\logs` for an install that has not started
since the move.

### Old log archives are deleted after 7 days

The server writes about 25 separate logs (`server.log`, `inventory-debug.log`
and so on) and starts a new archive file for each one every hour. Until now
nothing deleted those archives, and a busy server could fill tens of gigabytes
a week.

Each log now keeps the archives of its newest 168 hours (7 days), and its older
archives are deleted. Each log is counted on its own, so a log that writes only
now and then keeps its last 168 hours however long ago they were. The cleanup
runs when the server starts and then every hour. The file currently being
written is never deleted, and neither is anything else in the logs folder.

The first start after updating can delete a lot at once, and the log says how
many archives and bytes it removed. To keep a different amount, set
`logRetentionHours` in the `logging` section of `config\server.json`, or the
`EVEJS_LOG_RETENTION_HOURS` environment variable for Docker. `0` keeps every
archive, as before. Copy anything you want to keep out of `_local\logs` before
you start the new version.

On Docker Desktop for Windows, deleting files inside a volume does not shrink
the WSL disk image on its own; compact it once (`diskpart`, then
`compact vdisk`) to give the space back to Windows.

### Certificates moved to `_local\certs`

As of 21 September 2026 the server keeps its certificates and keys in
`_local\certs` instead of `server\certs` and
`server\src\_secondary\express\certs`. That is the local CA your client trusts,
the chat server's certificate and the public gateway's certificates. (If
`EVEJS_DATA_ROOT` is set, they go to its `certs` folder.)

The CA itself does not change. The first time the new version needs a
certificate, the server copies the files from the two old folders into
`_local\certs` and says so in the log, so your client keeps trusting the same
CA. It copies rather than moves, and it never overwrites a file `_local\certs`
already has. The old files stay where they were, so an older version still
finds them if you go back to it; nothing in this version reads them after the
copy.

After updating, stop the server and run the setup once, so its checks look in
the new place:

```
SetupEveJS.bat -Only certs,client-offline
```

It makes the same copy if the server has not made it yet, then checks the
certificates and the client's trust. `Play.bat` switches by itself: launcher
settings that still name `server\certs\xmpp-ca-cert.pem` use the file in
`_local\certs` once it is there.

On Docker, the shipped `compose.yaml` mounts `_local\certs` as the container's
certificate folder and the two old folders read only, so the container copies
an existing CA across the same way. If you run your own compose file, add the
`./_local/certs:/var/lib/evejs/certs` mount.

### The client firewall blocks are recommended, not required

By the owner's decision of 6 October 2026, the two Windows Firewall blocks for
the EveJS client no longer stop Play. From the next release, Play warns when
they are not active and starts anyway, and Setup offers them without failing
when you say no.

Blocks you already installed stay in place and keep working; an update does
not touch them. To remove them, run this in an elevated PowerShell window. It
removes every block EveJS added on this computer:

```
Get-NetFirewallRule -Group EveJS | Remove-NetFirewallRule
```

`EVEJS_FIREWALL_GATE` in `tools\ClientSETUP\scripts\EvEJSConfig.bat` now
defaults to `warn`. A line that already says `warn` keeps working and is no
longer needed. The updater keeps that file, so one made by an earlier release
may still carry a comment saying Play refuses to start without Windows
Firewall. That comment is out of date and can be deleted. To make Play refuse
to start without the blocks, as it did before, set the value to `enforce`:

```
set "EVEJS_FIREWALL_GATE=enforce"
```

To add the blocks later, run `SetupEveJS.bat -Only firewall`. See
[The recommended firewall blocks](OFFLINE.md#the-recommended-firewall-blocks).

### Moon mining and the moon composition pack

Survey probes, refineries and the Metenox Moon Drill read each moon's ores from
the moon composition pack, `moon-compositions.json` in the game database folder
(`_local\gameStore\` on Windows). Nothing else changes in your data:

- A refinery or Metenox is tied to its moon when it starts anchoring. One that
  was anchored before this release is tied, and given its ores, the first time
  someone opens its extraction or drill window.
- Fractured chunks leave their ore fields in a new table, `moonMiningFields`,
  which the server creates on its own.
- The first lookup after the pack changes writes a small cache beside it,
  `moon-compositions.index.bin`, so later loads read the pack in milliseconds.

CLI and GUI setup generate a missing pack after installing the static data.
Rerun setup to add one to an existing install. The
[moon composition setup guide](SETUP.md#moon-composition-pack) gives the native
and Docker commands and storage paths. Setup keeps an existing pack even when
the server reports a different mining-point dataset.

To deliberately regenerate an existing native pack, stop the server, run this
from the installation folder, then start the server again.

```
node tools\moon-data\generate-moon-composition-pack.js --out _local\gameStore\moon-compositions.json --force
```

This uses the project's default seed, `EveJS`. If your install was made with a
seed of its own, run `set EVEJS_MOON_WORLD_SEED=<that seed>` first, or every
moon gets different ores.

`--force` keeps a backup of the old pack in `_local\backups\moon-data\`.
Refineries and Metenoxes pick up the new ores the next time they are used;
extractions already running keep what they started with.

### The backup folder

Old program files are moved, not deleted. They land in

```
_backup\pre-update-<old version>-<date>-<time>\
```

inside the installation, keeping their original layout, alongside `update.log`
and a `manifest.json` describing what was moved and what was kept. A release is
about 200 MB, so expect the backup to use roughly that much until you remove it.

The updater offers to delete it at the end. Say no until you have started the
server and logged in. `_backup\` is excluded from Git and from the Docker build
context, so leaving it in place breaks nothing.

If the copy fails part way through, the updater puts the backup back and tells
you the installation was left as it was.

### When something goes wrong

Every run writes a log to `%TEMP%\EvEJS-Updater\`, and a copy goes into the
backup folder. **Save log** in the window copies it somewhere you can attach to a
bug report.

- *"That folder is not an EvEJS installation."* The folder must contain
  `server\index.js` and `StartServer.bat`. Pick the folder that has
  `StartServer.bat` in it, not its parent and not a subfolder.
- *"That zip is not an EvEJS release."* The zip must contain `server/index.js`
  and `config/version.json`. A zip of only the content packs, or of a subfolder,
  will not work.
- *"The server is still running."* Close the server window, or on Docker let the
  updater run `docker compose down` for you. Docker volumes are never removed.
- *"npm was not found."* The packages were not reinstalled. `StartServer.bat`
  installs them the next time it starts.
- *"This release needs EVE client build ..."* Your client copy is for another
  build. Make a complete copy of the build named in the message and choose it
  under **New EVE client copy**. Nothing was changed.
- *"These steps did not finish."* The new program files are installed, but a
  later step (client setup or the game table rebuild) failed. The message for
  each step says how to finish it; do that before starting the server. A console
  run exits with code 3 in this case.
- The window never appears at all: run `UpdateEveJS.bat /console`, which keeps
  the console visible so the error is readable.
- Antivirus can hold a file open long enough for a move to fail. The updater
  retries; if it still fails it restores the backup and stops.

## What is kept and what is replaced

Homefront Operations adds a `homefrontReplay` table to the existing game database
for active encounters and pending payouts. Keep it with the rest of
`_local\gameStore\`; startup migrates the earlier `/state` format automatically
and prunes settled encounters without discarding unpaid rewards. Site density is
configured in `config/world.json`; see [Homefront settings](https://github.com/rrfarmer/EveOffline/blob/main/doc/HOMEFRONT_OPERATIONS_IMPLEMENTATION_STATUS.md#running-homefront-operations).

This is what the updater does, and it is also the checklist the manual path is
working from. The full list lives in `tools\Updater\update-policy.json`, and a
test keeps it in step with `.gitignore`, `compose.yaml` and the release builder.

**Kept, never touched**

| Path | What it holds |
|---|---|
| `_local\` | the game database, characters, portraits, alliance logos, cached static data, installed content packs, server logs (`_local\logs\`) and this machine's certificates (`_local\certs\`) |
| `externalservices\market-server\data\` | the market database and its retained backups |
| `externalservices\market-server\target\`, `tools\market-seed*\target\` | compiled Rust binaries, so the market does not need rebuilding |
| `tools\market-seederv2\cache\`, `tools\market-seederv3\cache\` | downloaded market snapshots |
| `node_modules\`, `server\node_modules\` | installed packages, unless the release changed them |
| `server\certs\`, `server\src\_secondary\express\certs\` | certificates from releases before they moved to `_local\certs\`; the server copies them there on its first start |
| `tools\ClientSETUP\scripts\EvEJSConfig.bat` | your launcher configuration |
| `.env` | Docker ports and the web gateway token |
| `server\src\_secondary\image\generated\Alliance\`, `...\Character\` | imported alliance logos and older uploaded portraits |
| `server\logs\`, `logs\` | server logs from releases before logs moved to `_local\logs\`; the server moves them there on its first start |
| `evejs.config.json`, `evejs.config.local.json` | a pre-schema installation's settings, kept so the new version can migrate them |

**Kept, but new settings are added to them**

`config\server.json`, `gameplay.json`, `world.json`, `mining.json`, `npc.json`
and `economy.json` are your settings and are never overwritten. When a release
adds a setting, the server writes it into your file with its default value the
next time it starts, so your host, ports and gameplay choices survive an update
untouched. When a release retires a setting, the server removes it from your
file the same way. `config\version.json` is the one config file the updater does
replace; it records which release is installed.

**Replaced**

The program files: `server\src\`, `tools\`, `doc\`, `docker\`, the launchers, and
the rest of what a release ships.

**Left where they are**

Anything that is not part of a release. Installations collect things — a
community tool under `tools\`, notes at the top level, a pack file you
downloaded — and none of that is the updater's to move. It reports how many such
files it found and names the folders.

Working out which is which is exact from the second update onwards: each update
records what it installed in `.evejs-installed-files.json`, so the next one knows
precisely which files a new release dropped. On the very first update there is no
such record, so it falls back to the folder: a stray file in a folder the release
fills (`server\src\services\dungeon\`) is treated as a leftover, while a folder
the release knows nothing about (`tools\YourTool\`) is left alone. The
installation root counts as unknown, because you keep things there too.

**Refused**

The updater stops instead of running if the folder contains a `.git` directory,
because that is a source checkout and should be updated with Git. It also stops
if the server is still running.

It stops as well if it finds `server\src\gameStore\gamestore.sqlite` — a world in
the source tree rather than in `_local\`. `StartServer.bat` reads `_local`, so
updating around that world would leave it stranded and you would log in to an
empty universe. Move that file, and any `-wal` and `-shm` file beside it, into
`_local\gameStore\` first.

The updater preserves any generated tables left under the old
`server\src\gameStore\data\` path. New generated data goes under
`_local\gameStore\data\` by default.

## Updating by hand

Use the manual path when:

- You are **moving to another PC** or deliberately want the new version in a
  different folder. The updater only updates in place.
- Your Docker host is **not Windows**. The updater is a Windows program; the
  manual Docker steps work anywhere.
- You want to **keep the old installation exactly as it is** so you can go back
  to it by running the old folder.
- The updater **refuses your folder** — a Git checkout, or a game database found
  in the source tree. Both refusals are deliberate; read the message before
  working around it.
- You are **scripting a deployment** and want explicit commands.

The idea is the same either way: unpack the new version, then bring your data to
it. What to bring is the *Kept* table above.

### By hand: native Windows

1. Close the server window and the market server window.
2. Unpack the new version into a **new folder** next to the old one.
3. Copy these from the old folder into the same locations in the new folder:
   - `_local\gameStore\` — the world. Nothing else matters as much as this one.
   - `externalservices\market-server\data\generated\` — the market database.
   - `config\` — your server settings. The new version adds any settings it has
     gained to these files the first time it starts.
   - `.env`, if you made one.
   - `tools\ClientSETUP\scripts\EvEJSConfig.bat` — your launcher configuration.
     Copying it saves rerunning the client wizard for the launcher settings.
   - `_local\certs\` — this machine's certificates. Without them the client
     setup wizard has to be rerun so the new certificates are trusted. An
     installation from before 21 September 2026 has them in `server\certs\`
     and `server\src\_secondary\express\certs\` instead: copy the `.pem`,
     `.pfx`, `.key` and passphrase files from those into the same folders, and
     the new version copies them into `_local\certs\` when it starts.
   - for an older installation that has no `config\` yet, its
     `evejs.config.local.json` migration input.
   - `server\src\_secondary\image\generated\Character\` — only if the old version
     has this folder. See [Older installations](#older-installations).
4. Optionally copy `server\node_modules\` and
   `externalservices\market-server\target\` as well. Neither is required — they
   are rebuilt on demand — but copying them saves an `npm ci` and a long Rust
   build. If the release changed its dependencies, delete
   `server\node_modules\` instead and let `StartServer.bat` reinstall.
5. Run `SetupEveJS.bat` in the new folder. It rebuilds the game tables when they
   are out of date. If the release serves a different EVE client build, run
   `SetupEveJS.bat -Mode native -ClientPath "<new client copy>"` instead.
6. Run `StartMarketServer.bat`, then `StartServer.bat`, in the new folder.

Keep the old folder until you have logged in and confirmed your characters, ships
and portraits are all present.

### By hand: Docker

Docker keeps the world in the named volumes `evejs-data` and `evejs-logs`.
Volumes are found by name rather than by folder, so the install folder can be
replaced freely. What lives in the folder and must be carried across is `config/`,
the certificates in `_local/certs/` and, if you customised it, `.env`.

If the old version stored portraits in the program files, rescue them **first**,
in the old install folder, while its containers still exist — `docker compose
down` deletes them:

```
docker compose cp server:/app/server/src/_secondary/image/generated/Character ./portrait-rescue
docker run --rm -v evejs-data:/data -v "${PWD}/portrait-rescue:/src" alpine sh -c "mkdir -p /data/gameStore/images/Character && cp -a /src/. /data/gameStore/images/Character/ && chown -R 1000:1000 /data/gameStore/images"
```

If that first command reports no such file or directory, the old containers had
no uploaded portraits and there is nothing to rescue.

When upgrading from a version that did not yet mount `evejs-logs`, also rescue
the old container-only diagnostics before replacement if you need them for an
incident review:

```powershell
docker compose cp server:/app/server/logs ./pre-upgrade-server-logs
```

New deployments keep subsequent logs in `evejs-logs`, so later rebuilds and
container replacements do not require this rescue step.

Now stop everything cleanly, still in the old install folder:

```
docker compose down
```

> **Never add `--volumes` when upgrading.** `docker compose down --volumes`
> deletes `evejs-data` and `evejs-logs`, including every account, character,
> market order, and retained server diagnostic.

Then unpack the new version — a new folder is fine. Copy `config/`,
`_local/certs/` and any custom `.env` from the old folder into it before
starting. An installation from before 21 September 2026 has its certificates in
`server/certs/` and `server/src/_secondary/express/certs/` instead: copy the
`.pem`, `.pfx`, `.key` and passphrase files from those into the same folders,
and the server copies them into `_local/certs/` when it starts.

On a Linux host, create `_local/certs` yourself before the first start and give
it to the container's user. If it is missing, Docker creates it owned by root,
and the server, which runs as user 1000, cannot write its certificates there:

```
mkdir -p _local/certs && sudo chown 1000:1000 _local/certs
```

Export the client records from the matching EVE client on Windows (Linux hosts
copy the exported build folder from a Windows PC into `_local/client-records`),
then validate, rebuild the game tables when they are out of date, and start the
new version:

```powershell
.\tools\DatabaseCreator\CreateDatabase.bat --export-client-records --client-root "<EVE shared cache>"
docker compose config --quiet
docker compose build
docker compose run --rm --no-deps maintenance refresh-static-data
docker compose up -d
```

`refresh-static-data` does nothing when the tables already match. Add `--force`
when a release's notes ask for a forced rebuild.

Check that your characters are there before deleting the old folder.

### Older installations

**From a version released before 25 July 2026.** Uploaded character portraits
used to be written into the program files, at
`server\src\_secondary\image\generated\Character`. That is why they were left
behind whenever an install was copied to a new folder, and why rebuilding a
Docker container erased them. They now live in `_local\gameStore\images`, beside
the game database, so they travel with everything else. The server keeps reading
the old location in the meantime, so nothing breaks if you update first and
migrate later. To move them by hand at any time, run this from the `server`
folder:

```powershell
npm run images:migrate
```

Add `-- --dry-run` to see what it would move without changing anything.

**From a version released before 18 September 2026.** Regenerating the moon
composition pack with `--force` used to leave a timestamped copy of the old pack
(about 100 MB each) beside it, as `moon-compositions.json.bak-*`, and never
removed them. It now moves them into `_local\backups\moon-data` and keeps the
newest three. Old copies beside your pack are not moved for you; delete them, or
move them into that folder if you want to keep them.

**From a version that predates the local SQLite runtime store.**
The first load of a new shared SQLite store seeds runtime tables from the
existing per-table JSON. `npm run db:migrate-legacy` from the `server` folder
renames the former `newDatabase` layout and keeps the database with its sidecars.
If the old store already has a SQLite file, follow
[the manual SQLite upgrade](#upgrade-an-existing-sqlite-save).

**From a pre-schema release that has only `evejs.config.local.json`.** Keep that
file: both the updater and the manual path carry it across, and the new server
migrates its values into the `config\` files on the first start, then archives it
into `_local\config-backups`.

On Docker, build the new image, copy that legacy file beside the new
`compose.yaml`, and run this one-time migration before `docker compose up`:

```powershell
docker compose run --rm --no-deps `
  --volume "${PWD}/evejs.config.local.json:/app/evejs.config.local.json:ro" `
  server node -e "require('/app/server/src/config').initializeConfigFiles({ archiveLegacy: false })"
```

The command overlays the legacy values onto the new host-mounted `config/`
files. Keep the original monolith with the old installation as your migration
backup; Docker does not need it again after the generated domain files have been
reviewed.

## Moving to another PC

That is not an update, and the updater does not do it. See
[Moving a server to another PC](SETUP.md#moving-a-server-to-another-pc).

## Career progress and queued rewards

The career infrastructure adds character-owned `careerProgramProgress`, a
completion timestamp on newly earned authored AIR tutorial receipts, and
account-owned `careerProgramClaims` in `newEdenStoreRuntime`. A career claim and
its redeem tokens share one durable account checkpoint. Existing characters are
not deemed eligible merely because their AIR state is already completed. The
shipping catalog uses verified localization with explicitly EveJS-authored
identities, points and rewards. No donor player state is imported.

Back up `characters`, `newEdenStoreRuntime`, inventory/custody receipts, wallet
authority and scheduled jobs together. Restoring only claim history or only the
reward queue can separate accepted rewards from their durable fulfillment.
Older versions may discard fields they do not understand when rewriting accounts;
keep a complete backup before downgrading. See [career scope](https://github.com/rrfarmer/EveOffline/blob/main/doc/AIR_CAREER_PROGRAM.md).

## ESS runtime banks (2026-10-22)

`dynamicResourceRuntime` is a new SQLite runtime table, owned by `service:dynamic`.
It is created empty on first use; never copy donor bank/runtime files into it.
Existing pending NPC bounty records without an ESS split keep their original
full payout. New records persist a frozen split and completed source-event
receipts. Back up the complete gameStore before downgrading; older binaries do
not understand ESS settlement intents or the pending-record funding fields.
See [ESS banks](https://github.com/rrfarmer/EveOffline/blob/main/doc/ESS.md).

ESS reserve windows now persist exact cargo-key intents and item-custody
receipts in the same runtime table. No static install or donor file is needed.
An existing public authored ESS is discovered from its live scene on native
query or NPC destruction. Windows retain their original wall-clock deadline
across restarts. Back up inventory and ESS runtime state together; restoring
only one can separate a consumed key from its accepted window.

DBS adds per-system activation watermarks, period inputs and loss receipts to
`dynamicResourceRuntime`, and server-only `dbsInputAtMs` metadata to newly
committed qualifying killmails. Existing losses are not backfilled when a
system first activates. The normal startup/daily recovery scan consumes only
new committed losses beyond that activation watermark. No donor or client
runtime data needs to be installed. Preserve the ESS table, killmails,
pending bounties, inventory and wallet authority together in backups.

## Content-pack validation receipts (2026-10-26)

Loading content packs now keeps a small derived cache,
`content-packs/validated.json`, beside `installed.json`. It records, for each pack
file's exact bytes, the result of validating it, together with a fingerprint of
the engine version and the validating code, so later startups skip the slow
re-validation of unchanged packs. It holds nothing that cannot be rebuilt: if it
is missing, unreadable or from another version, every pack is simply validated
again on the next start and the file is rewritten. There is nothing to migrate,
and backups and restores may include or leave out the file.

The 1.4.0 career release also changes new Don't Look Back and The Pacifist
layouts to periodic EM cloud damage and real prison inventory pickup. Already
frozen hazard/rescue layouts retain their stored policy. No inventory reset is
needed, and removed/consumed container contents are not regenerated.

## Phase 8 incursion previews (2026-11-04)

Occupied incursion rooms now refresh their native gate and structure models when
the durable encounter predicates unlock them. Logistics controls also refresh
when their phase or hacking generation changes. Same-ID local replacements carry
explicit Remove/Add actions through the existing bubble history, so already
connected pilots receive the current model and control state. Restart after
updating; existing instances retain their frozen routes, actor progress and HP
journals. No reset, client-data rebuild or new table is needed. Ordinary organic
activation remains disabled.

Distress Beacon's Civilian Orca now uses the existing native required-actor
bundle and health journals. Its auxiliary birth/death is retained in
`incursionReplay`; the operation pins `mechanics.friendlyActorPolicyVersion`
before birth. Previously active instances without that version pin it lazily;
closed historical operations remain unchanged. Back up the replay, dungeon state
and all four NPC tables together. Earlier reducers cannot resume the new
auxiliary births; do not downgrade an in-progress Orca encounter. No reset or
new table is needed.
Administrative Distress Beacon removal also retains a versioned
`administrativeRetirement` and accepted HP audits in `incursionReplay`. Keep
these with native retirement records until cleanup is durable. A missing cached
actor is not permission to discard the four native-table writes. Administrative
removal does not earn site progress or authorize replacement from absence.
Pending removal is retried by the existing site scheduler, including after tale
expiry; do not replay an administrative command to recover it. Scene rebuilding
withdraws the retired actors while the scheduler finishes dungeon deletion.
Active normal and final site scheduling also drains independently durable combat
outcomes through the encounter owner before checking completion. Keep pending
HP/repair receipts with their replay records; no new table or reset is needed.

Fatal native incursion HP now stores an `evejs.incursion-death-wreck.v1` plan in
`npcEntities.incursionOutcomes`. The actor's `incursionDeathEventID` points to
that receipt. Wreck/item IDs, loot, rights, pose and original expiry are saved
before HP acceptance; `deathWreckPublished` is a separate durable acknowledgement.
Keep `npcEntities`, `npcRuntimeControllers`, `npcModules`, `npcCargo`,
`npcWrecks` and `npcWreckItems` with the matching dungeon/replay/lifecycle state
in one backup set. The two wreck counters must not be restored from an older
backup than a plan that reserves their IDs. No new table or reset is needed.
Do not downgrade a preview with plan-bearing outcomes: earlier readers can
delete the source actor without finishing its wreck. Historical outcomes that
have no plan retain their previous semantics; new real combat captures a plan.

Enabled TCRC previews add factory generation and withdrawal receipts to the
existing inventory/dungeon owners. Their existing structure-health journal may
now contain ordered shield-repair events as well as damage. Existing tables
extend automatically; no database rebuild, inventory reset or client-data
reinstall is needed. Keep `items`, `dungeonRuntimeState`, `incursionLifecycle`
and `incursionReplay` from the same backup so accepted custody and HP facts stay
paired. Earlier damage-only readers cannot resume the new repair receipts.

Organic activation remains disabled. These additions do not enable the isolated
preview profiles in an ordinary store or change earlier frozen incursion policies.

Configured automatic-focus previews add an optional `focusScheduling` record to
`incursionLifecycle`. Keep its seed, frozen profiles, pending creation requests,
generation history and tale identities together with `scheduledJobs`,
`dungeonRuntimeState` and the matching incursion replay/economic/native state.
Restore those from the same backup set. Never copy only a tale while dropping its
focus reservation or rewind the lifecycle counter. New focus jobs use the
existing `incursion.lifecycle` job type with a `focus` payload and distinct job
identities. Startup recovers saved reservations before site publication. No new
table, reset or client-data rebuild is needed. Older readers cannot resume these
configured previews safely; do not downgrade them. Setup remains explicitly
isolated/test-only, and ordinary stores are not opted in automatically.

## Market order expiry index (2026-11-06)

The market daemon now expires due player orders in batches of 5,000 per
database transaction and keeps going until none are left. To find due orders
without reading every open order, it replaces the index
`idx_market_orders_player_expiry` with `idx_market_orders_player_due`, which
indexes each open player order's due time. The daemon drops the old index and
builds the new one when it starts, so the first start after updating takes a
moment longer on a large market. Rebuild and restart the market executable, or
rebuild the Docker image and recreate the market container. Do not reseed the
market; orders, history and prices stay as they are.

## Client 24.02 mechanics and wire work (2026-11-14)

Moving to client build 3693310 also changed these server rules. None needs a manual migration.

- AIR Academy ships: new setting `academyShips.academyShipsEnabled` in `config/gameplay.json`
  (default off; older config files get it on start). While on, the server runs the `academy_ship`
  service and serves the client flag `academy_ships_enabled`; restart clients after changing it.
  New engine-owned static table `academyShipAuthority` syncs at start. See
  [AIR Academy ships](https://github.com/rrfarmer/EveOffline/blob/main/doc/AIR_ACADEMY_SHIPS.md).
- Ansiblex jump bridges spend structure capacitor by ship cost and distance zone instead of ISK and
  Liquid Ozone. New engine-owned table `clientJumpBridgeComponents` syncs at start. Structure rows
  gain an optional `jumpBridgeCapacitor` (absent means full; a newly built Ansiblex starts at 0).
  `jumpBridgeSettlements` rows gain `capacitorCostGJ`, `capacitorSpent` and `capacitorRefunded`;
  a saved settlement that still has an old `activationFee` is refunded at the next settlement run
  and not carried out. See [Ansiblex jump bridges](https://github.com/rrfarmer/EveOffline/blob/main/doc/ansiblex-jump-bridge.md).
- Achievements: category milestones of the Career Program are tracked. The new per-character field
  `categoryMilestonesById` defaults to empty and is filled in on first read.
  Achievement ISK rewards keep their wallet receipts in a new lazily created map,
  `characters.achievementWalletReceipts`; keep it with the other wallet receipt maps in backups. A finished
  achievement stops storing progress receipts, and the lists already stored shrink the next time the
  character's record is written.
- War declaration fee and weekly war bill are 500,000,000 ISK (was 100,000,000).
- Market sales tax base is 7.5 percent (was 8): the server charges it and the client flag
  `market-transaction-tax` is served as 7.5. Restart clients to pick the flag up.
- AIR Academy ships default to on (`academyShips.academyShipsEnabled` true). A `gameplay.json` that already
  holds the setting keeps its value; set it to true to match Tranquility, false to switch the feature off.
- The offline flag profile changed again: besides the Aura flag the server serves the market tax, three
  client-only UI flags, `enforcer_diminishing_blinks` and the Academy flags. See
  [TQ client flags](https://github.com/rrfarmer/EveOffline/blob/main/doc/TQ_CLIENT_FLAGS_24_02.md). Players must restart the client; update the Play health check
  files together with the server.
- Amarr VIII (Oris) halves sales tax and broker's fee; one Cyno Jammer per solar system; Insurgency
  FOB armor reinforcement is 3 hours with a 1 hour exit jitter.

## PlayerConnect token retired (2026-11-22)

The `playerConnectToken` setting and `EVEJS_PLAYER_CONNECT_TOKEN` are removed. The server deletes
the old setting from `config\server.json` the first time it starts; nothing else needs doing.

The PlayerConnect routes on the proxy port (`/playerconnect/health`, `/playerconnect/ca.pem` and
the new `/playerconnect/profile`) need no token. They serve only public data: health, ports, the
public CA certificate and the client patch recipes for the server's build. Anyone who can reach
that port can read them. Docker servers must rebuild the image to get the recipes.

## NPC portraits (2026-11-16)

Releases ship without NPC portraits, so mission agents and NPC corporation CEOs show the "hi"
placeholder. The portraits belong to CCP, so each install downloads its own copy from CCP's public
image service (`images.evetech.net`). Nothing is downloaded unless you run the tool:

- Native: run `tools\Maintenance\GetNpcPortraits.bat`, or `npm run images:npc-portraits` in `server`.
- Docker: `docker compose run --rm --no-deps maintenance npc-portraits`.

The portraits go where player portraits already live: `_local\gameStore\images\Character\`, or
`/var/lib/evejs/gameStore/images/Character` in the `evejs-data` volume. The tool never overwrites a
file, skips what is already there, and can be stopped and run again to carry on. The server may keep
running; no restart is needed. All six sizes for about 11,200 NPCs is about 67,000 files and 2.8 GB.
`--sizes 512` (about 0.7 GB) or `--sizes 256` downloads one size; `--connections 4` is gentler on a
slow connection; `--dry-run` only counts what is missing.

When a size is missing, the server now sends the next larger size it has, then the largest smaller
one, instead of the smallest. A portrait saved at only some sizes no longer looks blurry.

About 60 agents have no portrait at CCP and get CCP's grey silhouette, as on Tranquility.

The EVE client keeps the "hi" pictures it already downloaded. Each player clears that cache once,
with EVE closed, by deleting what is inside
`%LOCALAPPDATA%\CCP\EVE\<each folder>\cache\Pictures\Characters\`.
