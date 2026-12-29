"use strict";

// b26 #530: the outside-PR features' own settings, switchable from the LU Monitor.
//
// The owner could not find plaushsp's solo pilots, the ore-anomaly wings, the fill-or-stop mining
// orders or the Dynamic Corp settings anywhere in the Monitor (16 Nov). They were config keys only.
// This is a WHITELIST of those keys, nothing schema-wide: each entry says which features it
// belongs to, who may change it (the player Sandbox, or Debug only), and when a change takes
// effect, which was checked against the code that reads it. LU Corp's keys (Dynamic Corp, pilot
// brain) belong to Tokeiito/V0nCleef: the Debug drawer shows them read-only and the player Sandbox
// leaves them out (coordinator 17 Nov, owner question queued).
// When a change takes effect:
//
//   live      the feature reads the config value each time it decides, so a save applies at once;
//   restart   the feature copies the value when the server starts (LU Corp's settings object);
//   newWorld  read once, when a new world is created, and saved with it;
//   newCrews  read when a hired crew spawns on grid;
//   nextLogin read when a player logs in (what a client module sends), so it applies at the next login.
//
// `readers` names where that read is, and featureSettings.test.js fails when the read moves, so
// the "applies" wording cannot silently go stale when a feature owner changes their code. Nothing
// here changes a feature; the Monitor only writes the config key.
//
// The write path is the one the four Sandbox options use: the config manager's saveConfig into the
// key's own config file (config/xeve.json), which validates against the schema, reloads the live
// config and is what an UPDATE install carries over. A value outside the allowed range is refused,
// never clamped; a key fixed by an environment variable or an x-eve profile is shown locked.

const crypto = require("crypto");
const os = require("os");
const pilotCount = require("./pilotCountChoices");

const LU_CORP = "LU Corp (Dynamic Corp)";
const POPULATION = "LU pilots";
const MINING = "Mining orders";
const GAS = "Gas sites";
const CREWS = "Hired mining crews";

/** @type {ReadonlyArray<object>} */
const FEATURE_SETTINGS = Object.freeze([
  // Owner order 19 Nov 2026 (plan section 4): how many AI pilots live in the world. `localProfile`: the choice is written to
  // evejs.config.x-eve.local.json, which beats the x-eve profile's 5,000 pin that an update keeps on every existing install.
  // `choicesOnly`: the player picks one of the listed sizes (the schema allows every 1,000 step for tests, shown in Debug only).
  // The choices, warnings and wording are in pilotCountChoices.js.
  { key: "livingUniversePopulationSize", label: "AI pilots living in your world", group: POPULATION, kind: "number", unit: "pilots",
    range: { minimum: 1000, maximum: 20000, integer: true }, choices: pilotCount.playerValues(), choicesOnly: true,
    debugChoices: [1000, 2000, 3000, 4000, ...pilotCount.playerValues()], player: true, applies: "restart", localProfile: true,
    note: pilotCount.TEXT.perThousand + " " + pilotCount.TEXT.existingWorld,
    readers: [["server/src/space/npc/ambientTraffic/livingUniverseRuntime.js", "toPositiveInt(config.livingUniversePopulationSize, POPULATION_MINIMUM)"]] },
  { key: "livingUniverseSoloPilotPercent", label: "Solo haulers and miners", group: POPULATION, kind: "number",
    unit: "%", range: { minimum: 0, maximum: 50, integer: false }, choices: [0, 10, 25, 50], player: true, applies: "live",
    note: "Share of each faction's haulers and miners that fly alone instead of in a wing. A new world is cut to it; a saved world moves toward it a few idle wings at a time while 'Split wings in saved worlds' is on.",
    readers: [["server/src/space/npc/ambientTraffic/livingUniverseRuntime.js", "Number(config.livingUniverseSoloPilotPercent)"]] },
  { key: "livingUniverseSoloSplitEnabled", label: "Split wings in saved worlds", group: POPULATION, kind: "boolean",
    player: true, applies: "live",
    note: "Idle docked hauler and miner wings split into solo flights (or merge back) until the solo share matches. Off stops it at once.",
    readers: [["server/src/space/npc/ambientTraffic/livingUniverseRuntime.js", "config.livingUniverseSoloSplitEnabled === true"]] },
  { key: "livingUniverseSoloSplitMaxPerPulse", label: "Wings split or merged per 30 s", group: POPULATION, kind: "number",
    range: { minimum: 1, maximum: 10, integer: true }, choices: [1, 2, 4], player: false, applies: "live",
    note: "How fast a saved world moves toward the solo share. Splitting is held to 4 wings every 30 seconds whatever is set above 4.",
    readers: [["server/src/space/npc/ambientTraffic/livingUniverseRuntime.js", "config.livingUniverseSoloSplitMaxPerPulse"]] },
  { key: "livingUniverseNoobMinersEnabled", label: "Fearless entry-level miners", group: POPULATION, kind: "boolean",
    player: true, applies: "live",
    note: "Venture-class miners ignore locks, landings and hostiles in Local, and leave only once they take damage.",
    readers: [["server/src/space/npc/ambientTraffic/livingUniverseRuntime.js", "config.livingUniverseNoobMinersEnabled === true"]] },
  { key: "livingUniverseSoloHaulerLandingEnabled", label: "Solo haulers land 10 km off", group: POPULATION, kind: "boolean",
    player: true, applies: "live",
    note: "A one-ship hauler lands 10 km off a gate or station (mostly T1 haulers) and burns in, instead of landing at 0 m.",
    readers: [["server/src/space/npc/ambientTraffic/livingUniverseRuntime.js", "config.livingUniverseSoloHaulerLandingEnabled === true"]] },
  { key: "livingUniverseOreAnomalyMiningPercent", label: "Miners at ore anomalies", group: POPULATION, kind: "number",
    unit: "%", range: { minimum: 0, maximum: 100, integer: false }, choices: [0, 10, 25, 50], player: true, applies: "live",
    note: "Share of NPC ore trips that work a free ore anomaly instead of a belt. 0 = belts only.",
    readers: [["server/src/space/npc/ambientTraffic/livingUniverseRuntime.js", "percent: () => config.livingUniverseOreAnomalyMiningPercent"]] },
  { key: "miningMissionsStopAtOrderedAmount", label: "Ore orders stop at the ordered amount", group: MINING, kind: "boolean",
    player: true, applies: "live",
    note: "On: an escorted ore order wing heads home once it holds the ordered amount. Off: it fills its holds first.",
    readers: [["server/src/space/npc/ambientTraffic/livingUniverseRuntime.js", "stopAtOrderedAmount: () => config.miningMissionsStopAtOrderedAmount === true"]] },
  // LU exception, 23 Dec (gas is scarce): how many systems have one of EveJS's own gas sites (evejsGasShare.js).
  { key: "livingUniverseEvejsGasSystemsPercent", label: "EveJS gas sites in known space", group: GAS, kind: "number",
    unit: "% of systems", range: { minimum: 0, maximum: 100, integer: false }, choices: [0, 10, 25, 50, 100], player: true, applies: "live",
    note: "Gas sites you find with probes. 25 = 1 system in 4, always the same ones; 100 = every system. No restart needed. Higher: a newly chosen system gets its site when a ship next enters it. Lower: a site that is open now stays until it is empty or its time is up (at most a day); then none follows there. LU's own gas sites come on top and do not change.",
    readers: [["server/src/_secondary/evejsGasShare.js", 'gas_nebula: "livingUniverseEvejsGasSystemsPercent"'],
      ["server/src/_secondary/evejsGasShare.js", 'percent: key => require("../config")[key]']] },
  { key: "livingUniverseEvejsWormholeGasSystemsPercent", label: "EveJS gas sites in wormholes", group: GAS, kind: "number",
    unit: "% of systems", range: { minimum: 0, maximum: 100, integer: false }, choices: [0, 10, 25, 50, 100], player: true, applies: "live",
    note: "The same for wormhole space, by its own number. No restart needed. Higher: a newly chosen system gets its site when a ship next enters it. Lower: a site that is open now stays until it is empty or its time is up (at most a day); then none follows there.",
    readers: [["server/src/_secondary/evejsGasShare.js", 'wormhole_gas: "livingUniverseEvejsWormholeGasSystemsPercent"'],
      ["server/src/_secondary/evejsGasShare.js", 'percent: key => require("../config")[key]']] },
  // #530 (coordinator d617d0ef, 17 Nov): switches added for three hired-crew features that had none.
  { key: "industrialHirelingOreAnomaliesEnabled", label: "Crews mine ore anomalies", group: CREWS, kind: "boolean",
    player: true, applies: "live",
    note: "Hired mining crews may work free ore anomalies as well as belts. Off: belts only; a crew at an anomaly moves to a belt.",
    readers: [["server/src/services/industrialHirelings/industrialHirelingSites.js", "if (!systemID || !oreAnomaliesEnabled()) return [];"]] },
  { key: "industrialHirelingBoosterParkingEnabled", label: "Crew boosters park in range", group: CREWS, kind: "boolean",
    player: true, applies: "live",
    note: "A crew's booster moves to where its bursts reach the crew's miners. Off: it stays where it is.",
    readers: [["server/src/services/industrialHirelings/industrialHirelingRuntime.js", "config.industrialHirelingBoosterParkingEnabled !== false &&"]] },
  { key: "industrialHirelingOreCompressionEnabled", label: "Crews compress ore", group: CREWS, kind: "boolean",
    player: true, applies: "newCrews",
    note: "A crew compresses full holds at its Orca or Rorqual and jettisons the compressed ore. Off: raw ore is mined and delivered.",
    readers: [["server/src/services/industrialHirelings/industrialHirelingRuntime.js", "enabled: config.industrialHirelingOreCompressionEnabled !== false,"]] },
  // #577: gas crews ship with their own switch, off.
  { key: "industrialHirelingGasSitesEnabled", label: "Gas crews (hire, mine gas sites, search)", group: CREWS, kind: "boolean",
    player: true, applies: "live",
    note: "Gas Venture and Gas Barge Crews can be hired and search for gas sites out to 5 jumps. Off: none for hire, no gas mine order, searches pause; a crew on a gas site finishes it.",
    readers: [["server/src/config/subsystemGates.js", "key: \"industrialHirelingGasSitesEnabled\","],
      ["server/src/services/industrialHirelings/industrialHirelingRuntime.js", "if (!on(\"industrialHirelings.gasSites\")) return { success: true, data: { skipped: true, reason: \"gas_sites_off\" } };"],
      ["server/src/services/industrialHirelings/industrialHirelingContracts.js", "if (gasCrew && order === ORDER.SUPPORT_MINING && !gates.isEnabled(\"industrialHirelings.gasSites\", config)) {"]] },
  // #482 (owner exception 17 Nov): LU Corp's foe tags get a switch the player Sandbox may change.
  { key: "fleetOpFoeTagsEnabled", label: "Corp fleet ops keep their foes tagged", group: "LU Corp fleet ops",
    kind: "boolean", player: true, applies: "live",
    note: "A corp fleet op keeps a foe marked as its target even when the foe's ship or controller is rebuilt. Off: the old behaviour, where such a foe can drop out of the fight.",
    readers: [["server/src/_secondary/playerCorporations/playerCorpCombatSquads.js", "return require(\"../../config\").fleetOpFoeTagsEnabled !== false;"]] },
  { key: "pilotBrainEnabled", label: "Corp hulls run their modules", group: LU_CORP, readOnly: true, kind: "boolean", player: false, applies: "restart",
    note: "Corp combat hulls run repairers, hardeners, cap boosters and propulsion. Off also stops hull escape.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "pilotBrain: config.pilotBrainEnabled !== false"],
      ["server/src/_secondary/playerCorporations/server.js", "const { settings } = loadSettings();"]] },
  { key: "playerCorpIdleOnGridEnabled", label: "Corp members mine in view", group: LU_CORP, readOnly: true, kind: "boolean",
    player: false, applies: "restart",
    note: "Corp members' everyday ore mining flies on grid at their belt while a player is in the system. Off: virtual only.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "idleOnGrid: config.playerCorpIdleOnGridEnabled !== false"]] },
  { key: "playerCorpHaulOnGridEnabled", label: "Corp haulers fly in view", group: LU_CORP, readOnly: true, kind: "boolean",
    player: false, applies: "restart",
    note: "Corp couriers and center hauls are drawn on their trip (undock, warp, gate) while a player is in the system. Cargo and pay stay virtual. Off: virtual only.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "haulOnGrid: config.playerCorpHaulOnGridEnabled !== false"]] },
  { key: "playerCorpCombatOnGridEnabled", label: "Corp ratters fly in view", group: LU_CORP, readOnly: true, kind: "boolean",
    player: false, applies: "restart",
    note: "Corp members' everyday ratting and combat mission windows are drawn at a combat site while a player is in the system. Bounty, loot and loss stay the virtual window result. Off: virtual only.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "combatOnGrid: config.playerCorpCombatOnGridEnabled !== false"]] },
  { key: "playerCorpOpHullEscapeEnabled", label: "Corp op hulls escape before dying", group: LU_CORP, readOnly: true, kind: "boolean",
    player: false, applies: "restart",
    note: "A corp combat op hull about to die warps out, recovers and comes back. Each op can still turn it off.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "opHullEscape: config.playerCorpOpHullEscapeEnabled !== false"]] },
  { key: "playerCorpCombatMissionsEnabled", label: "Corp combat pilots run missions", group: LU_CORP, readOnly: true, kind: "boolean",
    player: false, applies: "restart",
    note: "Combat pilots run virtual daily missions for a Security agent in the CEO's range and level; no agent in range: they rat.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "combatMissions: config.playerCorpCombatMissionsEnabled !== false"]] },
  { key: "playerCorpMemberSchedulesEnabled", label: "Corp members keep online hours", group: LU_CORP, readOnly: true, kind: "boolean",
    player: false, applies: "restart",
    note: "NPC members log on and off like players and only work while online. Off: always available.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "memberSchedules: config.playerCorpMemberSchedulesEnabled !== false"]] },
  { key: "playerCorpScheduleMixHardcore", label: "Hardcore members (share)", group: LU_CORP, readOnly: true, kind: "number",
    range: { minimum: 0, maximum: 100, integer: false }, choices: [0, 20, 40], player: false, applies: "restart",
    note: "About 9-14 hours a day. The three shares are scaled to add up to 100%.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "config.playerCorpScheduleMixHardcore"]] },
  { key: "playerCorpScheduleMixNormal", label: "Normal members (share)", group: LU_CORP, readOnly: true, kind: "number",
    range: { minimum: 0, maximum: 100, integer: false }, choices: [40, 65, 80], player: false, applies: "restart",
    note: "About 5-10 hours a day.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "config.playerCorpScheduleMixNormal"]] },
  { key: "playerCorpScheduleMixSlacker", label: "Slacker members (share)", group: LU_CORP, readOnly: true, kind: "number",
    range: { minimum: 0, maximum: 100, integer: false }, choices: [0, 15, 30], player: false, applies: "restart",
    note: "About 2-6 hours a day, no breaks.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "config.playerCorpScheduleMixSlacker"]] },
  { key: "playerCorpScheduleSpread", label: "Member logon times", group: LU_CORP, readOnly: true, kind: "choice",
    choices: ["clusters", "flat"], player: false, applies: "restart",
    note: "clusters: around evening prime time in EU, US and Asia/AU; flat: spread evenly over the day.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "config.playerCorpScheduleSpread === \"flat\""]] },
  { key: "playerCorpHoldLimitMinutes", label: "Hold op time limit (minutes)", group: LU_CORP, readOnly: true, kind: "number",
    range: { minimum: 0, maximum: 480, integer: true }, choices: [0, 30, 60, 120], player: false, applies: "restart",
    note: "How long a corp hold op runs before it is recalled. 0 = no limit; otherwise 10 to 480.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "config.playerCorpHoldLimitMinutes"]] },
  { key: "playerCorpPlanningRefreshSeconds", label: "Corp plan refresh (seconds)", group: LU_CORP, readOnly: true, kind: "number",
    range: { minimum: 10, maximum: 3600, integer: true }, choices: [30, 60, 120], player: false, applies: "restart",
    note: "How often each corp's industry plan is worked out again. Lower costs more server time.",
    readers: [["server/src/_secondary/playerCorporations/config.js", "config.playerCorpPlanningRefreshSeconds"]] },
  { key: "playerCorpDevCommandsEnabled", label: "Corp developer commands", group: LU_CORP, readOnly: true, kind: "boolean",
    player: false, applies: "live",
    note: "Allows /corpmember add, pay, fund and other test shortcuts that create members or ISK from nothing.",
    readers: [["server/src/_secondary/playerCorporations/corpSlash.js", "const { settings } = require(\"./config\").loadSettings();"]] },
  // LU Corp UI v2's switch (luCorpUiMode, owner order 10) is not offered while v2 is parked (owner order 24 Nov 11:07, luCorpUi/mode.js):
  // the Monitor has no row for it and the API refuses it as "Not a setting offered here."
]);

// Outside-PR features that have no setting at all, so there is nothing to switch (triage #530).
// #482, #483, #486 and #489 all got switches on 17 Nov (owner answer); none is left without one.
const FEATURES_WITHOUT_SETTING = Object.freeze([]);

const APPLIES_TEXT = Object.freeze({
  live: "Applies at once.",
  restart: "Applies at the next server start.",
  newWorld: "Applies to a new world only.",
  newCrews: "Applies to crews that come on grid after the change.",
  nextLogin: "Applies to players who log in after the change.",
});

function findDefinition(config, key) {
  try {
    return typeof config.getConfigDefinitions === "function"
      ? config.getConfigDefinitions().find((entry) => entry.key === key) || null : null;
  } catch (_error) {
    return null;
  }
}

// Labels the config manager gives a value that beats config/xeve.json (manager.js loadState): a save
// there would be written and then ignored, so such a key is shown locked.
// Where config.saveLocalProfile writes (manager.js: beside the x-eve profile, layered above it).
const LOCAL_PROFILE_FILE = "evejs.config.x-eve.local.json";
const OVERRIDING_SOURCES = Object.freeze(["env", "evejs.config.x-eve.json", "evejs.config.x-eve.local.json"]);

// One snapshot per read: getConfigStateSnapshot re-reads and validates every config file.
function readSources(config) {
  try {
    return (config.getConfigStateSnapshot() || {}).sources || {};
  } catch (_error) {
    return null;
  }
}

function sourceOf(sources, key, setting = null) {
  if (!sources) return { source: "unknown", locked: false };
  const source = String(sources[key] || "default");
  // A localProfile key is written to the local x-eve profile, which beats the shipped profile: only an environment variable still locks it.
  if (setting && setting.localProfile === true) return { source, locked: source === "env" };
  return { source, locked: OVERRIDING_SOURCES.includes(source) };
}

function readValue(config, setting, definition) {
  const raw = config[setting.key];
  const fallback = definition ? definition.defaultValue : null;
  if (setting.kind === "boolean") return typeof raw === "boolean" ? raw : fallback === true;
  if (setting.kind === "choice") return setting.choices.includes(raw) ? raw : (setting.choices.includes(fallback) ? fallback : setting.choices[0]);
  const number = Number(raw);
  return Number.isFinite(number) ? number : Number(fallback) || 0;
}

function rangeText(range) {
  return `from ${range.minimum.toLocaleString("en-US")} to ${range.maximum.toLocaleString("en-US")}` +
    (range.integer ? ", whole numbers" : "");
}

function checkValue(setting, raw, audience = "player") {
  if (setting.kind === "boolean") {
    if (raw === true || raw === false) return raw;
    throw new Error(`${setting.label} takes on or off.`);
  }
  if (setting.kind === "choice") {
    if (setting.choices.includes(raw)) return raw;
    throw new Error(`${setting.label} takes ${setting.choices.join(" or ")}.`);
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) throw new Error(`${setting.label} takes a number.`);
  if (setting.choicesOnly === true && audience !== "debug" && !setting.choices.includes(raw)) {
    throw new Error(`${setting.label} takes ${setting.choices.map((choice) => choice.toLocaleString("en-US")).join(", ")}.`);
  }
  const range = setting.range;
  if ((range.integer && !Number.isInteger(raw)) || raw < range.minimum || raw > range.maximum) {
    throw new Error(`${setting.label} must be ${rangeText(range)}.`);
  }
  return raw;
}

const revisionOf = (values) => crypto.createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 16);

/**
 * @param {{ config: object }} deps  the config manager: live values, getConfigDefinitions,
 *   getConfigStateSnapshot and saveConfig
 * @param {"player"|"debug"} audience  the player Sandbox sees only `player: true` entries that are not read-only
 */
function readFeatureSettings({ config, resize = null }, audience = "player") {
  const values = {};
  const sources = readSources(config);
  const settings = FEATURE_SETTINGS.filter((setting) => audience === "debug" || (setting.player && setting.readOnly !== true)).map((setting) => {
    const definition = findDefinition(config, setting.key);
    const value = readValue(config, setting, definition);
    values[setting.key] = value;
    const { source, locked } = sourceOf(sources, setting.key, setting);
    const known = Boolean(definition);
    return {
      id: setting.key, label: setting.label, group: setting.group, kind: setting.kind, value,
      unit: setting.unit || "", choices: (audience === "debug" && setting.debugChoices) || setting.choices || null,
      ...(setting.choicesOnly === true && audience !== "debug" ? { choicesOnly: true, choiceInfo: pilotCount.describeChoices(os.totalmem()),
        // The last resize (a shrink or a grow at a server start), as one line of counts; absent when the world has not been resized.
        ...(pilotCount.describeResize(resize) ? { lastResize: pilotCount.describeResize(resize) } : {}) } : {}),
      minimum: setting.range ? setting.range.minimum : null, maximum: setting.range ? setting.range.maximum : null,
      integer: setting.range ? setting.range.integer === true : false,
      allowed: setting.range ? rangeText(setting.range) : null,
      applies: setting.applies, appliesText: APPLIES_TEXT[setting.applies], note: setting.note,
      // A key this server's schema does not know (an older build) cannot be written; LU Corp's keys
      // are shown, never written here (coordinator 17 Nov: Tokeiito/V0nCleef's features).
      readOnly: setting.readOnly === true,
      locked: locked || !known || setting.readOnly === true,
      lockedReason: !known ? "This server does not have this setting."
        : setting.readOnly === true ? "Owned by LU Corp: change it in config/xeve.json."
          : locked ? "Fixed by the server's start-up settings." : null,
      // The file a save really writes: a localProfile key goes to the local x-eve profile (applyFeatureSettings -> saveLocalProfile).
      ...(audience === "debug" ? { source, configFile: !definition ? null
        : setting.localProfile === true ? LOCAL_PROFILE_FILE : `config/${definition.configFile}.json` } : {}),
    };
  });
  return { ok: true, serverTime: Date.now(), audience, revision: revisionOf(values), settings,
    withoutSetting: FEATURES_WITHOUT_SETTING };
}

function applyFeatureSettings({ config, resize = null }, body = {}, audience = "player") {
  const current = readFeatureSettings({ config, resize }, audience);
  const expected = String(body.expectedRevision || "");
  if (!expected) return { statusCode: 400, body: { ...current, ok: false, error: "expectedRevision is required." } };
  if (expected !== current.revision) {
    return { statusCode: 409, body: { ...current, ok: false, error: "REVISION_CONFLICT",
      message: "These settings changed since the page read them. The current values are below; try again." } };
  }
  const changes = body.changes && typeof body.changes === "object" ? body.changes : {};
  const offered = new Map(current.settings.map((entry) => [entry.id, entry]));
  const applied = [];
  const refused = [];
  const writes = {};
  const localWrites = {};   // localProfile keys: evejs.config.x-eve.local.json (beats the shipped profile)
  const pendingApplied = [];
  for (const key of Object.keys(changes)) {
    const entry = offered.get(key);
    const setting = FEATURE_SETTINGS.find((candidate) => candidate.key === key);
    if (!entry || !setting) { refused.push({ id: key, error: "Not a setting offered here." }); continue; }
    let value;
    try { value = checkValue(setting, changes[key], audience); } catch (error) { refused.push({ id: key, error: error.message }); continue; }
    if (entry.value === value) continue;
    if (entry.locked) { refused.push({ id: key, error: `${setting.label}: ${entry.lockedReason}` }); continue; }
    if (setting.localProfile === true) localWrites[key] = value; else writes[key] = value;
    pendingApplied.push({ id: key, value, message: `${setting.label} set to ${typeof value === "boolean" ? (value ? "on" : "off") : value}. ` +
      APPLIES_TEXT[setting.applies] });
  }
  // No local-profile writer (a port that lost the hunk): REFUSE those keys before anything is written. Writing config/xeve.json instead would be
  // beaten by the profile's pin and the card would say 10,000 while the server runs 5,000. Other keys in the same save still go through.
  if (Object.keys(localWrites).length && typeof config.saveLocalProfile !== "function") {
    for (const key of Object.keys(localWrites)) {
      refused.push({ id: key, error: "Not saved: cannot save pilot count: update needed." });
      pendingApplied.splice(pendingApplied.findIndex((entry) => entry.id === key), 1);
      delete localWrites[key];
    }
  }
  if (pendingApplied.length) {
    const domains = [...new Set(Object.keys(writes).map((key) => findDefinition(config, key))
      .filter(Boolean).map((definition) => definition.configFile))];
    // MON-F2: two files, two answers. A failure on one never reports the other file's saved values as refused.
    const saveFile = (values, save) => {
      const entries = pendingApplied.filter((entry) => Object.prototype.hasOwnProperty.call(values, entry.id));
      if (!entries.length) return;
      try {
        save();
        applied.push(...entries);
      } catch (error) {
        const detail = Array.isArray(error && error.errors) ? error.errors.join(" ") : error.message;
        for (const entry of entries) refused.push({ id: entry.id, error: `Not saved: ${detail}` });
      }
    };
    saveFile(writes, () => config.saveConfig(writes, domains.length ? { domains } : {}));
    saveFile(localWrites, () => config.saveLocalProfile(localWrites));
  }
  return { statusCode: 200, body: { ...readFeatureSettings({ config, resize }, audience), ok: refused.length === 0, applied, refused } };
}

module.exports = { FEATURE_SETTINGS, FEATURES_WITHOUT_SETTING, APPLIES_TEXT, OVERRIDING_SOURCES, readFeatureSettings, applyFeatureSettings };
