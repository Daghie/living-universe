"use strict";

// Mission builder v1 (#565): ten supply-mission category shells. A supply mission (shortageDelivery, b26) is one
// shell with the good and amount filled in per offer; the title could not say what is short. Now the good's
// type group picks one of ten shells, so the journal reads "LU - Station Supply: Minerals". Everything else is
// the same shell: same stock fetch mission, same money rules (treasury reserve at offer, pay at hand-in).
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md 2.7 (content IDs 910110001-910110010).
// A good that fits no category keeps the generic shell (910100001).

const { buildTradeShell, freelanceTitle, SHELL_IDS } = require("./shells");
const { supplyCategoryContentID } = require("./contentIds");

// index is part of the content ID and never changes. Match is by the type's group (and category as a fallback).
const CATEGORIES = Object.freeze([
  { index: 1, key: "minerals", title: "Station Supply: Minerals", groups: [18], categories: [],
    short: "refined minerals", why: "Our factories and refineries are running low on refined minerals" },
  { index: 2, key: "ice-products", title: "Station Supply: Ice Products", groups: [423], categories: [],
    short: "ice products", why: "Our reactors and life support are running low on refined ice products" },
  { index: 3, key: "moon-goods", title: "Station Supply: Moon Goods", groups: [427, 428, 429, 712, 974], categories: [],
    short: "moon and reaction materials", why: "Our production lines are running low on moon and reaction materials" },
  { index: 4, key: "fuel", title: "Station Supply: Fuel", groups: [1136, 422], categories: [],
    short: "fuel", why: "Our station's fuel stores are running low" },
  { index: 5, key: "ammunition", title: "Station Supply: Ammunition", groups: [], categories: [8],
    short: "ammunition", why: "Our patrols and defence wings are running low on ammunition" },
  { index: 6, key: "modules", title: "Station Supply: Modules", groups: [], categories: [7, 18],
    short: "ship modules and drones", why: "Our fitting hangars are running low on ship modules and drones" },
  { index: 7, key: "hulls", title: "Station Supply: Ship Hulls", groups: [], categories: [6],
    short: "ship hulls", why: "Our shipyards are running low on ship hulls" },
  { index: 8, key: "salvage", title: "Station Supply: Salvage", groups: [754, 966], categories: [],
    short: "salvaged materials", why: "Our recyclers are running low on salvaged materials" },
  { index: 9, key: "datacores", title: "Station Supply: Datacores", groups: [333], categories: [],
    short: "datacores", why: "Our research labs are running low on datacores" },
  { index: 10, key: "planetary-goods", title: "Station Supply: Planetary Goods", groups: [], categories: [42, 43],
    short: "planetary goods", why: "Our colonies and workshops are running low on planetary goods" },
]);

const BY_GROUP = new Map();
const BY_CATEGORY = new Map();
for (const category of CATEGORIES) {
  for (const groupID of category.groups) BY_GROUP.set(groupID, category.index);
  for (const categoryID of category.categories) BY_CATEGORY.set(categoryID, category.index);
}

/** 1-10, or 0 for a good that fits no category (generic shell). The group is checked before the category. */
function categoryIndexOf(type) {
  if (!type) return 0;
  return BY_GROUP.get(Number(type.groupID)) || BY_CATEGORY.get(Number(type.categoryID)) || 0;
}

function lines(category) {
  const offered =
    `${category.why}, and our own haulers cannot fill the gap soon enough. Bring the full amount of the goods ` +
    "listed in your objectives to my station and you will be paid from our own treasury, at a fair price and a " +
    "little over.<br><br>Buy it, make it or haul it in; I only care that it arrives.";
  return {
    "messages.mission.offered.agentsays": offered,
    "messages.mission.briefing":
      `Our station is short of ${category.short}, listed in your objectives. Deliver the full amount to this ` +
      "station's item hangar, or bring it in your ship's hold and report in while docked here. Payment comes " +
      "from our own treasury.",
    "messages.mission.accepted.agentsays":
      "Good. The amount is in your objectives. Bring it to this station and report back to me.",
    "messages.root.missioninprogress.agentsays":
      `We are still waiting for the ${category.short}. Bring the full amount to this station.`,
    "messages.mission.completed.agentsays": "That fills the gap. The payment is in your wallet. Thank you.",
    "messages.mission.declined.agentsays": "Then I will look for another supplier.",
    "messages.mission.quitted.agentsays": "A pity. I will have to find the goods elsewhere.",
  };
}

function buildCategoryShells() {
  return CATEGORIES.map((category) => Object.freeze(buildTradeShell({
    missionID: supplyCategoryContentID(category.index), title: freelanceTitle(category.title), lines: lines(category),
  })));
}

const CATEGORY_SHELLS = Object.freeze(buildCategoryShells());
const SHELL_BY_INDEX = new Map(CATEGORY_SHELLS.map((shell, position) => [CATEGORIES[position].index, shell]));

/** Every content ID a supply mission can have: the generic shell and the ten category shells. */
const SUPPLY_CONTENT_IDS = Object.freeze(new Set([SHELL_IDS.SHORTAGE_DELIVERY, ...CATEGORY_SHELLS.map((shell) => shell.missionID)]));

function isSupplyContentID(contentID) {
  return SUPPLY_CONTENT_IDS.has(Number(contentID));
}

/** The shell for a good: its category shell, or the generic one. `generic` is the b26 shell. */
function shellForType(type, generic) {
  return SHELL_BY_INDEX.get(categoryIndexOf(type)) || generic;
}

module.exports = {
  CATEGORIES,
  CATEGORY_SHELLS,
  SUPPLY_CONTENT_IDS,
  categoryIndexOf,
  isSupplyContentID,
  shellForType,
};
