"use strict";

// Market lane C measurement (owner Q3, 7 Dec 2026: "test the effects as I fear this will limit combat
// by a lot"). Once per sim hour this stage writes ONE log line, `[TradeWarCombat] {json}`, holding the
// conflict engine's cumulative counters, the standing patrol/pirate wing counts, and the trade-war
// spend, and (appended 9 Dec 2026) fights per hour and hull losses per faction and per trade-war side. tools/markets-combat-effect.js turns a wars-OFF run and a wars-ON run of the same seed into
// the comparison the owner asked for; the rule lives in factionMarkets/combatEffect.js.
//
// Read-only: it counts what the conflict engine and the campaigns engine already keep and never writes
// state, marks anything dirty, spends or trades. The sample clock is process-local (a restart starts a
// fresh hour), which the comparison script documents and handles.
//
// Switch: livingEconomyTradeWarCombatSampleEnabled (default off while the lane is proven). Off: one
// flag read and the clock is cleared.

const path = require("path");

const combatEffect = require(path.join(__dirname, "../../../../_secondary/factionMarkets/combatEffect"));
const warStatus = require(path.join(__dirname, "../../../../_secondary/factionMarkets/warStatus"));
const log = require(path.join(__dirname, "../../../../utils/logger"));

const SAMPLE_MS = 60 * 60 * 1000;
let lastSampleAtMs = 0;
// Per faction / per side losses and fights per hour (combatEffect.createLossTracker): reads the runtime's
// own ship-loss log, never hooks into combat. Cleared with the clock when the switch is off.
let lossTracker = combatEffect.createLossTracker();

module.exports = {
  id: "tradeWarCombatSample",
  order: 225,
  requires: ["runtimeState", "tradeWarCombatSampleEnabled"],

  run({ port, livingState, nowMs }) {
    if (port.tradeWarCombatSampleEnabled() !== true) {
      lastSampleAtMs = 0;
      lossTracker = combatEffect.createLossTracker();
      return;
    }
    if (lastSampleAtMs && nowMs >= lastSampleAtMs && nowMs - lastSampleAtMs < SAMPLE_MS) return;
    lastSampleAtMs = nowMs;
    lossTracker.ingest(livingState && livingState.shipLossLog, Object.values(warStatus.campaignsOf(port.runtimeState)));
    const losses = lossTracker.snapshot({
      nowMs,
      encountersResolved: livingState && livingState.metrics && livingState.metrics.encountersResolved,
    });
    const row = combatEffect.sample({
      nowMs,
      livingState,
      losses,
      warSpend: warStatus.summarizeWarSpend(port.runtimeState),
    });
    log.info(`[TradeWarCombat] ${JSON.stringify(row)}`);
  },
};
