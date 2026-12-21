"use strict";

// LU Corp's settings, from config/xeve.json (section playerCorporations; see
// config/schema/xeve.js), in the shape the corp modules read.

const path = require("node:path");

const DEFAULTS = Object.freeze({
  moneyFlowEnabled: true,
  devCommands: false,
  planningRefreshSeconds: 60,
  // The pilot brain (_secondary/pilotBrain) and the hull escape built on it.
  pilotBrain: true,
  opHullEscape: true,
  // b33: corp members' everyday mining is flown on grid for an observer.
  idleOnGrid: true,
  // b34: corp couriers and center hauls are drawn on their trip for an observer.
  haulOnGrid: true,
  // b34: corp members' ratting (and combat mission windows) is drawn at a site for an observer.
  combatOnGrid: true,
  // 87: corp work is a real flight (undock, route, dock). OFF until the lane gates run.
  flights: false,
  memberSchedules: true,
  combatMissions: true,
  scheduleMixHardcore: 20,
  scheduleMixNormal: 65,
  scheduleMixSlacker: 15,
  scheduleSpread: "clusters",
  // A hold op's default time limit in minutes; 0 = no limit.
  holdLimitMinutes: 60,
  flightPassBudgetMs: 40,
  // Applications per day, as a multiple of the reputation + campaign rate (Monitor "Recruitment rate").
  recruitmentRate: 1,
  priceOverrides: {},
  workQueue: {},
  // How the corp models its own sales pressing a bid down
  // (market/pressureModel). These are the Dynamic Corp mod's numbers, taken
  // from the price-pressure simulation of the market manager it runs beside.
  // LU's market runs no such simulation (a phantom bid falls by its own rule),
  // so here they are the corp's estimate, not a mirror. Not overridable.
  marketPressure: Object.freeze({
    halfLifeHours: 12,
    impactFloor: 0.5,
    impactCeiling: 1,
    regionSpill: 0.7,
    depthIsk: 1000000000,
  }),
});

const RECRUITMENT_RATE_MIN = 0.5;
const RECRUITMENT_RATE_MAX = 10;

// Out of range is clamped to the range; anything that is not a number is the default 1x.
function recruitmentRateOf(config = {}) {
  const raw = config.playerCorpRecruitmentRate;
  const value = typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "") ? Number(raw) : NaN;
  if (!Number.isFinite(value)) return DEFAULTS.recruitmentRate;
  return Math.max(RECRUITMENT_RATE_MIN, Math.min(RECRUITMENT_RATE_MAX, value));
}

function settingsFromConfig(config = {}) {
  const number = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  return Object.freeze({
    ...DEFAULTS,
    moneyFlowEnabled: config.playerCorpMoneyFlowEnabled !== false,
    devCommands: config.playerCorpDevCommandsEnabled === true,
    planningRefreshSeconds: Math.max(10, number(config.playerCorpPlanningRefreshSeconds, DEFAULTS.planningRefreshSeconds)),
    pilotBrain: config.pilotBrainEnabled !== false,
    opHullEscape: config.playerCorpOpHullEscapeEnabled !== false,
    idleOnGrid: config.playerCorpIdleOnGridEnabled !== false,
    haulOnGrid: config.playerCorpHaulOnGridEnabled !== false,
    combatOnGrid: config.playerCorpCombatOnGridEnabled !== false,
    // 87 lane A: ships ON (schema default true in xeve.js); only an explicit true runs real corp flights here, an explicit false in the owner config turns them off.
    flights: config.playerCorpFlightsEnabled === true,
    flightPassBudgetMs: Math.max(0, number(config.playerCorpFlightPassBudgetMs, DEFAULTS.flightPassBudgetMs)),
    memberSchedules: config.playerCorpMemberSchedulesEnabled !== false,
    combatMissions: config.playerCorpCombatMissionsEnabled !== false,
    scheduleMixHardcore: number(config.playerCorpScheduleMixHardcore, DEFAULTS.scheduleMixHardcore),
    scheduleMixNormal: number(config.playerCorpScheduleMixNormal, DEFAULTS.scheduleMixNormal),
    scheduleMixSlacker: number(config.playerCorpScheduleMixSlacker, DEFAULTS.scheduleMixSlacker),
    scheduleSpread: config.playerCorpScheduleSpread === "flat" ? "flat" : "clusters",
    holdLimitMinutes: number(config.playerCorpHoldLimitMinutes, DEFAULTS.holdLimitMinutes),
    recruitmentRate: recruitmentRateOf(config),
  });
}

function loadSettings() {
  const config = require(path.join(__dirname, "..", "..", "config"));
  return { settings: settingsFromConfig(config), notes: [] };
}

module.exports = { DEFAULTS, loadSettings, settingsFromConfig, recruitmentRateOf, RECRUITMENT_RATE_MIN, RECRUITMENT_RATE_MAX };
