"use strict";

// b22 C3 (#253): reference market prices of the 17 ordinary datacores (group 333), in ISK.
//
// The SDE has no basePrice for datacores, so the exotic catalog used a flat 10,000 anchor. That is up to 3x too
// cheap against what players pay (a core is worth ~26,000-32,000 ISK; Mechanical Engineering ~9,400), so a faction
// ask built on it would undercut the market and sit far below the phantom bid ceilings (an ISK faucet).
// These rows are the phantom bid universe's own `base` for range 333 (rounded), the same source phantom bids price
// from; tests/factionDatacoreSales.test.js fails if the two ever drift apart. A type with a real SDE basePrice
// keeps it: this table only replaces the 10,000 default.

const PRICE_BY_TYPE = Object.freeze({
  20171: 29482,
  20172: 26327,
  20410: 29206,
  20411: 31801,
  20412: 29250,
  20413: 30763,
  20414: 30991,
  20415: 29876,
  20416: 30471,
  20417: 28730,
  20418: 30241,
  20419: 31006,
  20420: 30254,
  20421: 28949,
  20423: 29135,
  20424: 9391,
  25887: 30483,
});

const priceOf = typeID => PRICE_BY_TYPE[Number(typeID)] || 0;

module.exports = { priceOf, PRICE_BY_TYPE };
