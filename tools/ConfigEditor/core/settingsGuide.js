"use strict";

// Plain-English names and explanations for every server setting, shown by the
// Config Editor in place of the schema's developer notes (which stay available
// under "Technical details"). `advanced: true` hides a setting until the user
// asks for advanced settings: internals most server owners never need.
//
// Keep each `text` to what the setting does for players and server owners, in
// one or two sentences. Units (ms, seconds, metres, chances) are explained by
// the editor itself, so the text doesn't need to repeat them.

module.exports = {
  // ---- Server / Development ----
  devAutoCreateAccounts: {
    label: "Create accounts on first login",
    text: "When someone logs in with a username that doesn't exist yet, the server creates that account for them. Turn off if you want to make every account yourself first.",
  },
  devSkipPasswordValidation: {
    label: "Accept any password",
    text: "Lets players into an existing account with any password. Fine for a private server; turn off if your server is reachable by people you don't trust.",
  },
  devBootstrapPublishedSkills: {
    label: "New characters know every skill",
    text: "New characters start with every skill in the game at level V instead of the normal starter skills. Useful for testing.",
  },
  qaStarterSystemPicker: {
    label: "Let QA accounts pick a starting system",
    text: "Accounts with the QA role get a dialog to choose where a new character starts. Everyone else starts in the normal starter system either way.",
    advanced: true,
  },
  serverHealthWindowEnabled: {
    label: "Server health window for staff",
    text: "Staff accounts get an in-game Server Health window (type /health to open it). Players never see it. Turn off to have /health answer in chat instead.",
  },

  // ---- Server / Cluster ----
  clusterDowntimeStarts: {
    label: "Daily downtime time (UTC)",
    text: "The time of day, in UTC, that the server treats as daily downtime for its daily resets.",
    advanced: true,
  },
  defaultCountryCode: {
    label: "Default country",
    text: "The country given to accounts that don't have one. Some features, such as HyperNet, check it. Two letters, for example GB or US.",
    advanced: true,
  },

  // ---- Server / Logging ----
  logLevel: {
    label: "Log detail",
    text: "How much the server writes to its log. 0 = warnings and errors only, 1 = normal, 2 = everything (for troubleshooting; makes big logs).",
  },
  logRetentionHours: {
    label: "Keep logs for",
    text: "How long old log files are kept before being deleted. 168 hours is one week. 0 keeps them forever.",
  },
  logArchiveMaxMegabytes: {
    label: "Largest log file to keep",
    text: "Old log files bigger than this are deleted to save space. 0 means no size limit.",
  },
  logPacketPayloadDetails: {
    label: "Log network packet contents",
    text: "With log detail at 2, also writes the contents of network traffic. Only for debugging; produces very large logs.",
    advanced: true,
  },
  spaceBubbleDebugEnabled: {
    label: "Log space-bubble tracing",
    text: "With log detail at 2, writes a very detailed trace of who can see whom in space. Only for debugging visibility problems.",
    advanced: true,
  },
  spaceMissileDebugEnabled: {
    label: "Log missile tracing",
    text: "With log detail at 2, writes a very detailed trace of missiles in flight. Only for debugging missile problems.",
    advanced: true,
  },

  // ---- Server / Network ----
  gameServerBindHost: {
    label: "Game server listens on",
    text: "The network address the game server accepts connections on. Leave as 127.0.0.1 (this PC only) unless you know you need something else; Docker installs set this for you.",
    advanced: true,
  },
  serverPort: {
    label: "Game server port",
    text: "The port the game client connects to. Only change it if something else on your PC already uses it, and update the client launcher to match.",
  },
  socketKeepAliveEnabled: {
    label: "Detect dropped connections",
    text: "Spots players whose connection died without logging out, so they don't linger in Local or get stuck as 'already online'. Leave on.",
    advanced: true,
  },
  socketKeepAliveInitialDelayMs: {
    label: "Dropped-connection check delay",
    text: "How long a connection can be silent before the server starts checking whether it's still alive.",
    advanced: true,
  },
  socketNoDelayEnabled: {
    label: "Send packets immediately",
    text: "Sends small network messages straight away instead of batching them, which lowers lag. Leave on.",
    advanced: true,
  },
  socketIdleTimeoutMs: {
    label: "Disconnect idle connections after",
    text: "Closes a connection that has sent nothing for this long. 0 (recommended) never does, because a docked player can be idle for a long time.",
    advanced: true,
  },
  loginTakeoverEnabled: {
    label: "New login replaces an old session",
    text: "If a character is still marked online (for example after a crash), logging in again kicks the old session instead of refusing with 'already online'. Leave on.",
  },
  customsInspectionEnabled: {
    label: "Customs inspections at gates",
    text: "Customs officers can stop and scan ships arriving through certain stargates.",
  },
  customsInspectionScanDelayMs: {
    label: "Customs scan delay",
    text: "How long after arriving through a gate the customs officer's scan happens.",
    advanced: true,
  },
  customsInspectionPromptTimeoutSeconds: {
    label: "Time to answer customs",
    text: "How long a pilot has to respond to a customs officer before the deadline passes.",
    advanced: true,
  },

  // ---- Server / Presence ----
  presenceReconcileIntervalMs: {
    label: "Refresh who's-online lists every",
    text: "How often the server re-sends Local chat and station guest lists, which fixes anyone who went missing from them. 0 turns this safety net off.",
    advanced: true,
  },
  presenceReconcileChatEnabled: {
    label: "Refresh Local chat member lists",
    text: "Part of the refresh above: re-sends the full Local chat member list to each player.",
    advanced: true,
  },
  presenceReconcileXmppEnabled: {
    label: "Refresh chat channel memberships",
    text: "Part of the refresh above: fixes players missing from corp, fleet, alliance and other chat channels. Turn off to save traffic on very busy servers.",
    advanced: true,
  },

  // ---- Server / Images ----
  imageServerUrl: {
    label: "Image server address",
    text: "Where the game client fetches portraits, logos and icons. Must end with a slash. Only change it if you moved the image server.",
    advanced: true,
  },
  imageServerBindHost: {
    label: "Image server listens on",
    text: "The network address the image server accepts connections on. Leave as 127.0.0.1 unless you know you need something else.",
    advanced: true,
  },

  // ---- Server / Gateway ----
  microservicesBindHost: {
    label: "Gateway listens on",
    text: "The network address of EvEJS's web gateway (used by the client's newer web features). Leave as 127.0.0.1 unless you know you need something else.",
    advanced: true,
  },
  microservicesPublicUrl: {
    label: "Gateway address",
    text: "The gateway address the game client is told to use. Must end with a slash.",
    advanced: true,
  },
  microservicesPort: {
    label: "Gateway port",
    text: "The port the gateway listens on. Keep it matching the gateway address above.",
    advanced: true,
  },

  // ---- Server / Redshift ----
  redshiftMonitorHost: {
    label: "Time-dilation monitor listens on",
    text: "Network address of the monitor that reports time dilation (TiDi). Leave as 127.0.0.1.",
    advanced: true,
  },
  redshiftMonitorPort: {
    label: "Time-dilation monitor port",
    text: "Port of the time-dilation monitor.",
    advanced: true,
  },

  // ---- Server / Proxy ----
  proxyBlockedHosts: {
    label: "Blocked client tracking sites",
    text: "Websites the game client tries to contact (tracking and crash reporting) that are quietly blocked. Everything else unknown is blocked too; this list can't unblock anything.",
    advanced: true,
  },

  // ---- Server / XMPP ----
  xmppServerBindHost: {
    label: "Chat server listens on",
    text: "The network address the chat server accepts connections on. Leave as 127.0.0.1 unless you know you need something else.",
    advanced: true,
  },
  xmppConnectHost: {
    label: "Chat server address",
    text: "The address the game client is told to connect to for chat.",
    advanced: true,
  },
  xmppDomain: {
    label: "Chat domain",
    text: "The domain name used in chat identities. Leave as localhost unless you run chat under your own domain.",
    advanced: true,
  },
  xmppConferenceDomain: {
    label: "Chat channel domain",
    text: "The domain used for chat channels. Leave blank to use 'conference.' followed by the chat domain.",
    advanced: true,
  },

  // ---- Gameplay / Events ----
  eventSchedules: {
    label: "Event schedules",
    text: "Start and end dates (UTC) for the special events the server supports. Each event can be switched on or off here. Changing dates never resets anyone's progress.",
  },
  campaignTrailEnabled: {
    label: "Gallente election event",
    text: "Turns on the Gallente election event: its 28 days of login rewards, the Campaign Trail season, race beacons and the memorial site.",
  },

  // ---- Gameplay / Characters ----
  characterDeletionDelayMinutes: {
    label: "Character deletion wait",
    text: "How long a character waits in the deletion queue before it can be deleted for good. The real game uses 600 minutes; the default 5 makes testing quick.",
  },
  newCharacterExperienceMode: {
    label: "New character intro",
    text: "What new characters see first: no intro, the tutorial, or the cinematic opening.",
  },

  // ---- Gameplay / Skills ----
  skillTrainingSpeed: {
    label: "Skill training speed",
    text: "Multiplies how fast skills train. 1 = normal, 2 = twice as fast, 10 = ten times. The in-game training times update to match. A side effect: character attributes show multiplied on the character sheet.",
  },
  skillPurchaseEnabled: {
    label: "Buy skills directly",
    text: "Lets players buy skill books straight from the skill window ('Buy Skill' and 'Buy and Train'), like the real game.",
  },
  expertSystemsEnabled: {
    label: "Expert Systems",
    text: "Lets players activate Expert Systems (temporary skill packages). Leave on unless you're testing the game without them.",
  },

  // ---- Gameplay / SKINR ----
  skinrDesignIterationMultiplier: {
    label: "Extra SKIN design slots",
    text: "Multiplies the bonus design slots from the Design Iteration skill. 1 = normal (125 slots with both skills at V), 2 = 220, 5 = 505, 0 = no bonus. Players need to relog to see the new limit.",
  },

  // ---- Gameplay / Academy ships ----
  academyShipsEnabled: {
    label: "Academy ships",
    text: "Lets new players borrow AIR Academy ships, and shows the Academy Ships button and tour in the client. Players need to restart their client to see a change.",
  },

  // ---- Gameplay / Structures ----
  upwellTimerScale: {
    label: "Structure timer speed",
    text: "Multiplies structure anchoring, repair and reinforcement timers. 1 = normal; 0.1 makes them ten times shorter, handy for testing.",
  },
  posConsumeFuelWhileServerOffline: {
    label: "Starbases burn fuel while the server is off",
    text: "Off: starbases get a fresh fuel period whenever the server starts. On: they're charged for all the time the server was down, and go offline if they can't pay.",
  },

  // ---- Gameplay / Missions ----
  missionRewardMultiplier: {
    label: "Mission rewards",
    text: "Multiplies the ISK and loyalty points paid for agent missions. 1 = normal, 2 = double, 0.5 = half, 0 = nothing. Item rewards aren't affected. Missions already offered keep their old reward.",
  },
  missionStandingGainMultiplier: {
    label: "Mission standing gains",
    text: "Multiplies the standings players gain from agent missions. 1 = normal, 2 = double, 0 = none. Standing losses are never changed.",
  },
  sovereigntyIndexGainMultiplier: {
    label: "Sovereignty index gains",
    text: "How fast ratting and mining raise the military and industrial indices in claimed nullsec systems. 1 = normal, 2 = double, 0 = activity never raises them. Raise it on a small server to reach high levels with less activity.",
  },
  sovereigntyIndexDecayMultiplier: {
    label: "Sovereignty index daily loss",
    text: "How much the military and industrial indices drop each day at 11:00 UTC. 1 = normal (about one level every four days), 0.5 = half, 0 = they never drop.",
  },
  factionStandingLossOnKillEnabled: {
    label: "Killing faction ships lowers standing",
    text: "Destroying a faction's NPC ships lowers the player's standing with that faction, like the real game.",
  },
  missionDeclinePenaltyEnabled: {
    label: "Penalty for declining missions",
    text: "Declining a second mission from the same agent within 4 hours lowers the player's standing with that agent, like the real game. The first decline is free.",
  },

  // ---- Gameplay / Subscription ----
  omegaLicenseEnabled: {
    label: "Everyone is Omega",
    text: "Gives every account Omega (full subscription) status. Turn off to make accounts Alpha unless they've been given Omega another way.",
  },

  // ---- Gameplay / Rewards ----
  dailyLoginRewardsEnabled: {
    label: "Daily login rewards",
    text: "Turns on the 15-day daily login reward track.",
  },
  dailyLoginRewards: {
    label: "Daily login reward items",
    text: "The items given each day of the login track, as a list of item type IDs and quantities. A shorter list repeats until all 15 days are filled.",
  },
  loginCampaigns: {
    label: "Extra login campaigns",
    text: "Additional login reward campaigns (rookie, seasonal and so on). Leave empty unless you're adding one; doc/LOGIN_CAMPAIGNS.md explains the format.",
    advanced: true,
  },

  // ---- Gameplay / Planets ----
  planetResourceAbundanceMultiplier: {
    label: "Planet resource richness",
    text: "Multiplies how rich planets are for Planetary Interaction extraction. 1 = normal, 2 = twice the resources. Extractors already running keep their old rate until restarted.",
  },
  planetSchematicOutputMultiplier: {
    label: "Planet factory output",
    text: "Multiplies how much Planetary Interaction factories produce. It compounds up the chain (1.5 gives up to 8x more of the top tier), so small values go a long way: try 1.1 to 1.2. The client still displays normal numbers, but storage gets the extra.",
  },

  // ---- World / Abyssal ----
  voidReplayEnabled: {
    label: "Ruined relic pocket",
    text: "Lets players enter the historical 'Ruined Electrical' relic pocket.",
  },

  // ---- World / Cosmic sites ----
  incursionOrganicHighSecEnabled: {
    label: "Incursions in high-sec",
    text: "Sansha incursions start on their own in high-security space. Needs the Incursion content packs installed. Turning it off lets running incursions finish.",
  },
  incursionOrganicLowSecEnabled: {
    label: "Incursions in low-sec",
    text: "Sansha incursions start on their own in low-security space. Needs the Incursion content packs installed.",
  },
  incursionOrganicNullSecEnabled: {
    label: "Incursions in null-sec",
    text: "Sansha incursions start on their own in null-security space. Needs the Incursion content packs installed.",
  },
  universeSiteCountDefault: {
    label: "Cosmic sites per system",
    text: "How many of each kind of cosmic site (combat, data, relic, gas and so on) every eligible system gets. 0 removes the kinds that aren't set individually below.",
  },
  universeSiteCountsByFamily: {
    label: "Cosmic sites per system, by kind",
    text: "Overrides the number above for specific kinds of site, for example {\"relic\": 2, \"gas\": 0}. Kinds not listed use the number above.",
  },
  homefrontPopulationPreset: {
    label: "Homefront sites",
    text: "How many Homefront operation sites exist across empire space: EvEJS (8 of each type), the real game's amount (77), or your own number (set below).",
  },
  homefrontCustomSitesPerType: {
    label: "Homefront sites (custom amount)",
    text: "Used when Homefront sites is set to custom: how many sites of each operation type exist. 0 stops new ones appearing.",
  },

  // ---- World / Wormholes ----
  wormholesEnabled: {
    label: "Wormholes",
    text: "Turns wormholes on: jumping through them and the automatic connections that appear in wormhole space. Leave on.",
  },
  wormholeLifetimeScale: {
    label: "Wormhole lifetime",
    text: "Multiplies how long wormholes stay open. 1 = normal, 0.5 = half as long, 2 = twice as long.",
  },
  wormholeStaticRespawnDelaySeconds: {
    label: "Static wormhole respawn",
    text: "How long after a static wormhole collapses before a new one appears in its place.",
  },
  wormholeWanderingCountScale: {
    label: "Wandering wormhole amount",
    text: "Multiplies how many wandering (random) wormholes exist. 1 = normal, 2 = double, 0 = none.",
  },
  wormholeWanderingRespawnDelaySeconds: {
    label: "Wandering wormhole respawn",
    text: "How long after a wandering wormhole collapses before a replacement can appear.",
  },
  wormholeMaintenanceIntervalMs: {
    label: "Wormhole upkeep interval",
    text: "How often the server checks wormholes for expiry and respawns. Lower is more precise but uses more CPU.",
    advanced: true,
  },
  wormholeMaintenanceMaxItemsPerSlice: {
    label: "Wormhole upkeep batch size",
    text: "How many wormholes are processed at a time before the server gets back to running space.",
    advanced: true,
  },
  wormholeMaintenanceMaxSliceMs: {
    label: "Wormhole upkeep time limit",
    text: "The longest each batch of wormhole upkeep may run before pausing, so it never causes lag.",
    advanced: true,
  },

  // ---- World / Simulation ----
  spaceDebrisLifetimeMs: {
    label: "Wrecks stay for",
    text: "How long ship wrecks and debris stay in space before disappearing. The default is 2 hours.",
  },
  randomSeed: {
    label: "Random seed",
    text: "Leave blank for normal play. Any text makes the server's random rolls repeat the same way every run, which is only useful for testing.",
    advanced: true,
  },
  tidiAutoscaler: {
    label: "Automatic time dilation",
    text: "Slows a busy solar system down (time dilation) when the server falls behind, instead of letting it lag. Leave on.",
  },
  systemLoadingMode: {
    label: "Solar systems loaded at startup",
    text: "Which systems the server prepares when it starts. Lazy (recommended) loads them as players arrive; loading all of them makes startup much slower.",
  },
  alwaysOnSolarSystemIDs: {
    label: "Always-loaded systems",
    text: "Solar system IDs that stay loaded even when empty, for example [30000142] for Jita. Others are unloaded when nobody's there.",
  },

  // ---- World / Scenery ----
  defaultStargateBillboardsEnabled: {
    label: "Billboards at stargates",
    text: "Places advertising billboards next to stargates in empire space, like the real game.",
  },
  defaultEmpireSentryGunsEnabled: {
    label: "Sentry guns at gates and stations",
    text: "Places sentry guns at empire stargates and stations. They're visual; punishment for crimes is handled by CONCORD.",
  },
  deadspaceWarpRestrictionEnabled: {
    label: "No warping inside deadspace sites",
    text: "Inside mission and dungeon sites, players must use acceleration gates instead of warping between rooms, like the real game.",
  },

  // ---- Mining / General ----
  miningEnabled: {
    label: "Mining",
    text: "Turns mining on: asteroids can be mined, deplete, and show up in survey scans.",
  },
  miningSurveyScanDistanceMeters: {
    label: "Survey scanner range",
    text: "How far the survey scanner can see asteroids.",
    advanced: true,
  },
  miningBeltQuantityScale: {
    label: "Ore per asteroid",
    text: "Scales how much ore each generated asteroid holds based on its size. Higher means asteroids last longer.",
    advanced: true,
  },
  miningBeltMinimumAsteroidVolumeM3: {
    label: "Smallest asteroid",
    text: "The least ore a generated asteroid can contain.",
    advanced: true,
  },
  miningBeltMaximumAsteroidVolumeM3: {
    label: "Largest asteroid",
    text: "The most ore a generated asteroid can contain.",
    advanced: true,
  },

  // ---- Mining / Sites ----
  miningGeneratedIceSitesEnabled: {
    label: "Ice fields",
    text: "Adds ice fields to space so players can harvest ice.",
  },
  miningGeneratedIceSiteLifetimeMinutes: {
    label: "Ice field lifetime",
    text: "How long an ice field lasts before it's replaced by a fresh one. 1440 minutes is one day.",
  },
  miningGeneratedSiteRadiusMeters: {
    label: "Ice and gas field size",
    text: "How spread out the rocks or clouds in an ice or gas field are.",
    advanced: true,
  },
  miningIceChunksPerSite: {
    label: "Ice chunks per field",
    text: "How many minable ice chunks each ice field has.",
  },
  miningGasCloudsPerSite: {
    label: "Gas clouds per site",
    text: "How many harvestable gas clouds each gas site has.",
  },
  miningDepletedAsteroidRadiusRatio: {
    label: "Shrinking asteroid size",
    text: "As an asteroid is mined it shrinks; this is the smallest it gets (as a fraction of its full size) before disappearing.",
    advanced: true,
  },

  // ---- Mining / Industry ----
  miningStructureReprocessingEfficiency: {
    label: "Structure reprocessing yield",
    text: "How much of the minerals players get back when reprocessing in a player structure. 0.5 = 50%.",
  },
  miningStructureGasDecompressionEfficiency: {
    label: "Structure gas decompression yield",
    text: "How much gas players get back when decompressing in a player structure. 0.79 = 79%.",
  },
  industrySystemCostIndex: {
    label: "Industry job cost",
    text: "The system cost index for manufacturing, research and other industry jobs: a bigger number makes jobs cost more to start. The real game is usually between 0.01 and 0.10. 0 removes this part of the cost.",
  },
  industryJobSpeedMultiplier: {
    label: "Industry job speed",
    text: "Multiplies how fast manufacturing, research, invention and reaction jobs finish. 1 = normal, 2 = twice as fast. Jobs already running keep their finish time.",
  },

  // ---- Mining / Ledgers ----
  miningCharacterLedgerDelayMs: {
    label: "Personal mining ledger delay",
    text: "How long before mined ore shows in a player's own mining ledger. The real game delays it by about 10 minutes.",
    advanced: true,
  },
  miningObserverLedgerDelayMs: {
    label: "Corporation mining ledger delay",
    text: "How long before mining shows in a structure's corporation mining ledger. The real game delays it by about an hour.",
    advanced: true,
  },

  // ---- Mining / Belts ----
  asteroidFieldsEnabled: {
    label: "Asteroid belts",
    text: "Fills asteroid belts with minable rocks.",
  },
  asteroidBeltStartupReset: {
    label: "Refill all belts on next start",
    text: "When the server next starts, every asteroid belt is refilled to full. Turn this back off afterwards, or belts refill on every restart.",
  },

  // ---- Mining / NPC fleets ----
  miningNpcFleetProfileOrPool: {
    label: "NPC miner fleet type (override)",
    text: "Which NPC fleet the /npcminer command spawns. Leave blank to pick automatically by system security.",
    advanced: true,
  },
  miningNpcFleetHighSecProfileOrPool: {
    label: "NPC miner fleet: high-sec",
    text: "Which NPC mining fleet appears in high-security systems.",
    advanced: true,
  },
  miningNpcFleetLowSecProfileOrPool: {
    label: "NPC miner fleet: low-sec",
    text: "Which NPC mining fleet appears in low-security systems.",
    advanced: true,
  },
  miningNpcFleetNullSecProfileOrPool: {
    label: "NPC miner fleet: null-sec",
    text: "Which NPC mining fleet appears in null-security and wormhole systems.",
    advanced: true,
  },
  miningNpcFleetDefaultCount: {
    label: "NPC miners per /npcminer",
    text: "How many miners the /npcminer command spawns when no number is given.",
    advanced: true,
  },
  miningNpcHaulerProfileOrPool: {
    label: "NPC hauler type (override)",
    text: "Which NPC hauler accompanies mining fleets. Leave blank to pick automatically by system security.",
    advanced: true,
  },
  miningNpcHaulerHighSecProfileOrPool: {
    label: "NPC hauler: high-sec",
    text: "Which NPC hauler accompanies mining fleets in high-security systems.",
    advanced: true,
  },
  miningNpcHaulerLowSecProfileOrPool: {
    label: "NPC hauler: low-sec",
    text: "Which NPC hauler accompanies mining fleets in low-security systems.",
    advanced: true,
  },
  miningNpcHaulerNullSecProfileOrPool: {
    label: "NPC hauler: null-sec",
    text: "Which NPC hauler accompanies mining fleets in null-security and wormhole systems.",
    advanced: true,
  },
  miningNpcHaulerDefaultCount: {
    label: "NPC haulers per mining fleet",
    text: "How many haulers go with each NPC mining fleet.",
    advanced: true,
  },
  miningNpcFleetLandingRadiusMeters: {
    label: "NPC miner arrival spread",
    text: "How close to their target NPC miners land when they warp in.",
    advanced: true,
  },
  miningNpcResponseProfileOrPool: {
    label: "NPC defence fleet type",
    text: "Which NPC fleet the /npcmineraggro command calls in to defend miners.",
    advanced: true,
  },
  miningNpcResponseDefaultCount: {
    label: "NPC defenders per /npcmineraggro",
    text: "How many defending ships /npcmineraggro calls in when no number is given.",
    advanced: true,
  },
  miningNpcStandingsEnabled: {
    label: "NPC miners react to standings",
    text: "When attacked, NPC mining fleets respond differently to friends, neutrals and enemies, based on the attacker's standing.",
  },
  miningNpcHostileStandingThreshold: {
    label: "Standing counted as hostile",
    text: "Attackers with a standing at or below this are treated as enemies by NPC mining fleets.",
    advanced: true,
  },
  miningNpcFriendlyStandingThreshold: {
    label: "Standing counted as friendly",
    text: "Attackers with a standing at or above this are treated as friends by NPC mining fleets.",
    advanced: true,
  },
  miningNpcFriendlyResponseProfileOrPool: {
    label: "Defence against friendly attackers",
    text: "Which NPC fleet defends miners attacked by a friendly player. Blank means no armed response.",
    advanced: true,
  },
  miningNpcFriendlyResponseCount: {
    label: "Defenders against friendly attackers",
    text: "How many defending ships respond to a friendly attacker.",
    advanced: true,
  },
  miningNpcNeutralResponseProfileOrPool: {
    label: "Defence against neutral attackers",
    text: "Which NPC fleet defends miners attacked by a neutral player.",
    advanced: true,
  },
  miningNpcNeutralResponseCount: {
    label: "Defenders against neutral attackers",
    text: "How many defending ships respond to a neutral attacker.",
    advanced: true,
  },
  miningNpcHostileResponseProfileOrPool: {
    label: "Defence against hostile attackers",
    text: "Which NPC fleet defends miners attacked by a hostile player.",
    advanced: true,
  },
  miningNpcHostileResponseCount: {
    label: "Defenders against hostile attackers",
    text: "How many defending ships respond to a hostile attacker.",
    advanced: true,
  },
  miningNpcResponseCooldownMs: {
    label: "Time between defence waves",
    text: "The least time between NPC defence waves, so one fight doesn't summon endless reinforcements.",
    advanced: true,
  },
  miningNpcAggressionMemoryMs: {
    label: "NPC miners remember attacks for",
    text: "How long NPC mining fleets remember being attacked.",
    advanced: true,
  },
  miningNpcResponseRetreatDelayMs: {
    label: "Defenders leave after",
    text: "How long NPC defenders stay after the last attack before leaving.",
    advanced: true,
  },
  miningNpcWarpIngressDurationMs: {
    label: "NPC miner warp-in time",
    text: "How long NPC mining fleets take to warp in or out.",
    advanced: true,
  },
  miningNpcFleetAutoMineEnabled: {
    label: "NPC miners mine on their own",
    text: "NPC mining fleets lock asteroids, fly to them and mine them by themselves.",
  },
  miningNpcHaulThresholdRatio: {
    label: "NPC hauler pickup when cargo is",
    text: "How full NPC miners' cargo holds get before their hauler comes to collect. 0.85 = 85% full.",
    advanced: true,
  },
  miningNpcHaulerInitialDelayMs: {
    label: "First NPC hauler visit after",
    text: "How long after a mining fleet appears before its hauler first comes by. The real game is about 90 minutes.",
    advanced: true,
  },
  miningNpcHaulerRepeatDelayMs: {
    label: "NPC hauler visits every",
    text: "How long between hauler visits to the same mining fleet. The real game is about 30 minutes.",
    advanced: true,
  },
  miningNpcFleetAutoResumeDelayMs: {
    label: "NPC miners resume after",
    text: "After /npcmineraggro or /npcminerpanic, how long before NPC miners go back to work by themselves. 0 means they wait for /npcminerresume.",
    advanced: true,
  },
  miningNpcStartupSystemIDs: {
    label: "Systems with NPC miners at startup",
    text: "Solar system IDs (comma-separated) that get NPC mining fleets when the server starts. Blank means every loaded system.",
    advanced: true,
  },
  miningNpcStartupFleetCount: {
    label: "NPC mining fleets at startup",
    text: "How many NPC mining fleets each of those systems gets when the server starts. 0 means none.",
  },
  miningNpcStartupFleetMinerCount: {
    label: "Miners per startup fleet",
    text: "How many mining ships are in each NPC mining fleet created at startup.",
    advanced: true,
  },
  miningNpcStartupFleetHaulerCount: {
    label: "Haulers per startup fleet",
    text: "How many haulers go with each NPC mining fleet created at startup.",
    advanced: true,
  },
  miningNpcStartupFleetProfileOrPool: {
    label: "Startup NPC mining fleet type",
    text: "Which NPC fleet is used for mining fleets created at startup.",
    advanced: true,
  },
  miningNpcStartupHaulerProfileOrPool: {
    label: "Startup NPC hauler type",
    text: "Which NPC hauler goes with mining fleets created at startup. Leave blank for the default.",
    advanced: true,
  },

  // ---- NPC ----
  npcPlayerDronesTargetable: {
    label: "NPCs shoot player drones",
    text: "NPCs can target and shoot players' drones, like the real game. Turn off to make NPCs ignore drones.",
  },
  asteroidBeltNpcRatsEnabled: {
    label: "Pirates in asteroid belts",
    text: "Pirate NPCs (rats) appear when players visit asteroid belts and ore sites.",
  },
  asteroidBeltNpcRatHighSecChance: {
    label: "Pirate chance: high-sec belts",
    text: "The chance that pirates appear when a player arrives at an empty high-security belt.",
  },
  asteroidBeltNpcRatLowSecChance: {
    label: "Pirate chance: low-sec belts",
    text: "The chance that pirates appear when a player arrives at an empty low-security belt.",
  },
  asteroidBeltNpcRatNullSecChance: {
    label: "Pirate chance: null-sec belts",
    text: "The chance that pirates appear when a player arrives at an empty null-security belt.",
  },
  asteroidBeltNpcRatRollCooldownMs: {
    label: "Time between pirate rolls",
    text: "How long before the same belt can roll for pirates again.",
    advanced: true,
  },
  asteroidBeltNpcRatRespawnCooldownMs: {
    label: "Pirate respawn time",
    text: "How long before a belt can get a new group of pirates after its last one appeared.",
  },
  asteroidBeltNpcRatMaxActiveGroupsPerBelt: {
    label: "Pirate groups per belt",
    text: "The most pirate groups that can be at one belt at the same time.",
  },
  asteroidBeltNpcRatLandingRadiusMeters: {
    label: "Counts as 'at the belt' within",
    text: "How close a player must be to a belt for pirates to consider spawning.",
    advanced: true,
  },
  asteroidBeltNpcRatSpawnDistanceMeters: {
    label: "Pirate spawn distance",
    text: "Roughly how far from the belt's centre pirates appear.",
    advanced: true,
  },
  asteroidBeltNpcRatSpecialsEnabled: {
    label: "Rare belt spawns",
    text: "Allows rare pirate spawns in belts: haulers, faction commanders and officers.",
  },
  asteroidBeltNpcRatHaulerChance: {
    label: "Pirate hauler chance",
    text: "The chance that a pirate hauler appears instead of normal pirates.",
  },
  asteroidBeltNpcRatCommanderChance: {
    label: "Faction commander chance",
    text: "The chance that a faction commander appears instead of normal pirates.",
  },
  asteroidBeltNpcRatOfficerChance: {
    label: "Officer spawn chance",
    text: "The chance that a pirate officer appears in deep null-sec pirate home belts.",
  },
  asteroidBeltNpcRatOfficerMaxSecurity: {
    label: "Officer spawns: highest security",
    text: "Officers can only appear in systems at or below this security level.",
    advanced: true,
  },
  asteroidBeltNpcRatOfficerRequireHomeRegion: {
    label: "Officers only in their home region",
    text: "Pirate officers only appear in their own faction's home region, like the real game.",
    advanced: true,
  },
  asteroidBeltNpcRatCapitalEnabled: {
    label: "Pirate capital ships in belts",
    text: "Allows very rare pirate capital ships, such as dreadnoughts, in null-sec belts.",
  },
  asteroidBeltNpcRatCapitalChance: {
    label: "Pirate capital chance",
    text: "The chance that a pirate capital ship appears instead of normal pirates in a null-sec belt.",
  },
  asteroidBeltNpcRatCapitalMaxSecurity: {
    label: "Pirate capitals: highest security",
    text: "Pirate capitals can only appear in systems at or below this security level (and only in null-sec).",
    advanced: true,
  },
  asteroidBeltNpcRatCapitalClasses: {
    label: "Pirate capital types",
    text: "Which capital ships can appear: 'dreadnought' (like the real game), or a comma-separated list that can also include titan and supercarrier.",
    advanced: true,
  },
  asteroidBeltNpcRatCapitalMaxActiveGroupsPerSystem: {
    label: "Pirate capitals per system",
    text: "The most pirate capital groups in one system at a time. 0 means no limit.",
    advanced: true,
  },
  asteroidBeltNpcRatEliteRatio: {
    label: "Elite rat chance",
    text: "How often a belt frigate or cruiser rat is an elite one, such as a Dire Guristas. 0.01 is one in a hundred.",
    advanced: true,
  },
  asteroidBeltNpcRatEliteBountyFactor: {
    label: "Elite rat bounty line",
    text: "A belt rat counts as elite when its bounty is this many times the lowest one of its ship class. 0 makes every rat of a class equally likely.",
    advanced: true,
  },
  npcAuthoredStartupEnabled: {
    label: "Custom NPC spawns",
    text: "Turns on the NPC and CONCORD spawns defined in EvEJS's own NPC data files. Off means those custom spawns don't appear.",
  },
  npcDefaultConcordStartupEnabled: {
    label: "CONCORD at high-sec gates",
    text: "Places CONCORD ships at stargates in high-security systems (0.5 and above).",
  },
  npcDefaultConcordGateAutoAggroNpcsEnabled: {
    label: "Gate CONCORD attacks NPCs",
    text: "CONCORD ships at gates attack NPC ships that come near. Doesn't change how CONCORD treats players.",
    advanced: true,
  },
  npcDefaultConcordStationScreensEnabled: {
    label: "CONCORD patrols at stations",
    text: "With CONCORD at gates on, also places CONCORD patrols near stations in 1.0 and 0.9 systems. These are for show; they don't punish crimes.",
  },
  crimewatchConcordResponseEnabled: {
    label: "CONCORD punishes crimes",
    text: "CONCORD arrives and destroys players who commit crimes in high-security space, like the real game.",
  },
  crimewatchConcordPodKillEnabled: {
    label: "CONCORD also kills the pod",
    text: "After destroying a criminal's ship, CONCORD also destroys their escape pod.",
  },

  // ---- Living Universe / Gas sites ----
  livingUniverseEvejsGasSystemsPercent: {
    label: "EveJS gas sites in known space (% of systems)",
    text: "Gas sites you find with probes. 25 = 1 system in 4, always the same ones; 100 = every system. No restart needed. Higher: a newly chosen system gets its site when a ship next enters it. Lower: a site that is open now stays until it is empty or its time is up (at most a day); then none follows there. LU's own gas sites come on top and do not change.",
  },
  livingUniverseEvejsWormholeGasSystemsPercent: {
    label: "EveJS gas sites in wormholes (% of systems)",
    text: "The same for wormhole space, by its own number. No restart needed. Higher: a newly chosen system gets its site when a ship next enters it. Lower: a site that is open now stays until it is empty or its time is up (at most a day); then none follows there.",
  },

  // ---- Economy / HyperNet ----
  hyperNetKillSwitch: {
    label: "Disable HyperNet",
    text: "Turns HyperNet (the in-game raffle system) off for every player.",
  },
  hyperNetPlexPriceOverride: {
    label: "HyperNet PLEX price",
    text: "The fixed ISK price of one PLEX used for HyperNet ticket costs.",
    advanced: true,
  },
  hyperNetSeedEnabled: {
    label: "Demo HyperNet raffles",
    text: "Fills HyperNet with demo raffles from a GM character's hangar when the server starts, so there's something to see.",
  },
  hyperNetSeedOwnerId: {
    label: "Demo raffle owner",
    text: "The character ID whose hangar supplies the demo HyperNet raffles.",
    advanced: true,
  },
  hyperNetSeedRestockEnabled: {
    label: "Restock demo raffle items",
    text: "Tops up the demo character's hangar before creating demo raffles, so they never run out.",
    advanced: true,
  },
  hyperNetSeedShips: {
    label: "Demo ship raffles",
    text: "How many demo raffles for ships are created.",
  },
  hyperNetSeedItems: {
    label: "Demo item raffles",
    text: "How many demo raffles for items (not ships) are created.",
  },

  // ---- Economy / Market ----
  marketDaemonHost: {
    label: "Market service address",
    text: "Where the game server finds the market service. Leave as 127.0.0.1 unless the market runs on another machine; Docker installs set this for you.",
    advanced: true,
  },
  marketDaemonPort: {
    label: "Market service port",
    text: "The port of the market service. Only change it if you changed the market service's port too.",
    advanced: true,
  },
  marketDaemonConnectTimeoutMs: {
    label: "Market connect timeout",
    text: "How long the server waits to reach the market service before giving up.",
    advanced: true,
  },
  marketDaemonRequestTimeoutMs: {
    label: "Market request timeout",
    text: "How long one market request may take before it fails.",
    advanced: true,
  },
  marketDaemonRetryDelayMs: {
    label: "Market reconnect interval",
    text: "How often the server tries to reconnect when the market service isn't running.",
    advanced: true,
  },

  // ---- Economy / Store ----
  newEdenStoreEnabled: {
    label: "New Eden Store",
    text: "Turns on the in-game New Eden Store.",
  },
  newEdenStoreFastCheckoutEnabled: {
    label: "Quick PLEX purchases",
    text: "Lets players use the client's quick 'buy PLEX' button.",
  },
  newEdenStoreFakeCashPurchasesEnabled: {
    label: "Free 'real money' purchases",
    text: "Purchases that would cost real money in the real game simply succeed for free. No real payment is ever involved.",
  },
  newEdenStoreCentsPerPlex: {
    label: "Store price conversion",
    text: "How store prices convert into PLEX. Leave at 100.",
    advanced: true,
  },
  newEdenStoreDefaultCashTaxRatePoints: {
    label: "Store sales tax",
    text: "Pretend tax added to 'real money' store prices, in hundredths of a percent (100 = 1%). It's never actually charged.",
    advanced: true,
  },
  newEdenStorePurchaseLogLimit: {
    label: "Store purchase history",
    text: "How many recent store purchases the server remembers.",
    advanced: true,
  },
};
