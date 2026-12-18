"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const heraldry = require("../src/services/corporation/corporationHeraldry");
const employers = require("../src/services/corporation/empireEmployers");

// The ranges come from the client's own appConst.pyj: graphicCorpLogoLibShapes
// is 415-577 and graphicCorpLogoLibColors is 671-685. Outside them the client
// silently substitutes the blank shape and white, so nothing would look broken
// in-game -- which is exactly why it is worth asserting here.
function assertInRange(logo, label) {
  for (const key of ["shape1", "shape2", "shape3"]) {
    if (logo[key] === null) continue;
    assert.ok(
      logo[key] >= heraldry.SHAPE_ID_MIN && logo[key] <= heraldry.SHAPE_ID_MAX,
      `${label} ${key} ${logo[key]} is outside the client's shape table`,
    );
  }
  for (const key of ["color1", "color2", "color3"]) {
    if (logo[key] === null) continue;
    assert.ok(
      logo[key] >= heraldry.COLOR_ID_MIN && logo[key] <= heraldry.COLOR_ID_MAX,
      `${label} ${key} ${logo[key]} is outside the client's colour table`,
    );
  }
}

test("every employer badge uses IDs the client can actually draw", () => {
  for (const employer of employers.EMPLOYERS) {
    const logo = heraldry.employerLogo(employer.factionID, employer.specialty);
    assertInRange(logo, employer.corporationName);
  }
});

test("every employer gets a badge, and none is left on the 419 skull", () => {
  for (const employer of employers.EMPLOYERS) {
    const logo = heraldry.employerLogo(employer.factionID, employer.specialty);
    assert.ok(logo.shape1 > 0, `${employer.corporationName} has no field`);
    assert.ok(logo.shape2 > 0, `${employer.corporationName} has no device`);
    assert.notEqual(logo.shape1, 419);
    assert.notEqual(logo.shape2, 419);
    // 415 is the client's blank shape, which would draw an empty layer.
    assert.notEqual(logo.shape1, 415);
    assert.notEqual(logo.shape2, 415);
  }
});

test("all twenty employers are visually distinct from one another", () => {
  const seen = new Set();
  for (const employer of employers.EMPLOYERS) {
    const logo = heraldry.employerLogo(employer.factionID, employer.specialty);
    seen.add(
      [logo.shape1, logo.color1, logo.shape2, logo.color2].join(":"),
    );
  }
  assert.equal(seen.size, employers.EMPLOYERS.length);
});

test("the empire reads off the field and colour alone", () => {
  const liveries = new Set();
  for (const factionID of Object.keys(heraldry.FACTION_LIVERY)) {
    const logo = heraldry.employerLogo(factionID, "mining");
    liveries.add(`${logo.shape1}:${logo.color1}`);
  }
  assert.equal(liveries.size, Object.keys(heraldry.FACTION_LIVERY).length);
});

test("the specialty reads off the device alone", () => {
  const devices = new Set();
  for (const specialty of Object.keys(heraldry.SPECIALTY_DEVICE)) {
    devices.add(heraldry.employerLogo(500001, specialty).shape2);
  }
  assert.equal(devices.size, Object.keys(heraldry.SPECIALTY_DEVICE).length);
});

test("every employer specialty has a device defined for it", () => {
  for (const employer of employers.EMPLOYERS) {
    assert.ok(
      heraldry.SPECIALTY_DEVICE[employer.specialty] > 0,
      `${employer.specialty} has no device`,
    );
  }
});

test("an unknown faction or specialty gets no badge rather than a wrong one", () => {
  const blank = [null, null, null, null, null, null, null];
  for (const [factionID, specialty] of [
    [null, "mining"],
    [500001, "nonesuch"],
    [999999, "mining"],
    [undefined, undefined],
  ]) {
    const logo = heraldry.employerLogo(factionID, specialty);
    assert.deepEqual(
      [logo.shape1, logo.shape2, logo.shape3,
        logo.color1, logo.color2, logo.color3, logo.typeface],
      blank,
    );
  }
});