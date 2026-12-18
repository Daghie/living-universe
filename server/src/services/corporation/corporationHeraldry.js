// Heraldry for the empire employer corporations.
//
// The client splits corporations in two, as empireEmployers.js notes: an ID in
// its NPC range is answered from the client's own npcCorporations record and
// draws the real CCP art from there, so Deep Core Mining shows its DCM badge
// with every logo field null. Those corporations need nothing from us and must
// not be given anything. A custom-range ID (98000000+) has no such record, so
// the client composes the badge from the shape and colour IDs the server sends.
//
// Those IDs are not iconIDs. Mistaking them for iconIDs cost an earlier pass
// its entire implementation, because the SDE icon table happens to contain
// plausible-looking corp-logo sprites at 1447+. The IDs the client actually
// uses index two fixed client-side tables, recovered from appConst.pyj inside
// the client's own code.ccp (docs/CLIENT-CODE.md explains how to read it):
//
//   graphicCorpLogoLibShapes  415-577, 163 contiguous entries, one PNG each at
//                             res:/UI/Texture/corpLogoLibs/<id>.png. 415 is the
//                             blank "no shape"; 419, the long-standing default,
//                             is the skull.
//   graphicCorpLogoLibColors  671-685, 15 contiguous entries, each an RGBA and
//                             a blend mode. The table has no green in it, which
//                             is why Gallente below reads as a cool grey: 678
//                             is the only entry where green is even the joint
//                             highest channel.
//
// Values outside those ranges draw nothing rather than failing loudly -- the
// client's GetLogoLibShape falls back to the blank shape and GetLogoLibColor to
// white -- so the ranges are asserted in the tests instead.
//
// A badge is three layers composited bottom-up. Only two carry meaning here:
// the field pattern and its colour say which empire, and the device says what
// the corporation does. Putting a faction emblem in the third layer was tried
// and the two glyphs buried each other at the size the client draws this.

const SHAPE_ID_MIN = 415;
const SHAPE_ID_MAX = 577;
const COLOR_ID_MIN = 671;
const COLOR_ID_MAX = 685;

const FACTION_LIVERY = Object.freeze({
  500001: Object.freeze({ field: 504, fieldColor: 678, deviceColor: 673 }),
  500002: Object.freeze({ field: 505, fieldColor: 675, deviceColor: 680 }),
  500003: Object.freeze({ field: 492, fieldColor: 672, deviceColor: 685 }),
  500004: Object.freeze({ field: 468, fieldColor: 675, deviceColor: 678 }),
});

const SPECIALTY_DEVICE = Object.freeze({
  mining: 535,
  industry: 563,
  defence: 522,
  escort: 570,
  patrol: 543,
});

const BLANK_LOGO = Object.freeze({
  shape1: null,
  shape2: null,
  shape3: null,
  color1: null,
  color2: null,
  color3: null,
  typeface: null,
});

function employerLogo(factionID, specialty) {
  const livery = FACTION_LIVERY[Number(factionID)];
  const device = SPECIALTY_DEVICE[specialty];
  if (!livery || !device) {
    return { ...BLANK_LOGO };
  }
  return {
    ...BLANK_LOGO,
    shape1: livery.field,
    color1: livery.fieldColor,
    shape2: device,
    color2: livery.deviceColor,
  };
}

module.exports = {
  SHAPE_ID_MIN,
  SHAPE_ID_MAX,
  COLOR_ID_MIN,
  COLOR_ID_MAX,
  FACTION_LIVERY,
  SPECIALTY_DEVICE,
  employerLogo,
};
