"use strict";

// Hulls for the two NPC alliances at war in Otosela and Uemon.
//
// The POC used to point its raid and defence roles at `parity_*` profiles,
// whose `shipTypeID` is a pirate NPC entity type: a raid fleet was four
// Serpentis Captains (type 23441), carrying a 205,000 ISK bounty and faction
// 500020, wearing an alliance name. Ownership is overridable and a hull's type
// is not, so no amount of corporation, alliance or slim-name override stopped
// them reading as rats. Their loadout was `retail_empty_npc_entity_loadout`,
// which is also why four battlecruisers could sit on a belt beside three
// unarmed Retrievers for three minutes without a loss on either side: no guns.
//
// These are real player hulls with real fits, generated into `npcProfiles` and
// `npcLoadouts` at load time exactly the way `industrialCrewDoctrineCatalog`
// generates the mining wings the same alliances already fly. No static-table
// rows, so no database rebuild.
//
// The two sides read apart at a glance and fly to their own doctrine:
//
//   Otosela Compact   Caldari    Rokh raid, Raven defence
//   Uemon Directorate Gallente   Hyperion raid, Megathron defence
//
// Raid wings used to be battlecruisers, because a raid used to hunt unarmed
// mining wings and four battlecruisers were plenty for that. A raid now flies
// to the enemy fortizar and is met by the defence wing, ten hulls a side, so a
// battlecruiser raid would be ten hulls dying to ten battleships without
// killing one. Both roles fly battleships: the racial flagship defends, the
// hybrid line raids, and the raid wing is deliberately the lighter of the two
// so a Fortizar is still worth something to its owner.
//
// Fits are authored by item name and validated while this file loads, so a fit
// that could not fly refuses to load rather than failing at spawn.

const path = require("path");

const {
  defineDoctrine,
} = require(path.join(__dirname, "doctrineAuthoring"));

const ALLIANCE_WAR_DOCTRINE_REVISION = 1;
const ALLIANCE_WAR_VALIDATION_PROFILE = "alliance_war_strict_v1";

const PROFILE_IDS = Object.freeze({
  ROKH: "alliance_war_raid_rokh",
  RAVEN: "alliance_war_defence_raven",
  HYPERION: "alliance_war_raid_hyperion",
  MEGATHRON: "alliance_war_defence_megathron",
  // Fleet commanders for the FC fleet test duel: the same hull the line
  // flies, refitted for nothing but staying alive. See allianceFcFleet.js.
  FC_ROKH: "alliance_war_fc_rokh",
  FC_HYPERION: "alliance_war_fc_hyperion",
  // The line those commanders lead: the raid fit with the afterburner traded
  // for a microwarpdrive. A 100MN afterburner moves a battleship at 270 m/s,
  // which is why forming up on a commander 15 km away used to take most of a
  // minute and why a fleet that fell behind never caught up again. The 500MN
  // takes the same hull past 600. Raid and defence wings keep the afterburner
  // -- they fight at their own fortizar, not across an observer's grid, and
  // their declared strength is the balance the brain's paper fights are tuned
  // on.
  FC_LINE_ROKH: "alliance_war_fc_line_rokh",
  FC_LINE_HYPERION: "alliance_war_fc_line_hyperion",
  // LU-Monitor's fleet-battle class picker: one line hull and one tank-only
  // FC hull per class per alliance, Caldari rails against Gallente blasters all
  // the way down, dreadnoughts included. The war brain never flies these --
  // they exist for the staged fights on an observer's grid.
  LINE_MERLIN: "alliance_war_line_merlin",
  FC_MERLIN: "alliance_war_fc_merlin",
  LINE_INCURSUS: "alliance_war_line_incursus",
  FC_INCURSUS: "alliance_war_fc_incursus",
  LINE_MOA: "alliance_war_line_moa",
  FC_MOA: "alliance_war_fc_moa",
  LINE_THORAX: "alliance_war_line_thorax",
  FC_THORAX: "alliance_war_fc_thorax",
  LINE_FEROX: "alliance_war_line_ferox",
  FC_FEROX: "alliance_war_fc_ferox",
  LINE_BRUTIX: "alliance_war_line_brutix",
  FC_BRUTIX: "alliance_war_fc_brutix",
  LINE_PHOENIX: "alliance_war_line_phoenix",
  FC_PHOENIX: "alliance_war_fc_phoenix",
  LINE_MOROS: "alliance_war_line_moros",
  FC_MOROS: "alliance_war_fc_moros",
  // The mixed-doctrine fleet battle: Amarr against Caldari, each side a mix of
  // snipers and brawlers so the fleet-movement doctrine's role bands read on
  // grid (brawlers orbit in close, snipers hold the back line). Authored for
  // the staged fight and never flown by the war brain. The Caldari sides reuse
  // the FC hulls already written above -- the FC fit is the same tank-only Rokh
  // and Moa whatever the line flies.
  MIXED_AMARR_BS_SNIPER: "alliance_war_mixed_amarr_bs_sniper",
  MIXED_AMARR_BS_BRAWLER: "alliance_war_mixed_amarr_bs_brawler",
  MIXED_AMARR_BS_FC: "alliance_war_mixed_amarr_bs_fc",
  MIXED_AMARR_CRU_SNIPER: "alliance_war_mixed_amarr_cru_sniper",
  MIXED_AMARR_CRU_BRAWLER: "alliance_war_mixed_amarr_cru_brawler",
  MIXED_AMARR_CRU_FC: "alliance_war_mixed_amarr_cru_fc",
  MIXED_CALDARI_BS_SNIPER: "alliance_war_mixed_caldari_bs_sniper",
  MIXED_CALDARI_BS_BRAWLER: "alliance_war_mixed_caldari_bs_brawler",
  MIXED_CALDARI_CRU_SNIPER: "alliance_war_mixed_caldari_cru_sniper",
  MIXED_CALDARI_CRU_BRAWLER: "alliance_war_mixed_caldari_cru_brawler",
  // Effort 2's two behaviour roles. Tackle is a frigate job by derivation --
  // a hull light enough to leave the formation and run one enemy down -- and
  // logi is a cruiser one, because a remote rep is a cruiser's powergrid.
  MIXED_AMARR_FRI_TACKLE: "alliance_war_mixed_amarr_fri_tackle",
  MIXED_AMARR_FRI_FC: "alliance_war_mixed_amarr_fri_fc",
  MIXED_AMARR_CRU_LOGI: "alliance_war_mixed_amarr_cru_logi",
  MIXED_CALDARI_FRI_TACKLE: "alliance_war_mixed_caldari_fri_tackle",
  MIXED_CALDARI_CRU_LOGI: "alliance_war_mixed_caldari_cru_logi",
});

const LOADOUT_IDS = Object.freeze(
  Object.fromEntries(
    Object.entries(PROFILE_IDS).map(([key, profileID]) => [key, `${profileID}_v1`]),
  ),
);

// What each doctrine is *for*, declared once instead of parsed out of its
// constant name.
//
// The names above cannot answer it. `FC_LINE_ROKH` is a line fit wearing a
// commander-shaped name and `MIXED_AMARR_BS_FC` carries the token at the other
// end, so a filter on `FC_` / `_FC` returns fourteen where twelve are meant --
// which is exactly what the painter guard in npcDoctrineFitIntegrity hit, and
// the `FC_LINE_` special case it grew will break again the next time a line fit
// is added under that prefix.
//
//   command    this hull leads a fleet: tank-only, no guns, and the FC fleet
//              supervisor clears it to paint whatever it called. Its fit must
//              carry a Target Painter or the clearance lights nothing.
//   fleetRole  the role fleetMovementDoctrine must derive from the fit, for the
//              doctrines whose own ID declares one. Null means "not asserted":
//              a commander has no guns to classify, and the war brain's own
//              hulls never fly in a fleet-formation context.
//
// `node server/scripts/reportDoctrineReach.js` prints what each fit actually
// derives to, and the sweep asserts the declared ones against it. Two undeclared
// fits sit close enough to the 30 km threshold to be worth knowing about --
// LINE_PHOENIX reaches 26.1 km and LINE_FEROX 22.4 km, so either would re-role
// on a charge change.
const FLEET_INTENT = Object.freeze({
  [PROFILE_IDS.ROKH]: { command: false, fleetRole: null },
  [PROFILE_IDS.RAVEN]: { command: false, fleetRole: null },
  [PROFILE_IDS.HYPERION]: { command: false, fleetRole: null },
  [PROFILE_IDS.MEGATHRON]: { command: false, fleetRole: null },
  [PROFILE_IDS.FC_ROKH]: { command: true, fleetRole: null },
  [PROFILE_IDS.FC_HYPERION]: { command: true, fleetRole: null },
  [PROFILE_IDS.FC_LINE_ROKH]: { command: false, fleetRole: null },
  [PROFILE_IDS.FC_LINE_HYPERION]: { command: false, fleetRole: null },
  [PROFILE_IDS.LINE_MERLIN]: { command: false, fleetRole: null },
  [PROFILE_IDS.FC_MERLIN]: { command: true, fleetRole: null },
  [PROFILE_IDS.LINE_INCURSUS]: { command: false, fleetRole: null },
  [PROFILE_IDS.FC_INCURSUS]: { command: true, fleetRole: null },
  [PROFILE_IDS.LINE_MOA]: { command: false, fleetRole: null },
  [PROFILE_IDS.FC_MOA]: { command: true, fleetRole: null },
  [PROFILE_IDS.LINE_THORAX]: { command: false, fleetRole: null },
  [PROFILE_IDS.FC_THORAX]: { command: true, fleetRole: null },
  [PROFILE_IDS.LINE_FEROX]: { command: false, fleetRole: null },
  [PROFILE_IDS.FC_FEROX]: { command: true, fleetRole: null },
  [PROFILE_IDS.LINE_BRUTIX]: { command: false, fleetRole: null },
  [PROFILE_IDS.FC_BRUTIX]: { command: true, fleetRole: null },
  [PROFILE_IDS.LINE_PHOENIX]: { command: false, fleetRole: null },
  [PROFILE_IDS.FC_PHOENIX]: { command: true, fleetRole: null },
  [PROFILE_IDS.LINE_MOROS]: { command: false, fleetRole: null },
  [PROFILE_IDS.FC_MOROS]: { command: true, fleetRole: null },
  [PROFILE_IDS.MIXED_AMARR_BS_SNIPER]: { command: false, fleetRole: "sniper" },
  [PROFILE_IDS.MIXED_AMARR_BS_BRAWLER]: { command: false, fleetRole: "brawler" },
  [PROFILE_IDS.MIXED_AMARR_BS_FC]: { command: true, fleetRole: null },
  [PROFILE_IDS.MIXED_AMARR_CRU_SNIPER]: { command: false, fleetRole: "sniper" },
  [PROFILE_IDS.MIXED_AMARR_CRU_BRAWLER]: { command: false, fleetRole: "brawler" },
  [PROFILE_IDS.MIXED_AMARR_CRU_FC]: { command: true, fleetRole: null },
  [PROFILE_IDS.MIXED_CALDARI_BS_SNIPER]: { command: false, fleetRole: "sniper" },
  [PROFILE_IDS.MIXED_CALDARI_BS_BRAWLER]: { command: false, fleetRole: "brawler" },
  [PROFILE_IDS.MIXED_CALDARI_CRU_SNIPER]: { command: false, fleetRole: "sniper" },
  [PROFILE_IDS.MIXED_CALDARI_CRU_BRAWLER]: { command: false, fleetRole: "brawler" },
  [PROFILE_IDS.MIXED_AMARR_FRI_TACKLE]: { command: false, fleetRole: "tackle" },
  [PROFILE_IDS.MIXED_AMARR_FRI_FC]: { command: true, fleetRole: null },
  [PROFILE_IDS.MIXED_AMARR_CRU_LOGI]: { command: false, fleetRole: "logi" },
  [PROFILE_IDS.MIXED_CALDARI_FRI_TACKLE]: { command: false, fleetRole: "tackle" },
  [PROFILE_IDS.MIXED_CALDARI_CRU_LOGI]: { command: false, fleetRole: "logi" },
});

// A table beside a table drifts, so this one refuses to load out of step with
// the profiles it describes. It runs at require time and costs nothing: a new
// profile with no declared intent is a load error naming the profile, not a
// filter that silently returns one row fewer.
{
  const declared = new Set(Object.keys(FLEET_INTENT));
  const missing = Object.values(PROFILE_IDS).filter((id) => !declared.has(id));
  const extra = [...declared].filter((id) => !Object.values(PROFILE_IDS).includes(id));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      "allianceWarDoctrineCatalog: FLEET_INTENT is out of step with PROFILE_IDS" +
      (missing.length > 0 ? ` -- undeclared: ${missing.join(", ")}` : "") +
      (extra.length > 0 ? ` -- unknown: ${extra.join(", ")}` : ""),
    );
  }
}

function getFleetIntent(profileID) {
  return FLEET_INTENT[String(profileID || "").trim()] || null;
}

/**
 * The loadout IDs of every commander fit, by declaration. This is what a test
 * asking "is this a commander" should call.
 */
function getCommandLoadoutIDs() {
  return Object.entries(FLEET_INTENT)
    .filter(([, intent]) => intent.command === true)
    .map(([profileID]) => `${profileID}_v1`);
}

// Bounty is the balance lever the POC is tuned on, and `verifyAllianceAi`
// asserts the shape of it: defence must out-gun raid without routing it, and
// the two alliances must be matched to each other. It is a declared strength
// figure rather than a pirate payout that came with an entity type.
//
// Ten hulls a side at these numbers is 9.5M of defence against 7.1M of raid --
// a defence wing that wins the average fight at its own structure and pays for
// it, rather than the 4.7-to-1 rout equal numbers of the old battlecruiser raid
// hulls would have produced. `allianceCombat.ROLE_WEIGHT` carries the same
// ratio into the fights nobody is watching.
const BOUNTY = Object.freeze({
  RAID_CALDARI: 700_000,
  RAID_GALLENTE: 720_000,
  DEFENCE: 950_000,
  // The FC hull is all tank and no guns, so its declared strength prices
  // what it takes to break, not what it deals. It never joins the brain's
  // paper fights -- FC fleets exist only through the test duel button.
  FC: 1_500_000,
  // The staged-battle classes. Declared strength scales with the hull, FC
  // variants roughly double their line for the same all-tank reason as above.
  // None of these join the brain's paper fights either.
  LINE_FRIGATE: 60_000,
  FC_FRIGATE: 120_000,
  LINE_CRUISER: 220_000,
  FC_CRUISER: 450_000,
  LINE_BATTLECRUISER: 420_000,
  FC_BATTLECRUISER: 850_000,
  LINE_DREADNOUGHT: 3_000_000,
  FC_DREADNOUGHT: 5_000_000,
  // The mixed-doctrine fleet battle. Declared strength scales with the hull,
  // and the FC variants price what they take to break, as above. These join no
  // brain paper fight either.
  MIXED_LINE_BATTLESHIP: 900_000,
  MIXED_FC_BATTLESHIP: 1_500_000,
  MIXED_LINE_CRUISER: 300_000,
  MIXED_FC_CRUISER: 450_000,
});

function doctrine(spec) {
  return defineDoctrine({
    doctrineRevision: ALLIANCE_WAR_DOCTRINE_REVISION,
    validationProfile: ALLIANCE_WAR_VALIDATION_PROFILE,
    equipmentBand: "elite",
    role: "combat",
    ...spec,
  });
}

// Built on first read, not at require time. Authoring by item name means
// resolving those names against the item registry, and `npcData` requires this
// file unconditionally — so building at module load would make every unit test
// that touches NPC data die on `no published item named "Drake"`, because the
// fast test lane runs with no static tables at all. The generated-row calls
// below only ever run once someone actually reads the NPC tables, by which
// point the registry is there.
let cachedDoctrines = null;

function buildDoctrines() {
  return Object.freeze([
  doctrine({
    doctrineID: "alliance_war_raid_rokh_v1",
    drones: ["Vespa I x5"],
    loadoutID: LOADOUT_IDS.ROKH,
    name: "Alliance Raid Rokh Fit",
    hull: "Rokh",
    modules: [
      "425mm Railgun II x8",
      "Large Shield Extender II x3",
      "Multispectrum Shield Hardener II x2",
      "100MN Afterburner II x1",
      "Magnetic Field Stabilizer II x2",
      // Eight large railguns and a hundred-megawatt afterburner is 808 MW over
      // what a Rokh makes. The reactor control is what pays for the eighth gun;
      // the alternative was flying seven.
      "Reactor Control Unit II x1",
      "Damage Control II x1",
    ],
    charges: {
      // Short-range rail ammo, because the raid closes to orbit range rather
      // than sniping: `allianceCombat.combatOverrides` orbits a raid at 7.5 km.
      "425mm Railgun II": "Javelin L x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_defence_raven_v1",
    drones: ["Vespa I x5"],
    loadoutID: LOADOUT_IDS.RAVEN,
    name: "Alliance Defence Raven Fit",
    hull: "Raven",
    modules: [
      "Cruise Missile Launcher II x6",
      "Large Shield Extender II x3",
      "Multispectrum Shield Hardener II x2",
      "100MN Afterburner II x1",
      "Ballistic Control System II x4",
      "Damage Control II x1",
    ],
    charges: {
      "Cruise Missile Launcher II": "Scourge Cruise Missile x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_raid_hyperion_v1",
    drones: ["Hammerhead I x5"],
    loadoutID: LOADOUT_IDS.HYPERION,
    name: "Alliance Raid Hyperion Fit",
    hull: "Hyperion",
    modules: [
      // Six, not seven: this build's Hyperion has six turret hardpoints, and
      // the doctrine validator refuses the seventh rather than dropping it.
      "Neutron Blaster Cannon II x6",
      "Large Shield Extender II x2",
      "100MN Afterburner II x1",
      "Magnetic Field Stabilizer II x5",
      "Damage Control II x1",
    ],
    charges: {
      "Neutron Blaster Cannon II": "Void L x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_defence_megathron_v1",
    drones: ["Hammerhead I x5"],
    loadoutID: LOADOUT_IDS.MEGATHRON,
    name: "Alliance Defence Megathron Fit",
    hull: "Megathron",
    modules: [
      "Neutron Blaster Cannon II x7",
      "Large Shield Extender II x2",
      "100MN Afterburner II x1",
      "Magnetic Field Stabilizer II x4",
      "Damage Control II x1",
    ],
    charges: {
      "Neutron Blaster Cannon II": "Void L x100",
    },
  }),
  // The two fleet commander hulls. Same ship the line flies, no guns: the FC's
  // job in an FC fleet is to be the anchor everyone forms on and the last thing
  // on the field to die. Every hardpoint that held a weapon holds tank instead.
  //
  // Every FC in this file also carries one target painter, and every FC fleet
  // supervisor lights it on the target the FC is calling — the one thing a
  // commander with no guns can do to the enemy that the whole line benefits
  // from at once. Where a spare mid existed it cost nothing; where the mids
  // were already full it cost one hardener, or on the Incursus one shield
  // extender. Target Painter II reaches 36 km optimal with 90 km of falloff,
  // which is past the flagship slot's distance from the called target at every
  // hull size in this catalog. Painting is a mid-slot job, so the FC's empty
  // high slots cannot pay for it.
  //
  // It does carry a microwarpdrive, which the first cut deliberately withheld
  // so the commander could not leave its line behind. That reasoning inverted
  // once the line started flying formation on the commander rather than at the
  // enemy: the FC is the ship the fleet's position is measured from, so an FC
  // that crawls is a fleet that crawls, and the line matches whatever it does.
  // `allianceFcFleet.applyFcSpeed` still holds the commander to its slowest
  // member's pace and still crawls it while anyone is out of tow -- it scales
  // the boosted speed now instead of overwriting it.
  doctrine({
    doctrineID: "alliance_war_fc_rokh_v1",
    drones: ["Vespa I x5"],
    loadoutID: LOADOUT_IDS.FC_ROKH,
    name: "Alliance Fleet Commander Rokh Fit",
    hull: "Rokh",
    // This build's Rokh is 8/7/4: every mid and low is tank, propulsion or the
    // painter, and the eight empty hardpoints are the point. The third hardener
    // is what the painter cost.
    modules: [
      "Large Shield Extender II x3",
      "Multispectrum Shield Hardener II x2",
      "Target Painter II x1",
      "500MN Microwarpdrive II x1",
      "Shield Power Relay II x3",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_fc_hyperion_v1",
    drones: ["Hammerhead I x5"],
    loadoutID: LOADOUT_IDS.FC_HYPERION,
    name: "Alliance Fleet Commander Hyperion Fit",
    hull: "Hyperion",
    // This build's Hyperion is 7/5/7. Shield-tanked like the rest of the
    // catalog, with the seven lows carrying the recharge. Five mids and the
    // painter makes five, so the second hardener is the one that went.
    modules: [
      "Large Shield Extender II x2",
      "Multispectrum Shield Hardener II x1",
      "Target Painter II x1",
      "500MN Microwarpdrive II x1",
      "Shield Power Relay II x6",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  // The line an FC fleet is made of: the raid fit, module for module, with the
  // 100MN afterburner traded for the 500MN microwarpdrive. Nothing else moves,
  // so the fleet still reads as the raid wing it is drawn from.
  doctrine({
    doctrineID: "alliance_war_fc_line_rokh_v1",
    drones: ["Vespa I x5"],
    loadoutID: LOADOUT_IDS.FC_LINE_ROKH,
    name: "Alliance FC Line Rokh Fit",
    hull: "Rokh",
    modules: [
      "425mm Railgun II x8",
      "Large Shield Extender II x3",
      "Multispectrum Shield Hardener II x2",
      "500MN Microwarpdrive II x1",
      "Magnetic Field Stabilizer II x2",
      "Reactor Control Unit II x1",
      "Damage Control II x1",
    ],
    charges: {
      "425mm Railgun II": "Javelin L x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_fc_line_hyperion_v1",
    drones: ["Hammerhead I x5"],
    loadoutID: LOADOUT_IDS.FC_LINE_HYPERION,
    name: "Alliance FC Line Hyperion Fit",
    hull: "Hyperion",
    modules: [
      "Neutron Blaster Cannon II x6",
      "Large Shield Extender II x2",
      "500MN Microwarpdrive II x1",
      "Magnetic Field Stabilizer II x5",
      "Damage Control II x1",
    ],
    charges: {
      "Neutron Blaster Cannon II": "Void L x100",
    },
  }),
  // ------------------------------------------------------------------------
  // The staged-battle classes: frigate, cruiser, battlecruiser, dreadnought.
  // Same doctrine shape at every size -- Caldari rails, Gallente blasters,
  // shield tank, a prop mod on the line and an all-tank FC. Slot and hardpoint
  // counts are whatever the validator accepted, not whatever memory said.
  // ------------------------------------------------------------------------
  doctrine({
    doctrineID: "alliance_war_line_merlin_v1",
    loadoutID: LOADOUT_IDS.LINE_MERLIN,
    name: "Alliance Line Merlin Fit",
    hull: "Merlin",
    modules: [
      "125mm Railgun II x3",
      "5MN Microwarpdrive II x1",
      // Three rails, the prop mod and two extenders is the frigate's whole
      // CPU budget; a hardener on top was 8.4 tf over.
      "Small Shield Extender II x2",
      "Magnetic Field Stabilizer II x2",
      "Damage Control II x1",
    ],
    charges: {
      "125mm Railgun II": "Javelin S x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_fc_merlin_v1",
    loadoutID: LOADOUT_IDS.FC_MERLIN,
    name: "Alliance Fleet Commander Merlin Fit",
    hull: "Merlin",
    // Four mids, and the painter takes the hardener's. The frigate FC is the
    // one hull in the catalog that ends up with no hardener at all; two lows
    // of shield recharge and the damage control are the whole tank.
    modules: [
      "5MN Microwarpdrive II x1",
      "Small Shield Extender II x2",
      "Target Painter II x1",
      "Shield Power Relay II x2",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_line_incursus_v1",
    drones: ["Hobgoblin I x1"],
    loadoutID: LOADOUT_IDS.LINE_INCURSUS,
    name: "Alliance Line Incursus Fit",
    hull: "Incursus",
    modules: [
      // Ion, not Neutron: the Incursus makes 168.75 tf and the neutron fit
      // wanted 224. Same Void ammo, one magstab fewer, one extender fewer.
      "Light Ion Blaster II x3",
      "5MN Microwarpdrive II x1",
      "Small Shield Extender II x1",
      "Magnetic Field Stabilizer II x2",
      "Damage Control II x1",
    ],
    charges: {
      "Light Ion Blaster II": "Void S x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_fc_incursus_v1",
    drones: ["Hobgoblin I x1"],
    loadoutID: LOADOUT_IDS.FC_INCURSUS,
    name: "Alliance Fleet Commander Incursus Fit",
    hull: "Incursus",
    // Three mids and no hardener to give up, so the painter costs the second
    // shield extender.
    modules: [
      "5MN Microwarpdrive II x1",
      "Small Shield Extender II x1",
      "Target Painter II x1",
      "Shield Power Relay II x3",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_line_moa_v1",
    drones: ["Hornet I x3"],
    loadoutID: LOADOUT_IDS.LINE_MOA,
    name: "Alliance Line Moa Fit",
    hull: "Moa",
    modules: [
      "250mm Railgun II x5",
      "50MN Microwarpdrive II x1",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener II x1",
      "Magnetic Field Stabilizer II x1",
      // Five 250mm rails outdraw the Moa's reactor by 86 MW, and the
      // microwarpdrive draws 110 MW more than the afterburner it replaced. Two
      // reactor controls pay for both; the second one costs the fifth gun's
      // damage mod, which is the cheaper half of the trade.
      "Reactor Control Unit II x2",
      "Damage Control II x1",
    ],
    charges: {
      "250mm Railgun II": "Javelin M x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_fc_moa_v1",
    drones: ["Hornet I x3"],
    loadoutID: LOADOUT_IDS.FC_MOA,
    name: "Alliance Fleet Commander Moa Fit",
    hull: "Moa",
    // Five mids against four of tank and propulsion: the painter went into the
    // slot that was already spare, so this FC gave up nothing for it.
    modules: [
      "50MN Microwarpdrive II x1",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener II x1",
      "Target Painter II x1",
      "Shield Power Relay II x3",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_line_thorax_v1",
    drones: ["Hammerhead I x5"],
    loadoutID: LOADOUT_IDS.LINE_THORAX,
    name: "Alliance Line Thorax Fit",
    hull: "Thorax",
    modules: [
      "Heavy Neutron Blaster II x5",
      // The compact microwarpdrive, not the tech two: 135 MW against 165, and
      // the 30 MW is what keeps the fifth blaster on the hull.
      "50MN Y-T8 Compact Microwarpdrive x1",
      "Medium Shield Extender II x2",
      "Magnetic Field Stabilizer II x2",
      "Reactor Control Unit II x1",
      "Damage Control II x1",
    ],
    charges: {
      "Heavy Neutron Blaster II": "Void M x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_fc_thorax_v1",
    drones: ["Hammerhead I x5"],
    loadoutID: LOADOUT_IDS.FC_THORAX,
    name: "Alliance Fleet Commander Thorax Fit",
    hull: "Thorax",
    // Spare mid, free painter.
    modules: [
      "50MN Microwarpdrive II x1",
      "Medium Shield Extender II x2",
      "Target Painter II x1",
      "Shield Power Relay II x3",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_line_ferox_v1",
    drones: ["Hornet I x5"],
    loadoutID: LOADOUT_IDS.LINE_FEROX,
    name: "Alliance Line Ferox Fit",
    hull: "Ferox",
    modules: [
      "250mm Railgun II x6",
      "50MN Y-T8 Compact Microwarpdrive x1",
      "Large Shield Extender II x2",
      "Multispectrum Shield Hardener II x2",
      "Magnetic Field Stabilizer II x1",
      // Six rails and two large extenders were already 128 MW over the Ferox's
      // reactor on an afterburner. The compact microwarpdrive and a second
      // reactor control cover the swap without dropping a gun; the bill is one
      // damage mod.
      "Reactor Control Unit II x2",
      "Damage Control II x1",
    ],
    charges: {
      "250mm Railgun II": "Javelin M x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_fc_ferox_v1",
    drones: ["Hornet I x5"],
    loadoutID: LOADOUT_IDS.FC_FEROX,
    name: "Alliance Fleet Commander Ferox Fit",
    hull: "Ferox",
    // Six mids, five used: spare mid, free painter.
    modules: [
      "50MN Microwarpdrive II x1",
      "Large Shield Extender II x2",
      "Multispectrum Shield Hardener II x2",
      "Target Painter II x1",
      "Shield Power Relay II x3",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_line_brutix_v1",
    drones: ["Hammerhead I x5"],
    loadoutID: LOADOUT_IDS.LINE_BRUTIX,
    name: "Alliance Line Brutix Fit",
    hull: "Brutix",
    modules: [
      "Heavy Neutron Blaster II x6",
      "50MN Microwarpdrive II x1",
      "Large Shield Extender II x2",
      "Magnetic Field Stabilizer II x3",
      // 32 MW short of six neutrons and two large extenders; the reactor
      // control closes the gap where a fourth magstab would not fit. The
      // Brutix is the one hull of the four that took the tech two
      // microwarpdrive without giving anything else up.
      "Reactor Control Unit II x1",
      "Damage Control II x1",
    ],
    charges: {
      "Heavy Neutron Blaster II": "Void M x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_fc_brutix_v1",
    drones: ["Hammerhead I x5"],
    loadoutID: LOADOUT_IDS.FC_BRUTIX,
    name: "Alliance Fleet Commander Brutix Fit",
    hull: "Brutix",
    // Spare mid, free painter.
    modules: [
      "50MN Microwarpdrive II x1",
      "Large Shield Extender II x2",
      "Target Painter II x1",
      "Shield Power Relay II x4",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  // The dreadnoughts keep no prop mod, which is the one place the
  // microwarpdrive sweep stops. A 500MN does validate on both hulls, but it
  // costs a hardener and buys very little against capital mass, and a
  // dreadnought at 70 m/s is the hull doing what a dreadnought does. Neither
  // side needs to close anyway: the Moros reaches 35 km and the Phoenix throws
  // XL torpedoes, so the engagement range the supervisor derives from those
  // weapons is already inside what they can hold.
  doctrine({
    doctrineID: "alliance_war_line_phoenix_v1",
    loadoutID: LOADOUT_IDS.LINE_PHOENIX,
    name: "Alliance Line Phoenix Fit",
    hull: "Phoenix",
    modules: [
      "XL Torpedo Launcher I x3",
      "Capital Shield Extender I x2",
      "Multispectrum Shield Hardener II x2",
      "Ballistic Control System II x2",
      "Damage Control II x1",
    ],
    charges: {
      "XL Torpedo Launcher I": "Scourge XL Torpedo x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_fc_phoenix_v1",
    loadoutID: LOADOUT_IDS.FC_PHOENIX,
    name: "Alliance Fleet Commander Phoenix Fit",
    hull: "Phoenix",
    // Seven mids against five of tank: two were spare, and the painter takes
    // one of them.
    modules: [
      "Capital Shield Extender I x3",
      "Multispectrum Shield Hardener II x2",
      "Target Painter II x1",
      "Shield Power Relay II x2",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_line_moros_v1",
    loadoutID: LOADOUT_IDS.LINE_MOROS,
    name: "Alliance Line Moros Fit",
    hull: "Moros",
    modules: [
      "Ion Siege Blaster I x3",
      "Capital Shield Extender I x2",
      "Multispectrum Shield Hardener II x1",
      "Magnetic Field Stabilizer II x2",
      "Damage Control II x1",
    ],
    charges: {
      "Ion Siege Blaster I": "Antimatter Charge XL x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_fc_moros_v1",
    loadoutID: LOADOUT_IDS.FC_MOROS,
    name: "Alliance Fleet Commander Moros Fit",
    hull: "Moros",
    // Spare mid, free painter.
    modules: [
      "Capital Shield Extender I x2",
      "Multispectrum Shield Hardener II x1",
      "Target Painter II x1",
      "Shield Power Relay II x2",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  // ------------------------------------------------------------------------
  // The mixed-doctrine fleet battle: Amarr against Caldari, each side a mix of
  // snipers and brawlers. The fleet-movement doctrine reads the role off the
  // fit, so the brawler is the short-range weapon and the sniper the long one:
  // Amarr pulse vs beam, Caldari torpedoes vs rails. Same hulls at cruiser size
  // with the weapon shrunk one step. All shield-tanked like the rest of the
  // catalog, prop mod on the line so it can form up on its commander, and a
  // tank-only FC per side. These exist for the staged fights and never join the
  // war brain.
  // ------------------------------------------------------------------------
  doctrine({
    doctrineID: "alliance_war_mixed_amarr_bs_sniper_v1",
    drones: ["Infiltrator I x5"],
    loadoutID: LOADOUT_IDS.MIXED_AMARR_BS_SNIPER,
    name: "Alliance Mixed Amarr Battleship Sniper Fit",
    hull: "Apocalypse",
    modules: [
      "Mega Beam Laser II x8",
      "Large Shield Extender II x2",
      "Multispectrum Shield Hardener II x1",
      "500MN Microwarpdrive II x1",
      "Heat Sink II x2",
      // Eight beams and the shield tank overdraw the Apocalypse's CPU; the
      // co-processor is what keeps all eight guns on the hull.
      "Co-Processor II x1",
      "Reactor Control Unit II x2",
      "Damage Control II x1",
    ],
    charges: {
      "Mega Beam Laser II": "Aurora L x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_amarr_bs_brawler_v1",
    drones: ["Infiltrator I x5"],
    loadoutID: LOADOUT_IDS.MIXED_AMARR_BS_BRAWLER,
    name: "Alliance Mixed Amarr Battleship Brawler Fit",
    hull: "Abaddon",
    modules: [
      "Mega Pulse Laser II x8",
      "Large Shield Extender II x2",
      "Multispectrum Shield Hardener II x1",
      "500MN Microwarpdrive II x1",
      "Heat Sink II x2",
      "Co-Processor II x1",
      "Reactor Control Unit II x2",
      "Damage Control II x1",
    ],
    charges: {
      // Crystals, not rounds: a pulse laser degrades one and keeps firing, so
      // this is a spare set rather than a magazine. See
      // doctrineAuthoring.resolveChargeLoadQuantity for the same rule applied to
      // the generated regional doctrines.
      "Mega Pulse Laser II": "Multifrequency L x8",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_amarr_bs_fc_v1",
    drones: ["Infiltrator I x5"],
    loadoutID: LOADOUT_IDS.MIXED_AMARR_BS_FC,
    name: "Alliance Mixed Amarr Battleship FC Fit",
    hull: "Apocalypse",
    // Four mids, all four spoken for, so the painter costs the hardener — the
    // same trade the Caldari FCs made one hull class up.
    modules: [
      "Large Shield Extender II x2",
      "Target Painter II x1",
      "500MN Microwarpdrive II x1",
      "Shield Power Relay II x5",
      "Co-Processor II x1",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_amarr_cru_sniper_v1",
    drones: ["Acolyte I x5"],
    loadoutID: LOADOUT_IDS.MIXED_AMARR_CRU_SNIPER,
    name: "Alliance Mixed Amarr Cruiser Sniper Fit",
    hull: "Omen",
    modules: [
      "Heavy Beam Laser II x5",
      "Medium Shield Extender II x1",
      "Multispectrum Shield Hardener II x1",
      "50MN Microwarpdrive II x1",
      "Heat Sink II x2",
      "Reactor Control Unit II x1",
      "Damage Control II x1",
    ],
    charges: {
      "Heavy Beam Laser II": "Aurora M x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_amarr_cru_brawler_v1",
    drones: ["Acolyte I x5"],
    loadoutID: LOADOUT_IDS.MIXED_AMARR_CRU_BRAWLER,
    name: "Alliance Mixed Amarr Cruiser Brawler Fit",
    hull: "Omen",
    modules: [
      "Heavy Pulse Laser II x5",
      "Medium Shield Extender II x1",
      "Multispectrum Shield Hardener II x1",
      "50MN Microwarpdrive II x1",
      "Heat Sink II x2",
      "Reactor Control Unit II x1",
      "Damage Control II x1",
    ],
    charges: {
      "Heavy Pulse Laser II": "Multifrequency M x6",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_amarr_cru_fc_v1",
    drones: ["Acolyte I x5"],
    loadoutID: LOADOUT_IDS.MIXED_AMARR_CRU_FC,
    name: "Alliance Mixed Amarr Cruiser FC Fit",
    hull: "Omen",
    // Three mids: extender, drive, painter. The hardener is what it cost.
    modules: [
      "Medium Shield Extender II x1",
      "Target Painter II x1",
      "50MN Microwarpdrive II x1",
      "Shield Power Relay II x3",
      "Damage Control II x1",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_caldari_bs_sniper_v1",
    drones: ["Vespa I x5"],
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_BS_SNIPER,
    name: "Alliance Mixed Caldari Battleship Sniper Fit",
    hull: "Rokh",
    modules: [
      "425mm Railgun II x8",
      "Large Shield Extender II x3",
      "Multispectrum Shield Hardener II x2",
      "500MN Microwarpdrive II x1",
      "Magnetic Field Stabilizer II x2",
      "Reactor Control Unit II x1",
      "Damage Control II x1",
    ],
    charges: {
      // Antimatter is *short*-range rail ammo -- weaponRangeMultiplier 0.5, the
      // shortest of the standard large rail charges -- and this fit reads as a
      // sniper on falloff rather than on optimal. Measured
      // (`node server/scripts/reportDoctrineReach.js`): the gun's 51.8 km base
      // optimal halves to 28.5 km fitted, falloff stays at 21.6 km, so reach is
      // 50.1 km against a 30 km SNIPER_RANGE_THRESHOLD_METERS. It holds the back
      // line, and it is accurate for the first 28.5 km of it.
      //
      // That gap is deliberate but it is not free: line separation is the `min`
      // of the two fleets' derived ranges, so this one charge is what pins the
      // mixed battleship duel at ~23 km against an Apocalypse reaching 95 km on
      // optimal alone. Spike L (multiplier 1.8) is the long-range trade if the
      // fight should open up; it costs most of the damage.
      "425mm Railgun II": "Antimatter Charge L x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_caldari_bs_brawler_v1",
    drones: ["Vespa I x5"],
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_BS_BRAWLER,
    name: "Alliance Mixed Caldari Battleship Brawler Fit",
    hull: "Raven",
    modules: [
      // Torpedoes are the Caldari close-range weapon: short flight, big hit.
      "Torpedo Launcher II x6",
      "Large Shield Extender II x3",
      "Multispectrum Shield Hardener II x2",
      "500MN Microwarpdrive II x1",
      "Ballistic Control System II x4",
      "Damage Control II x1",
    ],
    charges: {
      "Torpedo Launcher II": "Scourge Torpedo x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_caldari_cru_sniper_v1",
    drones: ["Hornet I x3"],
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_CRU_SNIPER,
    name: "Alliance Mixed Caldari Cruiser Sniper Fit",
    hull: "Moa",
    modules: [
      "250mm Railgun II x5",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener II x1",
      "50MN Microwarpdrive II x1",
      "Magnetic Field Stabilizer II x1",
      "Reactor Control Unit II x2",
      "Damage Control II x1",
    ],
    charges: {
      "250mm Railgun II": "Iron Charge M x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_caldari_cru_brawler_v1",
    drones: ["Hornet I x2"],
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_CRU_BRAWLER,
    name: "Alliance Mixed Caldari Cruiser Brawler Fit",
    hull: "Caracal",
    modules: [
      // Heavy assault missiles: the medium-slot short-range missile fit, so the
      // doctrine reads brawler against the rail snipers above.
      "Heavy Assault Missile Launcher II x5",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener II x1",
      "50MN Microwarpdrive II x1",
      "Ballistic Control System II x2",
      "Damage Control II x1",
    ],
    charges: {
      "Heavy Assault Missile Launcher II": "Scourge Heavy Assault Missile x100",
    },
  }),

  // ---------------------------------------------------------------------
  // Effort 2: tackle and logi
  // ---------------------------------------------------------------------
  //
  // Both roles derive from the fit rather than from these IDs. A tackler is a
  // frigate-sized hull carrying a point, a scram or a web; a logi is anything
  // carrying a remote rep, whatever else it has. The `fleetRole` declared in
  // FLEET_INTENT above asserts what these fits should read as, and the
  // doctrine sweep checks it -- so a fit that loses its scrambler to a CPU
  // squeeze fails a test rather than quietly flying as a brawler.

  doctrine({
    doctrineID: "alliance_war_mixed_amarr_fri_tackle_v1",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_FRI_TACKLE,
    name: "Alliance Mixed Amarr Frigate Tackle Fit",
    hull: "Executioner",
    modules: [
      // One gun. Three mids of tackle and a drive is the whole point of the
      // hull, and a second laser is 1.6 tf the fit does not have.
      "Small Focused Pulse Laser II x1",
      "5MN Microwarpdrive II x1",
      "Warp Scrambler II x1",
      "Stasis Webifier II x1",
      "Damage Control II x1",
      "Heat Sink II x1",
    ],
    charges: {
      "Small Focused Pulse Laser II": "Multifrequency S x6",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_amarr_fri_fc_v1",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_FRI_FC,
    name: "Alliance Mixed Amarr Frigate FC Fit",
    // Tank and a painter, no guns: the commander fit every fleet's leader
    // flies. Caldari's frigate fleet reuses the Merlin FC that already exists.
    hull: "Executioner",
    modules: [
      "Target Painter II x1",
      "5MN Microwarpdrive II x1",
      "Small Shield Extender II x1",
      "Damage Control II x1",
      "Multispectrum Coating II x2",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_amarr_cru_logi_v1",
    drones: ["Acolyte I x4"],
    loadoutID: LOADOUT_IDS.MIXED_AMARR_CRU_LOGI,
    name: "Alliance Mixed Amarr Cruiser Logi Fit",
    hull: "Augoror",
    modules: [
      // Medium reps, not large: a pair of large remote armour repairers is
      // 1,488 MW on an 812 MW hull.
      "Medium Remote Armor Repairer II x2",
      "50MN Microwarpdrive II x1",
      "Cap Recharger II x2",
      "Damage Control II x1",
      "Capacitor Power Relay II x2",
    ],
    charges: {},
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_caldari_fri_tackle_v1",
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_FRI_TACKLE,
    name: "Alliance Mixed Caldari Frigate Tackle Fit",
    hull: "Merlin",
    modules: [
      "125mm Railgun II x2",
      "5MN Microwarpdrive II x1",
      "Warp Scrambler II x1",
      "Stasis Webifier II x1",
      "Small Shield Extender II x1",
      "Damage Control II x1",
      "Magnetic Field Stabilizer II x1",
    ],
    charges: {
      // Antimatter, not the Javelin the Merlin line fit carries. A tackler
      // fights at scram range and wants the damage, not the reach.
      "125mm Railgun II": "Antimatter Charge S x100",
    },
  }),
  doctrine({
    doctrineID: "alliance_war_mixed_caldari_cru_logi_v1",
    drones: ["Hornet I x4"],
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_CRU_LOGI,
    name: "Alliance Mixed Caldari Cruiser Logi Fit",
    hull: "Osprey",
    modules: [
      "Medium Remote Shield Booster II x2",
      "50MN Microwarpdrive II x1",
      "Medium Shield Extender II x1",
      "Cap Recharger II x1",
      "Damage Control II x1",
      "Power Diagnostic System II x1",
    ],
    charges: {},
  }),
  ]);
}

function getAllianceWarDoctrines() {
  if (!cachedDoctrines) {
    cachedDoctrines = buildDoctrines();
  }
  return cachedDoctrines;
}

// Weapons live, and the think cadence of the doctrine the hull actually flies.
// The alliance AI overrides movement and aggression per role on every hull it
// spawns (`allianceCombat.combatOverrides`), so what a profile contributes here
// is the cadence, the weapon defaults and the bracket the client draws.
const PROFILE_METADATA = Object.freeze({
  [PROFILE_IDS.ROKH]: {
    hullName: "Rokh",
    loadoutID: LOADOUT_IDS.ROKH,
    name: "Alliance Raid Rokh",
    aliases: ["alliance raid rokh", "alliance raid caldari", "alliance rokh"],
    behaviorProfileID: "guristas_large_missile_kiter",
    bounty: BOUNTY.RAID_CALDARI,
    spawnDistanceMeters: 35_000,
  },
  [PROFILE_IDS.RAVEN]: {
    hullName: "Raven",
    loadoutID: LOADOUT_IDS.RAVEN,
    name: "Alliance Defence Raven",
    aliases: ["alliance defence raven", "alliance defense raven", "alliance raven"],
    behaviorProfileID: "guristas_large_missile_kiter",
    bounty: BOUNTY.DEFENCE,
    spawnDistanceMeters: 35_000,
  },
  [PROFILE_IDS.HYPERION]: {
    hullName: "Hyperion",
    loadoutID: LOADOUT_IDS.HYPERION,
    name: "Alliance Raid Hyperion",
    aliases: ["alliance raid hyperion", "alliance raid gallente", "alliance hyperion"],
    behaviorProfileID: "serpentis_large_blaster_brawler",
    bounty: BOUNTY.RAID_GALLENTE,
    spawnDistanceMeters: 23_000,
  },
  [PROFILE_IDS.MEGATHRON]: {
    hullName: "Megathron",
    loadoutID: LOADOUT_IDS.MEGATHRON,
    name: "Alliance Defence Megathron",
    aliases: ["alliance defence megathron", "alliance defense megathron", "alliance megathron"],
    behaviorProfileID: "serpentis_large_blaster_brawler",
    bounty: BOUNTY.DEFENCE,
    spawnDistanceMeters: 23_000,
  },
  // The FC hulls keep their racial behaviour profile for cadence, but the FC
  // fleet supervisor overrides movement and targeting on every hull it runs,
  // and a gunless fit makes the weapon defaults moot.
  [PROFILE_IDS.FC_ROKH]: {
    hullName: "Rokh",
    loadoutID: LOADOUT_IDS.FC_ROKH,
    name: "Alliance Fleet Commander Rokh",
    aliases: ["alliance fc rokh", "alliance fleet commander rokh"],
    behaviorProfileID: "guristas_large_missile_kiter",
    bounty: BOUNTY.FC,
    spawnDistanceMeters: 35_000,
  },
  [PROFILE_IDS.FC_HYPERION]: {
    hullName: "Hyperion",
    loadoutID: LOADOUT_IDS.FC_HYPERION,
    name: "Alliance Fleet Commander Hyperion",
    aliases: ["alliance fc hyperion", "alliance fleet commander hyperion"],
    behaviorProfileID: "serpentis_large_blaster_brawler",
    bounty: BOUNTY.FC,
    spawnDistanceMeters: 23_000,
  },
  [PROFILE_IDS.FC_LINE_ROKH]: {
    hullName: "Rokh",
    loadoutID: LOADOUT_IDS.FC_LINE_ROKH,
    name: "Alliance FC Line Rokh",
    aliases: ["alliance fc line rokh", "alliance fc line caldari"],
    behaviorProfileID: "guristas_large_missile_kiter",
    bounty: BOUNTY.RAID_CALDARI,
    spawnDistanceMeters: 35_000,
  },
  [PROFILE_IDS.FC_LINE_HYPERION]: {
    hullName: "Hyperion",
    loadoutID: LOADOUT_IDS.FC_LINE_HYPERION,
    name: "Alliance FC Line Hyperion",
    aliases: ["alliance fc line hyperion", "alliance fc line gallente"],
    behaviorProfileID: "serpentis_large_blaster_brawler",
    bounty: BOUNTY.RAID_GALLENTE,
    spawnDistanceMeters: 23_000,
  },
  // The staged-battle classes. Behaviour profiles match the weapon size --
  // small/medium/large kiter and brawler variants all exist in the behaviour
  // table -- and the staged fights override movement and targeting anyway.
  [PROFILE_IDS.LINE_MERLIN]: {
    hullName: "Merlin",
    loadoutID: LOADOUT_IDS.LINE_MERLIN,
    name: "Alliance Line Merlin",
    aliases: ["alliance line merlin"],
    behaviorProfileID: "guristas_small_missile_kiter",
    bounty: BOUNTY.LINE_FRIGATE,
    spawnDistanceMeters: 15_000,
  },
  [PROFILE_IDS.FC_MERLIN]: {
    hullName: "Merlin",
    loadoutID: LOADOUT_IDS.FC_MERLIN,
    name: "Alliance Fleet Commander Merlin",
    aliases: ["alliance fc merlin"],
    behaviorProfileID: "guristas_small_missile_kiter",
    bounty: BOUNTY.FC_FRIGATE,
    spawnDistanceMeters: 15_000,
  },
  [PROFILE_IDS.LINE_INCURSUS]: {
    hullName: "Incursus",
    loadoutID: LOADOUT_IDS.LINE_INCURSUS,
    name: "Alliance Line Incursus",
    aliases: ["alliance line incursus"],
    behaviorProfileID: "serpentis_small_blaster_brawler",
    bounty: BOUNTY.LINE_FRIGATE,
    spawnDistanceMeters: 15_000,
  },
  [PROFILE_IDS.FC_INCURSUS]: {
    hullName: "Incursus",
    loadoutID: LOADOUT_IDS.FC_INCURSUS,
    name: "Alliance Fleet Commander Incursus",
    aliases: ["alliance fc incursus"],
    behaviorProfileID: "serpentis_small_blaster_brawler",
    bounty: BOUNTY.FC_FRIGATE,
    spawnDistanceMeters: 15_000,
  },
  [PROFILE_IDS.LINE_MOA]: {
    hullName: "Moa",
    loadoutID: LOADOUT_IDS.LINE_MOA,
    name: "Alliance Line Moa",
    aliases: ["alliance line moa"],
    behaviorProfileID: "guristas_medium_missile_kiter",
    bounty: BOUNTY.LINE_CRUISER,
    spawnDistanceMeters: 20_000,
  },
  [PROFILE_IDS.FC_MOA]: {
    hullName: "Moa",
    loadoutID: LOADOUT_IDS.FC_MOA,
    name: "Alliance Fleet Commander Moa",
    aliases: ["alliance fc moa"],
    behaviorProfileID: "guristas_medium_missile_kiter",
    bounty: BOUNTY.FC_CRUISER,
    spawnDistanceMeters: 20_000,
  },
  [PROFILE_IDS.LINE_THORAX]: {
    hullName: "Thorax",
    loadoutID: LOADOUT_IDS.LINE_THORAX,
    name: "Alliance Line Thorax",
    aliases: ["alliance line thorax"],
    behaviorProfileID: "serpentis_medium_blaster_brawler",
    bounty: BOUNTY.LINE_CRUISER,
    spawnDistanceMeters: 20_000,
  },
  [PROFILE_IDS.FC_THORAX]: {
    hullName: "Thorax",
    loadoutID: LOADOUT_IDS.FC_THORAX,
    name: "Alliance Fleet Commander Thorax",
    aliases: ["alliance fc thorax"],
    behaviorProfileID: "serpentis_medium_blaster_brawler",
    bounty: BOUNTY.FC_CRUISER,
    spawnDistanceMeters: 20_000,
  },
  [PROFILE_IDS.LINE_FEROX]: {
    hullName: "Ferox",
    loadoutID: LOADOUT_IDS.LINE_FEROX,
    name: "Alliance Line Ferox",
    aliases: ["alliance line ferox"],
    behaviorProfileID: "guristas_medium_missile_kiter",
    bounty: BOUNTY.LINE_BATTLECRUISER,
    spawnDistanceMeters: 25_000,
  },
  [PROFILE_IDS.FC_FEROX]: {
    hullName: "Ferox",
    loadoutID: LOADOUT_IDS.FC_FEROX,
    name: "Alliance Fleet Commander Ferox",
    aliases: ["alliance fc ferox"],
    behaviorProfileID: "guristas_medium_missile_kiter",
    bounty: BOUNTY.FC_BATTLECRUISER,
    spawnDistanceMeters: 25_000,
  },
  [PROFILE_IDS.LINE_BRUTIX]: {
    hullName: "Brutix",
    loadoutID: LOADOUT_IDS.LINE_BRUTIX,
    name: "Alliance Line Brutix",
    aliases: ["alliance line brutix"],
    behaviorProfileID: "serpentis_medium_blaster_brawler",
    bounty: BOUNTY.LINE_BATTLECRUISER,
    spawnDistanceMeters: 25_000,
  },
  [PROFILE_IDS.FC_BRUTIX]: {
    hullName: "Brutix",
    loadoutID: LOADOUT_IDS.FC_BRUTIX,
    name: "Alliance Fleet Commander Brutix",
    aliases: ["alliance fc brutix"],
    behaviorProfileID: "serpentis_medium_blaster_brawler",
    bounty: BOUNTY.FC_BATTLECRUISER,
    spawnDistanceMeters: 25_000,
  },
  [PROFILE_IDS.LINE_PHOENIX]: {
    hullName: "Phoenix",
    loadoutID: LOADOUT_IDS.LINE_PHOENIX,
    name: "Alliance Line Phoenix",
    aliases: ["alliance line phoenix"],
    behaviorProfileID: "guristas_large_missile_kiter",
    bounty: BOUNTY.LINE_DREADNOUGHT,
    spawnDistanceMeters: 40_000,
  },
  [PROFILE_IDS.FC_PHOENIX]: {
    hullName: "Phoenix",
    loadoutID: LOADOUT_IDS.FC_PHOENIX,
    name: "Alliance Fleet Commander Phoenix",
    aliases: ["alliance fc phoenix"],
    behaviorProfileID: "guristas_large_missile_kiter",
    bounty: BOUNTY.FC_DREADNOUGHT,
    spawnDistanceMeters: 40_000,
  },
  [PROFILE_IDS.LINE_MOROS]: {
    hullName: "Moros",
    loadoutID: LOADOUT_IDS.LINE_MOROS,
    name: "Alliance Line Moros",
    aliases: ["alliance line moros"],
    behaviorProfileID: "serpentis_large_blaster_brawler",
    bounty: BOUNTY.LINE_DREADNOUGHT,
    spawnDistanceMeters: 40_000,
  },
  [PROFILE_IDS.FC_MOROS]: {
    hullName: "Moros",
    loadoutID: LOADOUT_IDS.FC_MOROS,
    name: "Alliance Fleet Commander Moros",
    aliases: ["alliance fc moros"],
    behaviorProfileID: "serpentis_large_blaster_brawler",
    bounty: BOUNTY.FC_DREADNOUGHT,
    spawnDistanceMeters: 40_000,
  },
  // The mixed-doctrine fleet battle: Amarr lasers against Caldari hybrids, each
  // side a mix of snipers and brawlers. Behaviour profiles match the weapon
  // family -- the staged fight overrides movement and targeting anyway, so the
  // profile only carries cadence and the client's bracket.
  [PROFILE_IDS.MIXED_AMARR_BS_SNIPER]: {
    hullName: "Apocalypse",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_BS_SNIPER,
    name: "Alliance Mixed Amarr Battleship Sniper",
    aliases: ["alliance mixed amarr battleship sniper", "alliance mixed amarr bs sniper"],
    behaviorProfileID: "parity_blood_raider_large_beam_line",
    bounty: BOUNTY.MIXED_LINE_BATTLESHIP,
    spawnDistanceMeters: 35_000,
  },
  [PROFILE_IDS.MIXED_AMARR_BS_BRAWLER]: {
    hullName: "Abaddon",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_BS_BRAWLER,
    name: "Alliance Mixed Amarr Battleship Brawler",
    aliases: ["alliance mixed amarr battleship brawler", "alliance mixed amarr bs brawler"],
    behaviorProfileID: "sansha_large_pulse_line",
    bounty: BOUNTY.MIXED_LINE_BATTLESHIP,
    spawnDistanceMeters: 23_000,
  },
  [PROFILE_IDS.MIXED_AMARR_BS_FC]: {
    hullName: "Apocalypse",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_BS_FC,
    name: "Alliance Mixed Amarr Battleship FC",
    aliases: ["alliance mixed amarr battleship fc", "alliance mixed amarr bs fc"],
    behaviorProfileID: "parity_blood_raider_large_beam_line",
    bounty: BOUNTY.MIXED_FC_BATTLESHIP,
    spawnDistanceMeters: 35_000,
  },
  [PROFILE_IDS.MIXED_AMARR_CRU_SNIPER]: {
    hullName: "Omen",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_CRU_SNIPER,
    name: "Alliance Mixed Amarr Cruiser Sniper",
    aliases: ["alliance mixed amarr cruiser sniper", "alliance mixed amarr cru sniper"],
    behaviorProfileID: "parity_blood_raider_medium_beam_line",
    bounty: BOUNTY.MIXED_LINE_CRUISER,
    spawnDistanceMeters: 20_000,
  },
  [PROFILE_IDS.MIXED_AMARR_CRU_BRAWLER]: {
    hullName: "Omen",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_CRU_BRAWLER,
    name: "Alliance Mixed Amarr Cruiser Brawler",
    aliases: ["alliance mixed amarr cruiser brawler", "alliance mixed amarr cru brawler"],
    behaviorProfileID: "sansha_medium_pulse_line",
    bounty: BOUNTY.MIXED_LINE_CRUISER,
    spawnDistanceMeters: 15_000,
  },
  [PROFILE_IDS.MIXED_AMARR_CRU_FC]: {
    hullName: "Omen",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_CRU_FC,
    name: "Alliance Mixed Amarr Cruiser FC",
    aliases: ["alliance mixed amarr cruiser fc", "alliance mixed amarr cru fc"],
    behaviorProfileID: "parity_blood_raider_medium_beam_line",
    bounty: BOUNTY.MIXED_FC_CRUISER,
    spawnDistanceMeters: 20_000,
  },
  [PROFILE_IDS.MIXED_CALDARI_BS_SNIPER]: {
    hullName: "Rokh",
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_BS_SNIPER,
    name: "Alliance Mixed Caldari Battleship Sniper",
    aliases: ["alliance mixed caldari battleship sniper", "alliance mixed caldari bs sniper"],
    behaviorProfileID: "parity_guristas_large_rail_kiter",
    bounty: BOUNTY.MIXED_LINE_BATTLESHIP,
    spawnDistanceMeters: 35_000,
  },
  [PROFILE_IDS.MIXED_CALDARI_BS_BRAWLER]: {
    hullName: "Raven",
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_BS_BRAWLER,
    name: "Alliance Mixed Caldari Battleship Brawler",
    aliases: ["alliance mixed caldari battleship brawler", "alliance mixed caldari bs brawler"],
    behaviorProfileID: "guristas_large_missile_kiter",
    bounty: BOUNTY.MIXED_LINE_BATTLESHIP,
    spawnDistanceMeters: 23_000,
  },
  [PROFILE_IDS.MIXED_CALDARI_CRU_SNIPER]: {
    hullName: "Moa",
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_CRU_SNIPER,
    name: "Alliance Mixed Caldari Cruiser Sniper",
    aliases: ["alliance mixed caldari cruiser sniper", "alliance mixed caldari cru sniper"],
    behaviorProfileID: "parity_guristas_medium_rail_kiter",
    bounty: BOUNTY.MIXED_LINE_CRUISER,
    spawnDistanceMeters: 20_000,
  },
  [PROFILE_IDS.MIXED_CALDARI_CRU_BRAWLER]: {
    hullName: "Caracal",
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_CRU_BRAWLER,
    name: "Alliance Mixed Caldari Cruiser Brawler",
    aliases: ["alliance mixed caldari cruiser brawler", "alliance mixed caldari cru brawler"],
    behaviorProfileID: "guristas_medium_missile_kiter",
    bounty: BOUNTY.MIXED_LINE_CRUISER,
    spawnDistanceMeters: 15_000,
  },
  [PROFILE_IDS.MIXED_AMARR_FRI_TACKLE]: {
    hullName: "Executioner",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_FRI_TACKLE,
    name: "Alliance Mixed Amarr Frigate Tackle",
    aliases: ["alliance mixed amarr frigate tackle", "alliance mixed amarr fri tackle"],
    behaviorProfileID: "serpentis_small_blaster_brawler",
    bounty: BOUNTY.LINE_FRIGATE,
    spawnDistanceMeters: 9_000,
  },
  [PROFILE_IDS.MIXED_AMARR_FRI_FC]: {
    hullName: "Executioner",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_FRI_FC,
    name: "Alliance Mixed Amarr Frigate Commander",
    aliases: ["alliance mixed amarr frigate fc", "alliance mixed amarr fri fc"],
    behaviorProfileID: "serpentis_small_blaster_brawler",
    bounty: BOUNTY.FC_FRIGATE,
    spawnDistanceMeters: 9_000,
  },
  [PROFILE_IDS.MIXED_AMARR_CRU_LOGI]: {
    hullName: "Augoror",
    loadoutID: LOADOUT_IDS.MIXED_AMARR_CRU_LOGI,
    name: "Alliance Mixed Amarr Cruiser Logi",
    aliases: ["alliance mixed amarr cruiser logi", "alliance mixed amarr cru logi"],
    behaviorProfileID: "serpentis_medium_blaster_brawler",
    bounty: BOUNTY.MIXED_LINE_CRUISER,
    spawnDistanceMeters: 15_000,
  },
  [PROFILE_IDS.MIXED_CALDARI_FRI_TACKLE]: {
    hullName: "Merlin",
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_FRI_TACKLE,
    name: "Alliance Mixed Caldari Frigate Tackle",
    aliases: ["alliance mixed caldari frigate tackle", "alliance mixed caldari fri tackle"],
    behaviorProfileID: "guristas_small_missile_kiter",
    bounty: BOUNTY.LINE_FRIGATE,
    spawnDistanceMeters: 9_000,
  },
  [PROFILE_IDS.MIXED_CALDARI_CRU_LOGI]: {
    hullName: "Osprey",
    loadoutID: LOADOUT_IDS.MIXED_CALDARI_CRU_LOGI,
    name: "Alliance Mixed Caldari Cruiser Logi",
    aliases: ["alliance mixed caldari cruiser logi", "alliance mixed caldari cru logi"],
    behaviorProfileID: "guristas_medium_missile_kiter",
    bounty: BOUNTY.MIXED_LINE_CRUISER,
    spawnDistanceMeters: 15_000,
  },
});

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function getDoctrineByLoadoutID(loadoutID) {
  return getAllianceWarDoctrines().find((entry) => entry.loadoutID === loadoutID) || null;
}

function buildProfileRow(profileID, metadata) {
  const doctrine = getDoctrineByLoadoutID(metadata.loadoutID);
  return {
    profileID,
    name: metadata.name,
    description:
      "Alliance war hull: a real player ship with a validated persistent fit, " +
      "owned by whichever alliance spawned it.",
    aliases: cloneValue(metadata.aliases || []),
    entityType: "npc",
    shipTypeID: doctrine.shipTypeID,
    presentationTypeID: doctrine.shipTypeID,
    presentationName: metadata.name,
    // Deliberately unowned. The alliance AI passes the real registry
    // corporation and alliance as spawn overrides, and a faction of zero is
    // the point: the old profiles carried 500020 and 500010, so the client
    // read two alliances at war with each other as Serpentis and Guristas.
    corporationID: 0,
    allianceID: 0,
    factionID: 0,
    // With no faction there is no faction weapon allow-list to match, and every
    // family in npcHardwareCatalog is one. This says the fit is guaranteed by
    // the doctrine validation above instead.
    hardwareFamily: "governedDoctrine",
    behaviorProfileID: metadata.behaviorProfileID,
    loadoutID: metadata.loadoutID,
    lootTableID: "parity_diamond_entities_pending_loot",
    shipNameTemplate: metadata.hullName,
    securityStatus: 0,
    bounty: metadata.bounty,
    spawnDistanceMeters: metadata.spawnDistanceMeters,
    preferredTargetMode: "invoker",
    hostileResponseThreshold: -5,
    friendlyResponseThreshold: 5,
    capitalNpc: false,
    capitalClassID: null,
  };
}

function buildLoadoutRow(doctrine) {
  return {
    loadoutID: doctrine.loadoutID,
    name: doctrine.name,
    modules: cloneValue(doctrine.modules),
    charges: cloneValue(doctrine.charges),
    droneBay: [],
    defenseFlights: [],
    governance: {
      enabled: true,
      doctrineID: doctrine.doctrineID,
      doctrineRevision: ALLIANCE_WAR_DOCTRINE_REVISION,
      role: doctrine.role,
      // The three fleet fields, carried onto the row so a spawned hull knows
      // what its own doctrine declared. Undefined for the doctrines that
      // declare none, which is most of them -- a hull with no declaration
      // derives everything from its fit, which is the default and the point.
      fleetRole: doctrine.fleetRole,
      engagementRangeMeters: doctrine.engagementRangeMeters,
      fc: doctrine.fc,
      equipmentBand: doctrine.equipmentBand,
      validationProfile: ALLIANCE_WAR_VALIDATION_PROFILE,
      strictFitValidation: true,
      procurementPolicy: "alliance_issued",
      recoverabilityPolicyID: "alliance_war_governed_v1",
      // An alliance hull is replaced by its alliance, not looted by a
      // capsuleer, so nothing worth salvaging survives it.
      fittedModuleDropChance: 0,
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
      cargoSurvivalChance: 0,
      pilotSkills: cloneValue(doctrine.pilotSkills),
    },
  };
}

let cachedProfileRows = null;

function getAllianceWarProfileRows() {
  if (!cachedProfileRows) {
    cachedProfileRows = Object.freeze(
      Object.entries(PROFILE_METADATA).map(([profileID, metadata]) => (
        Object.freeze(buildProfileRow(profileID, metadata))
      )),
    );
  }
  return cachedProfileRows;
}

function getAllianceWarGeneratedRows(tableName) {
  if (tableName === "npcProfiles") {
    return cloneValue(getAllianceWarProfileRows());
  }
  if (tableName === "npcLoadouts") {
    return getAllianceWarDoctrines().map(buildLoadoutRow);
  }
  return [];
}

module.exports = {
  ALLIANCE_WAR_DOCTRINE_REVISION,
  ALLIANCE_WAR_VALIDATION_PROFILE,
  BOUNTY,
  FLEET_INTENT,
  LOADOUT_IDS,
  PROFILE_IDS,
  getCommandLoadoutIDs,
  getFleetIntent,
  getAllianceWarDoctrines,
  getAllianceWarGeneratedRows,
  getAllianceWarProfileRows,
};
