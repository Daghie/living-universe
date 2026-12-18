"use strict";

const runtimeEntryDirname = require("path").resolve(__dirname, "../..");
const path = require("path");
const tickProfiler = require(path.join(runtimeEntryDirname, "tickProfiler"));
const log = require(path.join(runtimeEntryDirname, "../utils/logger"));
const {
  buildStartupPresenceSummary,
  getSceneActivityState,
} = require(path.join(runtimeEntryDirname, "./npc/npcSceneActivity"));
const {
  materializeDormantCombatControllersForScene,
  dematerializeDormantCombatControllersForScene,
} = require(path.join(runtimeEntryDirname, "./npc/npcCombatDormancy"));
const structureState = require(path.join(
  runtimeEntryDirname,
  "../services/structure/structureState",
));
const {
  toFiniteNumber,
} = require("../../../common/numbers");
const {
  getMonotonicTimeMs,
  getWallclockNowMs,
} = require("../runtimeClock");
const {
  lazyRequire,
} = require("../runtimeModuleBoundary");
const {
  noteSceneAsleep,
} = require("../destinyTick");
const {
  EMPTY_SOLAR_SYSTEM_COLLECTION_SWEEP_INTERVAL_MS,
} = require("../solarSystemSceneLifecycle");
const tickStallWatch = require(path.join(runtimeEntryDirname, "tickStallWatch"));
const extensions = require(path.join(runtimeEntryDirname, "../extensions"));
const sceneFeatureHooks = require("../scene/sceneFeatureHooks");

module.exports = {

tick(wallclockNowMs) {
    tickProfiler.tickBoundary();
    const startedAtMonotonicMs = getMonotonicTimeMs();
    tickStallWatch.beginTick(startedAtMonotonicMs);
    const previousTickStartedAtMonotonicMs = toFiniteNumber(
      this._lastTickStartedAtMonotonicMs,
      startedAtMonotonicMs - this._tickIntervalMs,
    );
    const actualIntervalMs = Math.max(
      this._tickIntervalMs,
      startedAtMonotonicMs - previousTickStartedAtMonotonicMs,
    );
    this._lastTickStartedAtMonotonicMs = startedAtMonotonicMs;

    const now = toFiniteNumber(wallclockNowMs, getWallclockNowMs());
    // Every Living Universe module, in one call. Each module is gated,
    // throttled and guarded by its own try/catch inside the host, so one
    // failing module does not stop the others and adding a module needs no
    // edit here. server/src/space/npc/ambientTraffic/livingModuleHost.js
    try {
      const livingModuleHost = lazyRequire(
        "./npc/ambientTraffic/livingModuleHost",
      );
      if (livingModuleHost) {
        livingModuleHost
          .getDefaultLivingModuleHost({
            section: (name, run) => tickProfiler.section(name, run),
          })
          .tickAll(this, now);
      }
    } catch (error) {
      log.warn(`[SpaceRuntime] Living module host tick failed: ${error.message}`);
    }
    extensions.host.notify(extensions.POINTS.SPACE_TICK_AMBIENT, this, now);
    tickProfiler.section("structures", () => structureState.tickStructures(now));
    let tickedSceneCount = 0;
    let hazardRecoveryBlocked = false;
    const paidSleepingEffects = [];
    for (const scene of this.scenes.values()) {
      try {
        require("../../../services/dungeon/siteHazardOutcomes").recoverForScene(scene);
      } catch (error) {
        hazardRecoveryBlocked = true;
        log.warn(`[SpaceRuntime] Holding scene ${scene.sceneKey} for hazard health recovery: ${error.message}`);
        continue;
      }
      paidSleepingEffects.length = 0;
      const sceneActivity = getSceneActivityState(scene, now, paidSleepingEffects);
      if (!sceneActivity.shouldTick) {
        // A resumed paid laser keeps its scheduled deadline while this
        // scene sleeps. Save that progress without running full scene work.
        if (paidSleepingEffects.length) {
          const journal = lazyRequire("../services/mining/miningCargoCommits");
          const { getEntityCapacitorAmount } = require("../entityCapacitor");
          for (const [entity, effectState] of paidSleepingEffects) {
            journal.checkpointPaidCorpMining(entity, effectState, sceneActivity.sceneNowMs, getEntityCapacitorAmount(entity));
          }
        }
        // Asleep: its next Gameplay tick is a wake, which resyncs its
        // Destiny tick driver quietly (runtime/destinyTick.js).
        noteSceneAsleep(scene);
        continue;
      }
      // Wrapped because scene._lastTickWorkMs measures scene.tick() alone, and the
      // profiler's grand total is the sum of those. Everything the tick does either
      // side of that call was therefore invisible to both -- which is how a profile
      // reporting 20 ms of scene work sat inside a 64 ms tick with nothing to say
      // about the difference.
      tickProfiler.section("scene.prepare", () => {
        // This loop is preceded by structureState.tickStructures(now) above, so
        // the per-scene projection read must not run that global tick again.
        scene.syncStructureEntitiesFromState({ refresh: false });
        scene.destroyExpiredInventoryBackedEntities(sceneActivity.sceneNowMs);
      });
      // The stall watch frames scene.tick() as one top-level cost so the
      // sections INSIDE it (npc, mv.*, drone, ...) nest rather than being
      // counted a second time beside it. Which scene is part of the answer when
      // a tick stalls, so the frame carries the system ID.
      const sceneFrameStartMs = tickStallWatch.enterFrame();
      // Stock 261115.2: opens this scene's frame in the tick breakdown the server
      // health monitor reads. scene.prepare above stays its own row, outside the scene.
      tickProfiler.beginScene(scene);
      const gameplayTickStartMs = getMonotonicTimeMs();
      try {
        const sceneTickResult = scene.tick(now);
        if (sceneTickResult?.blocked) {
          tickProfiler.endScene(scene, getMonotonicTimeMs() - gameplayTickStartMs);
          hazardRecoveryBlocked = true;
          continue;
        }
        // Its per-scene features, after its tick, each in its own try (Scene
        // feature hooks): a docking approach that flew into range docks here,
        // as Tranquility docks it, without asking the client again.
        sceneFeatureHooks.tickSceneFeatures(scene, now);
      } finally {
        tickStallWatch.exitFrame(
          `scene:${toFiniteNumber(scene.systemID, 0)}`,
          sceneFrameStartMs,
        );
      }
      const gameplayTickWorkMs = Math.max(0, getMonotonicTimeMs() - gameplayTickStartMs);
      scene._lastTickWorkMs = gameplayTickWorkMs;
      tickProfiler.endScene(scene, gameplayTickWorkMs);
      scene._lastTickAtWallclockMs = now;
      if (!Array.isArray(scene._recentTickWorkMs)) scene._recentTickWorkMs = [];
      scene._recentTickWorkMs.push(gameplayTickWorkMs);
      if (scene._recentTickWorkMs.length > 120) scene._recentTickWorkMs.shift();
      if (!Array.isArray(scene._recentFactors)) scene._recentFactors = [];
      const factorSample = typeof scene.getTimeDilation === "function"
        ? scene.getTimeDilation()
        : Number(scene.timeDilation) || 1.0;
      scene._recentFactors.push(factorSample);
      if (scene._recentFactors.length > 120) scene._recentFactors.shift();
      if (scene.sessions instanceof Map && scene.sessions.size === 0) {
        tickProfiler.section("scene.dormantCleanup", () => {
          dematerializeDormantCombatControllersForScene(scene, {
            broadcast: false,
            nowMs: toFiniteNumber(
              scene.getCurrentSimTimeMs && scene.getCurrentSimTimeMs(),
              sceneActivity.sceneNowMs,
            ),
          });
        });
      }
      tickedSceneCount += 1;
    }

    let collectionSummary = { collectedSystemIDs: [] };
    if (!hazardRecoveryBlocked && now >= this._emptySolarSystemCollectionSchedule.nextSweepAtMs) {
      this._emptySolarSystemCollectionSchedule.nextSweepAtMs =
        now + EMPTY_SOLAR_SYSTEM_COLLECTION_SWEEP_INTERVAL_MS;
      try {
        collectionSummary = this.collectEmptySolarSystems(now);
      } catch (error) {
        log.warn(
          `[SpaceRuntime] Empty solar-system collection sweep failed: ${error.message}`,
        );
      }
    }
    const finishedAtMonotonicMs = getMonotonicTimeMs();
    const tickDurationMs = Math.max(0, finishedAtMonotonicMs - startedAtMonotonicMs);
    // Where this tick's time went, for the server health monitor.
    const breakdown = tickProfiler.takeTickBreakdown(tickDurationMs);
    const tickSummary = {
      startedAtMonotonicMs,
      actualIntervalMs,
      targetTickIntervalMs: this._tickIntervalMs,
      tickDurationMs,
      latenessMs: Math.max(0, actualIntervalMs - this._tickIntervalMs),
      // The gap between the end of the previous tick and the start of this one:
      // event-loop time this runtime did not spend ticking. latenessMs says a tick
      // was late; this says whether the tick itself is why. They diverge badly --
      // a 64 ms tick arriving every 197 ms is not a slow tick, it is a busy
      // process, and no per-subsystem scene profile can see that.
      //
      // Read it against the target, not against zero. On a 100 ms timer with an
      // 18 ms tick this sits near 82 ms when the process is IDLE, because most of
      // the gap is the timer waiting. The number that means something is
      // (actualIntervalMs - targetTickIntervalMs); outsideTickMs then says how
      // much of that overrun happened outside tick() rather than inside it.
      outsideTickMs: Math.max(
        0,
        actualIntervalMs - toFiniteNumber(this._lastTickDurationMs, 0),
      ),
      sceneCount: this.scenes.size,
      tickedSceneCount,
      collectedSceneCount: collectionSummary.collectedSystemIDs.length,
      subsystemMs: breakdown.subsystemMs,
      worstScene: breakdown.worstScene,
      perfStartMs: breakdown.perfStartMs,
      perfEndMs: breakdown.perfEndMs,
    };
    this._lastTickDurationMs = tickDurationMs;
    tickProfiler.recordTickTotal(tickDurationMs);
    this._lastTickSummary = tickSummary;
    if (!Array.isArray(this._recentTickSummaries)) this._recentTickSummaries = [];
    this._recentTickSummaries.push(tickSummary);
    if (this._recentTickSummaries.length > 120) this._recentTickSummaries.shift();
    // A tick over the stall threshold gets its own report, naming the sections,
    // the scene, the GC and the synchronous blocking inside it. Under the
    // threshold this is one comparison. space/tickStallWatch.js
    tickStallWatch.finishTick(this, tickSummary);
    // Both of these run AFTER finishedAtMonotonicMs is taken, so neither has ever
    // been inside tickDurationMs. Show their cost separately: subtracting them
    // from the simulation total makes the uninstrumented remainder negative.
    try {
      tickProfiler.sectionOutsideTick("tidiAutoscaler", () => {
        const tidiAutoscaler = lazyRequire("../utils/tidiAutoscaler");
        if (
          tidiAutoscaler &&
          typeof tidiAutoscaler.observeRuntimeTickSample === "function"
        ) {
          tidiAutoscaler.observeRuntimeTickSample(tickSummary);
        }
      });
    } catch (error) {
      log.warn(`[SpaceRuntime] TiDi autoscaler sample failed: ${error.message}`);
    }
    try {
      tickProfiler.sectionOutsideTick(
        "performanceTelemetry",
        () => lazyRequire("./runtimePerformanceTelemetry").maybeCapture(this, now),
      );
    } catch (error) {
      log.warn(
        `[SpaceRuntime] Performance telemetry capture failed: ${error.message}`,
      );
    }

    extensions.host.notify(extensions.POINTS.SPACE_TICK_TELEMETRY, this, now);
    return tickSummary;
  },
};
