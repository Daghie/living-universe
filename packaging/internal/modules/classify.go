package modules

import (
	"fmt"
	"sort"
	"strings"
)

// canonicalOrder is the fixed output order of the module index, matching the
// original generator.
var canonicalOrder = []string{
	"core",
	"livingUniverse",
	"livingEconomy",
	"livingConflict",
	"industrialHirelings",
	"familyEstate",
	"liveEvents",
	"xEve",
}

// moduleMeta holds the human metadata for each module.
var moduleMeta = map[string]struct {
	name        string
	gate        string
	description string
}{
	"core": {
		name: "Core platform",
		description: "Shared, always-installed platform: launchers, configuration, " +
			"persistence (gameStore), chat infrastructure, the main space " +
			"tick, movement/destiny, networking, image/web gateways, and the " +
			"general NPC engine.",
	},
	"livingUniverse": {
		name: "Living Universe",
		gate: "livingUniverseEnabled",
		description: "Persistent NPC pilots, virtual travel, observed materialization, " +
			"portraits, affiliations, and ambient traffic.",
	},
	"livingEconomy": {
		name: "Living Economy",
		gate: "livingEconomyEnabled",
		description: "Conserved regional stock, mining, hauling, procurement, " +
			"production, market topology, and the Rust market daemon changes.",
	},
	"livingConflict": {
		name: "Living Conflict",
		gate: "livingConflictEnabled",
		description: "Witnessable combat, faction hostility, kill credit, losses, " +
			"replacement demand, roaming conflicts, and security responses.",
	},
	"industrialHirelings": {
		name: "Industrial Hirelings & Mining Crews",
		gate: "industrialHirelingsEnabled",
		description: "Corporation-visible industrial crews: hirelings, mining crews, " +
			"pooled defensive drones, employee projections, and contracts.",
	},
	"familyEstate": {
		name: "Family Estate",
		gate: "familyEstateEnabled",
		description: "Shared-corporation estate, restoration flow, and the permanent " +
			"estate wormhole conduits/signatures.",
	},
	"liveEvents": {
		name:        "Live Events",
		gate:        "liveEventsEnabled",
		description: "Deadline-driven optional event framework and its definitions.",
	},
	"xEve": {
		name: "X-Eve Core",
		gate: "xEveEnabled",
		description: "Experimental economic kernel, ledger, event circuit, load " +
			"governor, and adaptive scheduler.",
	},
}

// rules is the ordered classification table. First matching prefix wins, so
// specific paths are listed before general ones. These rules are curated and
// must be kept in sync with the manifest file set.
var rules = []struct {
	module   string
	prefixes []string
}{
	{"core", []string{
		// Stock-platform tests and profiling harnesses. Listed first because the
		// server/tests/ catch-all below would otherwise claim them for the
		// industrial hirelings module.
		"server/tests/nativeSubwarpPlanCurrency",
		"server/tests/npcMovementGoto",
		"server/tests/npcOrbitPlane",
		"server/tests/carbonOrbitPlane",
		"server/scripts/profileFleetTick.js",
		// The flying half of the profiler: spawn, tick, measure. It reaches the
		// alliance-AI modules through a try/catch and reports them missing rather
		// than failing, so it installs everywhere the profiler does.
		"server/scripts/flightHarness.js",
	}},
	{"livingEconomy", []string{
		// Same reason as the core entry above: the server/tests/ catch-all further
		// down would otherwise file the archive unit tests under industrial
		// hirelings. First matching rule wins, so this has to precede it.
		"server/tests/livingEconomyArchive",
	}},
	{"liveEvents", []string{
		"server/scripts/verifyLiveEvent",
		"server/scripts/verifyDeadlineQueue",
		"server/src/gameStore/data/liveEventDefinitions/data.json",
		"server/src/space/liveEvents/",
	}},
	{"xEve", []string{
		"server/scripts/verifyXEve",
		"server/scripts/captureXEveStressSample",
		"server/src/services/xEve/",
	}},
	{"familyEstate", []string{
		"server/scripts/verifyFamilyEstate",
		"server/src/services/estate/",
		"server/src/services/exploration/",
		"server/src/services/chat/wormhole/",
	}},
	// Living-economy unit tests, ahead of the server/tests/ catch-all in the
	// industrial hirelings block below. Without this they install behind
	// industrialHirelingsEnabled, so a server running the economy with hirelings
	// off would not carry the tests for the module it is actually running.
	{"livingEconomy", []string{
		"server/tests/livingEconomy",
	}},
	{"industrialHirelings", []string{
		"server/scripts/verifyIndustrial",
		"server/scripts/verifyManagedIndustrialCrewDefense",
		"server/scripts/verifyCorporationSyntheticEmployeeProjection",
		"server/scripts/migrateIndustrialHirelingsToCrews",
		"server/src/services/industrialHirelings/",
		"server/src/services/drone/",
		"server/src/services/corporation/corpReadOnlyEmployeeProjection.js",
		"server/src/space/npc/governance/industrialCrewDoctrineCatalog.js",
		"server/tests/",
		// LU-Monitor is the GUI for hiring crews and watching what they do, so it
		// belongs to the subsystem it commands rather than to the platform.
		"tools/lu-monitor/",
	}},
	{"livingConflict", []string{
		"server/scripts/verifyLivingConflict",
		"server/scripts/verifyLivingFactionHostility",
		"server/scripts/verifyLivingReplacementCoverage",
		"server/scripts/verifyLivingRoaming",
		"server/scripts/verifyDestructionReplacementTelemetry",
		"server/scripts/analyzeDestructionReplacementStress",
		"server/src/space/npc/ambientTraffic/livingConflict",
		"server/src/space/npc/ambientTraffic/livingKill",
		"server/src/space/npc/ambientTraffic/livingRoaming",
		// Two more module-host descriptors, beside the pair already named under
		// livingUniverse. Each is the gate, throttle and clamps for one runtime, so
		// each disappears with the runtime it describes. Named in full because
		// livingModules/ sits below ambientTraffic/ and the prefixes above stop at
		// the directory, so neither would have matched.
		"server/src/space/npc/ambientTraffic/livingModules/livingConflict.js",
		"server/src/space/npc/ambientTraffic/livingModules/livingRoaming.js",
		"server/src/space/combat/",
		"server/src/space/npc/empireSecurity/",
		"server/src/services/character/factionHostilityRuntime.js",
		"server/src/services/character/factionKillStandingRuntime.js",
		"server/src/services/bounty/bountyProxyService.js",
		"server/src/services/structure/structureState.js",
	}},
	{"livingEconomy", []string{
		"server/scripts/verifyLivingEconomy",
		"server/scripts/bootstrapLivingEconomyMarket",
		"server/scripts/auditLivingEconomyTransit",
		"server/scripts/inspectLivingEconomy",
		"server/scripts/reportLivingEconomyTelemetry",
		"server/scripts/recoverLivingEconomyIndustryJobs",
		"server/scripts/repairLivingEconomyIndustryReplay",
		"server/scripts/syncLivingEconomyMarketTopology",
		"server/src/space/npc/ambientTraffic/livingEconomy",
		// The third module-host descriptor. Same call as the two under
		// livingConflict: it is the economy runtime's own gate and throttle, and the
		// prefix above stops at the directory, so it needs naming in full.
		"server/src/space/npc/ambientTraffic/livingModules/livingEconomy.js",
		"server/src/space/asteroids/asteroidService.js",
		"server/src/space/modules/salvagerRuntime.js",
		"server/src/services/market/",
		"server/src/services/mining/",
		// The mining mission layer: which ore, by whom, where. It is raised by
		// economic demand and it commands living-universe miners, so it belongs
		// with the economy that asks for the ore rather than with the traffic that
		// fetches it. Named here rather than reaching a _secondary/ catch-all,
		// because there is not one and there must not be.
		"server/src/_secondary/miningMissions/",
		"externalservices/",
		"tools/market-seed/",
	}},
	{"livingUniverse", []string{
		"server/scripts/verifyLivingUniverse",
		"server/scripts/syncLivingUniversePortraits",
		"server/scripts/verifyAmbientTrafficPilot",
		"server/scripts/verifySyntheticChatPresence",
		"server/src/space/npc/ambientTraffic/livingUniverse",
		"server/src/space/npc/ambientTraffic/ambientTraffic",
		// The two module-host descriptors. Each is the gate, throttle and clamps for
		// one runtime above, so each disappears with it. The host that reads them is
		// platform, listed with livingDeterminism.js below.
		"server/src/space/npc/ambientTraffic/livingModules/ambientTraffic.js",
		"server/src/space/npc/ambientTraffic/livingModules/livingUniverse.js",
		// The flight-family registry: what kinds of traffic exist and how many of each.
		// It was reaching the npc/ catch-all and classifying as always-installed
		// platform, which would have shipped it to installs with the gate off.
		"server/src/space/npc/ambientTraffic/flightFamilies/",
		"server/src/services/character/charMgrService.js",
		"server/src/services/character/characterState.js",
		"server/src/space/npc/governance/npcDoctrineGovernance.js",
		"server/src/space/npc/governance/trafficDoctrineCatalog.js",
		"server/src/space/npc/governance/regionalTrafficDoctrineCatalog.js",
		// Writing a fit by item name instead of type ID, and deriving the
		// pilot from it. Sits beside npcDoctrineGovernance and is required by
		// it, so it classifies the same way.
		"server/src/space/npc/governance/doctrineAuthoring.js",
		// What a role is -- title, capabilities, tier, subprofile -- declared
		// once and read by npcDoctrineGovernance, the pilot directory and the
		// flight-family registry. Bottom of the require graph, same
		// classification as the module that validates against it.
		"server/src/space/npc/governance/roleTaxonomy.js",
		// Which catalogs exist. npcData iterates it for generated rows, so it
		// loads wherever npcData does.
		"server/src/space/npc/governance/npcCatalogRegistry.js",
		// The 416 imported doctrine packages: the catalog that reads them and
		// the authority file it reads. The JSON is data rather than code and is
		// listed for the same reason its catalog is -- it is the source of
		// truth, so an install without it is an install where the catalog
		// throws on first read.
		"server/src/space/npc/governance/packageDoctrineCatalog.js",
		"server/src/space/npc/governance/authority/",
		// Our corrections to his data, applied to the authority records on the
		// way in. Required by the catalog above, so it installs with it or the
		// catalog throws.
		"server/src/space/npc/governance/packageDoctrineOverrides.js",
		// What a pilot flies when it cannot be given its own fit back. Resolves
		// one doctrine's fallback against every registered catalog and is read
		// at every ship loss, so it goes wherever the population that loses
		// ships goes.
		"server/src/space/npc/governance/doctrineFallbacks.js",
		// How green the world's pilots are, allocated per role across the whole
		// population. Nothing outside the living-universe population plan calls
		// it, and with the gate off there is no population to spread.
		"server/src/space/npc/governance/pilotTierDistribution.js",
		// The hand-authored fits the traffic catalogs are built from. Its only two
		// consumers are trafficDoctrineCatalog.js and
		// regionalTrafficDoctrineCatalog.js, both named above, so it goes where they
		// go or they throw on first read.
		"server/src/space/npc/governance/realFitLibrary.js",
		// Which hull a pilot of a given skill tier is allowed to fly. Read by
		// livingUniversePopulationPasses.js and nothing else -- with the gate off
		// there is no population to promote up the ladder.
		"server/src/space/npc/governance/skillTierHullLadder.js",
		// The nine loadout fields an actor carries, and the shadow copy that makes a
		// fallback swap reversible. Written only by livingUniverseRuntime.js and
		// livingUniversePopulationPasses.js -- the file exists so those two stop
		// writing the field list out by hand, so it installs with them.
		"server/src/space/npc/governance/actorLoadout.js",
	}},
	{"core", []string{
		"server/index.js",
		"server/src/runtimeContext.js",
		// The server's dependencies and its four test lanes. server/tests/ installs
		// (the catch-all in the industrialHirelings block above puts it there), so
		// the scripts that run it install with it. The repository root package.json
		// is excluded in overlay.config.json for the opposite reason: its only
		// difference from stock is a prepare hook for this repository's git hooks.
		"server/package.json",
		// The in-game admin command reference. One stock file, edited once, to say
		// what /npcclear actually destroys -- everything in scope, Living Universe
		// traffic included, not just what you spawned. It is the command list for
		// every module, so it installs whatever else does.
		"doc/CommandGuide.txt",
		"evejs.config.x-eve.json",
		"Play.bat",
		"PlayDebug.bat",
		"README.md",
		"StartMarketServer.bat",
		"StartServer.bat",
		".dockerignore",
		"docker/",
		"tools/ServerStack/",
		// The layered config files themselves. config/xeve.json carries the settings for
		// every module, not just the xEve one, so it is always installed.
		"config/",
		// The extension host: stock emission points that mod code subscribes to. Platform,
		// not a feature, and it stays installed even with every gate off.
		"server/src/extensions/",
		"server/scripts/verifyExtensionHost.js",
		"server/scripts/characterizeSpaceRuntimeHooks.js",
		// A consistent VACUUM INTO copy of a live game store, so one verify script can run
		// against a real world without stopping the server. Every module's scripts can use
		// it and none of them owns it, so it is platform.
		"server/scripts/snapshotGameStore.js",
		// Shared library for the verify scripts, and the first subdirectory under
		// server/scripts/. Same argument as snapshotGameStore.js: the config contract in
		// here is read by scripts belonging to three different modules and owned by none
		// of them. run-verify.js reads server/scripts/ non-recursively and keeps only
		// /^verify.*\.js$/, so nothing below this prefix is ever selected as a script.
		"server/scripts/lib/",
		"server/src/config/",
		// The secondary-service seam, service by service rather than as a
		// "server/src/_secondary/" subtree. That subtree is the cheapest place to
		// add anything new — which is exactly why a trailing catch-all on it was
		// wrong: it classified every new service below it as always-installed
		// platform, so a proof of concept shipped to installs that never asked
		// for it. Same call as server/src/space/npc/ below.
		// Adding a service? Name it here or in the module that owns it.
		"server/src/_secondary/chat/",
		"server/src/_secondary/luMonitor/",
		"server/src/_secondary/express/",
		"server/src/_secondary/fitting/",
		"server/src/_secondary/image/",
		"server/src/_secondary/launcher/",
		"server/src/_secondary/redshift/",
		// Deliberately absent: server/src/_secondary/allianceAi/ and
		// server/src/space/npc/governance/allianceWarDoctrineCatalog.js. The POC is
		// on feature/alliance-ai-poc and has no module gate yet, so neither may
		// classify as platform. The doctrine catalog is listed here rather than
		// beside its siblings on purpose: the other governance catalogs belong to
		// the gated module they serve (industrialCrewDoctrineCatalog.js is
		// industrialHirelings), and this one cannot until the POC has a gate to
		// belong to. Promoting either will fail the overlay build until someone
		// answers the only question that matters: platform, or does it disappear
		// when its module's gate goes off?
		//
		// IF THE OVERLAY BUILD JUST FAILED ON allianceAi, THIS IS WHY, AND IT IS
		// DELIBERATE. build-overlay.js refuses a file with no module classification
		// rather than guessing, and that refusal is the feature. It has been latent
		// because the overlay generates from prod and prod predates the alliance AI;
		// the first promotion carrying _secondary/allianceAi/ is when it bites.
		//
		// Do not silence it with a catch-all — that is the exact bug this block
		// replaced. Writing the real rule is tracked, and that item records the shape
		// the answer has to take: the war and the fleet-fight doctrine split into two
		// halves now, and allianceState.js serves both, so it belongs with the
		// fleet-fight half or in both. A rule needs a key in packaging/patches/
		// modules.json and an entry in evejs.config.x-eve.json to go with it, and
		// TestGenerateRejectsNewSecondaryService pins the current refusal, so it
		// changes in the same commit.
		// The loader that discovers every service in the block above. server/index.js
		// calls it unconditionally, and with every gate off it finds the core
		// services and starts them, so it is platform by definition.
		"server/src/secondaryServiceLoader.js",
		"server/src/gameStore/",
		"server/src/network/",
		// The web gateway's out-of-process half. Its runtime is stock and unedited,
		// so only the worker is in the overlay; _secondary/express/server.js spawns
		// it and that is core, gate on or gate off.
		"server/src/edge/gateway/gatewayEdgeProcess.worker.js",
		// Killmail marshalling off the main thread -- the pool and the worker it
		// runs. Both are stock 0.12.6 files we edited, so an install that skipped
		// them would silently keep the unfixed stock copy. One prefix covers the
		// pool and its .worker.js sibling.
		"server/src/services/killmail/killmailWorkerPool",
		// The nine settlement/purchase stores, converted to the durable-root seam.
		//
		// These look like mod files and are not. Every one is a stock 0.12.6 file we
		// edited: `git cat-file -e stock-0.12.6:<path>` succeeds for all nine, and the
		// diff is the same shape in each -- a hand-rolled readRoot/writeRoot pair replaced
		// by createDurableRootStore out of server/src/gameStore/, which is core. So the
		// same argument as killmailWorkerPool above applies with no further thought: an
		// install that skipped one would silently keep the unfixed stock copy.
		//
		// The consumer graph says core a second time, independently. Each of the nine has
		// exactly two consumers -- its own service sibling and
		// services/scheduler/productionSchedulerRuntime.js -- and both are stock,
		// unmodified, and therefore not in the overlay at all. Stock code requires these on
		// a path that runs with every gate off, so there is no gate they can disappear
		// behind. Measured 2026-09-02.
		//
		// Named file by file rather than as a "server/src/services/" prefix on purpose:
		// that subtree is the most divided one in the tree -- estate/ is familyEstate,
		// xEve/ is xEve, market/ and mining/ are livingEconomy, industrialHirelings/ and
		// drone/ are industrialHirelings -- so a catch-all there is the exact bug the npc/
		// and _secondary/ blocks were written to undo.
		"server/src/services/agent/missionRewardSettlementState.js",
		"server/src/services/contracts/contractSettlementState.js",
		"server/src/services/evermarks/evermarkPurchaseState.js",
		"server/src/services/evermarks/lpStorePurchaseState.js",
		"server/src/services/industry/industryInstallSettlementState.js",
		"server/src/services/newEdenStore/storePurchaseSettlementState.js",
		"server/src/services/planet/planetaryCustomsSettlementState.js",
		"server/src/services/reprocessing/reprocessingSettlementState.js",
		"server/src/services/security/contrabandPenaltyState.js",
		// Bounty bookkeeping: who is owed what for a kill, and whether they can be paid at
		// all. Stock file, edited. Core on the spanning rule rather than the stock one --
		// space/runtime.js requires it (platform) and so does space/combat/killmailTracker.js,
		// which is livingConflict, so classifying it into livingConflict is a
		// MODULE_NOT_FOUND on an install with that gate off. Its sibling
		// bountyProxyService.js is livingConflict and stays there: the proxy is the module's
		// way in, this is the book it writes to.
		"server/src/services/bounty/bountyRuntime.js",
		// The shared reference-data resolver. Stock file, edited, and the give-away is its
		// directory: services/_shared/ exists to hold what more than one service needs,
		// which is the spanning argument stated as a path.
		"server/src/services/_shared/referenceData.js",
		// The redshift monitor's out-of-process half: the worker that owns the port, and
		// the request router split out of it so the same-origin guard could be tested
		// without binding a socket. Exactly the call already made below for
		// edge/gateway/gatewayEdgeProcess.worker.js, and it agrees with _secondary/redshift/
		// being core in the block above -- the monitor drives time dilation for the whole
		// server, which is platform, not a feature. Named as two files rather than a
		// "server/src/edge/redshift/" subtree to match how edge/gateway/ is written.
		"server/src/edge/redshift/redshiftEdgeProcess.worker.js",
		"server/src/edge/redshift/redshiftEdgeRequests.js",
		// Where the EVE static data export lives, answered once. Platform for the
		// same reason livingModuleClamps.js is: its consumers span modules that
		// install independently -- _secondary/redshift/server.js is core and
		// services/inventory/wreckRadius.js is core, but the resolver is also the
		// obvious thing for a gated module to reach for, and a file in
		// server/src/utils/ that classified into one module would MODULE_NOT_FOUND
		// on an install that has only the other. Named file-by-file rather than as
		// a "server/src/utils/" subtree, because a trailing catch-all there is the
		// exact bug the npc/ block below replaced.
		//
		"server/src/utils/sdeDirectory.js",
		// Worker-thread memory, reported by whoever runs a worker. Its four consumers --
		// gameStore/persistenceWorker.js, network/marshalWorkerPool.js,
		// services/killmail/killmailWorkerPool.js and space/runtimePerformanceTelemetry.js
		// -- are all platform, and a slab one of them allocates is read back through this
		// module by another, so it cannot belong to a single module. Same call as
		// sdeDirectory.js above.
		"server/src/utils/workerMemoryProbe.js",
		// Our changes to the stock logger. Every module logs through it, gate on or gate
		// off, and it is the first require in most files.
		"server/src/utils/logger/index.js",
		// The other seven files under server/src/utils/ -- deploymentHealthcheck.js,
		// gameServerHealth.js, processLifecycle.js, rotatingLog.js, startupDataSummary.js,
		// synchronizedTimeDilation.js and tidiAutoscaler.js -- are stock 0.12.6 and
		// byte-identical to the baseline tag, so they are not in the overlay and a rule
		// for one would be noise. Measured 2026-09-02:
		// `git diff --name-only stock-0.12.6 HEAD -- server/src/utils/` returns exactly
		// the three named above, and being required by mod code does not put a file in
		// the overlay -- the install already has the stock copy. The first edit to any of
		// the seven puts it in the overlay and fails the build until it is named here,
		// which is the gate working rather than a gap. Do not pre-empt that with a
		// "server/src/utils/" catch-all: this directory divides into platform and
		// mod-authored the same way server/src/space/npc/ does, and a catch-all there is
		// the exact bug the npc/ block below replaced.
		"server/src/services/config/",
		"server/src/services/chat/",
		"server/src/services/corporation/",
		"server/src/services/ship/",
		// The dogma engine: what a fit is, what it costs, and whether it is legal.
		// Roughly seventy files require it, spanning every module and most of the
		// stock platform -- space/runtime.js, dogmaService.js, every module lane
		// under space/modules/, and the doctrine catalogs of three separate Living
		// modules. Nothing else in the tree is required from more places.
		"server/src/services/fitting/liveFittingState.js",
		// Industry jobs and facilities. Stock industry reads it (mapService.js,
		// structureIndustryJobs.js) and so does livingEconomyBlueprintGenesis.js, so
		// it spans the platform and a gated module -- core by the livingModuleClamps
		// rule below.
		"server/src/services/industry/industryRuntimeState.js",
		// Crimewatch: aggression, safety timers, kill rights. space/transitions.js
		// and chatCommands.js read it on every jump and every command, and so do
		// four gated modules' runtimes.
		"server/src/services/security/crimewatchState.js",
		// How big a wreck is and what may loot it. Read by space/runtime.js,
		// itemStore.js and chatCommands.js -- all platform.
		"server/src/services/inventory/wreckRadius.js",
		"server/src/space/runtime.js",
		"server/src/space/transitions.js",
		"server/src/space/worldData.js",
		"server/src/space/runtimePerformanceTelemetry.js",
		// The entity-type vocabulary the whole simulation speaks. Fifteen requires
		// across core and every module; a file this far down the require graph
		// cannot belong to one of them.
		"server/src/space/entityConstants.js",
		// Where the 100 ms tick's time went. space/runtime.js requires it at the top
		// of the file and npcBehaviorLoop.js and npcService.js wrap their passes in
		// it, so it is on whenever the tick is.
		"server/src/space/tickProfiler.js",
		// What a wreck becomes and what it contains. shipDestruction.js is its
		// caller and that is the stock destruction path, which runs with every gate
		// off.
		"server/src/space/wreckUtils.js",
		"server/src/space/destiny/",
		// The seeded-randomness primitive all three Living modules build on. It has
		// to install whenever any one of them does, so it is platform rather than a
		// feature — the same call as server/src/extensions/ above.
		"server/src/space/npc/ambientTraffic/livingDeterminism.js",
		// The module host and its descriptor registry. Same call again: space/runtime.js
		// calls the host unconditionally, and it owns the gate for every Living module,
		// so it installs whenever any one of them does. The descriptors it discovers are
		// per-module and classified with their own module below; with none of them
		// installed the registry finds an empty directory and registers nothing, which
		// is the correct behaviour for an install with every gate off.
		"server/src/space/npc/ambientTraffic/livingModuleHost.js",
		"server/src/space/npc/ambientTraffic/livingModules/index.js",
		// The clamp declarations the host reads. Platform for a sharper reason than
		// the two above: its consumers span two separately installable modules —
		// livingConflictRuntime.js is livingConflict, livingUniverseRuntime.js and
		// both descriptors are livingUniverse — so classifying it into either one is
		// a MODULE_NOT_FOUND on an install that has only the other. It is named for
		// neither module on purpose; a livingUniverseClamps.js would have matched the
		// livingUniverse prefix above and been silently classified there, since the
		// first matching prefix wins.
		"server/src/space/npc/ambientTraffic/livingModuleClamps.js",
		// Who owns the NPC ships. Platform for exactly the reason above: its
		// consumers span two separately installable modules — livingUniverseRuntime.js
		// draws hulls and debits losses against it, livingEconomyRuntime.js credits it
		// when a replacement demand is fulfilled — so classifying it into either one is
		// a MODULE_NOT_FOUND on an install that has only the other. It is deliberately
		// not named livingUniverse*, which would have matched the livingUniverse prefix
		// above and been silently classified there.
		"server/src/space/npc/ambientTraffic/livingCorporationStock.js",
		// The two-tier store the big living states are built on. Same call again and
		// for the same reason: livingUniverseState.js is livingUniverse and
		// livingEconomySplitStorage.js is livingEconomy, two modules that install
		// independently, so classifying the primitive into either is a
		// MODULE_NOT_FOUND on an install that has only the other.
		"server/src/space/npc/ambientTraffic/splitStorage.js",
		// What a fitted hull can do -- cargo, range, speed, tank -- read off the fit
		// rather than off the hull. livingUniverseRuntime.js draws pilots through
		// it, livingEconomyRoutePlanner.js and livingEconomyRuntime.js size hauls
		// with it. Two independently installable modules again, so it is core
		// despite sitting among governance files that are not.
		"server/src/space/npc/governance/fittedShipProfile.js",
		// The general NPC engine, file by file rather than as a "server/src/space/npc/"
		// subtree. That subtree is half platform and half Living Universe, so a trailing
		// catch-all on it silently classified every new file below it — including whole
		// new Living modules — as always-installed platform. CLAUDE.md promises that an
		// unclassified new file fails the build; with the catch-all here, that promise
		// was not kept anywhere under npc/, which is where most new work happens.
		// Adding a file below? Name it here or in the module that owns it.
		"server/src/space/npc/nativeNpcService.js",
		"server/src/space/npc/nativeNpcStore.js",
		"server/src/space/npc/npcBehaviorLoop.js",
		"server/src/space/npc/npcCapabilityResolver.js",
		"server/src/space/npc/npcCombatDormancy.js",
		"server/src/space/npc/npcData.js",
		"server/src/space/npc/npcEquipment.js",
		// What hardware an NPC hull carries, and what it does. nativeNpcService.js
		// and npcBehaviorLoop.js are its callers -- the general engine, gate on or
		// gate off.
		"server/src/space/npc/npcHardwareCatalog.js",
		// Which NPCs a query returns. nativeNpcService.js and npcService.js both
		// read it; services/mining/miningNpcOperations.js reads it too, which is
		// the usual spanning argument on top of the platform one.
		"server/src/space/npc/npcSelection.js",
		// NPC wrecks: making them, expiring them, deciding what is in them. Four of
		// its five callers are platform -- shipDestruction.js, invBrokerService.js,
		// dungeonUniverseSiteService.js and mobileTractorUnitRuntime.js -- and the
		// fifth is livingUniverseRuntime.js.
		"server/src/space/npc/nativeNpcWreckService.js",
		// The order vocabulary the behaviour loop reads. Platform for the same
		// reason npcBehaviorLoop.js is: every NPC in the game takes orders,
		// gate on or gate off.
		"server/src/space/npc/npcOrders.js",
		"server/src/space/npc/npcPhysicalBudget.js",
		"server/src/space/npc/npcPresentation.js",
		"server/src/space/npc/npcService.js",
	}},
}

// classifyPath returns the owning module for a manifest path, or "" if none.
func classifyPath(path string) string {
	for _, r := range rules {
		for _, prefix := range r.prefixes {
			if strings.HasPrefix(path, prefix) {
				return r.module
			}
		}
	}
	return ""
}

// neighbourModules returns the modules that already own something under the
// deepest ancestor directory of path, plus that directory.
//
// This is the one piece of information the unclassified-files error could not
// carry before, and it is the piece that turns the failure into a copy-paste: a
// new file under server/src/space/npc/ambientTraffic/ almost always belongs to
// whichever module owns its siblings, and when several modules own siblings that
// is itself the answer (see the livingModuleClamps.js note in the core rule --
// a file whose consumers span two independently installable modules is core).
//
// Returns an empty directory when nothing nearby is owned, which is a genuinely
// new subtree and worth saying so rather than guessing.
//
// The walk is bounded on purpose. Climb far enough and every path's ancestor is
// server/src/, which every module owns something under, so the hint degrades
// into "split across all eight" -- true, and useless. Three levels up from the
// file's own directory is as far as a sibling is still a sibling.
// Ancestors so broad that every module owns something under them, so reporting
// them as "neighbours" is noise rather than a hint.
var coarseRoots = map[string]bool{
	"server":     true,
	"server/src": true,
	"packaging":  true,
	"tools":      true,
}

func neighbourModules(path string) (string, []string) {
	const maxLevels = 3
	dir := path
	for level := 0; level < maxLevels; level++ {
		slash := strings.LastIndex(dir, "/")
		if slash < 0 {
			return "", nil
		}
		dir = dir[:slash]
		if coarseRoots[dir] {
			// Every module owns something under these, so naming them says
			// nothing the reader did not already know.
			return "", nil
		}
		prefix := dir + "/"
		seen := map[string]bool{}
		var owners []string
		for _, r := range rules {
			for _, p := range r.prefixes {
				if strings.HasPrefix(p, prefix) && !seen[r.module] {
					seen[r.module] = true
					owners = append(owners, r.module)
				}
			}
		}
		if len(owners) > 0 {
			sort.Strings(owners)
			return prefix, owners
		}
	}
	return "", nil
}

// moduleChoices renders the placement choice as the list of modules with their
// gates, in canonical order, so the reader does not have to go and find them.
func moduleChoices() string {
	var b strings.Builder
	for _, name := range canonicalOrder {
		meta := moduleMeta[name]
		gate := "always installed, no gate"
		if meta.gate != "" {
			gate = "gate " + meta.gate
		}
		fmt.Fprintf(&b, "      %-21s %s\n", name, gate)
	}
	return b.String()
}

// unclassifiedError is what a contributor's first new file under a curated
// subtree actually hits, so it is written for someone who has never opened this
// file and may never have run a Go build.
//
// The gate is correct and stays: an unclassified file is a placement decision
// nobody should make on the contributor's behalf. What this reports is the three
// facts needed to make it -- which path has no rule, which modules already own
// its neighbours, and where the table is.
func unclassifiedError(unclassified []string) error {
	sort.Strings(unclassified)

	var b strings.Builder
	fmt.Fprintf(&b, "%d file(s) in the overlay have no module classification:\n\n",
		len(unclassified))
	for _, path := range unclassified {
		fmt.Fprintf(&b, "  %s\n", path)
		dir, owners := neighbourModules(path)
		if len(owners) == 1 {
			fmt.Fprintf(&b, "      everything else under %s is %s\n", dir, owners[0])
		} else if len(owners) > 1 {
			fmt.Fprintf(&b, "      %s is split across %s\n",
				dir, strings.Join(owners, ", "))
		} else {
			fmt.Fprintf(&b, "      no rule owns anything nearby -- this is a new subtree\n")
		}
	}

	fmt.Fprintf(&b, "\nThis is a placement decision, not a build error. Every file in the "+
		"overlay\nbelongs to exactly one module. Two questions, in order:\n\n")
	fmt.Fprintf(&b, "  1. Is it always-installed platform, or does it disappear when one "+
		"module's\n     gate goes off?\n\n%s\n", moduleChoices())
	fmt.Fprintf(&b, "  2. Do its consumers span two separately installable modules? Then it "+
		"is\n     core, not either one -- classifying it into one is a MODULE_NOT_FOUND "+
		"on an\n     install that has only the other. "+
		"server/src/space/npc/ambientTraffic/\n     livingModuleClamps.js is named for "+
		"neither module for exactly this reason.\n\n")
	fmt.Fprintf(&b, "Then add the path as a prefix to that module's block in the `rules` "+
		"table in\npackaging/internal/modules/classify.go -- grep the file for the module "+
		"name.\nFirst matching prefix wins, so a specific path goes above a more general "+
		"one.\nWrite a one-line comment saying why; every entry there has one.\n")

	return fmt.Errorf("%s", b.String())
}

// Generate builds a module index from the authoritative manifest file paths.
// Every path must classify to exactly one module; the union must equal the
// input set.
func Generate(paths []string) (*Index, error) {
	if len(paths) == 0 {
		return nil, fmt.Errorf("no manifest paths to classify")
	}
	index := &Index{
		SchemaVersion: SchemaVersion,
		Modules:       ModuleMap{},
	}
	for _, name := range canonicalOrder {
		meta := moduleMeta[name]
		index.Modules[name] = ModuleData{
			Name:        meta.name,
			Gate:        meta.gate,
			Description: meta.description,
			Files:       []string{},
			Verify:      []string{},
			Scripts:     []string{},
		}
	}

	var unclassified []string
	for _, path := range paths {
		module := classifyPath(path)
		if module == "" {
			unclassified = append(unclassified, path)
			continue
		}
		entry := index.Modules[module]
		if strings.HasPrefix(path, "server/scripts/") {
			base := path[strings.LastIndex(path, "/")+1:]
			if strings.HasPrefix(base, "verify") {
				entry.Verify = append(entry.Verify, path)
			} else {
				entry.Scripts = append(entry.Scripts, path)
			}
		} else {
			entry.Files = append(entry.Files, path)
		}
		index.Modules[module] = entry
	}
	if len(unclassified) > 0 {
		return nil, unclassifiedError(unclassified)
	}

	assigned := map[string]bool{}
	for _, name := range canonicalOrder {
		entry := index.Modules[name]
		for _, p := range append(append(append([]string{}, entry.Files...), entry.Verify...), entry.Scripts...) {
			if assigned[p] {
				return nil, fmt.Errorf("path assigned to multiple modules: %s", p)
			}
			assigned[p] = true
		}
		sort.Strings(entry.Files)
		sort.Strings(entry.Verify)
		sort.Strings(entry.Scripts)
		index.Modules[name] = entry
	}
	for _, path := range paths {
		if !assigned[path] {
			return nil, fmt.Errorf("path has no module assignment: %s", path)
		}
	}
	if len(assigned) != len(paths) {
		return nil, fmt.Errorf("module index references a path outside the manifest")
	}
	return index, nil
}
