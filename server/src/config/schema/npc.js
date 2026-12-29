"use strict";

module.exports = [
  {
    "key": "npcPlayerDronesTargetable",
    "defaultValue": true,
    "envVar": "EVEJS_NPC_PLAYER_DRONES_TARGETABLE",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "Allows NPC combat AI to treat player-controlled drones as valid targets when the NPC behavior profile includes the drone target class. Disable to make NPCs ignore player drones globally."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatsEnabled",
    "defaultValue": true,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RATS_ENABLED",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "Enables lazy pirate rat spawns on arrival and while players remain at asteroid belts or undefended public ore anomalies. Disable to remove these spawns entirely."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatHighSecChance",
    "defaultValue": 0.25,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_HIGHSEC_CHANCE",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Chance that an eligible high-security belt arrival creates a normal pirate rat group when the belt has no active rat group."
    ],
    "validValues": "Number from 0.0 to 1.0.",
    "minValue": 0,
    "maxValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatLowSecChance",
    "defaultValue": 0.35,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_LOWSEC_CHANCE",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Chance that an eligible low-security belt arrival creates a normal pirate rat group when the belt has no active rat group."
    ],
    "validValues": "Number from 0.0 to 1.0.",
    "minValue": 0,
    "maxValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatNullSecChance",
    "defaultValue": 0.45,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_NULLSEC_CHANCE",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Chance that an eligible null-security belt arrival creates a normal pirate rat group when the belt has no active rat group."
    ],
    "validValues": "Number from 0.0 to 1.0.",
    "minValue": 0,
    "maxValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatRollCooldownMs",
    "defaultValue": 120000,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_ROLL_COOLDOWN_MS",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Minimum time before the same empty belt or ore anomaly can roll for another rat spawn on arrival or while occupied."
    ],
    "validValues": "Non-negative duration in milliseconds.",
    "minValue": 0,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatRespawnCooldownMs",
    "defaultValue": 1200000,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_RESPAWN_COOLDOWN_MS",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Minimum time before the same belt can spawn a replacement normal pirate rat group, counted from when its previous group was last seen alive (cleared), not when it was created."
    ],
    "validValues": "Non-negative duration in milliseconds.",
    "minValue": 0,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatFirstVisitDelayMinMs",
    "defaultValue": 900000,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_FIRST_VISIT_DELAY_MIN_MS",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Shortest quiet window after the first pilot (player or Living Universe) reaches a belt, ore anomaly or defended ore/gas site before its pirates or Sleepers may appear. The wait is picked between this and the maximum. Values below 15 minutes are raised to 15 minutes; the wait cannot be shortened or disabled."
    ],
    "validValues": "Duration in milliseconds, at least 900000 (15 minutes).",
    "minValue": 900000,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatFirstVisitDelayMaxMs",
    "defaultValue": 1200000,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_FIRST_VISIT_DELAY_MAX_MS",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Longest quiet window after the first pilot reaches a belt, ore anomaly or defended ore/gas site before its pirates or Sleepers may appear. Never below the minimum, and never below 15 minutes."
    ],
    "validValues": "Duration in milliseconds, at least 900000 (15 minutes).",
    "minValue": 900000,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatMaxActiveGroupsPerBelt",
    "defaultValue": 1,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_MAX_ACTIVE_GROUPS_PER_BELT",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Maximum active lazy normal pirate rat groups allowed at a single asteroid belt."
    ],
    "validValues": "Positive integer.",
    "minValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatLandingRadiusMeters",
    "defaultValue": 250000,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_LANDING_RADIUS_METERS",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Maximum distance from an asteroid belt anchor for login/arrival checks to count the player as being at that belt."
    ],
    "validValues": "Positive distance in meters.",
    "minValue": 1000,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatSpawnDistanceMeters",
    "defaultValue": 30000,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_SPAWN_DISTANCE_METERS",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Approximate anchor-relative distance used when placing lazy normal pirate rat groups around asteroid belts."
    ],
    "validValues": "Positive distance in meters.",
    "minValue": 1000,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatSpecialsEnabled",
    "defaultValue": true,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_SPECIALS_ENABLED",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "Enables rare asteroid-belt special spawns such as hauler, faction commander, and officer-style rats."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatHaulerChance",
    "defaultValue": 0.02,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_HAULER_CHANCE",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Chance that an eligible empty-belt arrival creates a rare NPC hauler group instead of a normal pirate group."
    ],
    "validValues": "Number from 0.0 to 1.0.",
    "minValue": 0,
    "maxValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatCommanderChance",
    "defaultValue": 0.015,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_COMMANDER_CHANCE",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Chance that an eligible empty-belt arrival creates a faction commander spawn instead of a normal pirate group."
    ],
    "validValues": "Number from 0.0 to 1.0.",
    "minValue": 0,
    "maxValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatOfficerChance",
    "defaultValue": 0.0005,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_OFFICER_CHANCE",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Chance that an eligible deep nullsec pirate-home belt arrival creates an officer-style rare spawn."
    ],
    "validValues": "Number from 0.0 to 1.0.",
    "minValue": 0,
    "maxValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatOfficerMaxSecurity",
    "defaultValue": -0.7,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_OFFICER_MAX_SECURITY",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Maximum true security status eligible for non-home-region officer-style asteroid-belt spawns."
    ],
    "validValues": "Number from -1.0 to 1.0.",
    "minValue": -1,
    "maxValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatOfficerRequireHomeRegion",
    "defaultValue": true,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_OFFICER_REQUIRE_HOME_REGION",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "Restricts officer-style asteroid-belt spawns to the matching pirate faction's home region."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatCapitalEnabled",
    "defaultValue": true,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_CAPITAL_ENABLED",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "Enables rare null-security asteroid-belt capital NPC spawns such as pirate dreadnoughts."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatCapitalChance",
    "defaultValue": 0.00025,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_CAPITAL_CHANCE",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Chance that an eligible empty null-security belt arrival creates a rare pirate capital spawn instead of normal belt rats."
    ],
    "validValues": "Number from 0.0 to 1.0.",
    "minValue": 0,
    "maxValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatCapitalMaxSecurity",
    "defaultValue": 0,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_CAPITAL_MAX_SECURITY",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Maximum true security status eligible for rare asteroid-belt capital spawns. Capital spawns are still null-security only."
    ],
    "validValues": "Number from -1.0 to 1.0.",
    "minValue": -1,
    "maxValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatCapitalClasses",
    "defaultValue": "dreadnought",
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_CAPITAL_CLASSES",
    "envType": "string",
    "valueType": "string",
    "description": [
      "Comma-separated capital classes allowed in rare asteroid-belt capital spawns."
    ],
    "validValues": "\"dreadnought\" for CCP-style belt dreads, or a comma-separated list including dreadnought, titan, and supercarrier.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatCapitalMaxActiveGroupsPerSystem",
    "defaultValue": 1,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_CAPITAL_MAX_ACTIVE_GROUPS_PER_SYSTEM",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Maximum active rare asteroid-belt capital groups allowed in one solar-system scene. Use 0 for no system-wide cap."
    ],
    "validValues": "Non-negative integer.",
    "minValue": 0,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatEliteRatio",
    "defaultValue": 0.01,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_ELITE_RATIO",
    "envType": "number",
    "valueType": "number",
    "description": [
      "Chance that a normal belt-rat pick is an elite rat (Dire Guristas, Arch Angel, Elder Blood and so on) when its hull class has them. 0.01 is one in a hundred.",
      "Only frigates and cruisers have elite rats. Haulers, commanders, officers and capitals are not affected."
    ],
    "validValues": "Number from 0.0 to 1.0.",
    "minValue": 0,
    "maxValue": 1,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "asteroidBeltNpcRatEliteBountyFactor",
    "defaultValue": 4,
    "envVar": "EVEJS_ASTEROID_BELT_NPC_RAT_ELITE_BOUNTY_FACTOR",
    "envType": "number",
    "valueType": "number",
    "description": [
      "A belt rat counts as elite when its bounty is at least this many times the lowest bounty of its hull class in the same faction pool.",
      "4 puts the line at 16,000 ISK for frigates and 200,000 ISK for cruisers, between the plain and the elite rats of both classes. 0 turns the split off, so every rat of a class is equally likely."
    ],
    "validValues": "0, or a number of 1 or more.",
    "minValue": 0,
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "npcAuthoredStartupEnabled",
    "defaultValue": false,
    "envVar": "EVEJS_NPC_AUTHORED_STARTUP",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "Turns on the startup rules we have written by hand in the local NPC data files.",
      "Plain-English meaning: if this is off, those custom NPC and CONCORD auto-spawns will not appear when a solar system scene is created."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "npcDefaultConcordStartupEnabled",
    "defaultValue": false,
    "envVar": "EVEJS_NPC_DEFAULT_CONCORD_STARTUP",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "Turns on generated default CONCORD gate coverage for high-security systems (`0.5+`).",
      "This is separate from npcAuthoredStartupEnabled, so generated default CONCORD can still appear even if authored startup is off."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "npcDefaultConcordGateAutoAggroNpcsEnabled",
    "defaultValue": false,
    "envVar": "EVEJS_NPC_DEFAULT_CONCORD_GATE_AUTO_AGGRO_NPCS",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "When generated default CONCORD gate coverage is enabled, lets those gate checkpoint ships auto-aggro nearby NPC ships.",
      "This only affects generated default gate CONCORD; station screens stay passive and Crimewatch CONCORD response is unchanged."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "npcDefaultConcordStationScreensEnabled",
    "defaultValue": true,
    "envVar": "EVEJS_NPC_DEFAULT_CONCORD_STATION_SCREENS",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "When generated default CONCORD coverage is on, also place passive CONCORD patrol groups near stations in `1.0` and `0.9` systems.",
      "Think of these as visible station security screens, not the separate Crimewatch punishment fleet that warps in after a criminal act."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "crimewatchConcordResponseEnabled",
    "defaultValue": true,
    "envVar": "EVEJS_CRIMEWATCH_CONCORD_RESPONSE",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "Enables automatic Crimewatch-driven CONCORD response to criminal actions in high-security space."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "crimewatchConcordPodKillEnabled",
    "defaultValue": false,
    "envVar": "EVEJS_CRIMEWATCH_CONCORD_POD_KILL",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "When automatic Crimewatch CONCORD response is enabled, lets that transient punishment wing continue onto a criminal capsule after the ship dies.",
      "This does not affect passive startup/default CONCORD presence."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  },
  {
    "key": "crimewatchLivingPilotCriminalEnabled",
    "defaultValue": true,
    "envVar": "EVEJS_CRIMEWATCH_LIVING_PILOT_CRIMINAL",
    "envType": "boolean",
    "valueType": "boolean",
    "description": [
      "On by default. In high-security space, makes Crimewatch treat Living Universe pilots like players: a real player who activates an offensive module on an LU hull that is not a legal target becomes criminal (CONCORD responds), and an LU hull that activates an offensive module on an innocent player becomes a criminal that CONCORD attacks.",
      "Rats and other NPCs are never affected. Requires crimewatchConcordResponseEnabled for the CONCORD response."
    ],
    "validValues": "true or false.",
    "allowBlank": false,
    "integer": false
  }
];
