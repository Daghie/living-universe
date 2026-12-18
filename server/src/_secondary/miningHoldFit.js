"use strict";

// A hull is done mining when its hold cannot take one more unit of any rock it may work, not only
// when it is full by the smallest unit already aboard (#334). A wing that arrives with a hold the
// off-grid shift left 0.1 m3 short has room for a Veldspar unit but not for the Scordite it is
// assigned, so it used to sit on the belt with its lasers idle, no target and no way home. The
// off-grid cycle already skips ore that does not fit; this is the same arithmetic for a hull on
// the grid.
const FIT_EPSILON_M3 = 0.000001;

function fitsHold(freeVolumeM3, unitVolumeM3) {
  return freeVolumeM3 + FIT_EPSILON_M3 >= unitVolumeM3;
}

// The rocks one more unit of which would fit the hold. An entry with no recorded unit volume is
// never ruled out.
function fittingEntries(freeVolumeM3, entries) {
  return entries.filter(entry => fitsHold(freeVolumeM3, Number(entry?.state?.unitVolume) || 0));
}

module.exports = { fitsHold, fittingEntries, FIT_EPSILON_M3 };
