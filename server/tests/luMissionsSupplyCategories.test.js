"use strict";

// Mission builder v1 (#565): the ten supply category shells. Design 2.7. Pure unit checks.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const supply = require("../src/_secondary/luMissions/supplyCategories");
const shells = require("../src/_secondary/luMissions/shells");
const ids = require("../src/_secondary/luMissions/contentIds");
const { createShortageDelivery } = require("../src/_secondary/luMissions/shortageDelivery");

test("ten category shells: IDs 910110001-910110010, titled 'LU - Station Supply: ...', unique, fixed text", () => {
  assert.equal(supply.CATEGORY_SHELLS.length, 10);
  const titles = new Set();
  supply.CATEGORY_SHELLS.forEach((shell, position) => {
    assert.equal(shell.missionID, 910110001 + position);
    assert.equal(shell.missionID, ids.supplyCategoryContentID(position + 1));
    assert.match(shell.localizedName.text, /^LU - Freelance job: Station Supply: \S/);
    assert.ok(!titles.has(shell.localizedName.text));
    titles.add(shell.localizedName.text);
    assert.equal(shell.missionKind, "trade", "same stock fetch mission as the generic shell");
    assert.equal(shell.contentTemplate, shells.SHORTAGE_DELIVERY_SHELL.contentTemplate);
    assert.ok(!/undefined|null|NaN/.test(Object.values(shell.localizedMessages).map((line) => line.text).join(" ")));
    assert.ok(Object.keys(shell.localizedMessages).length >= 7);
  });
  assert.ok(supply.isSupplyContentID(910100001), "generic shell is still a supply mission");
  assert.ok(supply.isSupplyContentID(910110010));
  assert.ok(!supply.isSupplyContentID(910100002), "freight courier is not supply");
  assert.ok(!supply.isSupplyContentID(910110011));
  assert.equal(supply.SUPPLY_CONTENT_IDS.size, 11);
});

test("the good's group picks the category; unknown goods keep the generic shell", () => {
  const expect = [
    [{ groupID: 18, categoryID: 4 }, 1], [{ groupID: 423, categoryID: 4 }, 2], [{ groupID: 427, categoryID: 4 }, 3],
    [{ groupID: 429, categoryID: 4 }, 3], [{ groupID: 1136, categoryID: 4 }, 4], [{ groupID: 85, categoryID: 8 }, 5],
    [{ groupID: 74, categoryID: 7 }, 6], [{ groupID: 100, categoryID: 18 }, 6], [{ groupID: 25, categoryID: 6 }, 7],
    [{ groupID: 754, categoryID: 4 }, 8], [{ groupID: 333, categoryID: 17 }, 9], [{ groupID: 1033, categoryID: 42 }, 10],
    [{ groupID: 1042, categoryID: 43 }, 10], [{ groupID: 280, categoryID: 17 }, 0], [null, 0], [undefined, 0], [{}, 0],
  ];
  for (const [type, index] of expect) assert.equal(supply.categoryIndexOf(type), index, JSON.stringify(type));
  const generic = shells.SHORTAGE_DELIVERY_SHELL;
  assert.equal(supply.shellForType({ groupID: 18, categoryID: 4 }, generic).missionID, 910110001);
  assert.equal(supply.shellForType({ groupID: 280, categoryID: 17 }, generic), generic);
  assert.equal(supply.shellForType(null, generic), generic);
});

test("shortageDelivery.shells carries the generic shell and all ten categories", () => {
  const generator = createShortageDelivery({ board: {}, economy: () => ({}), missionRuntime: {}, readHistory: () => [],
    itemVolume: () => 1, settings: () => ({ enabled: true }) });
  assert.deepEqual(generator.shells.map((shell) => shell.missionID),
    [910100001, ...Array.from({ length: 10 }, (_, i) => 910110001 + i)]);
});
