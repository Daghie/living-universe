"use strict";

// The Sleepers that guard wormhole gas reservoirs, ore deposits and the Shattered Debris Field.
//
// The ore and gas packs author these guards as "Sleeper Defenders" / "Perimeter Sleepers", but spawn
// them from the pool `npc_deadspace_hostiles` ("all authored deadspace/commander pirate specials
// across every pirate faction"), so a wormhole mining anomaly was guarded by Dread Guristas, Shadow
// Serpentis and Domination ships. This module replaces those waves, by client dungeon ID, with the
// exact ships EVE University lists for each site (Sleeper Ship Name tables on each site page, read
// 2026-12-17). Only the ships change: the pack's own keys, labels, loot, triggers and countdowns are
// kept, so persisted site state still lines up.
//
// Applied in wormhole space only (system IDs 31,000,000-31,999,999), whatever the instance's family.
// Pure apart from reading the switch from config; no engine imports.

const path = require("path");

const SLEEPER_POOL_QUERY = "sleepers_deadspace";

// Sleeper hull per tier (EVE University: Emergent frigates, Awakened cruisers, Sleepless battleships).
const TIERS = Object.freeze({
  emergent: Object.freeze({ hullClass: "frigate", title: "Emergent" }),
  awakened: Object.freeze({ hullClass: "cruiser", title: "Awakened" }),
  sleepless: Object.freeze({ hullClass: "battleship", title: "Sleepless" }),
});

// Entity type per tier and role (the NPC profile is parity_sleeper_<typeID>_<tier>_<role>).
const TYPE_IDS = Object.freeze({
  emergent: Object.freeze({
    patroller: 30209, watchman: 30210, escort: 30211, defender: 30212, upholder: 30213,
    preserver: 30214, sentinel: 30215, keeper: 30216, warden: 30217,
  }),
  awakened: Object.freeze({
    patroller: 30200, watchman: 30201, escort: 30202, defender: 30203, upholder: 30204,
    preserver: 30205, sentinel: 30206, keeper: 30207, warden: 30208,
  }),
  sleepless: Object.freeze({
    patroller: 30188, watchman: 30189, escort: 30190, defender: 30192, upholder: 30193,
    preserver: 30194, sentinel: 30196, keeper: 30197, warden: 30198,
  }),
});

// Shorthand: [tier, role, count]. e = Emergent, a = Awakened, s = Sleepless.
const TIER_BY_LETTER = Object.freeze({ e: "emergent", a: "awakened", s: "sleepless" });
const ship = (letter, role, count) => Object.freeze([TIER_BY_LETTER[letter], role, count]);

// Dungeon ID -> { site, waves: [{ ships }], trigger? }. Wave N replaces the pack's encounter N; a wave
// without a pack encounter to inherit from (the Shattered Debris Field has none) uses `fallback`.
const COMPOSITIONS = Object.freeze({
  // ---- Wormhole gas reservoirs (EVE University site pages) ----
  3555: { site: "Barren Perimeter Reservoir", waves: [[ship("e", "patroller", 3), ship("e", "watchman", 2)]] },
  3556: { site: "Token Perimeter Reservoir", waves: [[ship("e", "escort", 2), ship("a", "watchman", 1)]] },
  3557: { site: "Minor Perimeter Reservoir", waves: [[ship("a", "patroller", 2)]] },
  3558: { site: "Ordinary Perimeter Reservoir", waves: [[ship("e", "patroller", 3), ship("e", "watchman", 3)]] },
  3559: { site: "Sizeable Perimeter Reservoir", waves: [[ship("e", "patroller", 3), ship("e", "watchman", 3)]] },
  3560: {
    site: "Bountiful Frontier Reservoir",
    // The page lists wave 2 as an exact repeat of wave 1.
    waves: [
      [ship("e", "defender", 3), ship("a", "defender", 2)],
      [ship("e", "defender", 3), ship("a", "defender", 2)],
    ],
  },
  // The page lists 4 + 4 as wave 1. The pack's own second wave (wave_cleared, always spawns) is kept
  // and repeats the first; no spawn chance is invented.
  3561: {
    site: "Vast Frontier Reservoir",
    waves: [
      [ship("a", "defender", 4), ship("a", "upholder", 4)],
      [ship("a", "defender", 4), ship("a", "upholder", 4)],
    ],
  },
  3562: { site: "Instrumental Core Reservoir", waves: [[ship("s", "sentinel", 4)]] },
  // "Sleepers spawn is delayed by about 15 minutes when spot is activated": the pack's own 900 s
  // visible countdown is kept.
  3563: { site: "Vital Core Reservoir", waves: [[ship("e", "keeper", 4), ship("s", "keeper", 4)]] },

  // ---- Wormhole ore deposits ----
  3811: { site: "Common Perimeter Deposit", waves: [[ship("e", "patroller", 5)]] },
  3815: { site: "Ordinary Perimeter Deposit", waves: [[ship("e", "patroller", 3), ship("e", "watchman", 2)]] },
  3807: { site: "Average Frontier Deposit", waves: [[ship("e", "patroller", 3), ship("a", "patroller", 1)]] },
  3814: {
    site: "Unexceptional Frontier Deposit",
    waves: [[ship("e", "escort", 1), ship("e", "patroller", 2), ship("e", "watchman", 2)]],
  },
  3822: { site: "Exceptional Core Deposit", waves: [[ship("s", "sentinel", 1)]] },
  3818: { site: "Infrequent Core Deposit", waves: [[ship("a", "defender", 2)]] },
  3820: { site: "Rarified Core Deposit", waves: [[ship("s", "sentinel", 1), ship("a", "sentinel", 2)]] },
  3817: { site: "Unusual Core Deposit", waves: [[ship("a", "patroller", 2)]] },
  3813: { site: "Isolated Core Deposit", waves: [[ship("a", "watchman", 1), ship("e", "patroller", 2)]] },
  3823: { site: "Uncommon Core Deposit", waves: [[ship("a", "escort", 1), ship("e", "watchman", 2)]] },
  // "defended by a single small delayed-spawning wave of Sleepers" (Shattered wormhole systems). The
  // pack gave this site no guards. The delay length is not stated; the ore family's first-visit
  // timer (15-20 minutes) applies to an on_load wave.
  5605: {
    site: "Shattered Debris Field",
    waves: [[ship("e", "defender", 2), ship("a", "defender", 1)]],
    fallback: Object.freeze({
      key: "ore_site_sleepers",
      label: "Sleeper Defenders",
      trigger: "on_load",
      lootProfile: "sleeper_blue_loot",
      lootTags: Object.freeze(["blue_loot", "salvage"]),
    }),
  },
});

const SLEEPER_BLUE_LOOT_PROFILE = Object.freeze({
  key: "sleeper_blue_loot",
  label: "Sleeper Blue Loot",
  tags: Object.freeze(["blue_loot", "salvage"]),
  notes: Object.freeze([]),
});

function profileIDFor(tier, role) {
  const typeID = TYPE_IDS[tier] && TYPE_IDS[tier][role];
  return typeID ? { typeID, profileID: `parity_sleeper_${typeID}_${tier}_${role}` } : null;
}

function shipName(tier, role) {
  return `${TIERS[tier].title} ${role.charAt(0).toUpperCase()}${role.slice(1)}`;
}

function dungeonIDFromTemplateID(templateID) {
  const match = /^client-dungeon:(\d+)$/.exec(String(templateID == null ? "" : templateID));
  return match ? Number(match[1]) : 0;
}

function isWormholeSystem(systemID) {
  const numeric = Math.trunc(Number(systemID) || 0);
  return numeric >= 31_000_000 && numeric <= 31_999_999;
}

function buildSpawnEntries(dungeonID, encounterKey, ships) {
  const entries = [];
  for (const [tier, role, count] of ships) {
    const resolved = profileIDFor(tier, role);
    if (!resolved) {
      throw new Error(`wormholeSleeperGuards: no Sleeper ${tier} ${role} (dungeon ${dungeonID})`);
    }
    for (let n = 0; n < count; n += 1) {
      const name = shipName(tier, role);
      entries.push({
        key: `sp-wh-guard:${dungeonID}:${encounterKey}:${entries.length + 1}`,
        entityKind: "npc",
        role: "pirate_ship",
        factionKey: "sleepers",
        hullClass: TIERS[tier].hullClass,
        commander: false,
        label: name,
        name,
        profileID: resolved.profileID,
        typeID: resolved.typeID,
      });
    }
  }
  return entries;
}

function buildEncounter(dungeonID, waveIndex, ships, inherited, fallback) {
  const base = inherited && typeof inherited === "object" ? inherited : (fallback || {});
  const key = String(base.key || (fallback && fallback.key) || `sleeper_guards_${waveIndex + 1}`);
  const spawnEntries = buildSpawnEntries(dungeonID, key, ships);
  return {
    ...base,
    key,
    label: base.label || (fallback && fallback.label) || `Sleeper Defenders ${waveIndex + 1}`,
    supported: true,
    exact: false,
    spawnQuery: SLEEPER_POOL_QUERY,
    amount: spawnEntries.length,
    maxSpawnEntries: spawnEntries.length,
    spawnEntries,
    deadspace: false,
    trigger: base.trigger || (fallback && fallback.trigger) || "on_load",
    waveIndex: Number(base.waveIndex) > 0 ? base.waveIndex : waveIndex + 1,
    lootProfile: base.lootProfile || (fallback && fallback.lootProfile) || null,
    lootTags: Array.isArray(base.lootTags) ? base.lootTags : ((fallback && fallback.lootTags) || []),
    notes: [`Sleeper guards follow the EVE University page for the ${COMPOSITIONS[dungeonID].site}.`],
  };
}

// Returns `hints` unchanged unless the switch is on, the instance is a wormhole-space site and its
// template has an exact composition above. Never mutates `hints` (they can be deeply frozen).
function applyWormholeSleeperGuards(instance, template, hints, options = {}) {
  if (!hints || typeof hints !== "object" || !instance) {
    return hints;
  }
  const config = options.config || require(path.join(__dirname, "../../config"));
  if (config.wormholeSleeperGuardsEnabled !== true) {
    return hints;
  }
  const dungeonID = dungeonIDFromTemplateID(instance.templateID || (template && template.templateID));
  const spec = COMPOSITIONS[dungeonID];
  if (!spec || !isWormholeSystem(instance.solarSystemID)) {
    return hints;
  }
  const originals = Array.isArray(hints.encounters) && hints.encounters.length > 0
    ? hints.encounters
    : (hints.encounter && typeof hints.encounter === "object" ? [hints.encounter] : []);
  const encounters = spec.waves.map((ships, index) =>
    buildEncounter(
      dungeonID,
      index,
      ships,
      originals[index],
      spec.fallback,
    ));
  const next = { ...hints, encounters, encounter: encounters[0] };
  if (spec.fallback && spec.fallback.lootProfile) {
    const profiles = Array.isArray(hints.lootProfiles) ? hints.lootProfiles : [];
    if (!profiles.some((profile) => profile && profile.key === spec.fallback.lootProfile)) {
      next.lootProfiles = [...profiles, SLEEPER_BLUE_LOOT_PROFILE];
    }
  }
  return next;
}

module.exports = {
  COMPOSITIONS,
  SLEEPER_POOL_QUERY,
  TYPE_IDS,
  applyWormholeSleeperGuards,
  dungeonIDFromTemplateID,
  isWormholeSystem,
  profileIDFor,
};
