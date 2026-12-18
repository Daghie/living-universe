"use strict";

/**
 * The 13 AIR Academy offers, from the client's academyShip.fsdbinary joined to
 * its fittings.fsdbinary rows (tools/DatabaseCreator/staticTables/
 * academyShipAuthority). academyships/common/data.py reads the same two files:
 * the offer carries the category, name, tagline and description, the fitting the
 * hull, the modules, the cargo and whether the modules are onlined.
 */

const path = require("path");

const {
  TABLE,
  readStaticRows,
  clearReferenceCache,
} = require(path.join(__dirname, "../_shared/referenceData"));

let cachedOffers = null;

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function normalizeItems(items) {
  return (Array.isArray(items) ? items : [])
    .map((item) => ({ typeID: toInt(item && item.typeID, 0), amount: toInt(item && item.amount, 0) }))
    .filter((item) => item.typeID > 0 && item.amount > 0);
}

function normalizeOffer(row) {
  const fittingID = toInt(row && row.fittingID, 0);
  const shipTypeID = toInt(row && row.shipTypeID, 0);
  if (fittingID <= 0 || shipTypeID <= 0) {
    return null;
  }
  return Object.freeze({
    fittingID,
    categoryID: toInt(row.categoryID, 0),
    name: String(row.name || ""),
    taglineID: toInt(row.taglineID, 0),
    descriptionID: toInt(row.descriptionID, 0),
    shipTypeID,
    internalName: String(row.internalName || ""),
    nameID: toInt(row.nameID, 0),
    shouldOnlineModules: row.shouldOnlineModules === true || row.shouldOnlineModules === 1,
    modules: Object.freeze(normalizeItems(row.modules)),
    cargo: Object.freeze(normalizeItems(row.cargo)),
  });
}

function loadOffers() {
  if (!cachedOffers) {
    const offers = readStaticRows(TABLE.ACADEMY_SHIP_AUTHORITY)
      .map(normalizeOffer)
      .filter(Boolean);
    cachedOffers = Object.freeze(offers);
  }
  return cachedOffers;
}

function clearAcademyShipDataCache() {
  cachedOffers = null;
  clearReferenceCache([TABLE.ACADEMY_SHIP_AUTHORITY]);
}

// get_academy_ships(): every offer, in fitting ID order.
function listAcademyOffers() {
  return loadOffers().slice();
}

// get_academy_ship(fitting_id)
function getAcademyOfferByFittingID(fittingID) {
  const numericFittingID = toInt(fittingID, 0);
  return loadOffers().find((offer) => offer.fittingID === numericFittingID) || null;
}

function getAcademyOfferByShipTypeID(shipTypeID) {
  const numericShipTypeID = toInt(shipTypeID, 0);
  return loadOffers().find((offer) => offer.shipTypeID === numericShipTypeID) || null;
}

module.exports = {
  clearAcademyShipDataCache,
  getAcademyOfferByFittingID,
  getAcademyOfferByShipTypeID,
  listAcademyOffers,
};
