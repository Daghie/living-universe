"use strict";

const {
  LOADOUT_IDS,
  PROFILE_IDS,
} = require("../../space/npc/governance/industrialCrewDoctrineCatalog");
const {
  defineLazyTypes,
} = require("../../space/npc/governance/doctrineAuthoring");

// Still 2 with the gas crews: the revision is only stamped on a new contract
// and nothing reads it back, so two new packages change no saved contract.
const INDUSTRIAL_MINING_CREW_CATALOG_REVISION = 2;
const CONTRACT_KIND = "mining_crew";
// Combat escort wings share the catalog, the hire path and the contract
// machinery with the mining tiers; the kind is what routes their orders to
// escort behavior instead of mining behavior.
const COMBAT_CONTRACT_KIND = "combat_crew";

const CREW_TYPE_ID = Object.freeze({
  VENTURE: "venture_crew",
  BARGE: "barge_crew",
  EXHUMER_SECURITY: "exhumer_security_crew",
  EXHUMER_YIELD: "exhumer_yield_crew",
  ORCA_EXTRACTION: "orca_extraction_company",
  RORQUAL_INDUSTRIAL: "rorqual_industrial_division",
  FRIGATE_ESCORT: "frigate_escort_wing",
  CRUISER_ESCORT: "cruiser_escort_wing",
  GAS_VENTURE: "gas_venture_crew",
  GAS_BARGE: "gas_barge_crew",
});

// What a package can mine. An ore crew mines ore (belts and ore anomalies), a
// gas crew gas sites only; escort wings mine nothing.
const RESOURCE_FAMILY = Object.freeze({
  ORE: "ore",
  GAS: "gas",
});

// Short names the hire command accepts beside the package IDs.
const CREW_TYPE_ALIASES = Object.freeze({
  gasventure: CREW_TYPE_ID.GAS_VENTURE,
  gasbarge: CREW_TYPE_ID.GAS_BARGE,
});

const CREW_MEMBER_ROLE = Object.freeze({
  MINER: "miner",
  MINING_SUPPORT: "mining_support",
  HAULER: "hauler",
  COMBAT: "combat",
});

const SECURITY_BAND = Object.freeze({
  HIGHSEC: "highsec",
  LOWSEC: "lowsec",
  NULLSEC: "nullsec",
});

const TIER_LABEL = Object.freeze({
  1: "I",
  2: "II",
  3: "III",
  4: "IV",
  5: "V",
  6: "VI",
});

const ALL_SECURITY_BANDS = Object.freeze([
  SECURITY_BAND.HIGHSEC,
  SECURITY_BAND.LOWSEC,
  SECURITY_BAND.NULLSEC,
]);

const LOW_AND_NULL_SECURITY_BANDS = Object.freeze([
  SECURITY_BAND.LOWSEC,
  SECURITY_BAND.NULLSEC,
]);

// The twelve hulls a crew is built out of: which NPC profile and loadout the
// pilot flies, and which ship.
//
// The ship type IDs used to be destructured out of the doctrine catalog's
// `TYPE` table at require time. That table is authored by item name now and
// needs an item registry to resolve, and three fast-lane suites load this file
// with none linked -- so reading it eagerly would hand them twelve hull IDs of
// zero. The name was already spelled beside every ID, so the number is resolved
// from the name instead, on first read rather than at import. The crew packages
// below are built lazily for the same reason: `slot()` copies `shipTypeID` onto
// every frozen member row, and a package built at import would freeze the
// pre-registry answer in place.
const HULL_SHIP_TYPE_NAMES = Object.freeze({
  VENTURE: "Venture",
  RETRIEVER: "Retriever",
  // The same hulls with their gas fits (industrialCrewDoctrineCatalog).
  VENTURE_GAS: "Venture",
  RETRIEVER_GAS: "Retriever",
  SKIFF: "Skiff",
  HULK: "Hulk",
  PORPOISE: "Porpoise",
  ORCA: "Orca",
  RORQUAL: "Rorqual",
  MIASMOS: "Miasmos",
  BUSTARD: "Bustard",
  MERLIN: "Merlin",
  CARACAL: "Caracal",
  MOA: "Moa",
});

const HULL_SHIP_TYPE_IDS = defineLazyTypes(
  HULL_SHIP_TYPE_NAMES,
  "industrialMiningCrewCatalog hulls",
);

const HULL = Object.freeze(Object.fromEntries(
  Object.entries(HULL_SHIP_TYPE_NAMES).map(([key, shipTypeName]) => [
    key,
    Object.freeze({
      profileID: PROFILE_IDS[key],
      loadoutID: LOADOUT_IDS[key],
      shipTypeName,
      get shipTypeID() {
        return HULL_SHIP_TYPE_IDS[key];
      },
    }),
  ]),
));

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}

function slot(slotID, role, hull, options = {}) {
  return deepFreeze({
    slotID,
    slotIndex: Math.max(0, Math.trunc(Number(options.slotIndex) || 0)),
    role,
    isCrewChief: options.isCrewChief === true,
    profileID: hull.profileID,
    loadoutID: hull.loadoutID,
    shipTypeID: hull.shipTypeID,
    shipTypeName: hull.shipTypeName,
  });
}

function buildSlots(rows, crewChiefSlotID) {
  return rows.map((row, index) => slot(
    row.slotID,
    row.role,
    row.hull,
    {
      slotIndex: index,
      isCrewChief: row.slotID === crewChiefSlotID,
    },
  ));
}

function packageRecord({
  crewTypeID,
  tier,
  name,
  composition,
  rows,
  crewChiefSlotID,
  mobilizationFeeISK,
  refundableLossEscrowISK,
  activePayrollISKPerHour,
  requiredCrewOvermatch,
  maximumThreatBountyISK = 30_000,
  allowedSecurityClasses = ALL_SECURITY_BANDS,
  contractKind = CONTRACT_KIND,
  resourceFamilies = contractKind === CONTRACT_KIND ? [RESOURCE_FAMILY.ORE] : [],
}) {
  const memberSlots = buildSlots(rows, crewChiefSlotID);
  return deepFreeze({
    catalogRevision: INDUSTRIAL_MINING_CREW_CATALOG_REVISION,
    contractKind,
    crewTypeID,
    tier,
    tierLabel: TIER_LABEL[tier],
    name,
    composition,
    hullCount: memberSlots.length,
    memberSlots,
    resourceFamilies: [...resourceFamilies],
    pricing: {
      mobilizationFeeISK,
      refundableLossEscrowISK,
      activePayrollISKPerHour,
      upfrontISK: mobilizationFeeISK + refundableLossEscrowISK,
    },
    security: {
      allowedSecurityClasses: [...allowedSecurityClasses],
      highSecurityAllowed: allowedSecurityClasses.includes(SECURITY_BAND.HIGHSEC),
      lowSecurityAllowed: allowedSecurityClasses.includes(SECURITY_BAND.LOWSEC),
      nullSecurityAllowed: allowedSecurityClasses.includes(SECURITY_BAND.NULLSEC),
    },
    threatDoctrine: {
      requiredCrewOvermatch,
      maximumThreatBountyISK,
      projectedCasualtyProbabilityCeiling: 0.01,
    },
  });
}

function memberRows(role, hull, count, prefix) {
  return Array.from({ length: count }, (_unused, index) => ({
    slotID: `${prefix}-${String(index + 1).padStart(2, "0")}`,
    role,
    hull,
  }));
}

function buildIndustrialMiningCrewPackages() {
  return deepFreeze([
  packageRecord({
    crewTypeID: CREW_TYPE_ID.VENTURE,
    tier: 1,
    name: "Venture Crew",
    composition: "3 Ventures, 1 Miasmos ore hauler",
    rows: [
      ...memberRows(CREW_MEMBER_ROLE.MINER, HULL.VENTURE, 3, "miner"),
      ...memberRows(CREW_MEMBER_ROLE.HAULER, HULL.MIASMOS, 1, "hauler"),
    ],
    crewChiefSlotID: "miner-01",
    mobilizationFeeISK: 5_000_000,
    refundableLossEscrowISK: 2_500_000,
    activePayrollISKPerHour: 250_000,
    requiredCrewOvermatch: 3,
  }),
  packageRecord({
    crewTypeID: CREW_TYPE_ID.BARGE,
    tier: 2,
    name: "Barge Crew",
    composition: "3 Retrievers, 1 Porpoise, 1 Miasmos ore hauler",
    rows: [
      ...memberRows(CREW_MEMBER_ROLE.MINER, HULL.RETRIEVER, 3, "miner"),
      ...memberRows(CREW_MEMBER_ROLE.MINING_SUPPORT, HULL.PORPOISE, 1, "support"),
      ...memberRows(CREW_MEMBER_ROLE.HAULER, HULL.MIASMOS, 1, "hauler"),
    ],
    crewChiefSlotID: "support-01",
    mobilizationFeeISK: 55_000_000,
    refundableLossEscrowISK: 155_000_000,
    activePayrollISKPerHour: 1_500_000,
    requiredCrewOvermatch: 2.75,
    maximumThreatBountyISK: 40_000,
  }),
  packageRecord({
    crewTypeID: CREW_TYPE_ID.EXHUMER_SECURITY,
    tier: 3,
    name: "Exhumer Security Crew",
    composition: "3 Skiffs, 1 Porpoise, 1 Bustard heavy hauler",
    rows: [
      ...memberRows(CREW_MEMBER_ROLE.MINER, HULL.SKIFF, 3, "miner"),
      ...memberRows(CREW_MEMBER_ROLE.MINING_SUPPORT, HULL.PORPOISE, 1, "support"),
      ...memberRows(CREW_MEMBER_ROLE.HAULER, HULL.BUSTARD, 1, "hauler"),
    ],
    crewChiefSlotID: "support-01",
    mobilizationFeeISK: 285_000_000,
    refundableLossEscrowISK: 810_000_000,
    activePayrollISKPerHour: 8_000_000,
    requiredCrewOvermatch: 2.25,
    maximumThreatBountyISK: 55_000,
  }),
  packageRecord({
    crewTypeID: CREW_TYPE_ID.EXHUMER_YIELD,
    tier: 4,
    name: "Exhumer Yield Crew",
    composition: "4 Hulks, 1 Porpoise, 1 Bustard heavy hauler",
    rows: [
      ...memberRows(CREW_MEMBER_ROLE.MINER, HULL.HULK, 4, "miner"),
      ...memberRows(CREW_MEMBER_ROLE.MINING_SUPPORT, HULL.PORPOISE, 1, "support"),
      ...memberRows(CREW_MEMBER_ROLE.HAULER, HULL.BUSTARD, 1, "hauler"),
    ],
    crewChiefSlotID: "support-01",
    mobilizationFeeISK: 350_000_000,
    refundableLossEscrowISK: 1_000_000_000,
    activePayrollISKPerHour: 10_000_000,
    requiredCrewOvermatch: 3,
    maximumThreatBountyISK: 55_000,
  }),
  packageRecord({
    crewTypeID: CREW_TYPE_ID.ORCA_EXTRACTION,
    tier: 5,
    name: "Orca Extraction Company",
    composition: "4 Hulks, 2 Skiffs, 1 Orca, 1 Bustard heavy hauler",
    rows: [
      ...memberRows(CREW_MEMBER_ROLE.MINER, HULL.HULK, 4, "miner"),
      ...memberRows(CREW_MEMBER_ROLE.MINER, HULL.SKIFF, 2, "security-miner"),
      ...memberRows(CREW_MEMBER_ROLE.MINING_SUPPORT, HULL.ORCA, 1, "support"),
      ...memberRows(CREW_MEMBER_ROLE.HAULER, HULL.BUSTARD, 1, "hauler"),
    ],
    crewChiefSlotID: "support-01",
    mobilizationFeeISK: 800_000_000,
    refundableLossEscrowISK: 2_300_000_000,
    activePayrollISKPerHour: 23_000_000,
    requiredCrewOvermatch: 2,
    maximumThreatBountyISK: 75_000,
  }),
  packageRecord({
    crewTypeID: CREW_TYPE_ID.RORQUAL_INDUSTRIAL,
    tier: 6,
    name: "Rorqual Industrial Division",
    composition: "6 Hulks, 2 Skiffs, 1 Rorqual, 1 Orca, 2 Bustard heavy haulers",
    rows: [
      ...memberRows(CREW_MEMBER_ROLE.MINER, HULL.HULK, 6, "miner"),
      ...memberRows(CREW_MEMBER_ROLE.MINER, HULL.SKIFF, 2, "security-miner"),
      { slotID: "capital-support-01", role: CREW_MEMBER_ROLE.MINING_SUPPORT, hull: HULL.RORQUAL },
      { slotID: "support-01", role: CREW_MEMBER_ROLE.MINING_SUPPORT, hull: HULL.ORCA },
      ...memberRows(CREW_MEMBER_ROLE.HAULER, HULL.BUSTARD, 2, "hauler"),
    ],
    crewChiefSlotID: "capital-support-01",
    mobilizationFeeISK: 2_500_000_000,
    refundableLossEscrowISK: 7_200_000_000,
    activePayrollISKPerHour: 72_000_000,
    requiredCrewOvermatch: 1.75,
    maximumThreatBountyISK: 120_000,
    allowedSecurityClasses: LOW_AND_NULL_SECURITY_BANDS,
  }),
  // Combat escort wings. Same record shape as the mining tiers -- the panel,
  // the hire command and the contract builder consume them unchanged -- but
  // contractKind routes their orders to escort behavior. The threat-bounty
  // ceiling is what the wing may engage on its own initiative; owner orders
  // are not bounty-capped.
  packageRecord({
    contractKind: COMBAT_CONTRACT_KIND,
    crewTypeID: CREW_TYPE_ID.FRIGATE_ESCORT,
    tier: 1,
    name: "Frigate Escort Wing",
    composition: "3 Merlins",
    rows: [
      ...memberRows(CREW_MEMBER_ROLE.COMBAT, HULL.MERLIN, 3, "escort"),
    ],
    crewChiefSlotID: "escort-01",
    mobilizationFeeISK: 12_000_000,
    refundableLossEscrowISK: 9_000_000,
    activePayrollISKPerHour: 600_000,
    requiredCrewOvermatch: 1.5,
    maximumThreatBountyISK: 5_000_000,
  }),
  packageRecord({
    contractKind: COMBAT_CONTRACT_KIND,
    crewTypeID: CREW_TYPE_ID.CRUISER_ESCORT,
    tier: 2,
    name: "Cruiser Escort Wing",
    composition: "2 Caracals, 1 Moa",
    rows: [
      ...memberRows(CREW_MEMBER_ROLE.COMBAT, HULL.CARACAL, 2, "escort"),
      ...memberRows(CREW_MEMBER_ROLE.COMBAT, HULL.MOA, 1, "escort-line"),
    ],
    crewChiefSlotID: "escort-01",
    mobilizationFeeISK: 90_000_000,
    refundableLossEscrowISK: 60_000_000,
    activePayrollISKPerHour: 4_000_000,
    requiredCrewOvermatch: 1.25,
    maximumThreatBountyISK: 20_000_000,
  }),
  // Gas crews: the Venture and Barge Crews' prices, bands and threat numbers,
  // with gas fits. They mine gas sites only and search for one from home.
  packageRecord({
    crewTypeID: CREW_TYPE_ID.GAS_VENTURE,
    tier: 1,
    name: "Gas Venture Crew",
    composition: "3 Ventures with gas scoops, 1 Miasmos hauler",
    rows: [
      ...memberRows(CREW_MEMBER_ROLE.MINER, HULL.VENTURE_GAS, 3, "miner"),
      ...memberRows(CREW_MEMBER_ROLE.HAULER, HULL.MIASMOS, 1, "hauler"),
    ],
    crewChiefSlotID: "miner-01",
    mobilizationFeeISK: 5_000_000,
    refundableLossEscrowISK: 2_500_000,
    activePayrollISKPerHour: 250_000,
    requiredCrewOvermatch: 3,
    resourceFamilies: [RESOURCE_FAMILY.GAS],
  }),
  packageRecord({
    crewTypeID: CREW_TYPE_ID.GAS_BARGE,
    tier: 2,
    name: "Gas Barge Crew",
    composition: "3 Retrievers with gas harvesters, 1 Porpoise, 1 Miasmos hauler",
    rows: [
      ...memberRows(CREW_MEMBER_ROLE.MINER, HULL.RETRIEVER_GAS, 3, "miner"),
      ...memberRows(CREW_MEMBER_ROLE.MINING_SUPPORT, HULL.PORPOISE, 1, "support"),
      ...memberRows(CREW_MEMBER_ROLE.HAULER, HULL.MIASMOS, 1, "hauler"),
    ],
    crewChiefSlotID: "miner-01",
    mobilizationFeeISK: 55_000_000,
    refundableLossEscrowISK: 155_000_000,
    activePayrollISKPerHour: 1_500_000,
    requiredCrewOvermatch: 2.75,
    maximumThreatBountyISK: 40_000,
    resourceFamilies: [RESOURCE_FAMILY.GAS],
  }),
]);
}

let cachedPackages = null;
let cachedPackagesByTypeID = null;

function listIndustrialMiningCrewPackages() {
  if (!cachedPackages) {
    cachedPackages = buildIndustrialMiningCrewPackages();
    cachedPackagesByTypeID = new Map(
      cachedPackages.map((entry) => [entry.crewTypeID, entry]),
    );
  }
  return cachedPackages;
}

function normalizeCrewTypeID(value) {
  return String(value || "").trim().toLowerCase();
}

function resolveIndustrialMiningCrewPackage(crewTypeID) {
  listIndustrialMiningCrewPackages();
  const normalized = normalizeCrewTypeID(crewTypeID);
  return cachedPackagesByTypeID.get(normalized) ||
    cachedPackagesByTypeID.get(CREW_TYPE_ALIASES[normalized.replace(/[\s_-]+/g, "")]) ||
    null;
}

// What a crew type can mine; ore for a type this build does not know, so a
// contract saved before resource families reads as the ore crew it was.
function resourceFamiliesOf(crewTypeID) {
  const packageDefinition = resolveIndustrialMiningCrewPackage(crewTypeID);
  return packageDefinition && Array.isArray(packageDefinition.resourceFamilies)
    ? packageDefinition.resourceFamilies
    : [RESOURCE_FAMILY.ORE];
}

// A crew (contract or crew type ID) that mines gas and nothing else.
function isGasCrew(contractOrCrewTypeID) {
  const crewTypeID = contractOrCrewTypeID && typeof contractOrCrewTypeID === "object"
    ? (contractOrCrewTypeID.contractKind === CONTRACT_KIND ? contractOrCrewTypeID.crewTypeID : null)
    : contractOrCrewTypeID;
  if (!crewTypeID) return false;
  const families = resourceFamiliesOf(crewTypeID);
  return families.length === 1 && families[0] === RESOURCE_FAMILY.GAS;
}

function buildIndustrialMiningCrewQuote(crewTypeID) {
  const packageDefinition = resolveIndustrialMiningCrewPackage(crewTypeID);
  return packageDefinition ? deepFreeze(cloneValue(packageDefinition)) : null;
}

function normalizeSecurityBand(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  if (["high", "highsec", "highsecurity"].includes(normalized)) {
    return SECURITY_BAND.HIGHSEC;
  }
  if (["low", "lowsec", "lowsecurity"].includes(normalized)) {
    return SECURITY_BAND.LOWSEC;
  }
  if (["null", "nullsec", "nullsecurity", "zerosec", "zerosecurity"].includes(normalized)) {
    return SECURITY_BAND.NULLSEC;
  }
  return null;
}

function resolveSecurityBand(securityArg) {
  if (typeof securityArg === "string") {
    return normalizeSecurityBand(securityArg);
  }
  if (typeof securityArg === "number" && Number.isFinite(securityArg)) {
    return securityArg >= 0.5
      ? SECURITY_BAND.HIGHSEC
      : securityArg > 0
        ? SECURITY_BAND.LOWSEC
        : SECURITY_BAND.NULLSEC;
  }
  if (!securityArg || typeof securityArg !== "object") {
    return null;
  }
  const explicit = normalizeSecurityBand(
    securityArg.securityBand ||
    securityArg.securityClassName ||
    securityArg.band,
  );
  if (explicit) {
    return explicit;
  }
  const status = Number(
    securityArg.securityStatus ??
    securityArg.security ??
    securityArg.securityLevel,
  );
  return Number.isFinite(status) ? resolveSecurityBand(status) : null;
}

function isIndustrialMiningCrewSecurityAllowed(crewTypeID, securityArg) {
  const packageDefinition = resolveIndustrialMiningCrewPackage(crewTypeID);
  const securityBand = resolveSecurityBand(securityArg);
  if (!packageDefinition || !securityBand) {
    return false;
  }
  return packageDefinition.security.allowedSecurityClasses.includes(securityBand);
}

function buildIndustrialMiningCrewRoster(crewTypeID, options = {}) {
  const packageDefinition = resolveIndustrialMiningCrewPackage(crewTypeID);
  if (!packageDefinition) {
    return null;
  }
  const contractID = String(options.contractID || "").trim();
  const contractSerial = Math.max(0, Math.trunc(Number(options.contractSerial) || 0));
  const buildShipIdentityID = typeof options.buildShipIdentityID === "function"
    ? options.buildShipIdentityID
    : () => 0;
  return packageDefinition.memberSlots.map((memberSlot) => ({
    memberID: contractID
      ? `${contractID}:${memberSlot.slotID}`
      : `${packageDefinition.crewTypeID}:${memberSlot.slotID}`,
    identityKey: contractID
      ? `${contractID}:${memberSlot.slotID}`
      : `${packageDefinition.crewTypeID}:${memberSlot.slotID}`,
    ...cloneValue(memberSlot),
    pilotIdentityID: 0,
    pilotActorID: null,
    pilotName: null,
    shipIdentityID: Math.max(
      0,
      Math.trunc(Number(buildShipIdentityID(contractSerial, memberSlot.slotIndex)) || 0),
    ),
    shipName: null,
    runtimeEntityID: 0,
    runtimeShipItemID: 0,
    state: "unmaterialized",
    managedDroneStock: null,
    statistics: {
      oreMinedM3: 0,
      cargoHauledM3: 0,
      tripsCompleted: 0,
      hullLosses: 0,
      droneLosses: 0,
    },
  }));
}

module.exports = {
  ALL_SECURITY_BANDS,
  COMBAT_CONTRACT_KIND,
  CONTRACT_KIND,
  CREW_MEMBER_ROLE,
  CREW_TYPE_ALIASES,
  CREW_TYPE_ID,
  HULL,
  RESOURCE_FAMILY,
  INDUSTRIAL_MINING_CREW_CATALOG_REVISION,
  SECURITY_BAND,
  buildIndustrialMiningCrewQuote,
  buildIndustrialMiningCrewRoster,
  isGasCrew,
  isIndustrialMiningCrewSecurityAllowed,
  listIndustrialMiningCrewPackages,
  normalizeCrewTypeID,
  normalizeSecurityBand,
  resolveIndustrialMiningCrewPackage,
  resolveSecurityBand,
  resourceFamiliesOf,
};

// Readable as a property so no caller has to change; reading it is what builds
// the packages, and resolves the twelve hull names behind them.
Object.defineProperty(module.exports, "INDUSTRIAL_MINING_CREW_PACKAGES", {
  enumerable: true,
  get: listIndustrialMiningCrewPackages,
});
