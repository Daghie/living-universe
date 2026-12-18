"use strict";
// Row encoding for gameStore's SQLite backend.
//
// Each logical table is one SQL table shaped (key TEXT PRIMARY KEY, json TEXT).
// Tables listed in ROW_GROUPS in server/src/gameStore/sqliteStore.js are
// exploded one row per entity, with the row key being the group name, a U+001F
// separator, and the entity key. Every other top-level key is stored whole.
//
// Only the encoding this panel needs is reproduced here -- the hireling table
// and the Living Universe population table. Everything else in the game store
// is out of scope.

const ROW_KEY_SEP = "";

const CONTRACTS_TABLE = "industrialHirelingContracts";
const CORPORATION_STOCK_TABLE = "livingCorporationStock";

// Mirrors ROW_GROUPS[CONTRACTS_TABLE] in sqliteStore.js. If that list ever
// changes upstream, this is the one place the panel needs updating.
const CONTRACTS_ROW_GROUPS = ["contracts", "archive"];
const CORPORATION_STOCK_ROW_GROUPS = [
  "deploymentsByCorporationID",
  "factionBalancesByID",
  "factionCustodyByID",
  "factionMiningDropoffsByID",
  "factionMarketIntakesByID",
  "factionHullCustodyByID",
  "factionReceiptsByID",
  "factionBaseLossesByID",
  "factionUsageByID",
  "factionPlanetaryLanesByID",
  "factionPlanetaryReceiptsByID",
  "factionExoticSourcesByID",
  "factionCustodyRollupByID",
];

// The Living Universe population and the living economy's collections share one
// table. livingUniverseState.js writes the population as V2_PATHS: four grouped
// collections plus three whole-row documents; livingEconomyRuntime writes ten
// more grouped collections beside them.
const NPC_TABLE = "npcRuntimeState";

const ACTORS_GROUP = "livingUniverseActorsV2";
const FLIGHTS_GROUP = "livingUniverseFlightsV2";
// b29 L11 step 2c: the big, rarely changing fields of each actor/flight row (skills, fits, route spec).
// Nothing here reads them; the main rows keep every field the Monitor uses.
const ACTORS_COLD_GROUP = "livingUniverseActorsColdV1";
const FLIGHTS_COLD_GROUP = "livingUniverseFlightsColdV1";
const ENCOUNTERS_GROUP = "livingUniverseEncountersV2";
const RETIREMENTS_GROUP = "livingUniverseRetirementsV2";
// b28: one row per ship an off-grid fight destroyed (_secondary/offgridKills.js).
const OFFGRID_KILLS_GROUP = "livingUniverseOffgridKillsV2";
// Row layout 2: entries that used to sit inside the meta / roaming rows, one row each.
const CURSE_SLOTS_GROUP = "livingUniverseCurseSlotsV2";
const PIRATE_SUPPLY_GROUP = "livingUniversePirateSupplyV2";
const PIRATE_HOME_DEPOSITS_GROUP = "livingUniversePirateHomeDepositsV2";
const ROAMING_GROUPS_GROUP = "livingUniverseRoamingGroupsV2";
const CAPSULEER_PILOTS_GROUP = "capsuleerPilotsV1";
const CAPSULEER_HOLDS_GROUP = "capsuleerHoldsV1";
const CAPSULEER_GROUPS_GROUP = "capsuleerGroupsV1";
const CAPSULEER_OUTCOMES_GROUP = "capsuleerOutcomesV1";
const CAPSULEER_SAFE_RETURNS_GROUP = "capsuleerSafeReturnsV1";

// The living economy's half of the same table. The Industry tab reads stations,
// jobs and ore deposits, so a panel that cannot explode these rows cannot show
// industry against a stopped server -- which is the state an operator reads a
// panel in most often.
const ECONOMY_JOBS_GROUP = "livingEconomyJobsV2";
const ECONOMY_DEPOSITS_GROUP = "livingEconomyDepositsV2";
const ECONOMY_INDUSTRY_JOBS_GROUP = "livingEconomyIndustryJobsV2";
const ECONOMY_INDUSTRY_PILOTS_GROUP = "livingEconomyIndustryPilotsV2";
const ECONOMY_INDUSTRY_BLUEPRINTS_GROUP = "livingEconomyIndustryBlueprintsV2";
const ECONOMY_REPLACEMENT_DEMANDS_GROUP = "livingEconomyReplacementDemandsV2";
const ECONOMY_CAMPAIGN_DEMANDS_GROUP = "livingEconomyCampaignDemandsV2";
const ECONOMY_SALVAGE_SITES_GROUP = "livingEconomySalvageSitesV2";
const ECONOMY_SALVAGE_JOBS_GROUP = "livingEconomySalvageJobsV2";
const ECONOMY_PROCUREMENT_ORDERS_GROUP = "livingEconomyProcurementOrdersV2";
// Maps that used to live inside the economy meta row (row layout 2): one row per entry.
const ECONOMY_REPROCESSING_RUNS_GROUP = "livingEconomyReprocessingRunsV2";
const ECONOMY_MINING_DEMANDS_GROUP = "livingEconomyMiningDemandsV2";
const ECONOMY_T1_ACCESS_GRANTS_GROUP = "livingEconomyT1AccessGrantsV2";
const ECONOMY_REFINE_EARMARKS_GROUP = "livingEconomyRefineEarmarksV2";
const ECONOMY_MINING_DEMAND_WATCH_GROUP = "livingEconomyMiningDemandWatchV2";
// b22 R2: one row per NPC line restocked in the last 48 h.
const ECONOMY_NPC_RESTOCK_LINES_GROUP = "livingEconomyNpcRestockLinesV1";
// Market lane B (7 Dec): one row per trade-war campaign (the group itself is not read by a panel).
const ECONOMY_TRADE_WAR_CAMPAIGNS_GROUP = "livingEconomyTradeWarCampaignsV1";

// Mirrors ROW_GROUPS[NPC_TABLE] in sqliteStore.js, in that file's order.
// server/tests/gamestoreRowsMirror.test.js fails the fast lane if the two
// disagree, so this list going stale is red in seconds rather than showing up
// as a panel tab that silently reads zeros.
const NPC_ROW_GROUPS = [
  "ambientTrafficRoutesV2",
  ACTORS_GROUP,
  FLIGHTS_GROUP,
  ACTORS_COLD_GROUP,
  FLIGHTS_COLD_GROUP,
  ENCOUNTERS_GROUP,
  RETIREMENTS_GROUP,
  OFFGRID_KILLS_GROUP,
  CURSE_SLOTS_GROUP,
  PIRATE_SUPPLY_GROUP,
  PIRATE_HOME_DEPOSITS_GROUP,
  ROAMING_GROUPS_GROUP,
  CAPSULEER_PILOTS_GROUP,
  CAPSULEER_HOLDS_GROUP,
  CAPSULEER_GROUPS_GROUP,
  CAPSULEER_OUTCOMES_GROUP,
  CAPSULEER_SAFE_RETURNS_GROUP,
  ECONOMY_JOBS_GROUP,
  ECONOMY_DEPOSITS_GROUP,
  ECONOMY_INDUSTRY_JOBS_GROUP,
  ECONOMY_INDUSTRY_PILOTS_GROUP,
  ECONOMY_INDUSTRY_BLUEPRINTS_GROUP,
  ECONOMY_REPLACEMENT_DEMANDS_GROUP,
  ECONOMY_CAMPAIGN_DEMANDS_GROUP,
  ECONOMY_SALVAGE_SITES_GROUP,
  ECONOMY_SALVAGE_JOBS_GROUP,
  ECONOMY_PROCUREMENT_ORDERS_GROUP,
  ECONOMY_REPROCESSING_RUNS_GROUP,
  ECONOMY_MINING_DEMANDS_GROUP,
  ECONOMY_T1_ACCESS_GRANTS_GROUP,
  ECONOMY_REFINE_EARMARKS_GROUP,
  ECONOMY_MINING_DEMAND_WATCH_GROUP,
  ECONOMY_NPC_RESTOCK_LINES_GROUP,
  ECONOMY_TRADE_WAR_CAMPAIGNS_GROUP,
];

// Ungrouped rows in the same table. The manifest is written last and only
// reaches status "complete" once every collection row is in place, so it is the
// row that says whether the snapshot can be trusted and how old it is.
const MANIFEST_KEY = "livingUniverseStorageV2";
const META_KEY = "livingUniverseMetaV2";
const ROAMING_KEY = "livingUniverseRoamingV2";
// Flat rows layout 2 broke out of the meta row.
const TERRITORIES_KEY = "livingUniverseTerritoriesV2";
const POPULATION_KEY = "livingUniversePopulationV2";
const PIRATE_SUPPLY_ROW_KEY = "livingUniversePirateSupplyRowV2";

// The economy's own ungrouped rows, mirroring V2_PATHS in
// livingEconomySplitStorage.js. The meta row is built by *deletion* -- every
// state key that is not a split collection and not events, telemetry or clocks
// lands in it -- which is why `metrics` is read from there and not from a group
// of its own.
const ECONOMY_MANIFEST_KEY = "livingEconomyStorageV2";
const ECONOMY_META_KEY = "livingEconomyMetaV2";
// b29 L11: keys that moved out of meta into rows of their own (`metrics`, `industryHistory`, the save
// clock and counters); a save from before it still has them in meta.
const ECONOMY_META_HOT_KEY = "livingEconomyMetaHotV1";
const ECONOMY_METRICS_KEY = "livingEconomyMetricsV1";
const ECONOMY_INDUSTRY_HISTORY_KEY = "livingEconomyIndustryHistoryV1";
const ECONOMY_EVENTS_KEY = "livingEconomyEventsV2";
const ECONOMY_TELEMETRY_KEY = "livingEconomyTelemetryV2";
const ECONOMY_CLOCKS_KEY = "livingEconomyClocksV2";
const ECONOMY_MINERAL_POLICY_KEY = "livingEconomyMineralPolicyV2";

// The row-key prefix that selects every entity in `group`.
function groupRowPrefix(group) {
  return group + ROW_KEY_SEP;
}

// Split a stored row key into [group, entityKey].
// Returns [rowKey, null] for an ungrouped row or a group skeleton.
function splitRowKey(rowKey) {
  const separatorIndex = rowKey.indexOf(ROW_KEY_SEP);
  if (separatorIndex < 0) return [rowKey, null];
  return [rowKey.slice(0, separatorIndex), rowKey.slice(separatorIndex + 1)];
}

// Flatten a nested table object into the {rowKey: value} row map.
//
// The inverse of assembleFromRows in sqliteStore.js. A group that is present
// but empty still emits its skeleton row, so it round-trips.
function explodeToRows(tableObject, rowGroups) {
  const rows = {};
  const groups = new Set(rowGroups || []);
  for (const [key, value] of Object.entries(tableObject || {})) {
    const isGroup = groups.has(key) &&
      value !== null && typeof value === "object" && !Array.isArray(value);
    if (!isGroup) {
      rows[key] = value;
      continue;
    }
    rows[key] = {};
    for (const [entityKey, entity] of Object.entries(value)) {
      if (String(entityKey).includes(ROW_KEY_SEP)) {
        throw new Error(
          `entity key contains reserved separator: ${key}.${entityKey}`
        );
      }
      rows[key + ROW_KEY_SEP + String(entityKey)] = entity;
    }
  }
  return rows;
}

module.exports = {
  ROW_KEY_SEP,
  CONTRACTS_TABLE,
  CONTRACTS_ROW_GROUPS,
  CORPORATION_STOCK_TABLE,
  CORPORATION_STOCK_ROW_GROUPS,
  NPC_TABLE,
  ACTORS_GROUP,
  FLIGHTS_GROUP,
  ENCOUNTERS_GROUP,
  CAPSULEER_PILOTS_GROUP,
  CAPSULEER_HOLDS_GROUP,
  CAPSULEER_GROUPS_GROUP,
  CAPSULEER_OUTCOMES_GROUP,
  CAPSULEER_SAFE_RETURNS_GROUP,
  ECONOMY_JOBS_GROUP,
  ECONOMY_DEPOSITS_GROUP,
  ECONOMY_INDUSTRY_JOBS_GROUP,
  ECONOMY_INDUSTRY_PILOTS_GROUP,
  ECONOMY_INDUSTRY_BLUEPRINTS_GROUP,
  ECONOMY_REPLACEMENT_DEMANDS_GROUP,
  ECONOMY_CAMPAIGN_DEMANDS_GROUP,
  ECONOMY_SALVAGE_SITES_GROUP,
  ECONOMY_SALVAGE_JOBS_GROUP,
  ECONOMY_PROCUREMENT_ORDERS_GROUP,
  ECONOMY_REPROCESSING_RUNS_GROUP,
  ECONOMY_MINING_DEMANDS_GROUP,
  ECONOMY_T1_ACCESS_GRANTS_GROUP,
  ECONOMY_REFINE_EARMARKS_GROUP,
  ECONOMY_MINING_DEMAND_WATCH_GROUP,
  ECONOMY_NPC_RESTOCK_LINES_GROUP,
  NPC_ROW_GROUPS,
  CURSE_SLOTS_GROUP,
  PIRATE_SUPPLY_GROUP,
  PIRATE_HOME_DEPOSITS_GROUP,
  ROAMING_GROUPS_GROUP,
  MANIFEST_KEY,
  META_KEY,
  ROAMING_KEY,
  TERRITORIES_KEY,
  POPULATION_KEY,
  PIRATE_SUPPLY_ROW_KEY,
  ECONOMY_MANIFEST_KEY,
  ECONOMY_META_KEY,
  ECONOMY_META_HOT_KEY,
  ECONOMY_METRICS_KEY,
  ECONOMY_INDUSTRY_HISTORY_KEY,
  ECONOMY_EVENTS_KEY,
  ECONOMY_TELEMETRY_KEY,
  ECONOMY_CLOCKS_KEY,
  ECONOMY_MINERAL_POLICY_KEY,
  groupRowPrefix,
  splitRowKey,
  explodeToRows,
};
