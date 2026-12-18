"use strict";

// Who is allowed to build what.
//
// Until this module existed, nothing in the tree answered that question. The
// living economy manufactured against SDE blueprint *definitions* -- a recipe, a
// material list, a run time -- and ownership was modelled nowhere, so a Caldari
// corporation could build a Minmatar hull and a pirate corporation could build a
// Navy issue. This is the authority that says otherwise, distilled from
// Dhaginator's ratified Law-33 library by tools/build-blueprint-authority.js.
//
// It deliberately answers "I have no opinion" far more often than it answers
// "no". The library describes 13 corporations; the living economy produces at
// 1,684 stations owned by 168 of them. Reading silence as refusal would stop
// 94% of all production, and 55 goods would lose every producer they have. The
// three rules in mayCorporationManufacture() are what the data actually
// supports, and they cost about 5% of production pairs with no good left
// unbuildable anywhere.

const path = require("path");
const employers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));

const AUTHORITY_PATH = path.join(__dirname, "./livingEconomyBlueprintAuthority.json");
const EXPECTED_SCHEMA = "x-eve.living-economy.blueprint-authority.v1";

const REFUSAL = Object.freeze({
  BOUNDARY: "blueprint_boundary_type",
  NOT_THE_OWNER: "corporation_holds_no_original",
});

let cached = null;

function toPositiveInt(value) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : 0;
}

function load() {
  if (cached) {
    return cached;
  }
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const document = require(AUTHORITY_PATH);
  if (String(document.schema) !== EXPECTED_SCHEMA) {
    throw new Error(
      `LIVING_ECONOMY_BLUEPRINT_AUTHORITY_SCHEMA: expected ${EXPECTED_SCHEMA}, ` +
      `found ${document.schema}`,
    );
  }

  const corporationsByID = new Map();
  const productsByCorporationID = new Map();
  // Every product some corporation in the library holds an original of. This is
  // the set the library has an opinion about; a product outside it (T2, which
  // comes from invention and legitimately has no original, or anything the
  // library simply does not cover) is nobody's to refuse.
  const claimedProductTypeIDs = new Set();
  const blueprintTypeIDsByProductTypeID = new Map();

  for (const corporation of document.corporations) {
    const corporationID = toPositiveInt(corporation.corporationID);
    corporationsByID.set(corporationID, corporation);
    const owned = new Set();
    for (const blueprint of corporation.blueprints) {
      const productTypeID = toPositiveInt(blueprint.productTypeID);
      owned.add(productTypeID);
      claimedProductTypeIDs.add(productTypeID);
      blueprintTypeIDsByProductTypeID.set(
        productTypeID,
        toPositiveInt(blueprint.blueprintTypeID),
      );
    }
    productsByCorporationID.set(corporationID, owned);
  }

  const boundaryTypeIDs = new Set(
    document.boundaryTypes.map((row) => toPositiveInt(row.typeID)),
  );

  cached = {
    document,
    corporationsByID,
    productsByCorporationID,
    claimedProductTypeIDs,
    blueprintTypeIDsByProductTypeID,
    boundaryTypeIDs,
  };
  return cached;
}

// A type that may never come from a player blueprint, the market or loot. This
// is a claim about the type itself rather than about any corporation, so it
// applies to every producer including the 155 the library does not describe.
function isBoundaryType(typeID) {
  return load().boundaryTypeIDs.has(toPositiveInt(typeID));
}

function isLibraryCorporation(corporationID) {
  return load().corporationsByID.has(toPositiveInt(corporationID));
}

// True when some corporation in the library holds an original of this product,
// which is what makes it a design the library can speak about at all.
function isClaimedProduct(productTypeID) {
  return load().claimedProductTypeIDs.has(toPositiveInt(productTypeID));
}

function corporationHoldsOriginalFor(corporationID, productTypeID) {
  const owned = load().productsByCorporationID.get(toPositiveInt(corporationID));
  return Boolean(owned && owned.has(toPositiveInt(productTypeID)));
}

// The decision the industry planner asks for. `allowed: true` means either the
// corporation genuinely holds the original or the library has nothing to say
// about this pairing -- the two are distinguished by `reason` for telemetry, and
// never by the caller.
function mayCorporationManufacture(corporationID, productTypeID) {
  const numericProductTypeID = toPositiveInt(productTypeID);
  const numericCorporationID = toPositiveInt(corporationID);

  if (isBoundaryType(numericProductTypeID)) {
    return { allowed: false, reason: REFUSAL.BOUNDARY };
  }
  const employer = employers.getEmployer(numericCorporationID);
  if (employer) {
    if (employer.specialty !== "industry") return { allowed: false, reason: REFUSAL.NOT_THE_OWNER };
    return { allowed: !isClaimedProduct(numericProductTypeID) || factionCustodians(employer.factionID)
      .some(c => corporationHoldsOriginalFor(c.corporationID, numericProductTypeID)), reason: "faction_blueprint_access" };
  }
  if (
    isLibraryCorporation(numericCorporationID) &&
    isClaimedProduct(numericProductTypeID) &&
    !corporationHoldsOriginalFor(numericCorporationID, numericProductTypeID)
  ) {
    return { allowed: false, reason: REFUSAL.NOT_THE_OWNER };
  }
  return {
    allowed: true,
    reason: corporationHoldsOriginalFor(numericCorporationID, numericProductTypeID)
      ? "corporation_holds_original"
      : "no_authority_opinion",
  };
}

function getBlueprintTypeIDForProduct(productTypeID) {
  return load().blueprintTypeIDsByProductTypeID.get(toPositiveInt(productTypeID)) || 0;
}

function listCorporations() {
  return load().document.corporations;
}

function factionCustodians(factionID) {
  const empire = employers.EMPIRES.find(e => e.factionID === Number(factionID));
  return empire ? listCorporations().filter(c => c.factionName === empire.factionName) : [];
}

function getSummary() {
  const state = load();
  return {
    schema: state.document.schema,
    source: state.document.source,
    sourceAuditDigest: state.document.sourceAuditDigest,
    clientBuild: state.document.clientBuild,
    corporations: state.corporationsByID.size,
    blueprintInstances: state.document.genesis.blueprintInstances,
    distinctClaimedProducts: state.claimedProductTypeIDs.size,
    boundaryTypes: state.boundaryTypeIDs.size,
  };
}

function resetForTests() {
  cached = null;
  delete require.cache[require.resolve(AUTHORITY_PATH)];
}

module.exports = {
  REFUSAL,
  corporationHoldsOriginalFor,
  getBlueprintTypeIDForProduct,
  getSummary,
  isBoundaryType,
  isClaimedProduct,
  isLibraryCorporation,
  listCorporations,
  factionCustodians,
  mayCorporationManufacture,
  resetForTests,
};
