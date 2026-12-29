"use strict";

// Reward-source records belong here rather than in the installed static tables,
// so correcting a source also works for existing installations. Exact run counts
// are evidence; unspecified drop probabilities and uniform pool selection below
// are explicitly emulator policy, not a claim about CCP's private loot tables.
// No source states the ME/TE of an NPC-dropped copy: every record gives 0/0, as
// policy.
const EVIDENCE = Object.freeze({
  mordus: "https://www.eveonline.com/news/view/mordus-legion-fleet",
  mordusRuns: "https://forums.eveonline.com/t/ships-for-dualboxing-pve/370521/4",
  frentix: "https://gamingwithdaopa.ellatha.com/eveonline/pdw-09fx-frentix-production-facility/",
  factionShips: "https://forums-archive.eveonline.com/message/6805734/",
  prototypes: "https://www.eveonline.com/news/view/war-modules-super-friends",
  ancillaryArmor: "https://www.eveonline.com/news/view/no-brakes-retribution-1.1-balancing",
  factionCapitalScramblers: "https://www.eveonline.com/news/view/patch-notes-version-20-07",
  incursionMotherships: "https://wiki.eveuniversity.org/Incursion_sites",
  pirateShipRuns: "https://wiki.eveuniversity.org/Pirate_Faction_Ship_Overview",
  dedAngel4: "https://wiki.eveuniversity.org/Angel_Cartel_Occupied_Mining_Colony",
  dedAngel5: "https://wiki.eveuniversity.org/Angel_5/10",
  dedBlood10: "https://wiki.eveuniversity.org/Blood_Raider_Naval_Shipyard",
});

const MORDUS_BELT_BLUEPRINTS = Object.freeze({ 33864: 33817, 33865: 33819, 33866: 33821 });
// Patch 20.07: Domination and Shadow Serpentis titans and dreadnoughts "can now drop"
// their faction's Heavy Warp Disruptor and Heavy Warp Scrambler blueprint copies.
// Hull -> [disruptor copy, scrambler copy].
const DOMINATION_HEAVY_SCRAMBLERS = Object.freeze([40747, 40765]);
const SHADOW_SERPENTIS_HEAVY_SCRAMBLERS = Object.freeze([40746, 40763]);
const FACTION_CAPITAL_SCRAMBLERS = Object.freeze({
  37462: DOMINATION_HEAVY_SCRAMBLERS, // Domination Titan
  41396: DOMINATION_HEAVY_SCRAMBLERS, // Domination Dreadnought
  40637: SHADOW_SERPENTIS_HEAVY_SCRAMBLERS, // Shadow Serpentis Titan
  41400: SHADOW_SERPENTIS_HEAVY_SCRAMBLERS, // Shadow Serpentis Dreadnought
});
const FACTION_SHIPS = Object.freeze({
  angel: { small: 17933, medium: 17721, large: 17739 },
  blood: { small: 17927, medium: 17923, large: 17921 },
  guristas: { small: 17931, medium: 17716, large: 17919 },
  sansha: { small: 17925, medium: 17719, large: 17737 },
  serpentis: { small: 17929, medium: 17723, large: 17741 },
});
// The Sansha incursion motherships (The Kundalini Manifest, Uroborus) drop a copy of
// one Sansha ship: Succubus, Phantasm, Nightmare, and the Revenant "only ... in lowsec".
const INCURSION_MOTHERSHIPS = Object.freeze([2192, 3071]);
const INCURSION_MOTHERSHIP_SHIPS = Object.freeze(Object.values(FACTION_SHIPS.sansha));
const REVENANT_BLUEPRINT = 3515;

// The Inferno announcement identifies these exact launch-era modules (the old
// Target Spectrum Breaker is now Signature Radius Suppressor I, type 4410).
// Later capital, remote, faction and mutated variants are not inferred here.
const INFERNO_PROTOTYPES = Object.freeze([4404, 32775, 32773, 4392, 32781, 4410]);
const ANCILLARY_ARMOR_PROTOTYPES = Object.freeze([33077, 33102, 33104]);

// Every rule reads the dropping NPC's drop identity (npcDropIdentity.js): its hull,
// its pirate faction, its class and where it died.
const { NPC_GROUP_CLASS } = require("./npcClassification");
const { sizeBandOfDedRating } = require("../../services/dungeon/dedSiteFacts");

function copy(typeID, licensedRuns) {
  return { typeID, quantity: 1, licensedRuns, materialEfficiency: 0, timeEfficiency: 0 };
}

function getNpcBlueprintLootSources(identity) {
  const { hullTypeID } = identity;
  if (MORDUS_BELT_BLUEPRINTS[hullTypeID]) {
    return [{ sourceID: `mordus-belt-${hullTypeID}`, chance: 1,
      rewards: [copy(MORDUS_BELT_BLUEPRINTS[hullTypeID], 1)],
      evidenceURLs: [EVIDENCE.mordus, EVIDENCE.mordusRuns],
      policy: "CCP guarantees the belt patrol blueprint; matching hull and one run are observed." }];
  }
  if (hullTypeID === 29923) {
    return [
      { sourceID: "onuoto-standard-frentix", chance: 0.25, rewards: [copy(25509, 200)] },
      { sourceID: "onuoto-improved-frentix", chance: 0.25, rewards: [copy(25505, 100)] },
    ].map((entry) => ({ ...entry, evidenceURLs: [EVIDENCE.frentix],
      policy: "Observed runs and ME/PE 0; independent 25% drop chance is emulator policy." }));
  }
  if (FACTION_CAPITAL_SCRAMBLERS[hullTypeID]) {
    return [{ sourceID: `faction-capital-heavy-scramblers-${hullTypeID}`, chance: 0.1,
      rewards: FACTION_CAPITAL_SCRAMBLERS[hullTypeID].map((typeID) => copy(typeID, 1)),
      evidenceURLs: [EVIDENCE.factionCapitalScramblers],
      policy: "CCP names the sources and copies but no chance or runs: 10% chance, one run, ME/TE 0 and equal pool weights are emulator policy." }];
  }
  if (INCURSION_MOTHERSHIPS.includes(hullTypeID)) {
    const lowsec = identity.securityClass === "lowsec";
    const ships = lowsec ? [...INCURSION_MOTHERSHIP_SHIPS, REVENANT_BLUEPRINT] : INCURSION_MOTHERSHIP_SHIPS;
    return [{ sourceID: `incursion-mothership-${lowsec ? "lowsec" : "other"}-ships`,
      chance: 0.25, rewards: ships.map((typeID) => copy(typeID, 1)),
      evidenceURLs: [EVIDENCE.incursionMotherships, EVIDENCE.pirateShipRuns],
      policy: "Sources, ships and the lowsec-only Revenant are documented, and NPC pirate ship copies are one run; 25% chance, ME/TE 0 and equal pool weights are emulator policy." }];
  }

  const faction = FACTION_SHIPS[identity.pirate] ? identity.pirate : null;
  const entries = [];
  // A "Deadspace Overseer ..." hull; a normal Deadspace Guristas Battleship is not an end boss.
  // In a DED complex the site decides: its faction, its rating and its holder.
  if (identity.groupClass === NPC_GROUP_CLASS.OVERSEER && identity.dedSite) {
    const shipCopy = dedShipCopy(identity);
    if (shipCopy) entries.push(shipCopy);
  } else if (faction && identity.groupClass === NPC_GROUP_CLASS.OVERSEER) {
    // Pirate ship copies come in three sizes; a capital or unclassified hull has none of its own.
    const band = FACTION_SHIPS[faction][identity.sizeBand] ? identity.sizeBand : null;
    const hullTypes = band ? [FACTION_SHIPS[faction][band]] : Object.values(FACTION_SHIPS[faction]);
    entries.push({ sourceID: `${faction}-overseer-${band || "any"}-ship`,
      chance: 0.05, rewards: hullTypes.map((typeID) => copy(typeID, 1)),
      evidenceURLs: [EVIDENCE.factionShips],
      policy: "One-run pirate ship copy; 5% chance, matching hull band (or equal hull weights for an unclassified overseer) are emulator policy." });
  }
  // Belt commanders and officers drop no pirate ship copy: no retail source lists one
  // in their loot. They roll the prototype pools: a pirate's belt commander, and
  // every officer, the 2024 frigate and cruiser officers included, whatever its
  // faction. Ordinary belt battleships roll nothing (the 2012 nullsec reports
  // behind that source are unreachable and unsourced).
  if ((identity.commander && faction) || identity.officerName) {
    entries.push(...prototypePools());
  }
  return entries;
}

// A DED complex's pirate ship copy is sized by the site's DED rating, not by the
// dropping hull (dedSiteFacts.sizeBandOfDedRating): EVE University's site pages
// give a Cynabal (cruiser) at Angel 4/10 and 5/10 and a Bhaalgorn (battleship) at
// Blood 10/10. The other bounds are policy: frigates up to 3/10 (forum: "frig,
// cruiser, or bs ... depending on scale"), cruisers to 6/10, battleships from the
// nullsec-only 7/10. The site's final structure drops it; an overseer ship drops
// it only where the site has no final structure, and any other overseer-class NPC
// there drops none.
function dedShipCopy(identity) {
  const { rating, pirate: faction, finalStructureTypeID } = identity.dedSite;
  if (!FACTION_SHIPS[faction]) return null;
  const holder = finalStructureTypeID ? "final-structure" : "overseer";
  if (finalStructureTypeID ? identity.hullTypeID !== finalStructureTypeID : identity.sizeBand === null) return null;
  const band = sizeBandOfDedRating(rating);
  return { sourceID: `${faction}-ded-${rating}-${holder}-${band}-ship`,
    chance: 0.05, rewards: [copy(FACTION_SHIPS[faction][band], 1)],
    evidenceURLs: [EVIDENCE.dedAngel5, EVIDENCE.dedAngel4, EVIDENCE.dedBlood10, EVIDENCE.factionShips],
    policy: "One-run pirate ship copy sized by DED rating (4/10-5/10 cruiser and 10/10 battleship sourced; 1-3/10 frigate, 6/10 cruiser and 7-9/10 battleship policy); 5% chance is emulator policy." };
}

// The prototype module copies CCP lists as "commander & officer loot" (Inferno) and
// the ancillary armor repairers found "in all the same places" (Retribution 1.1).
function prototypePools() {
  return [
    { sourceID: "inferno-commander-prototypes", chance: 0.01,
      rewards: INFERNO_PROTOTYPES.map((typeID) => ({ typeID, quantity: 1,
        licensedRunsMin: 3, licensedRunsMax: 50, materialEfficiency: 0, timeEfficiency: 0 })),
      evidenceURLs: [EVIDENCE.prototypes],
      policy: "CCP documents 3–50 runs by difficulty; 1% chance, equal pool weights and uniform runs are emulator policy." },
    { sourceID: "retribution-ancillary-armor-prototypes", chance: 0.01,
      rewards: ANCILLARY_ARMOR_PROTOTYPES.map((typeID) => ({ typeID, quantity: 1,
        materialEfficiency: 0, timeEfficiency: 0 })),
      evidenceURLs: [EVIDENCE.ancillaryArmor],
      policy: "CCP confirms the same sources as ASBs but supplies no runs: 1–5 runs, ME/TE 0, 1% chance and equal pool weights are emulator policy." },
  ];
}

function resolveNpcBlueprintLootMetadata(typeID, identity) {
  for (const record of getNpcBlueprintLootSources(identity)) {
    const reward = record.rewards.find((entry) => Number(entry.typeID) === Number(typeID));
    if (reward) return { ...reward };
  }
  return null;
}

module.exports = { getNpcBlueprintLootSources, resolveNpcBlueprintLootMetadata };
